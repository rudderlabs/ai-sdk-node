import { captureValue, contentProjection } from '../core/capture-value.js';
import { forcedToolName } from '../core/structured-output.js';
/**
 * Vercel AI SDK language model middleware: `@rudderstack/ai/vercel-ai-sdk`.
 *
 * Works with AI SDK v5, v6 and v7: `wrapLanguageModel` ignores the middleware's version field, and
 * the stream parts read here are the same in all three. Usage shapes differ (see `usageOf`).
 *
 * @packageDocumentation
 */
import type { LanguageModelMiddleware } from 'ai';
import type { GenAiMessage, GenAiPart, GenAiToolCall } from '../core/call-content.js';
import { beginIntegrationSpan, withWrapperSpan, type IntegrationSpan } from '../core/span.js';
import { safe } from '../core/debug.js';
import {
  errorTypeForError,
  markRecorded,
  noteCallErrorType,
  statusForErrorType,
  wasRecorded,
} from '../core/errors.js';
import {
  blobPart,
  modalityOf,
  responseOf,
  message,
  messages,
  otherPart,
  reasoningPart,
  textPart,
  toolCallPart,
  toolResponsePart,
  uriPart,
} from '../core/genai-messages.js';
import {
  withCallDetails,
  interactionForCall,
  type Interaction,
  type ToolCall,
} from '../core/interaction.js';
import { reportedCost } from '../core/pricing.js';
import { MAX_MASKED_CODE_POINTS } from '../core/redact.js';
import { normalizeProvider } from '../core/provider-normalization.js';
import { state } from '../core/state.js';
import { toolResultOutcome, parseToolValue } from '../core/tool-rules.js';
import type { AnalyticsClient } from '../core/types.js';
import { aiSdkProviderName } from '../internal/ai-sdk-provider.js';

/** Options for {@link rudderstackMiddleware}. */
export interface RudderStackMiddlewareOptions {
  /** RudderStack client for calls through this model when no interaction or context names one. */
  analytics?: AnalyticsClient | undefined;
  /** Label for this model's `usage_breakdown` entries, for example `planner` or `writer`. */
  agentName?: string | undefined;
}

/**
 * Spec v0.4 token fields derived from AI SDK usage.
 * @deprecated Internal, removed in 1.0.
 */
export interface NormalisedUsage {
  inputTokens: number;
  outputTokens: number;
  cachedInputTokens: number;
  cacheWriteTokens: number;
  reasoningTokens?: number;
}

const INTEGRATION = 'vercel-ai-sdk' as const;
const num = (v: unknown): number => (typeof v === 'number' && Number.isFinite(v) ? v : 0);

/** Token counts {@link normaliseUsage} returns. */
export interface Usage {
  inputTokens: number;
  outputTokens: number;
  cachedInputTokens: number;
  cacheWriteTokens: number;
  reasoningTokens?: number;
}

const isNum = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v);
const obj = (v: unknown): Record<string, unknown> | undefined =>
  v && typeof v === 'object' ? (v as Record<string, unknown>) : undefined;

/** Vercel AI Gateway metadata: its cost (a decimal string) and the provider that served the call. */
function gatewayOf(providerMetadata: unknown): {
  costUsd: number | undefined;
  provider: string | undefined;
} {
  const gateway = obj(obj(providerMetadata)?.gateway);
  const served = obj(gateway?.routing)?.finalProvider;
  return {
    costUsd: reportedCost(gateway?.cost),
    provider: typeof served === 'string' ? normalizeProvider(served) : undefined,
  };
}

/**
 * Spec v0.4 token fields from AI SDK usage, in any of its shapes:
 * - v6/v7 provider usage (`inputTokens.total`, `cacheRead`, `cacheWrite`; `outputTokens.total`
 *   includes reasoning);
 * - v6/v7 `generateText` usage (`inputTokenDetails`, `outputTokenDetails`);
 * - v5 provider usage (flat `inputTokens`, `cachedInputTokens`, `reasoningTokens`).
 *
 * `undefined` when the provider reported no usage: unknown, not zero, so the call is never
 * priced at $0. `providerMetadata` fills what v5 usage lacks (Anthropic's cache tokens).
 */
