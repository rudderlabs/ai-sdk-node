import { SpanStatusCode, type Attributes } from '@opentelemetry/api';
import type { ReadableSpan } from '@opentelemetry/sdk-trace-base';
import type { SpanSource } from '../core/span-call-rules.js';
import { asString } from './attributes.js';
import { OUTPUT_ATTRIBUTE_KEYS, OUTPUT_ATTRIBUTE_PREFIXES } from './constants.js';
import type { SpanCall } from './types.js';

/** Presence, including zero or invalid counts, protects a span from the prep heuristic. */
function hasUsage(a: Attributes, call: SpanCall): boolean {
  return (
    [call.inputTokens, call.outputTokens, call.cachedInputTokens, call.cacheWriteTokens].some(
      (value) => value !== undefined,
    ) ||
    Object.keys(a).some(
      (name) =>
        name.startsWith('gen_ai.usage.') ||
        name.startsWith('llm.token_count.') ||
        name === 'mirascope.response.usage' ||
        name.startsWith('ai.usage.'),
    )
  );
}

/** Any output messages/value protects a span, including tool-only or non-text output. */
function hasOutput(a: Attributes, call: SpanCall): boolean {
  return (
    call.outputText !== undefined ||
    Object.keys(a).some(
      (name) =>
        OUTPUT_ATTRIBUTE_KEYS.includes(name) ||
        OUTPUT_ATTRIBUTE_PREFIXES.some((prefix) => name.startsWith(prefix)),
    )
  );
}

/** Internal counting metadata; never added to the span or product event properties. */
export function spanSource(span: ReadableSpan, call: SpanCall): SpanSource {
  const context = span.spanContext();
  return {
    traceId: context.traceId,
    spanId: context.spanId,
    parentSpanId: span.parentSpanContext?.spanId,
    responseId: call.responseId,
    requestModel: call.requestedModel,
    responseModel: call.model,
    start: span.startTime[0] * 1000 + span.startTime[1] / 1e6,
    end: span.endTime[0] * 1000 + span.endTime[1] / 1e6,
    usage: hasUsage(span.attributes, call),
    output: hasOutput(span.attributes, call),
    error: span.status.code === SpanStatusCode.ERROR,
    llm: asString(span.attributes['openinference.span.kind'])?.toUpperCase() === 'LLM',
    ancestors: [],
  };
}
