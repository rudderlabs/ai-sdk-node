import type { ReadableSpan } from '@opentelemetry/sdk-trace-base';
import { asCount, asString } from '../attributes.js';
import { defaultIdentity } from '../identity.js';
import { aiSdkProviderName } from '../../internal/ai-sdk-provider.js';
import type {
  GenAiSummary,
  IntegrationPreset,
  SpanCall,
  SpanIdentity,
  SpanRole,
} from '../types.js';

/** Runtime context keys read for identity, session and conversation. */
const CONTEXT_KEYS = ['userId', 'anonymousId', 'sessionId', 'conversationId'] as const;

/**
 * Reads `ai.settings.context.<key>` (AI SDK v7 `runtimeContext`, emitted by `LegacyOpenTelemetry`,
 * and by `OpenTelemetry` with `runtimeContext: true`, for keys listed in
 * `telemetry.includeRuntimeContext`), falling back to the AI SDK v6 `ai.telemetry.metadata.<key>`.
 */
function aiSdkContextValue(
  span: ReadableSpan,
  key: (typeof CONTEXT_KEYS)[number],
): string | undefined {
  return (
    asString(span.attributes[`ai.settings.context.${key}`]) ??
    asString(span.attributes[`ai.telemetry.metadata.${key}`])
  );
}

/**
 * Identity for AI SDK spans: OTel `user.id` / `rudderstack.anonymous_id` / `session.id` first (which
 * the span processor fills from `aiContext` / `aiInteraction`), then the AI SDK runtime context or
 * metadata: `userId`; `anonymousId`, then `sessionId`.
 */
export function vercelAISDKIdentity(span: ReadableSpan): SpanIdentity {
  const identity = defaultIdentity(span);
  return {
    userId: identity.userId ?? aiSdkContextValue(span, 'userId'),
    anonymousId:
      identity.anonymousId ??
      aiSdkContextValue(span, 'anonymousId') ??
      aiSdkContextValue(span, 'sessionId'),
  };
}

/**
 * Fills `gen_ai` fields from the AI SDK's own `ai.*` attributes (emitted by `LegacyOpenTelemetry`)
 * when GenAI semconv attributes did not provide them.
 */
export function summarizeVercelAISDK(span: ReadableSpan, summary: GenAiSummary): GenAiSummary {
  const a = span.attributes;
  const result: GenAiSummary = { ...summary };
  const fill = <K extends keyof GenAiSummary>(key: K, value: GenAiSummary[K] | undefined) => {
    if (result[key] === undefined && value !== undefined) result[key] = value;
  };
  fill('provider_name', asString(a['ai.model.provider']));
  fill('operation_name', asString(a['ai.operationId']));
  fill('request_model', asString(a['ai.model.id']));
  fill('response_model', asString(a['ai.response.model']));
  fill(
    'input_tokens',
    asCount(a['ai.usage.inputTokens']) ??
      asCount(a['ai.usage.promptTokens']) ??
      asCount(a['ai.usage.tokens']),
  );
  fill(
    'output_tokens',
    asCount(a['ai.usage.outputTokens']) ?? asCount(a['ai.usage.completionTokens']),
  );
  const finishReason = asString(a['ai.response.finishReason']);
  fill('finish_reasons', finishReason ? [finishReason] : undefined);
  return result;
}

/** `LegacyOpenTelemetry` model-call spans; the outer `ai.generateText` etc. span is not a call. */
const LLM_CALL_OPERATIONS = new Set([
  'ai.generateText.doGenerate',
  'ai.streamText.doStream',
  'ai.generateObject.doGenerate',
  'ai.streamObject.doStream',
]);

/** Model-call and tool spans of `LegacyOpenTelemetry` (`OpenTelemetry` spans follow GenAI semconv). */
function vercelAISDKSpanRole(span: ReadableSpan): SpanRole | undefined {
  const operation = asString(span.attributes['ai.operationId']) ?? span.name;
  if (LLM_CALL_OPERATIONS.has(operation)) return 'llm';
  return operation === 'ai.toolCall' ? 'tool' : undefined;
}

/** Fills call fields from `LegacyOpenTelemetry`'s `ai.*` attributes. */
function vercelAISDKSpanCall(span: ReadableSpan, call: SpanCall): SpanCall {
  const a = span.attributes;
  const summary = summarizeVercelAISDK(span, {});
  const rawProvider = asString(a['ai.model.provider']);
  const ttft = a['ai.response.msToFirstChunk'] ?? a['ai.stream.msToFirstChunk'];
  return {
    ...call,
    // `gen_ai.system` holds the raw AI SDK provider id here (`anthropic.messages`).
    provider: rawProvider ? aiSdkProviderName(rawProvider) : call.provider,
    model: call.model ?? summary.response_model ?? summary.request_model,
    requestedModel: call.requestedModel ?? summary.request_model,
    inputTokens: call.inputTokens ?? summary.input_tokens,
    outputTokens: call.outputTokens ?? summary.output_tokens,
    cachedInputTokens:
      call.cachedInputTokens ??
      asCount(a['ai.usage.inputTokenDetails.cacheReadTokens']) ??
      asCount(a['ai.usage.cachedInputTokens']),
    cacheWriteTokens:
      call.cacheWriteTokens ?? asCount(a['ai.usage.inputTokenDetails.cacheWriteTokens']),
    finishReason: call.finishReason ?? summary.finish_reasons?.[0],
    responseId: call.responseId ?? asString(a['ai.response.id']),
    agentName:
      call.agentName ??
      asString(a['ai.settings.context.agentName']) ??
      asString(a['ai.telemetry.metadata.agentName']),
    timeToFirstTokenMs:
      call.timeToFirstTokenMs ??
      (typeof ttft === 'number' && Number.isFinite(ttft) && ttft >= 0 ? ttft : undefined),
    outputText: call.outputText ?? asString(a['ai.response.text']),
    toolCallId: call.toolCallId ?? asString(a['ai.toolCall.id']),
    toolName: call.toolName ?? asString(a['ai.toolCall.name']),
    toolArgs: call.toolArgs ?? a['ai.toolCall.args'] ?? a['ai.toolCall.input'],
    toolResult: call.toolResult ?? a['ai.toolCall.result'] ?? a['ai.toolCall.output'],
  };
}

/** Integration hooks that tag events `integration: "tracing/vercel-ai-sdk"`. */
export const VERCEL_AI_SDK_PRESET: IntegrationPreset = {
  integration: 'tracing/vercel-ai-sdk',
  resolveIdentity: vercelAISDKIdentity,
  resolveSessionId: (span) => aiSdkContextValue(span, 'sessionId'),
  resolveConversationId: (span) => aiSdkContextValue(span, 'conversationId'),
  summarizeGenAi: summarizeVercelAISDK,
  // @ai-sdk/otel puts runtime context only on operation and step spans; copy it to chat/tool spans.
  identityAttributes: CONTEXT_KEYS.flatMap((key) => [
    `ai.settings.context.${key}`,
    `ai.telemetry.metadata.${key}`,
  ]),
  spanRole: vercelAISDKSpanRole,
  spanCall: vercelAISDKSpanCall,
};
