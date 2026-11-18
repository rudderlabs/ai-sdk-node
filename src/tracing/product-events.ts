import { forcedToolName } from '../core/structured-output.js';
import { spanSource } from './span-source.js';
import { SpanStatusCode, type Attributes, type HrTime } from '@opentelemetry/api';
import type { ReadableSpan } from '@opentelemetry/sdk-trace-base';
import { debug } from '../core/debug.js';
import { errorTypeForError } from '../core/errors.js';
import type { Interaction } from '../core/interaction.js';
import { interactionOwners } from '../core/state.js';
import { parseToolValue, toolResultOutcome } from '../core/tool-rules.js';
import type { AnalyticsClient, Integration } from '../core/types.js';
import { asCount, asString } from './attributes.js';
import { INTERACTION_ID_ATTRIBUTE } from './constants.js';
import { spanCallContent, spanToolMessages } from './call-content.js';
import { summarizeGenAi } from './genai.js';
import type { IntegrationPreset, SpanCall, SpanRole } from './types.js';

/** GenAI `gen_ai.operation.name` values of one model request (not agents, tools or embeddings). */
const LLM_OPERATIONS = new Set(['chat', 'text_completion', 'generate_content']);
/** Older OpenLLMetry `llm.request.type` values of one model request. */
const OPENLLMETRY_LLM_REQUEST_TYPES = new Set(['chat', 'completion']);

// Explicit API-suffixed IDs only; dotted semconv and unknown provider names stay intact.
// Sources: AI SDK v7 @ai-sdk/anthropic 4.0.89 and @ai-sdk/openai 4.0.103
// src/*-provider.ts; google.generative-ai is in spec/fixtures/providers-v0.1.json.
const API_PROVIDERS: ReadonlyMap<string, string> = new Map([
  ['anthropic.messages', 'anthropic'],
  ['openai.chat', 'openai'],
  ['openai.responses', 'openai'],
  ['google.generative-ai', 'gcp.gemini'],
]);

/** Mirascope 2.8.2 serialize_mirascope_usage: bounded UTF-8 JSON, never inferred totals. */
function mirascopeUsage(value: unknown): Record<string, unknown> | undefined {
  if (typeof value !== 'string' || value.length > 65536 || Buffer.byteLength(value, 'utf8') > 65536)
    return undefined;
  try {
    const usage: unknown = JSON.parse(value);
    return usage !== null && typeof usage === 'object' && !Array.isArray(usage)
      ? (usage as Record<string, unknown>)
      : undefined;
  } catch {
    return undefined;
  }
}

/**
 * Whether a span is one model call (`llm`), one tool call (`tool`) or neither. The first convention
 * the span carries decides: GenAI semconv, then OpenInference, then OpenLLMetry, then the preset.
 */
export function spanRole(span: ReadableSpan, preset: IntegrationPreset): SpanRole | undefined {
  const a = span.attributes;
  const operation = asString(a['gen_ai.operation.name']);
  if (operation !== undefined) {
    if (LLM_OPERATIONS.has(operation)) return 'llm';
    return operation === 'execute_tool' ? 'tool' : undefined;
  }
  const kind = asString(a['openinference.span.kind'])?.toUpperCase();
  if (kind !== undefined) return kind === 'LLM' ? 'llm' : kind === 'TOOL' ? 'tool' : undefined;
  if (a['traceloop.span.kind'] === 'tool') return 'tool';
  const requestType = asString(a['llm.request.type']);
  if (requestType !== undefined)
    return OPENLLMETRY_LLM_REQUEST_TYPES.has(requestType) ? 'llm' : undefined;
  return preset.spanRole?.(span);
}

const seconds = (value: unknown): number | undefined =>
  typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value * 1000 : undefined;

/** Text parts of GenAI `gen_ai.output.messages` (a JSON string). */
function genAiOutputText(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined;
  let messages: unknown;
  try {
    messages = JSON.parse(value);
  } catch {
    return undefined;
  }
  if (!Array.isArray(messages)) return undefined;
  const texts = messages.flatMap((m: { parts?: unknown }) =>
    Array.isArray(m?.parts)
      ? m.parts.flatMap((p: { type?: unknown; content?: unknown }) =>
          p?.type === 'text' && typeof p.content === 'string' ? [p.content] : [],
        )
      : [],
  );
  return texts.length > 0 ? texts.join('') : undefined;
}

const CONTENT_TEXT = /^llm\.output_messages\.0\.message\.contents\.(\d+)\.message_content\.text$/;

