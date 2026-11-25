import { captureValue, contentProjection } from '../core/capture-value.js';
/** Mastra observability exporter: `@rudderstack/ai/mastra`. @packageDocumentation */
import { checkCaptureContent } from '../core/capture.js';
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
import { reportedCost } from '../core/pricing.js';
import {
  startInteraction,
  type Interaction,
  type LlmCall,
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
/** AI SDK errors raised while building a request, before anything is sent. */
const UNSENT =
  /^(AI_)?(UnsupportedFunctionality|InvalidPrompt|InvalidArgument|InvalidDataContent|InvalidMessageRole|MessageConversion|Download|LoadAPIKey|LoadSetting)Error$/;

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
  endedAt: number | undefined;
  model: string | undefined;
  provider: string | undefined;
  responseModel: string | undefined;
  responseId: string | undefined;
  costUsd: number | undefined;
  streaming: boolean;
  firstTokenMs: number | undefined;
  usage: Record<string, unknown> | undefined;
  finishReason: string | undefined;
  errorType: string | undefined;
  recorded: boolean;
  toolId?: string | undefined;
  pendingCall?: LlmCall | undefined;
  inference?: Node | undefined;
  /** Span ID of the step's current inference. */
  inferenceId?: string | undefined;
  /** An ended inference as its own call, used if a later inference of its step makes it an earlier attempt. */
  attempt?: LlmCall | undefined;
  /** A step's earlier attempts (retries, fallback models, interrupted requests), recorded before it. */
  attempts?: LlmCall[] | undefined;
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
  if (span.stopReason === 'max_tokens') return modelCall ? undefined : 'length';
  if (span.stopReason === 'max_steps') return 'max_turns';
  if (
    span.stopReason === 'content_filter' ||
    obj(span.attributes)?.finishReason === 'content-filter'
  )
    return modelCall ? undefined : 'content_filter';
  if (span.outcome === 'blocked' || span.stopReason === 'guardrail') return 'guardrail_trip';
  if (!span.errorInfo && span.outcome !== 'error') return undefined;
  const error = spanError(span);
  return modelCall ? errorTypeForError(error) : classifyError(error);
}

/** Serialized Mastra errors keep the provider status/cause in details. Never emit the message. */
function spanError(span: AnyExportedSpan): Record<string, unknown> {
  const info = span.errorInfo;
  const details = obj(info?.details);
  return {
    ...details,
    name: details?.name ?? info?.name,
    message: info?.message,
    cause: details?.cause,
  };
}

