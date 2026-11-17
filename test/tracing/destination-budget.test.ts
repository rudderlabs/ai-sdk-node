import { expect, it } from 'vitest';
import type { OtlpTraceRequest } from '../../src/tracing/otlp.ts';
import {
  normalizedSpanDeliveryCore,
  normalizedSpanToTrackMessage,
} from '../../src/tracing/normalized.ts';
import { SPAN_COMPLETION_RESERVE_BYTES } from '../../src/tracing/span-budget.ts';
import { jsonByteLength } from '../../src/tracing/truncate.ts';
import { MIN_TRUNCATED_VALUE_BYTES, TRUNCATION_SUFFIX } from '../../src/tracing/constants.ts';
import { fixtureToSpan } from './helpers.ts';

const base = {
  traceId: '0af7651916cd43dd8448eb211c80319c',
  spanId: 'b7ad6b7169203331',
  parentSpanId: 'b7ad6b7169203332',
  name: 'chat model',
  kind: 'client' as const,
  startTimeUnixNano: '1760000000123456789',
  endTimeUnixNano: '1760000001623999999',
  status: { code: 'error' as const, message: 'provider error' },
  attributes: {
    'gen_ai.operation.name': 'chat',
    'gen_ai.provider.name': 'openai',
    'gen_ai.request.model': 'model',
    'gen_ai.response.model': 'model-v2',
    'gen_ai.usage.input_tokens': 100,
    'gen_ai.usage.output_tokens': 200,
    'rudderstack.interaction_id': 'interaction',
    'gen_ai.conversation.id': 'conversation',
  },
};
const options = {
  identity: { userId: 'u', anonymousId: 'a' },
  traceIdentityFallback: false,
  captureContent: true,
  contentMasked: true,
};

it('measures the admitted core including identity, context and completion reserve', () => {
  const span = fixtureToSpan(base);
  const core = normalizedSpanDeliveryCore(span, { ...options, messageContext: { blob: '' } })!;
  const remaining = 32_000 - jsonByteLength(core) - SPAN_COMPLETION_RESERVE_BYTES;
  const atLimit = { ...options, messageContext: { blob: 'a'.repeat(remaining) } };
  expect(normalizedSpanDeliveryCore(span, atLimit)).toBeDefined();
  const tooLarge = { ...options, messageContext: { blob: 'a'.repeat(remaining + 1) } };
  expect(normalizedSpanDeliveryCore(span, tooLarge)).toBeUndefined();
  expect(normalizedSpanToTrackMessage(span, tooLarge)).toBeUndefined();
});

it('retains the truncation floor in nested attribute values rather than removing attributes', () => {
  const minimum = 'a'.repeat(MIN_TRUNCATED_VALUE_BYTES) + TRUNCATION_SUFFIX;
  const attributes = { ...base.attributes, custom: { nested: ['a'.repeat(4_000)] } };
  const span = fixtureToSpan({ ...base, attributes });
  const floor = fixtureToSpan({
    ...base,
    attributes: { ...base.attributes, custom: { nested: [minimum] } },
  });
  const minMessage = normalizedSpanToTrackMessage(floor, options)!;
  const budget = jsonByteLength(minMessage);
  // Non-suppressing delivery still retains the value floor and every optional key.
  const delivered = normalizedSpanToTrackMessage(span, { ...options, maxEventBytes: budget })!;
  expect(delivered.properties.truncated).toBe(true);
  expect(JSON.stringify(delivered.properties.otlp)).toContain(minimum);
  expect(span.attributes).toEqual(attributes);
});

it('cannot shorten the GenAI summary even when its source OTLP attribute can be truncated', () => {
  const span = fixtureToSpan({
    ...base,
    attributes: { ...base.attributes, 'gen_ai.request.model': 'm'.repeat(33_000) },
  });
  expect(normalizedSpanDeliveryCore(span, options)).toBeUndefined();
  expect(normalizedSpanToTrackMessage(span, options)).toBeUndefined();
});

