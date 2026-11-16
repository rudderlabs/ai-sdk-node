import { expect, it } from 'vitest';
import {
  normalizedSpanDestinationFits,
  normalizedSpanToTrackMessage,
} from '../../src/tracing/normalized.ts';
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

it('includes the full SDK envelope and accepts context exactly at the byte limit', () => {
  const span = fixtureToSpan(base);
  const empty = normalizedSpanToTrackMessage(span, { ...options, messageContext: { blob: '' } })!;
  const remaining = 32_000 - jsonByteLength(empty);
  const atLimit = { ...options, messageContext: { blob: 'a'.repeat(remaining) } };
  const message = normalizedSpanToTrackMessage(span, atLimit)!;
  expect(jsonByteLength(message)).toBe(32_000);
  expect(normalizedSpanDestinationFits(span, atLimit)).toBe(true);
  const tooLarge = { ...options, messageContext: { blob: 'a'.repeat(remaining + 1) } };
  expect(normalizedSpanDestinationFits(span, tooLarge)).toBe(false);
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
  expect(normalizedSpanDestinationFits(span, { ...options, maxEventBytes: budget })).toBe(true);
  expect(normalizedSpanDestinationFits(span, { ...options, maxEventBytes: budget - 1 })).toBe(
    false,
  );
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
  expect(normalizedSpanDestinationFits(span, options)).toBe(false);
  expect(normalizedSpanToTrackMessage(span, options)).toBeUndefined();
});
