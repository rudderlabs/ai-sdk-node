import type { ReadableSpan } from '@opentelemetry/sdk-trace-base';
import { asCount, asString } from '../attributes.js';
import { defaultIdentity } from '../identity.js';
import type { GenAiSummary, IntegrationPreset, SpanIdentity } from '../types.js';

/**
 * Reads `ai.settings.context.<key>` (AI SDK v7 `runtimeContext`, emitted when the key is listed in
 * `telemetry.includeRuntimeContext` and `@ai-sdk/otel` has `runtimeContext: true`), falling back to
 * the AI SDK v6 `ai.telemetry.metadata.<key>`.
 */
function aiSdkContextValue(span: ReadableSpan, key: string): string | undefined {
  return (
    asString(span.attributes[`ai.settings.context.${key}`]) ??
    asString(span.attributes[`ai.telemetry.metadata.${key}`])
  );
}

/**
 * Identity for AI SDK spans: OTel `user.id` / `session.id` first, then the AI SDK's runtime
 * context (`userId`, `sessionId`).
 */
export function vercelAISDKIdentity(span: ReadableSpan): SpanIdentity {
  const identity = defaultIdentity(span);
  return {
    userId: identity.userId ?? aiSdkContextValue(span, 'userId'),
    anonymousId: identity.anonymousId ?? aiSdkContextValue(span, 'sessionId'),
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

/** Integration hooks that tag events `integration: "tracing/vercel-ai-sdk"`. */
export const VERCEL_AI_SDK_PRESET: IntegrationPreset = {
  integration: 'tracing/vercel-ai-sdk',
  resolveIdentity: vercelAISDKIdentity,
  resolveSessionId: (span) => aiSdkContextValue(span, 'sessionId'),
  summarizeGenAi: summarizeVercelAISDK,
  // @ai-sdk/otel puts runtime context only on operation and step spans; copy it to chat/tool spans.
  identityAttributes: [
    'ai.settings.context.userId',
    'ai.settings.context.sessionId',
    'ai.telemetry.metadata.userId',
    'ai.telemetry.metadata.sessionId',
  ],
};
