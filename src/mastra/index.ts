/** Mastra observability exporter: `@rudderstack/ai/mastra`. @packageDocumentation */
import { EntityType, SpanType, TracingEventType } from '@mastra/core/observability';
import type {
  AnyExportedSpan,
  ObservabilityExporter,
  TracingEvent,
} from '@mastra/core/observability';
import { BoundedMap, BoundedSet } from '../core/bounded.js';
import type { GenAiToolCall } from '../core/call-content.js';
import { currentInteraction } from '../core/context.js';
import { reportError, safe } from '../core/debug.js';
import { classifyError, errorTypeForError, statusForErrorType } from '../core/errors.js';
import { message, messages, textPart } from '../core/genai-messages.js';
import { normalizeProvider } from '../core/provider-normalization.js';
import {
  startInteraction,
  type Interaction,
  type StartInteractionOptions,
} from '../core/interaction.js';
import type { AnalyticsClient } from '../core/types.js';
import { aiSdkProviderName } from '../internal/ai-sdk-provider.js';
import { flushClient } from '../internal/flush.js';

/** Identity and product options for interactions opened by {@link RudderStackExporter}. */
export interface RudderStackExporterOptions extends Omit<
  StartInteractionOptions,
  'adapterAnalytics'
> {
  /** RudderStack client. `analytics` is accepted as in the other adapters. */
  client?: AnalyticsClient | undefined;
  /** Report into this interaction when there is no active AsyncLocalStorage interaction. */
  interaction?: Interaction | undefined;
  /** Default agent attribution; a span's agent entity name takes precedence. */
  agentName?: string | undefined;
  /** Mastra session identity, forwarded as `context.sessionId`. */
  sessionId?: string | number | undefined;
}

const str = (v: unknown): string | undefined => (typeof v === 'string' && v ? v : undefined);
const obj = (v: unknown): Record<string, unknown> | undefined =>
  v !== null && typeof v === 'object' ? (v as Record<string, unknown>) : undefined;
const num = (v: unknown): number | undefined =>
  typeof v === 'number' && Number.isFinite(v) && v >= 0 ? v : undefined;
const time = (v: Date | undefined): number | undefined => v?.getTime();
const TOOLS = new Set([SpanType.TOOL_CALL, SpanType.MCP_TOOL_CALL, SpanType.PROVIDER_TOOL_CALL]);
const ROOTS = new Set([SpanType.AGENT_RUN, SpanType.WORKFLOW_RUN]);

function providerOf(id: string | undefined): string | undefined {
  if (!id) return undefined;
  const canonical = normalizeProvider(id);
  return /^(aws\.|gcp\.|azure\.ai\.)/.test(canonical)
    ? canonical
    : normalizeProvider(aiSdkProviderName(id));
}

/** Keep only accounting fields, never span metadata, instructions, headers or content. */
interface Node {
  type: SpanType;
  parent: string | undefined;
  name: string;
  agent: string | undefined;
  startedAt: number | undefined;
  model: string | undefined;
  provider: string | undefined;
  responseModel: string | undefined;
  streaming: boolean;
  firstTokenMs: number | undefined;
  usage: Record<string, unknown> | undefined;
  finishReason: string | undefined;
  errorType: string | undefined;
  recorded: boolean;
  inference?: Node | undefined;
}
interface Trace {
  root: string;
  interaction: Interaction;
  owned: boolean;
  nodes: BoundedMap<string, Node>;
  retireStream?: (() => void) | undefined;
  lastCallError?: string | undefined;
}

function failure(span: AnyExportedSpan, modelCall = false): string | undefined {
  if (span.outcome === 'abort' || span.stopReason === 'caller_cancelled') return 'cancelled';
  if (span.stopReason === 'timeout') return 'timeout';
  if (span.stopReason === 'authentication' || span.stopReason === 'authorization')
    return 'auth_error';
  if (span.stopReason === 'context_window_exceeded') return 'context_limit';
  if (span.stopReason === 'max_tokens') return 'length';
  if (span.stopReason === 'max_steps') return 'max_turns';
  if (!span.errorInfo && span.outcome !== 'error') return undefined;
  const info = span.errorInfo;
  // Serialized Mastra errors keep the provider status/cause in details. Never emit the message.
  const details = obj(info?.details);
  const error = {
    ...details,
    name: details?.name ?? info?.name,
    message: info?.message,
    cause: details?.cause,
  };
  return modelCall ? errorTypeForError(error) : classifyError(error);
}