function usageOf(usage: unknown, providerMetadata?: unknown): Usage | undefined {
  const u = obj(usage);
  if (!u) return undefined;
  const nestedIn = obj(u.inputTokens);
  if (nestedIn) {
    const o = obj(u.outputTokens) ?? {};
    if (![nestedIn.total, nestedIn.noCache, o.total].some(isNum)) return undefined;
    const read = num(nestedIn.cacheRead);
    const write = num(nestedIn.cacheWrite);
    return {
      inputTokens: isNum(nestedIn.total) ? nestedIn.total : num(nestedIn.noCache) + read + write,
      outputTokens: num(o.total),
      ...(isNum(o.reasoning) ? { reasoningTokens: o.reasoning } : {}),
      cachedInputTokens: read,
      cacheWriteTokens: write,
    };
  }
  const inDetails = obj(u.inputTokenDetails);
  const outDetails = obj(u.outputTokenDetails);
  if (inDetails || outDetails) {
    const i = inDetails ?? {};
    const o = outDetails ?? {};
    const read = num(i.cacheReadTokens);
    const write = num(i.cacheWriteTokens);
    const input = isNum(u.inputTokens) ? u.inputTokens : undefined;
    const output = isNum(u.outputTokens) ? u.outputTokens : undefined;
    if (input === undefined && output === undefined && ![i.noCacheTokens, o.textTokens].some(isNum))
      return undefined;
    return {
      inputTokens: input ?? num(i.noCacheTokens) + read + write,
      outputTokens: output ?? num(o.textTokens) + num(o.reasoningTokens),
      ...(isNum(o.reasoningTokens) ? { reasoningTokens: o.reasoningTokens } : {}),
      cachedInputTokens: read,
      cacheWriteTokens: write,
    };
  }
  if (!isNum(u.inputTokens) && !isNum(u.outputTokens)) return undefined;
  let input = num(u.inputTokens);
  let output = num(u.outputTokens);
  const read = num(u.cachedInputTokens);
  let write = 0;
  // @ai-sdk/anthropic 2.x reports input without the cache, and cache writes only in metadata.
  const anthropic = obj(obj(providerMetadata)?.anthropic);
  if (anthropic) {
    write = num(anthropic.cacheCreationInputTokens);
    input += read + write;
  }
  // Some v5 providers (Google) leave reasoning out of outputTokens but in totalTokens. `>=`: Gemini's
  // total also counts tool-use prompt tokens (search grounding, code execution).
  const reasoning = num(u.reasoningTokens);
  if (reasoning && isNum(u.totalTokens) && u.totalTokens >= num(u.inputTokens) + output + reasoning)
    output += reasoning;
  return {
    inputTokens: input,
    outputTokens: output,
    ...(isNum(u.reasoningTokens) ? { reasoningTokens: u.reasoningTokens } : {}),
    cachedInputTokens: read,
    cacheWriteTokens: write,
  };
}

/**
 * Normalises AI SDK v5, v6 or v7 usage to spec v0.4 token fields; `undefined` when usage is unknown.
 * @deprecated Internal, removed in 1.0.
 */
export function normaliseUsage(usage: unknown): Usage | undefined {
  return usageOf(usage);
}

const finishReasonOf = (fr: unknown): string | undefined => {
  let reason = fr;
  if (fr && typeof fr === 'object') {
    const { unified, raw } = fr as { unified?: string; raw?: string };
    reason = unified ?? raw;
  }
  // The spec's term, so the core fails a filtered answer.
  return reason === 'content-filter'
    ? 'content_filter'
    : typeof reason === 'string'
      ? reason
      : undefined;
};

/** The service tier a provider reports in its metadata (`providerMetadata.openai.serviceTier`). */
function serviceTierOf(providerMetadata: unknown): string | undefined {
  for (const meta of Object.values(obj(providerMetadata) ?? {})) {
    const tier = obj(meta)?.serviceTier;
    if (typeof tier === 'string') return tier;
  }
  return undefined;
}

const providerOf = (model: { provider?: unknown }): string | undefined =>
  typeof model.provider === 'string' && model.provider
    ? aiSdkProviderName(model.provider)
    : undefined;