/** OpenInference output text: `message.content`, else the `message.contents.N` text parts. */
function openInferenceOutputText(a: Attributes): string | undefined {
  const content = asString(a['llm.output_messages.0.message.content']);
  if (content !== undefined) return content;
  const parts = Object.keys(a)
    .map((key) => CONTENT_TEXT.exec(key))
    .filter((m): m is RegExpExecArray => m !== null)
    .sort((x, y) => Number(x[1]) - Number(y[1]))
    .flatMap((m) => {
      const text = asString(a[m[0]]);
      return text === undefined ? [] : [text];
    });
  if (parts.length > 0) return parts.join('');
  return a['output.mime_type'] === 'text/plain' ? asString(a['output.value']) : undefined;
}

/** Call fields from GenAI semconv (incl. OpenLLMetry) and OpenInference attributes, then the preset. */
export function spanCall(span: ReadableSpan, preset: IntegrationPreset): SpanCall {
  const a = span.attributes;
  const genAi = summarizeGenAi(span);
  const str = (key: string) => asString(a[key]);
  const num = (key: string) => asCount(a[key]);
  const usage = mirascopeUsage(a['mirascope.response.usage']);
  const provider = (genAi.provider_name ?? str('llm.provider') ?? str('llm.system'))?.toLowerCase();
  const call: SpanCall = {
    provider: provider === undefined ? undefined : (API_PROVIDERS.get(provider) ?? provider),
    model:
      genAi.response_model ??
      str('llm.response.model_name') ??
      str('llm.model_name') ??
      genAi.request_model ??
      str('llm.request.model_name'),
    requestedModel: genAi.request_model ?? str('llm.request.model_name'),
    inputTokens:
      genAi.input_tokens ?? num('llm.token_count.prompt') ?? asCount(usage?.input_tokens),
    outputTokens:
      genAi.output_tokens ?? num('llm.token_count.completion') ?? asCount(usage?.output_tokens),
    cachedInputTokens:
      num('gen_ai.usage.cache_read.input_tokens') ??
      num('gen_ai.usage.cache_read_input_tokens') ??
      num('llm.token_count.prompt_details.cache_read') ??
      asCount(usage?.cache_read_tokens),
    cacheWriteTokens:
      // New semconv cache_write wins, including zero; never add it to cache_creation.
      num('gen_ai.usage.cache_write.input_tokens') ??
      num('gen_ai.usage.cache_creation.input_tokens') ??
      num('gen_ai.usage.cache_creation_input_tokens') ??
      num('llm.token_count.prompt_details.cache_write') ??
      asCount(usage?.cache_write_tokens),
    finishReason:
      genAi.finish_reasons?.[0] ??
      str('llm.finish_reason') ??
      str('gen_ai.completion.0.finish_reason'),
    responseId: str('gen_ai.response.id'),
    agentName: str('gen_ai.agent.name') ?? str('agent.name'),
    timeToFirstTokenMs:
      seconds(a['gen_ai.response.time_to_first_chunk']) ??
      seconds(a['gen_ai.client.operation.time_to_first_chunk']),
    outputText:
      genAiOutputText(a['gen_ai.output.messages']) ??
      str('gen_ai.completion.0.content') ??
      openInferenceOutputText(a),
    toolCallId: str('gen_ai.tool.call.id') ?? str('tool_call.id') ?? str('tool.id'),
    toolName: str('gen_ai.tool.name') ?? str('tool.name') ?? str('traceloop.entity.name'),
    mcpServer: str('gen_ai.tool.mcp.server') ?? str('mcp.server.name'),
    parentTool: str('gen_ai.tool.parent.name') ?? str('tool.parent.name'),
    toolArgs: a['gen_ai.tool.call.arguments'] ?? a['input.value'] ?? a['traceloop.entity.input'],
    toolResult: a['gen_ai.tool.call.result'] ?? a['output.value'] ?? a['traceloop.entity.output'],
  };
  return preset.spanCall ? preset.spanCall(span, call) : call;
}

/** Spec `error_type` of a failed span: HTTP status, `error.type`, then the exception event's type. */
export function spanErrorType(span: ReadableSpan): string {
  const a = span.attributes;
  const errorType = asString(a['error.type']);
  const exception = span.events.findLast((e) => e.name === 'exception');
  const exceptionType = asString(exception?.attributes?.['exception.type']);
  const code = Number(asString(a['http.response.status_code']) ?? errorType);
  return errorTypeForError({
    status: Number.isInteger(code) ? code : undefined,
    name: [errorType, exceptionType].filter(Boolean).join(' '),
  });
}