function nodeOf(span: AnyExportedSpan, previous?: Node): Node {
  const a = obj(span.attributes) ?? {};
  return {
    type: span.type,
    parent: span.parentSpanId,
    name: TOOLS.has(span.type) ? (span.entityName ?? span.entityId ?? span.name) : span.name,
    agent: span.entityType === EntityType.AGENT ? (span.entityName ?? span.entityId) : undefined,
    startedAt: time(span.startTime),
    model: str(a.model) ?? span.model ?? previous?.model,
    provider: str(a.provider) ?? span.provider ?? previous?.provider,
    responseModel: str(a.responseModel) ?? previous?.responseModel,
    streaming: a.streaming === true || previous?.streaming === true,
    firstTokenMs:
      num(a.timeToFirstTokenMs) ?? num(span.timeToFirstTokenMs) ?? previous?.firstTokenMs,
    usage: obj(a.usage) ?? previous?.usage,
    finishReason: str(a.finishReason) ?? previous?.finishReason,
    errorType:
      failure(span, span.type === SpanType.MODEL_STEP || span.type === SpanType.MODEL_INFERENCE) ??
      previous?.errorType,
    recorded: previous?.recorded ?? false,
    inference: previous?.inference,
  };
}

/** Extract text only; never stringify arbitrary span input/output (which may contain secrets). */
function promptOf(span: AnyExportedSpan): string | undefined {
  const a = obj(span.attributes);
  if (str(a?.prompt)) return str(a?.prompt);
  if (typeof span.input === 'string') return span.input;
  const input: unknown = obj(span.input)?.messages ?? span.input;
  if (!Array.isArray(input)) return undefined;
  const user: unknown = input.filter((v) => obj(v)?.role === 'user').at(-1);
  const content = obj(user)?.content;
  if (typeof content === 'string') return content;
  if (Array.isArray(content))
    return content.map((v) => str(obj(v)?.text) ?? '').join('') || undefined;
  return undefined;
}

function toolCallsOf(value: unknown): GenAiToolCall[] | undefined {
  if (!Array.isArray(value)) return undefined;
  return value.flatMap((v) => {
    const call = obj(v);
    const payload = obj(call?.payload) ?? call;
    const name = str(payload?.toolName) ?? str(payload?.name);
    return name ? [{ name, arguments: payload?.args ?? payload?.input ?? payload?.arguments }] : [];
  });
}