/** Tool results in the prompt of the next step, and provider-executed ones in a response. */
interface ToolResultPart {
  type?: string;
  toolCallId?: string;
  output?: { type?: string; value?: unknown };
  result?: unknown;
  isError?: boolean;
  preliminary?: boolean;
}

const ERROR_OUTPUTS = new Set(['error-text', 'error-json', 'execution-denied']);

/** Outcomes of earlier tool calls: the `tool-result` parts the next step's prompt sends back. */
function recordPromptToolResults(interaction: Interaction, prompt: unknown): void {
  if (!Array.isArray(prompt)) return;
  for (const message of prompt as Array<{ content?: unknown } | null>) {
    if (!Array.isArray(message?.content)) continue;
    for (const part of message.content as Array<ToolResultPart | null>) {
      const type = part?.output?.type;
      if (part?.type !== 'tool-result' || !type) continue;
      interaction.recordToolResult(
        part.toolCallId,
        toolResultOutcome({
          error: ERROR_OUTPUTS.has(type),
          errorType: type === 'execution-denied' ? 'denied' : undefined,
          result: type === 'execution-denied' ? undefined : part.output?.value,
        }),
      );
    }
  }
}

/** A provider-executed tool's result in the response itself. */
function recordResponseToolResult(interaction: Interaction, part: ToolResultPart): void {
  if (part.type === 'tool-result' && !part.preliminary) {
    const type = part.output?.type;
    interaction.recordToolResult(
      part.toolCallId,
      toolResultOutcome({
        error: part.isError === true || type === 'execution-denied',
        errorType: type === 'execution-denied' ? 'denied' : undefined,
        result: type === 'execution-denied' ? undefined : (part.result ?? part.output?.value),
      }),
    );
  }
}

/** A `tool-call` content part; `input` is the arguments' JSON text. */
const toolCallOf = (
  part: { toolCallId: string; toolName: string; input?: unknown },
  agentName: string | undefined,
): ToolCall => ({
  id: part.toolCallId,
  name: part.toolName,
  args: parseToolValue(part.input),
  agentName,
});

/** A file part's data: a URL is a `uri`, inline bytes or base64 a `blob` (kind only). */
function filePart(part: { data?: unknown; mediaType?: unknown }): GenAiPart[] {
  const modality = modalityOf(part.mediaType);
  const { data } = part;
  if (data instanceof URL) return uriPart(modality, data.href, part.mediaType);
  // A captured URL is its href; base64 has no `:`, so any scheme marks a URL.
  if (typeof data === 'string' && /^[a-z][a-z\d+.-]*:/i.test(data))
    return uriPart(modality, data, part.mediaType);
  return [blobPart(modality, part.mediaType)];
}

/** A tool result's payload as the SDK sent it: `output.value`, or the whole output when it has none. */
const toolOutputOf = (part: { output?: { type?: unknown; value?: unknown } }): unknown => {
  const { output } = part;
  if (output?.type === 'content' && Array.isArray(output.value))
    return responseOf((output.value as Array<Record<string, unknown>>).flatMap(contentOutputPart));
  return output && 'value' in output ? output.value : output;
};

/** One part of a `content` tool output: text, or media as a kind-only blob (never the data). */
function contentOutputPart(part: Record<string, unknown>): GenAiPart[] {
  switch (part.type) {
    case 'text':
      return textPart(part.text);
    case 'media':
    case 'image-data':
    case 'file-data':
      return [blobPart(modalityOf(part.mediaType), part.mediaType)];
    case 'image-url':
    case 'file-url':
      return uriPart(modalityOf(part.mediaType), part.url, part.mediaType);
    default:
      return otherPart(part.type);
  }
}