it('sheds content before other optional attributes, largest first, retaining the admitted core', () => {
  const initial = fixtureToSpan(base);
  const deliveryCore = normalizedSpanDeliveryCore(initial, options)!;
  const enriched = fixtureToSpan({
    ...base,
    attributes: {
      ...base.attributes,
      'gen_ai.input.messages': Array(100).fill('input'),
      'gen_ai.output.messages': Array(100).fill('output'),
      'gen_ai.tool.call.arguments': Array(100).fill('argument'),
      largest: Array(100).fill(123),
      smaller: Array(10).fill(123),
      tiny: 1,
    },
  });
  const withoutLarge = fixtureToSpan({
    ...base,
    attributes: { ...base.attributes, smaller: Array(10).fill(123), tiny: 1 },
  });
  const maxEventBytes = jsonByteLength(normalizedSpanToTrackMessage(withoutLarge, options)!);
  const message = normalizedSpanToTrackMessage(enriched, {
    ...options,
    deliveryCore,
    maxEventBytes,
  })!;
  expect(jsonByteLength(message)).toBeLessThanOrEqual(maxEventBytes);
  expect(message.properties.truncated).toBe(true);
  expect(message.properties.gen_ai).toMatchObject({
    operation_name: 'chat',
    provider_name: 'openai',
    request_model: 'model',
  });
  const encoded = JSON.stringify(message.properties.otlp);
  expect(encoded).not.toContain('gen_ai.input.messages');
  expect(encoded).not.toContain('gen_ai.output.messages');
  expect(encoded).not.toContain('gen_ai.tool.call.arguments');
  expect(encoded).not.toContain('largest');
  expect(encoded).toContain('smaller');
  expect(encoded).toContain('tiny');
  expect(enriched.attributes.largest).toHaveLength(100);
});

it('falls back to admitted request values when integration enrichment grows the mandatory fields', () => {
  const initial = fixtureToSpan(base);
  const deliveryCore = normalizedSpanDeliveryCore(initial, options)!;
  const enriched = fixtureToSpan({
    ...base,
    name: 'enriched'.repeat(10_000),
    attributes: { ...base.attributes, 'gen_ai.request.model': 'm'.repeat(40_000) },
  });
  const message = normalizedSpanToTrackMessage(enriched, { ...options, deliveryCore })!;
  expect(jsonByteLength(message)).toBeLessThanOrEqual(32_000);
  expect(message.properties).toMatchObject({ truncated: true, span_name: base.name });
  expect(message.properties.gen_ai).toMatchObject({ request_model: 'model' });
});

it('still drops an oversized non-suppressing span after ordinary truncation', () => {
  const enriched = fixtureToSpan({
    ...base,
    attributes: { ...base.attributes, 'gen_ai.response.model': 'm'.repeat(40_000) },
  });
  expect(normalizedSpanToTrackMessage(enriched, options)).toBeUndefined();
});

it('keeps the message ID consistent with final framework span IDs during core fallback', () => {
  const deliveryCore = normalizedSpanDeliveryCore(fixtureToSpan(base), options)!;
  const traceId = '1234567890abcdef1234567890abcdef';
  const spanId = '1234567890abcdef';
  const enriched = fixtureToSpan({
    ...base,
    traceId,
    spanId,
    attributes: { ...base.attributes, 'gen_ai.request.model': 'm'.repeat(40_000) },
  });
  const message = normalizedSpanToTrackMessage(enriched, { ...options, deliveryCore })!;
  expect(jsonByteLength(message)).toBeLessThanOrEqual(32_000);
  expect(message.properties).toMatchObject({ truncated: true, trace_id: traceId, span_id: spanId });
  expect(message.messageId).toBe(`${traceId}-${spanId}`);
});

it('sheds equal-size optional attributes in UTF-8 key order regardless of insertion order', () => {
  const deliveryCore = normalizedSpanDeliveryCore(fixtureToSpan(base), options)!;
  const remaining = normalizedSpanToTrackMessage(
    fixtureToSpan({
      ...base,
      attributes: { ...base.attributes, 'optional.b': Array(100).fill(7) },
    }),
    options,
  )!;
  remaining.properties.truncated = true;
  delete remaining.properties.status_message;
  delete (remaining.properties.otlp as OtlpTraceRequest).resourceSpans[0].scopeSpans[0].spans[0]
    .status.message;
  const maxEventBytes = jsonByteLength(remaining);
  for (const keys of [
    ['optional.b', 'optional.a'],
    ['optional.a', 'optional.b'],
  ]) {
    const message = normalizedSpanToTrackMessage(
      fixtureToSpan({
        ...base,
        attributes: {
          ...base.attributes,
          ...Object.fromEntries(keys.map((key) => [key, Array(100).fill(7)])),
        },
      }),
      { ...options, deliveryCore, maxEventBytes },
    )!;
    expect(message).toEqual(remaining);
  }
});