function nodeOf(span: AnyExportedSpan, previous?: Node): Node {
  const a = obj(span.attributes) ?? {};
  const cost = obj(a.costContext);
  const finishReason = str(a.finishReason) ?? previous?.finishReason;
  const modelCall = span.type === SpanType.MODEL_STEP || span.type === SpanType.MODEL_INFERENCE;
  return {
    type: span.type,
    parent: span.parentSpanId,
    name: TOOLS.has(span.type) ? (span.entityName ?? span.entityId ?? span.name) : span.name,
    agent: span.entityType === EntityType.AGENT ? (span.entityName ?? span.entityId) : undefined,
    startedAt: time(span.startTime),
    endedAt: time(span.endTime) ?? previous?.endedAt,
    model: str(a.model) ?? span.model ?? previous?.model,
    provider: str(a.provider) ?? span.provider ?? previous?.provider,
    responseModel: str(a.responseModel) ?? previous?.responseModel,
    responseId: str(a.responseId) ?? previous?.responseId,
    costUsd:
      (obj(cost?.costMetadata)?.source === 'provider_reported' && cost?.costUnit === 'USD'
        ? reportedCost(cost.estimatedCost)
        : undefined) ?? previous?.costUsd,
    streaming: a.streaming === true || previous?.streaming === true,
    firstTokenMs:
      num(a.timeToFirstTokenMs) ?? num(span.timeToFirstTokenMs) ?? previous?.firstTokenMs,
    usage: obj(a.usage) ?? previous?.usage,
    finishReason:
      span.stopReason === 'max_tokens'
        ? 'length'
        : finishReason === 'content-filter'
          ? 'content_filter'
          : finishReason,
    errorType:
      failure(span, modelCall) ??
      previous?.errorType ??
      // Before 1.85 Mastra ends the step of a failed request it retries as `retry`, without the error.
      (span.type === SpanType.MODEL_STEP && finishReason === 'retry' ? 'api_error' : undefined),
    recorded: previous?.recorded ?? false,
    toolId: str(a.toolCallId) ?? previous?.toolId,
    pendingCall: previous?.pendingCall,
    inference: previous?.inference,
    inferenceId: previous?.inferenceId,
    attempt: previous?.attempt,
    attempts: previous?.attempts,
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
    checkCaptureContent(options);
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
    }
    if (!trace) return;
    if (trace.interaction.analytics) this.#clients.add(trace.interaction.analytics);
    if (trace.interaction.ended) {
      this.#close(span.traceId, trace);
      return;
    }
    const seen = trace.nodes.get(span.id);
    const node = nodeOf(span, seen);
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
    if (TOOLS.has(span.type) && event.type === TracingEventType.SPAN_STARTED) {
      const ancestry = this.#ancestry(trace, node);
      interaction.recordToolCall(1, [
        {
          id: node.toolId ?? span.id,
          localId: !node.toolId,
          name: node.name,
          agentName: ancestry.agent,
          parentTool: ancestry.tool,
          mcpServer: str(obj(span.attributes)?.mcpServer),
          args: span.input,
        },
      ]);
    }
    // A step's last inference decorates the step. Each earlier one is a request of its own: a retry
    // (1.85+; before, each retry had its own step), a fallback model or a signal-interrupted request.
    const step =
      span.type === SpanType.MODEL_INFERENCE && node.parent
        ? trace.nodes.get(node.parent)
        : undefined;
    if (step && !seen && step.inferenceId !== span.id) {
      const earlier = step.inference?.attempt;
      if (earlier) {
        (step.attempts ??= []).push(earlier);
        // The app saw this request's first token even though a later request answers.
        if (earlier.firstTokenAt !== undefined) interaction.firstTokenAt(earlier.firstTokenAt);
      }
      if (step.inference) step.inference.attempt = undefined;
      step.inferenceId = span.id;
    }
    // Replayed or late events of an earlier inference no longer decorate the step.
    const current = step?.inferenceId === span.id;
    if (current) step.inference = node;
    // SPAN_ERROR is used by some older event producers; current Mastra ends with errorInfo.
    const ended = event.type === TracingEventType.SPAN_ENDED || String(event.type) === 'span_error';
    if (!ended) return;
    // Only a failed or interrupted request can be an earlier attempt. One the AI SDK refused while
    // building it (Mastra then retries without an unsupported file part) was never sent.
    const interrupted = node.finishReason === 'interrupted';
    if (current && (interrupted || (span.errorInfo && !UNSENT.test(String(spanError(span).name)))))
      node.attempt = this.#attemptCall(trace, node, span, interrupted);
    if (span.type === SpanType.MODEL_STEP) this.#call(trace, node, span);
    if (span.type === SpanType.MODEL_GENERATION) this.#recordGeneration(trace, span.id, node);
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
      this.#recordPending(trace);
      const errorType =
        node.errorType === 'app_error' ? (trace.lastCallError ?? node.errorType) : node.errorType;
      interaction.keepAnswer(obj(span.output)?.text);
      if (errorType) interaction.hintOutcome(statusForErrorType(errorType), errorType);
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
    const generation = node.parent ? trace.nodes.get(node.parent) : undefined;
    // Generation metadata (reported total cost and final response ID) arrives after its steps.
    const deferred = generation !== undefined && !cancelled;
    const call = this.#llmCall(trace, node, node.inference, generation, span, cancelled, deferred);
    // The last inference is this call; drop its standalone copy.
    if (node.inference) node.inference.attempt = undefined;
    if (call.firstTokenAt !== undefined) trace.interaction.firstTokenAt(call.firstTokenAt);
    if (deferred) node.pendingCall = call;
    else this.#record(trace, node, call);
  }

  /** An ended inference as a call of its own: that request's model, usage, cost and error. */
  #attemptCall(
    trace: Trace,
    inference: Node,
    span: AnyExportedSpan,
    interrupted: boolean,
  ): LlmCall {
    const step = inference.parent ? trace.nodes.get(inference.parent) : undefined;
    const generation = step?.parent ? trace.nodes.get(step.parent) : undefined;
    const call = this.#llmCall(trace, inference, inference, generation, span, false, true);
    call.responseId = inference.responseId;
    // A queued signal cancelled this request before it finished; its replacement answers.
    if (interrupted) {
      call.errorType ??= 'cancelled';
      call.finishReason = undefined;
    }
    return call;
  }

  #llmCall(
    trace: Trace,
    node: Node,
    inference: Node | undefined,
    generation: Node | undefined,
    span: AnyExportedSpan | undefined,
    cancelled: boolean,
    deferred: boolean,
  ): LlmCall {
    const u = node.usage ?? inference?.usage;
    const input = obj(u?.inputDetails);
    const output = obj(u?.outputDetails);
    const firstTokenMs = inference?.firstTokenMs ?? node.firstTokenMs;
    const startedAt = inference?.startedAt ?? node.startedAt;
    const errorType = cancelled ? 'cancelled' : (inference?.errorType ?? node.errorType);
    const streaming = inference?.streaming ?? generation?.streaming ?? false;
    const firstTokenAt =
      streaming && firstTokenMs !== undefined && startedAt !== undefined
        ? startedAt + firstTokenMs
        : undefined;
    // A call recorded later keeps only detached content: what the span held now, not what the
    // app mutates before then.
    const shared = new WeakMap<object, unknown>();
    const detach = <T>(recipe: T, wanted: boolean): T | undefined =>
      !deferred
        ? recipe
        : wanted
          ? trace.interaction.captureCallback(() =>
              captureValue<T>(recipe, undefined, shared, shared),
            )
          : undefined;
    const answerWanted =
      trace.interaction.keepsText ||
      trace.interaction.capture.answerText ||
      trace.interaction.capturesCallContent;
    const content =
      span && trace.interaction.capturesCallContent && Array.isArray(span.input)
        ? detach(
            contentProjection(span.input, (input) =>
              messages(
                input.map((v) => {
                  const m = obj(v);
                  return message(str(m?.role) ?? 'user', textPart(m?.content));
                }),
              ),
            ),
            true,
          )
        : undefined;
    return {
      integration: 'mastra',
      model: inference?.responseModel ?? node.model ?? inference?.model ?? generation?.model,
      requestedModel: node.model ?? generation?.model,
      provider: providerOf(node.provider ?? inference?.provider ?? generation?.provider),
      responseId: inference?.responseId ?? node.responseId ?? generation?.responseId,
      costUsd: node.costUsd ?? inference?.costUsd,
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
      endedAt: inference?.endedAt ?? time(span?.endTime),
      firstTokenAt,
      inputMessages: content,
      outputText: detach(
        contentProjection(span?.output, (output) => str(obj(output)?.text)),
        answerWanted,
      ),
      outputToolCalls: trace.interaction.capturesCallContent
        ? detach(
            contentProjection(span?.output, (output) => toolCallsOf(obj(output)?.toolCalls)),
            true,
          )
        : undefined,
    };
  }

  /** Records a step's earlier attempts, then its own call. */
  #record(trace: Trace, step: Node, call: LlmCall): void {
    for (const attempt of step.attempts ?? []) trace.interaction.recordCall(attempt);
    step.attempts = undefined;
    trace.interaction.recordCall(call);
    trace.lastCallError = call.errorType;
  }

  #recordGeneration(trace: Trace, id: string, generation: Node): void {
    const steps = [...trace.nodes.values()].filter((n) => n.parent === id && n.pendingCall);
    const totalOnly = steps.every((n) => n.pendingCall?.costUsd === undefined);
    for (const [index, step] of steps.entries()) {
      const call = step.pendingCall;
      if (!call) continue;
      // A query-total charge covers all steps. Split it equally when per-step charges are absent.
      if (generation.costUsd !== undefined && totalOnly)
        call.costUsd = generation.costUsd / steps.length;
      if (index === steps.length - 1) call.responseId ??= generation.responseId;
      step.pendingCall = undefined;
      this.#record(trace, step, call);
    }
  }

  #recordPending(trace: Trace): void {
    for (const node of trace.nodes.values()) {
      const call = node.pendingCall;
      if (!call) continue;
      node.pendingCall = undefined;
      this.#record(trace, node, call);
    }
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
      if (trace.interaction.analytics) this.#clients.add(trace.interaction.analytics);
      this.#recordPending(trace);
      for (const [nodeId, node] of trace.nodes)
        if (node.type === SpanType.MODEL_STEP) this.#call(trace, node, undefined, true);
        else if (TOOLS.has(node.type) && !node.recorded) {
          node.recorded = true;
          trace.interaction.recordToolResult(node.toolId ?? nodeId, {
            error: true,
            errorType: 'cancelled',
            durationMs:
              node.startedAt === undefined ? undefined : Math.max(0, Date.now() - node.startedAt),
          });
        }
      trace.interaction.hintOutcome('cancelled', 'cancelled');
      if (trace.owned) trace.interaction.end({ status: 'cancelled', errorType: 'cancelled' });
      this.#close(id, trace);
    }
    await this.flush();
    this.#closed.clear();
  }
}