/** The prompt a model call was sent (language model prompt, v5-v7) as GenAI messages. */
function promptMessages(prompt: unknown): GenAiMessage[] {
  if (!Array.isArray(prompt)) return [];
  const out: Array<GenAiMessage | undefined> = [];
  for (const m of prompt as Array<{ role?: string; content?: unknown } | null>) {
    if (!m) continue;
    if (m.role === 'system') {
      out.push(message('system', textPart(m.content)));
      continue;
    }
    if (!Array.isArray(m.content)) continue;
    const parts: GenAiPart[] = [];
    // A tool result is its own `tool` message, also when the provider ran the tool in an assistant turn.
    const results: GenAiPart[] = [];
    for (const part of m.content as Array<Record<string, unknown> | null>) {
      if (!part) continue;
      switch (part.type) {
        case 'text':
          parts.push(...textPart(part.text));
          break;
        case 'reasoning':
          parts.push(...reasoningPart(part.text));
          break;
        case 'file':
          parts.push(...filePart(part));
          break;
        case 'tool-call':
          parts.push(...toolCallPart(part.toolCallId, part.toolName, part.input));
          break;
        case 'tool-result':
          results.push(toolResponsePart(part.toolCallId, toolOutputOf(part)));
          break;
        default:
          parts.push(...otherPart(part.type));
      }
    }
    if (m.role === 'tool') out.push(message('tool', [...results, ...parts]));
    else out.push(message(m.role ?? 'user', parts), message('tool', results));
  }
  return messages(out);
}

const outputToolCallsOf = (calls: ToolCall[]): GenAiToolCall[] =>
  calls.map((c) => ({ name: c.name ?? '', arguments: c.args }));

interface ModelInfo {
  provider?: unknown;
  modelId?: unknown;
}

// A failed attempt inside an interaction waits: the AI SDK may retry it, and a retried call counts
// once, as with the provider wrappers. It is recorded when another call starts or the interaction
// ends. Shared by every middleware instance, so a fallback model's call records it first.
interface Attempt {
  prompt: object;
  model: object;
  record: () => void;
  span?: IntegrationSpan | undefined;
}
const pending = new WeakMap<Interaction, Set<Attempt>>();

// Retries of one call resend the same prompt: it identifies the attempts of that call.
const attemptKey = (params: { prompt?: unknown }): object =>
  params.prompt && typeof params.prompt === 'object' ? params.prompt : params;

const WHERE = 'vercel-ai-sdk';

const begin = (
  interaction: Interaction,
  prompt: object,
  model: object,
): IntegrationSpan | undefined => {
  if (!state.config.emitSpans) {
    const waiting = pending.get(interaction);
    if (!waiting) return;
    for (const attempt of [...waiting]) {
      // A retry resends the prompt to the same model; a fallback sends it to another one.
      if (attempt.prompt === prompt && attempt.model === model) waiting.delete(attempt);
      else attempt.record();
    }
    return;
  }
  const waiting = pending.get(interaction);
  if (!waiting) return;
  let retrySpan: IntegrationSpan | undefined;
  for (const attempt of [...waiting]) {
    // A retry resends the prompt to the same model; a fallback sends it to another one.
    if (attempt.prompt === prompt && attempt.model === model) {
      waiting.delete(attempt);
      retrySpan = attempt.span;
      if (retrySpan) retrySpan.ctx.error = undefined;
    } else attempt.record();
  }
  return retrySpan;
};

/**
 * Language model middleware that reports every model call, including each step of a
 * multi-step tool loop and any extra calls (a router, a classifier) in the same
 * interaction.
 *
 * @example
 * ```ts
 * import { streamText, wrapLanguageModel } from 'ai';
 * import { openai } from '@ai-sdk/openai';
 * import { aiInteraction } from '@rudderstack/ai';
 * import { rudderstackMiddleware } from '@rudderstack/ai/vercel-ai-sdk';
 *
 * const model = wrapLanguageModel({ model: openai('gpt-4o-mini'), middleware: rudderstackMiddleware({ analytics }) });
 *
 * export const POST = (req: Request) =>
 *   aiInteraction({ userId, conversationId }, () => streamText({ model, messages }).toUIMessageStreamResponse());
 * ```
 */
