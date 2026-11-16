import type { ReadableSpan } from '@opentelemetry/sdk-trace-base';

/**
 * Default export filter: spans with any `gen_ai.*` attribute (GenAI semconv), an OpenInference
 * `openinference.span.kind` attribute, a Traceloop tool, or a legacy Vercel AI SDK `ai.operationId` attribute.
 */
export function isAiSpan(span: ReadableSpan): boolean {
  for (const key of Object.keys(span.attributes)) {
    if (
      key.startsWith('gen_ai.') ||
      key === 'openinference.span.kind' ||
      (key === 'traceloop.span.kind' && span.attributes[key] === 'tool') ||
      key === 'ai.operationId'
    ) {
      return true;
    }
  }
  return false;
}