/** One answer per root run; child agent calls and tools are attributed within that answer. */
export class RudderStackExporter implements ObservabilityExporter {
  readonly name = 'rudderstack';
  readonly #options: RudderStackExporterOptions;
  readonly #traces = new BoundedMap<string, Trace>('mastra.traces', undefined, (trace) => {
    if (trace.owned) trace.interaction.end({ status: 'cancelled', errorType: 'cancelled' });
    trace.retireStream?.();
  });
  readonly #closed = new BoundedSet<string>('mastra.closed');
  readonly #clients = new BoundedSet<AnalyticsClient>('mastra.clients');
  #stopped = false;

  constructor(options: RudderStackExporterOptions = {}) {
    this.#options = options;
  }

  exportTracingEvent(event: TracingEvent): Promise<void> {
    safe(() => this.#export(event), 'mastra.exportTracingEvent');
    return Promise.resolve();
  }

  #export(event: TracingEvent): void {
    if (this.#stopped) return;
    const span = event.exportedSpan;
    if (span.type === SpanType.MODEL_CHUNK || this.#closed.has(span.traceId)) return;
    let trace = this.#traces.get(span.traceId);
    if (
      !trace &&
      ROOTS.has(span.type) &&
      !span.parentSpanId &&
      event.type === TracingEventType.SPAN_STARTED
    ) {
      const options = this.#options;
      const ambient = currentInteraction();
      const active = ambient && !ambient.ended ? ambient : (options.interaction ?? ambient);
      const borrowed = active && !active.ended ? active : undefined;
      const metadata = obj(span.metadata) ?? {};
      const session = options.sessionId ?? metadata.sessionId;
      const interaction =
        borrowed ??
        startInteraction({
          ...options,
          adapterAnalytics: options.client ?? options.analytics,
          userId: options.userId ?? str(metadata.userId),
          anonymousId: options.anonymousId ?? str(metadata.anonymousId),
          conversationId:
            options.conversationId ??
            str(metadata.conversationId) ??
            str(obj(span.attributes)?.conversationId),
          traceId: options.traceId ?? span.traceId,
          context: {
            ...(typeof session === 'string' || typeof session === 'number'
              ? { sessionId: session }
              : {}),
            ...options.context,
          },
          promptText: options.promptText ?? promptOf(span),
          startedAt: time(span.startTime),
          parentInteractionId:
            options.parentInteractionId ?? (active?.ended ? active.id : undefined),
        });
      interaction.adoptAnalytics(options.client ?? options.analytics);
      interaction.integration ??= 'mastra';
      trace = {
        root: span.id,
        interaction,
        owned: !borrowed,
        nodes: new BoundedMap('mastra.nodes'),
      };
      this.#traces.set(span.traceId, trace);
      if (interaction.analytics) this.#clients.add(interaction.analytics);
    }
    if (!trace) return;
    if (trace.interaction.ended) {
      this.#close(span.traceId, trace);
      return;
    }
    const node = nodeOf(span, trace.nodes.get(span.id));
    trace.nodes.set(span.id, node);
    const { interaction } = trace;
    if (
      (span.type === SpanType.MODEL_GENERATION || span.type === SpanType.MODEL_INFERENCE) &&
      node.streaming &&
      !trace.retireStream
    )
      trace.retireStream = interaction.streamOpened();
    if (span.type === SpanType.MODEL_STEP && event.type === TracingEventType.SPAN_STARTED)
      interaction.callStarted('mastra');
    // Inference decorates the step; it is never a second recordCall.
    if (span.type === SpanType.MODEL_INFERENCE && node.parent) {
      const step = trace.nodes.get(node.parent);
      if (step) step.inference = node;
    }
    // SPAN_ERROR is used by some older event producers; current Mastra ends with errorInfo.
    const ended = event.type === TracingEventType.SPAN_ENDED || String(event.type) === 'span_error';
    if (!ended) return;
    if (span.type === SpanType.MODEL_STEP) this.#call(trace, node, span);
    if (TOOLS.has(span.type) && !node.recorded) {
      node.recorded = true;
      const a = obj(span.attributes);
      const ancestry = this.#ancestry(trace, node);
      interaction.recordToolCall(1, [
        {
          id: str(a?.toolCallId) ?? span.id,
          localId: !str(a?.toolCallId),
          name: span.entityName ?? span.entityId ?? span.name,
          agentName: ancestry.agent,
          parentTool: ancestry.tool,
          mcpServer: str(a?.mcpServer),
          error: Boolean(node.errorType) || a?.success === false,
          errorType: node.errorType,
          durationMs:
            span.endTime === undefined
              ? undefined
              : Math.max(0, span.endTime.getTime() - span.startTime.getTime()),
          args: span.input,
          result: span.output,
        },
      ]);
    }
    if (span.id === trace.root) {
      const errorType =
        node.errorType === 'app_error' ? (trace.lastCallError ?? node.errorType) : node.errorType;
      interaction.keepAnswer(obj(span.output)?.text);
      if (trace.owned)
        interaction.end({
          responseText: str(obj(span.output)?.text),
          ...(errorType ? { errorType, status: statusForErrorType(errorType) } : {}),
        });
      this.#close(span.traceId, trace);
    }
  }

  #ancestry(trace: Trace, node: Node): { agent: string | undefined; tool: string | undefined } {
    let agent = node.agent;
    let tool: string | undefined;
    let parent = node.parent;
    const seen = new Set<string>();
    while (parent && !seen.has(parent)) {
      seen.add(parent);
      const ancestor = trace.nodes.get(parent);
      if (!ancestor) break;
      agent ??= ancestor.agent;
      if (TOOLS.has(ancestor.type)) tool ??= ancestor.name;
      parent = ancestor.parent;
    }
    return { agent: agent ?? this.#options.agentName, tool };
  }

  #call(trace: Trace, node: Node, span?: AnyExportedSpan, cancelled = false): void {
    if (node.recorded) return;
    node.recorded = true;
    const inference = node.inference;
    const generation = node.parent ? trace.nodes.get(node.parent) : undefined;
    const u = node.usage ?? inference?.usage;
    const input = obj(u?.inputDetails);
    const output = obj(u?.outputDetails);
    const firstTokenMs = inference?.firstTokenMs ?? node.firstTokenMs;
    const startedAt = inference?.startedAt ?? node.startedAt;
    const errorType = cancelled ? 'cancelled' : (inference?.errorType ?? node.errorType);
    trace.lastCallError = errorType;
    const streaming = inference?.streaming ?? generation?.streaming ?? false;
    const firstTokenAt =
      streaming && firstTokenMs !== undefined && startedAt !== undefined
        ? startedAt + firstTokenMs
        : undefined;
    if (firstTokenAt !== undefined) trace.interaction.firstTokenAt(firstTokenAt);
    const content =
      span && trace.interaction.capturesCallContent && Array.isArray(span.input)
        ? messages(
            span.input.map((v) => {
              const m = obj(v);
              return message(str(m?.role) ?? 'user', textPart(m?.content));
            }),
          )
        : undefined;
    trace.interaction.recordCall({
      integration: 'mastra',
      model: inference?.responseModel ?? node.model ?? inference?.model ?? generation?.model,
      requestedModel: node.model ?? generation?.model,
      provider: providerOf(node.provider ?? inference?.provider ?? generation?.provider),
      inputTokens: num(u?.inputTokens),
      outputTokens: num(u?.outputTokens),
      cachedInputTokens: num(input?.cacheRead),
      cacheWriteTokens:
        num(input?.cacheWrite) ??
        (input?.cacheWrite5m === undefined && input?.cacheWrite1h === undefined
          ? undefined
          : (num(input?.cacheWrite5m) ?? 0) + (num(input?.cacheWrite1h) ?? 0)),
      cacheWrite1hTokens: num(input?.cacheWrite1h),
      reasoningTokens: num(output?.reasoning),
      usageKnown:
        num(u?.inputTokens) !== undefined && num(u?.outputTokens) !== undefined && !cancelled,
      finishReason: node.finishReason ?? inference?.finishReason,
      errorType,
      agentName: this.#ancestry(trace, node).agent,
      startedAt,
      endedAt: time(span?.endTime),
      firstTokenAt,
      inputMessages: content,
      outputText: str(obj(span?.output)?.text),
      outputToolCalls: trace.interaction.capturesCallContent
        ? toolCallsOf(obj(span?.output)?.toolCalls)
        : undefined,
    });
  }

  #close(id: string, trace: Trace): void {
    this.#traces.delete(id);
    this.#closed.add(id);
    trace.retireStream?.();
  }

  /** Flushes every client used since the last flush. Runs still in flight keep going. */
  async flush(): Promise<void> {
    const client = this.#options.client ?? this.#options.analytics;
    if (client) this.#clients.add(client);
    const clients = [...this.#clients];
    this.#clients.clear();
    await Promise.all(
      clients.map((c) =>
        flushClient(c, (error) => reportError('internal', 'mastra.flush', error), true),
      ),
    );
  }

  /** Ends runs still in flight as cancelled, flushes, and releases all run state. Later tracing events are ignored. */
  async shutdown(): Promise<void> {
    this.#stopped = true;
    for (const [id, trace] of this.#traces) {
      for (const node of trace.nodes.values())
        if (node.type === SpanType.MODEL_STEP) this.#call(trace, node, undefined, true);
      if (trace.owned) trace.interaction.end({ status: 'cancelled', errorType: 'cancelled' });
      this.#close(id, trace);
    }
    await this.flush();
    this.#closed.clear();
  }
}