export function rudderstackMiddleware(
  options: RudderStackMiddlewareOptions = {},
): LanguageModelMiddleware {
  const { analytics, agentName } = options;

  const record = (
    interaction: Interaction,
    model: ModelInfo,
    r: {
      usage?: unknown;
      providerMetadata?: unknown;
      finishReason?: unknown;
      responseId?: string | undefined;
      modelId?: string | undefined;
      toolCalls: ToolCall[];
      toolResults: ToolResultPart[];
      text?: string | undefined;
      outputToolCalls?: GenAiToolCall[] | undefined;
      inputMessages?: GenAiMessage[] | undefined;
      approval?: boolean;
      cancelled: boolean;
      startedAt: number;
      firstTokenAt?: number | undefined;
      capturedValues?: WeakMap<object, unknown> | undefined;
      span?: IntegrationSpan | undefined;
    },
  ): void => {
    const endedAt = Date.now();
    const u = usageOf(r.usage, r.providerMetadata);
    const gateway = gatewayOf(r.providerMetadata);
    const requested = typeof model.modelId === 'string' ? model.modelId : undefined;
    if (state.config.emitSpans) {
      r.span?.setAttributes({
        'gen_ai.provider.name': gateway.provider ?? providerOf(model),
        'gen_ai.request.model': requested,
        'gen_ai.response.model': r.modelId ?? requested,
        'gen_ai.response.id': r.responseId,
        'gen_ai.usage.input_tokens': u?.inputTokens,
        'gen_ai.usage.output_tokens': u?.outputTokens,
        'gen_ai.response.finish_reasons': [finishReasonOf(r.finishReason)],
        ...(interaction.capturesSpanContent
          ? {
              'gen_ai.input.messages': r.inputMessages,
              'gen_ai.output.messages': contentProjection(
                r.outputToolCalls ?? outputToolCallsOf(r.toolCalls),
                (tools) => [
                  {
                    role: 'assistant',
                    parts: [
                      { type: 'text', content: r.text },
                      ...(tools ?? []).map((t) => ({
                        type: 'tool_call',
                        name: t.name,
                        arguments: t.arguments,
                      })),
                      ...r.toolResults
                        .filter((part) => part.type === 'tool-result')
                        .map((part) =>
                          contentProjection(part, (view) =>
                            toolResponsePart(
                              view?.toolCallId ?? part.toolCallId,
                              view?.result ?? view?.output?.value,
                            ),
                          ),
                        ),
                    ],
                  },
                ],
              ),
            }
          : {}),
      });
    }
    const recorded = withCallDetails(
      {
        capturedValues: r.capturedValues,
        captureResolved: (resolve) => r.span?.captureAttributes(resolve),
      },
      () =>
        interaction.recordCall({
          integration: INTEGRATION,
          provider: gateway.provider ?? providerOf(model),
          model: r.modelId ?? requested,
          requestedModel: requested,
          ...(u ?? {}),
          costUsd: gateway.costUsd,
          serviceTier: serviceTierOf(r.providerMetadata),
          agentName,
          responseId: r.responseId,
          finishReason: finishReasonOf(r.finishReason),
          // a stream closed before it finished is a cancelled call: tokens kept, unpriced
          errorType: r.cancelled ? 'cancelled' : undefined,
          usageKnown: u !== undefined && !r.cancelled,
          startedAt: r.startedAt,
          endedAt,
          firstTokenAt: r.firstTokenAt,
          outputText: r.text === '' ? undefined : r.text,
          inputMessages: r.inputMessages,
          outputToolCalls: interaction.capturesCallContent
            ? (r.outputToolCalls ?? outputToolCallsOf(r.toolCalls))
            : undefined,
        }),
    );
    r.span?.end(r.cancelled ? 'cancelled' : undefined);
    if (recorded && r.toolCalls.length) {
      interaction.recordToolCall(r.toolCalls.length, r.toolCalls);
      for (const part of r.toolResults) recordResponseToolResult(interaction, part);
    }
    // The provider holds a tool call for the user's approval: the run stops here unless a
    // later call in the interaction answers.
    if (r.approval && !r.cancelled) interaction.hintOutcome('paused', undefined, 'approval');
  };

  const failed = (
    interaction: Interaction,
    ephemeral: boolean,
    prompt: object,
    model: ModelInfo,
    err: unknown,
    startedAt: number,
    inputMessages?: GenAiMessage[],
    span?: IntegrationSpan,
  ): void => {
    const endedAt = Date.now();
    const seen: NonNullable<Parameters<typeof recordError>[5]> = {
      toolCalls: [],
      toolResults: [],
      inputMessages,
    };
    const emitSpans = state.config.emitSpans;
    if (emitSpans) {
      seen.span = span;
      if (span) span.ctx.error = err;
    }
    if (ephemeral) return recordError(interaction, ephemeral, model, err, startedAt, seen, endedAt);
    // An answer this error ends before the attempt is recorded still takes the call's error_type.
    if (!wasRecorded(err)) noteCallErrorType(err, errorTypeForError(err));
    let waiting = pending.get(interaction);
    if (!waiting) pending.set(interaction, (waiting = new Set<Attempt>()));
    const attempt: Attempt = {
      prompt,
      model,
      record: () => {
        if (waiting.delete(attempt))
          recordError(interaction, ephemeral, model, err, startedAt, seen, endedAt);
      },
    };
    if (emitSpans) attempt.span = span;
    waiting.add(attempt);
    interaction.beforeEnd(attempt.record);
  };

  const recordError = (
    interaction: Interaction,
    ephemeral: boolean,
    model: ModelInfo,
    err: unknown,
    startedAt: number,
    seen?: {
      toolCalls: ToolCall[];
      outputToolCalls?: GenAiToolCall[];
      toolResults: ToolResultPart[];
      usage?: unknown;
      providerMetadata?: unknown;
      responseId?: string;
      modelId?: string;
      firstTokenAt?: number;
      text?: string;
      inputMessages?: GenAiMessage[] | undefined;
      span?: IntegrationSpan | undefined;
    },
    endedAt = Date.now(),
  ): void => {
    safe(() => {
      if (state.config.emitSpans) seen?.span?.end(err);
      const errorType = errorTypeForError(err);
      // skipped when a provider wrapper underneath already recorded this failed call
      if (!wasRecorded(err)) {
        markRecorded(err, errorType);
        const requested = typeof model.modelId === 'string' ? model.modelId : undefined;
        interaction.recordCall({
          integration: INTEGRATION,
          provider: providerOf(model),
          model: seen?.modelId ?? requested,
          requestedModel: requested,
          // usage the stream reported before it failed, kept unpriced
          ...(usageOf(seen?.usage, seen?.providerMetadata) ?? {}),
          usageKnown: false,
          responseId: seen?.responseId,
          agentName,
          errorType,
          startedAt,
          endedAt,
          firstTokenAt: seen?.firstTokenAt,
          // what arrived before the failure
          outputText: seen?.text === '' ? undefined : seen?.text,
          inputMessages: seen?.inputMessages,
          outputToolCalls:
            seen?.outputToolCalls ??
            (seen?.toolCalls.length ? outputToolCallsOf(seen.toolCalls) : undefined),
        });
      }
      // tools the model already invoked still count
      if (seen?.toolCalls.length) {
        interaction.recordToolCall(seen.toolCalls.length, seen.toolCalls);
        for (const part of seen.toolResults) recordResponseToolResult(interaction, part);
      }
      if (ephemeral) interaction.end({ status: statusForErrorType(errorType), errorType });
    });
  };

  return {
    specificationVersion: 'v4',

    async wrapGenerate({ doGenerate, model, params }) {
      // The SDK's own calls (the classifier) are never tracked.
      if (state.untracked.getStore()) return doGenerate();
      const startedAt = Date.now();
      // Setup that fails leaves the call untracked; the caller still gets the provider's result.
      const resolved = safe(
        () => interactionForCall({ analytics, integration: INTEGRATION }),
        WHERE,
      );
      if (!resolved) return doGenerate();
      const [interaction, ephemeral] = resolved;
      const emitSpans = state.config.emitSpans;
      const retrySpan = safe(() => begin(interaction, attemptKey(params), model), WHERE);
      const span = emitSpans
        ? (retrySpan ??
          beginIntegrationSpan(
            interaction,
            `chat ${typeof model.modelId === 'string' ? model.modelId : ''}`.trim(),
            'chat',
          ))
        : undefined;
      safe(() => recordPromptToolResults(interaction, params.prompt), WHERE);
      safe(() => interaction.keepMessages(params.prompt), WHERE);
      const capturedValues = new WeakMap<object, unknown>();
      const inputMessages = safe(
        () =>
          interaction.capturesCallContent || (emitSpans && interaction.capture.spans.messages)
            ? interaction.captureCallback(() =>
                captureValue<GenAiMessage[]>(
                  contentProjection(params.prompt, promptMessages),
                  undefined,
                  [],
                  capturedValues,
                ),
              )
            : undefined,
        WHERE,
      );
      let result: Awaited<ReturnType<typeof doGenerate>>;
      try {
        result = await (span ? withWrapperSpan(span.ctx, doGenerate) : doGenerate());
      } catch (err) {
        // The provider's error is rethrown as is, whatever recording it does.
        safe(
          () =>
            failed(
              interaction,
              ephemeral,
              attemptKey(params),
              model,
              err,
              startedAt,
              inputMessages,
              span,
            ),
          WHERE,
        );
        throw err;
      }
      safe(() => {
        const content = result.content ?? [];
        const toolCalls = content.flatMap((c) =>
          c.type === 'tool-call'
            ? [
                {
                  ...toolCallOf(c, agentName),
                  structuredCandidate: c.toolName === forcedToolName(params),
                },
              ]
            : [],
        );
        const call: Parameters<typeof record>[2] = {
          usage: result.usage,
          providerMetadata: result.providerMetadata,
          finishReason: result.finishReason,
          responseId: result.response?.id,
          modelId: result.response?.modelId,
          toolCalls,
          outputToolCalls: contentProjection(content, (parts) =>
            outputToolCallsOf(
              (parts ?? [])
                .filter((c) => c?.type === 'tool-call')
                .map((c) => toolCallOf(c, agentName)),
            ),
          ),
          toolResults: content,
          text: contentProjection(content, (parts) =>
            (parts ?? []).map((c) => (c?.type === 'text' ? c.text : '')).join(''),
          ),
          approval: content.some((c) => c.type === 'tool-approval-request'),
          inputMessages,
          capturedValues,
          cancelled: false,
          startedAt,
        };
        if (emitSpans) call.span = span;
        record(interaction, model, call);
        if (ephemeral) interaction.end();
      });
      return result;
    },

    async wrapStream({ doStream, model, params }) {
      if (state.untracked.getStore()) return doStream();
      const startedAt = Date.now();
      const resolved = safe(
        () => interactionForCall({ analytics, integration: INTEGRATION }),
        WHERE,
      );
      if (!resolved) return doStream();
      const [interaction, ephemeral] = resolved;
      const emitSpans = state.config.emitSpans;
      const retrySpan = safe(() => begin(interaction, attemptKey(params), model), WHERE);
      const span = emitSpans
        ? (retrySpan ??
          beginIntegrationSpan(
            interaction,
            `chat ${typeof model.modelId === 'string' ? model.modelId : ''}`.trim(),
            'chat',
          ))
        : undefined;
      safe(() => recordPromptToolResults(interaction, params.prompt), WHERE);
      safe(() => interaction.keepMessages(params.prompt), WHERE);
      const capturedValues = new WeakMap<object, unknown>();
      const inputMessages = safe(
        () =>
          interaction.capturesCallContent || (emitSpans && interaction.capture.spans.messages)
            ? interaction.captureCallback(() =>
                captureValue<GenAiMessage[]>(
                  contentProjection(params.prompt, promptMessages),
                  undefined,
                  [],
                  capturedValues,
                ),
              )
            : undefined,
        WHERE,
      );
      let result: Awaited<ReturnType<typeof doStream>>;
      try {
        result = await (span ? withWrapperSpan(span.ctx, doStream) : doStream());
      } catch (err) {
        safe(
          () =>
            failed(
              interaction,
              ephemeral,
              attemptKey(params),
              model,
              err,
              startedAt,
              inputMessages,
              span,
            ),
          WHERE,
        );
        throw err;
      }
      // Tracking that cannot be set up hands back the provider's stream untouched.
      return safe(() => observe(result), WHERE) ?? result;

      function observe(result: Awaited<ReturnType<typeof doStream>>) {
        const seen: {
          usage?: unknown;
          providerMetadata?: unknown;
          finishReason?: unknown;
          responseId?: string;
          modelId?: string;
          toolCalls: ToolCall[];
          outputToolCalls: GenAiToolCall[];
          toolResults: ToolResultPart[];
          text: string;
          capturedValues: WeakMap<object, unknown>;
          points: number;
          inputMessages?: GenAiMessage[] | undefined;
          approval?: boolean;
          firstTokenAt?: number;
          span?: IntegrationSpan | undefined;
        } = {
          toolCalls: [],
          outputToolCalls: [],
          toolResults: [],
          text: '',
          points: 0,
          capturedValues,
          inputMessages,
        };
        if (emitSpans) seen.span = span;
        let done = false;
        // Set when the provider's stream itself fails: the pipe then cancels the transformer too.
        let failure: { err: unknown } | undefined;
        const fail = (err: unknown): void => {
          if (done) return;
          done = true;
          recordError(interaction, ephemeral, model, err, startedAt, seen);
        };
        const finish = (cancelled: boolean): void => {
          if (done) return;
          done = true;
          safe(() => {
            record(interaction, model, { ...seen, cancelled, startedAt });
            if (ephemeral) interaction.end();
          });
        };
        // The AI SDK does not always cancel the model stream when its consumer goes away:
        // if the interaction ends first, this call counts as cancelled rather than vanishing.
        interaction.beforeEnd(() => finish(true));
        type StreamPart = typeof result.stream extends ReadableStream<infer P> ? P : never;
        // `cancel` is part of the Streams spec and Node's TransformStream; the DOM lib types lag behind.
        const transformer: Transformer<StreamPart, StreamPart> & {
          cancel(): void;
        } = {
          transform(part, controller) {
            safe(() => {
              switch (part.type) {
                case 'response-metadata':
                  if (part.id) seen.responseId = part.id;
                  if (part.modelId) seen.modelId = part.modelId;
                  break;
                case 'text-delta':
                  interaction.firstTokenAt((seen.firstTokenAt ??= Date.now()));
                  // Capture alone stops at the masking cap, where `output_text` is cut.
                  if (
                    interaction.keepsText ||
                    (((!interaction.ended && interaction.capture.answerText) ||
                      interaction.capturesCallContent ||
                      (span && interaction.capture.spans.messages)) &&
                      seen.points < MAX_MASKED_CODE_POINTS)
                  ) {
                    const delta = interaction.captureCallback(() =>
                      captureValue(
                        contentProjection(part, (view) =>
                          view?.type === 'text-delta' ? view.delta : undefined,
                        ),
                        undefined,
                        capturedValues,
                        capturedValues,
                      ),
                    );
                    if (typeof delta === 'string') {
                      seen.text += delta;
                      seen.points += Array.from(delta).length;
                    }
                  }
                  break;
                case 'reasoning-delta':
                case 'tool-input-start':
                  interaction.firstTokenAt((seen.firstTokenAt ??= Date.now()));
                  break;
                case 'tool-call':
                  if (
                    interaction.capturesCallContent ||
                    (emitSpans && interaction.capture.spans.messages)
                  )
                    seen.outputToolCalls.push(
                      ...interaction.captureCallback(() =>
                        captureValue<GenAiToolCall[]>(
                          contentProjection(part, (view) =>
                            view?.type === 'tool-call'
                              ? (outputToolCallsOf([toolCallOf(view, agentName)]) ?? [])
                              : [],
                          ),
                          undefined,
                          capturedValues,
                          capturedValues,
                        ),
                      ),
                    );
                  seen.toolCalls.push({
                    ...toolCallOf(part, agentName),
                    structuredCandidate: part.toolName === forcedToolName(params),
                  });
                  break;
                case 'tool-result':
                  seen.toolResults.push(part);
                  break;
                case 'tool-approval-request':
                  seen.approval = true;
                  break;
                case 'finish':
                  seen.usage = part.usage;
                  seen.providerMetadata = part.providerMetadata;
                  seen.finishReason = part.finishReason;
                  break;
                case 'error':
                  fail(part.error);
                  break;
                default:
              }
            });
            controller.enqueue(part);
          },
          flush() {
            finish(false);
          },
          cancel() {
            if (failure) fail(failure.err);
            else finish(true);
          },
        };
        const reader = result.stream.getReader();
        const source = new ReadableStream<StreamPart>({
          async pull(controller) {
            let next: ReadableStreamReadResult<StreamPart>;
            try {
              next = await reader.read();
            } catch (err) {
              failure = { err };
              controller.error(err);
              return;
            }
            if (next.done) controller.close();
            else controller.enqueue(next.value);
          },
          cancel: (reason) => reader.cancel(reason),
        });
        return {
          ...result,
          stream: source.pipeThrough(new TransformStream(transformer)),
        };
      }
    },
  };
}
