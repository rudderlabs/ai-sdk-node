import { spanSchemaErrors } from '@internal/testkit';
import { describe, expect, it } from 'vitest';
import { spanToTrackMessage } from '../../src/tracing/mapper.ts';
import { fixtureToSpan } from './helpers.ts';

const message = spanToTrackMessage(
  fixtureToSpan({
    traceId: '5'.repeat(32),
    spanId: '6'.repeat(16),
    name: 'chat',
    kind: 'client',
    startTimeUnixNano: '1000',
    endTimeUnixNano: '2000',
    attributes: { 'gen_ai.operation.name': 'chat' },
  }),
)!;

describe('ai-otel-span schema identity rules', () => {
  it('accepts a null userId when anonymousId is set (rudder-sdk-python sends the key)', () => {
    expect(spanSchemaErrors({ ...message, userId: null })).toEqual([]);
  });

  it('rejects events without any non-null identity', () => {
    expect(spanSchemaErrors({ ...message, userId: null, anonymousId: null })).not.toEqual([]);
    const { anonymousId: _a, ...noIdentity } = message;
    expect(spanSchemaErrors(noIdentity)).not.toEqual([]);
  });
});
