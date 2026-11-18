import { readFileSync } from 'node:fs';
import { expect, it } from 'vitest';
import { startInteraction, type PausedInteraction } from '../src/index.ts';
import { setup } from './helpers.ts';

const fixture = JSON.parse(
  readFileSync(new URL('../spec/fixtures/pause-pending-usage-v0.1.json', import.meta.url), 'utf8'),
).cross_sdk as {
  validation: Array<{
    name: string;
    snapshot: PausedInteraction;
    expected: { kept_id: boolean; response: Record<string, unknown> };
  }>;
  roundtrip: {
    snapshots: Array<{ written_by: string; snapshot: PausedInteraction }>;
    expected: { response: Record<string, unknown>; absent_response_fields: string[] };
  };
};

it.each(fixture.validation)('validates all pending fields: $name', ({ snapshot, expected }) => {
  const a = setup();
  const i = startInteraction({ resume: JSON.parse(JSON.stringify(snapshot)) as PausedInteraction });
  expect(i.id === snapshot.interaction_id).toBe(expected.kept_id);
  i.end();
  expect(a.named('ai_response_received').at(-1)?.properties).toMatchObject(expected.response);
});

it.each(fixture.roundtrip.snapshots)(
  'restores calls and tools from $written_by once',
  ({ snapshot }) => {
    const a = setup({ emitLlmCalls: true, toolBreakdown: true });
    const i = startInteraction({
      resume: JSON.parse(JSON.stringify(snapshot)) as PausedInteraction,
    });
    expect(i.id).toBe(snapshot.interaction_id);
    i.end();
    i.end();
    const responses = a.named('ai_response_received');
    expect(responses).toHaveLength(1);
    expect(responses[0]?.properties).toMatchObject(fixture.roundtrip.expected.response);
    for (const key of fixture.roundtrip.expected.absent_response_fields)
      expect(responses[0]?.properties).not.toHaveProperty(key);
  },
);