// Not through a BigInt nanosecond count: above 2^53 it rounds, so an exact millisecond start
// (what OTel stamps) would land a fraction after the wrapper's same-millisecond stamp.
const epochMs = (time: HrTime): number => time[0] * 1e3 + time[1] / 1e6;

/**
 * `productEvents`: records a finished LLM-call or tool span into the open interaction named by its
 * `rudderstack.interaction_id`. Other spans, and spans of unknown or ended interactions, are ignored.
 * `analytics` is the tracing setup's client, used when the interaction names none of its own.
 * `owner` pins the interaction resolved at span start, even if another run now uses its ID.
 * `null` rejects an unresolved start without another ID lookup.
 */
export function recordSpan(
  span: ReadableSpan,
  preset: IntegrationPreset,
  analytics?: AnalyticsClient,
  owner?: Interaction | null,
): void {
  const role = spanRole(span, preset);
  if (!role) return;
  const id = asString(span.attributes[INTERACTION_ID_ATTRIBUTE]);
  if (!id) return;
  const interaction = owner === undefined ? interactionOwners.uniqueLookup(id) : owner;
  if (!interaction || interaction.ended || interaction.id !== id) {
    debug('span of an unknown or ended interaction ignored', span.name, id);
    return;
  }
  interaction.adoptAnalytics(analytics);
  const call = spanCall(span, preset);
  const startedAt = epochMs(span.startTime);
  const failed = span.status.code === SpanStatusCode.ERROR;
  if (role === 'tool') {
    // A finished tool span is one measured execution with a known outcome.
    interaction.recordToolCall(1, [
      toolResultOutcome(
        {
          id: call.toolCallId,
          name: call.toolName,
          agentName: call.agentName,
          mcpServer: call.mcpServer,
          parentTool: call.parentTool,
          error: failed,
          errorType: failed ? (call.toolErrorType ?? spanErrorType(span)) : undefined,
          durationMs: epochMs(span.endTime) - startedAt,
          args: parseToolValue(call.toolArgs),
          result: call.toolResult,
          span: true,
        },
        { parseResult: true },
      ),
    ]);
    return;
  }
  // Built only when the event will carry content; core masks and caps it.
  const content = interaction.capturesCallContent ? spanCallContent(span) : undefined;
  interaction.recordCall({
    spanSource: spanSource(span, call),
    integration: preset.integration as Integration,
    provider: call.provider,
    model: call.model,
    requestedModel: call.requestedModel,
    inputTokens: call.inputTokens,
    outputTokens: call.outputTokens,
    cachedInputTokens: call.cachedInputTokens,
    cacheWriteTokens: call.cacheWriteTokens,
    agentName: call.agentName,
    responseId: call.responseId,
    finishReason: call.finishReason,
    errorType: failed ? spanErrorType(span) : undefined,
    usageKnown: call.inputTokens !== undefined || call.outputTokens !== undefined,
    startedAt,
    endedAt: epochMs(span.endTime),
    firstTokenAt:
      call.timeToFirstTokenMs === undefined ? undefined : startedAt + call.timeToFirstTokenMs,
    outputText: call.outputText,
    inputMessages: content?.inputMessages,
    outputToolCalls: content?.outputToolCalls,
  });
  // Inspect the original request attributes, before tracing's content privacy filtering.
  // Without a named forced choice, retain the existing span accounting byte for byte.
  const a = span.attributes;
  const invocation = mirascopeUsage(a['llm.invocation_parameters']);
  const choice =
    a['gen_ai.request.tool_choice'] ?? a['gen_ai.request.toolChoice'] ?? a['ai.prompt.toolChoice'];
  const decodedChoice = mirascopeUsage(choice) ?? choice;
  const forced = forcedToolName(invocation) ?? forcedToolName({ tool_choice: decodedChoice });
  if (forced || interaction.hasStructuredTools) {
    const messages = spanToolMessages(span);
    for (const message of messages.input) {
      for (const part of message.parts) {
        if (part.type === 'tool_call_response' && typeof part.id === 'string')
          interaction.recordToolResult(
            part.id,
            toolResultOutcome({ result: part.response, error: false }),
          );
      }
    }
    const tools = messages.output.flatMap((message) =>
      message.parts.flatMap((part) =>
        forced && part.type === 'tool_call' && part.name === forced
          ? [
              {
                id: typeof part.id === 'string' ? part.id : undefined,
                name: forced,
                args: part.arguments,
                structuredCandidate: true,
              },
            ]
          : [],
      ),
    );
    if (tools.length) interaction.recordToolCall(tools.length, tools);
  }
  if (call.timeToFirstTokenMs !== undefined)
    interaction.firstTokenAt(startedAt + call.timeToFirstTokenMs);
}
