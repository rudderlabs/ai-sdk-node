// Folded tool groups in pause snapshots, across readers written before and after outcome totals.
import { expect, it, vi } from 'vitest';
import { startInteraction, type Interaction, type PausedInteraction } from '../src/index.ts';
import { setup, type FakeAnalytics } from './helpers.ts';

const lastResponse = (a: FakeAnalytics) => a.named('ai_response_received').at(-1)!.properties;

// What a run restored from a folded group without totals reports: only the stored call's outcome.
const withoutFoldedOutcomes = [
  {
    tool_name: 'lookup',
    call_count: 3,
    error_count: 1,
    error_types: { api_error: 1 },
    duration_ms: 100,
    measured_count: 1,
    max_duration_ms: 100,
  },
];

// Written by the released writer (main before folded totals), with max 1: `b` stored with its
// outcome; `c` (denied, 200 ms) and `d` (success, 300 ms) folded, their outcomes not written.
const released = {
  interaction_id: 'a062c895-2524-4e12-b7c2-c03cec0d7014',
  conversation_id: '77d45de6-2481-4729-a0bc-83844c32aca4',
  trigger: 'user',
  pause_count: 1,
  total_paused_ms: 0,
  paused_at: 1796035934480,
  report_count: 0,
  successful_call_sequence: 0,
  pending_compactions: 0,
  pending_tools: [
    {
      tool_name: 'lookup',
      raw_name: 'lookup',
      tool_call_id: 'b',
      call_count: 1,
      error: true,
      error_type: 'api_error',
      duration_ms: 100,
      settled: true,
      fired: false,
    },
    { tool_name: 'lookup', call_count: 2, settled: true, fired: true, overflow: true },
  ],
  user_id: 'u',
};

/** The same run written by this SDK: the folded group carries its outcome totals. */
function written(): PausedInteraction {
  const a = setup({ limits: { maxCallsPerInteraction: 1 }, toolBreakdown: true });
  const i = startInteraction({ userId: 'u' });
  i.recordCall({ provider: 'openai', model: 'gpt-4o', inputTokens: 10 });
  const track = a.track.bind(a);
  // Recorded while the paused response is delivered, so the snapshot carries them.
  a.track = (message) => {
    track(message);
    if (message.properties?.response_status !== 'paused') return;
    i.recordToolCall(1, [{ id: 'b', name: 'lookup', error: true, durationMs: 100 }]);
    i.recordToolCall(1, [
      { id: 'c', name: 'lookup', error: true, errorType: 'denied', durationMs: 200 },
    ]);
    i.recordToolCall(1, [{ id: 'd', name: 'lookup', error: false, durationMs: 300 }]);
  };
  return JSON.parse(JSON.stringify(i.pause())) as PausedInteraction;
}

it('restores a released folded group without outcomes, and ignores later results for its IDs', () => {
  const a = setup({ limits: { maxCallsPerInteraction: 1 }, toolBreakdown: true });
  const i = startInteraction({ resume: structuredClone(released) as PausedInteraction });
  // Routing is not written: a result for a folded ID after restoration is not counted.
  i.recordToolResult('c', { error: true, durationMs: 999 });
  i.end();
  expect(i.id).toBe(released.interaction_id);
  expect(lastResponse(a).tool_call_count).toBe(3);
  expect(lastResponse(a).tool_breakdown).toEqual(withoutFoldedOutcomes);
});

it('restores a folded group with its outcome totals', () => {
  const snapshot = written();
  const a = setup({ limits: { maxCallsPerInteraction: 1 }, toolBreakdown: true });
  startInteraction({ resume: snapshot }).end();
  expect(lastResponse(a).tool_breakdown).toEqual([
    {
      tool_name: 'lookup',
      call_count: 3,
      error_count: 2,
      error_types: { api_error: 1, denied: 1 },
      duration_ms: 600,
      measured_count: 3,
      max_duration_ms: 300,
    },
  ]);
});

interface Released {
  id: string;
  recordToolCall: Interaction['recordToolCall'];
  end(): void;
}

/** Restores `snapshot` with the real @rudderstack/ai 0.14.0 bundle (fixtures/legacy-sdk/README.md). */
async function releasedReader(
  snapshot: PausedInteraction,
  after: (i: Released) => void = () => {},
): Promise<{ id: string; response: Record<string, unknown> }> {
  const shared = globalThis as typeof globalThis & Record<symbol, unknown>;
  const key = Symbol.for('@rudderstack/ai.state');
  const previous = shared[key];
  const exitListeners = new Set(process.listeners('beforeExit'));
  Reflect.deleteProperty(shared, key);
  vi.resetModules();
  try {
    const old = await import('./fixtures/legacy-sdk/index.mjs');
    const events: Array<{ event: string; properties: Record<string, unknown> }> = [];
    old.configure({
      analytics: { track: (e: (typeof events)[number]) => events.push(e) },
      toolBreakdown: true,
      limits: { maxCallsPerInteraction: 1 },
      classifier: null,
      flushOnExit: false,
    });
    // The bundle's typings declare only Interaction and configure.
    const { startInteraction: startOld } = old as unknown as {
      startInteraction: (o: { resume: PausedInteraction }) => Released;
    };
    const i = startOld({ resume: snapshot });
    after(i);
    i.end();
    const response = events.filter((e) => e.event === 'ai_response_received').at(-1)!;
    return { id: i.id, response: response.properties };
  } finally {
    for (const listener of process.listeners('beforeExit'))
      if (!exitListeners.has(listener)) process.removeListener('beforeExit', listener);
    shared[key] = previous;
    vi.resetModules();
  }
}

it('a released reader restores a folded group with totals as before, without its outcomes', async () => {
  const snapshot = written();
  const { id, response } = await releasedReader(snapshot);
  expect(id).toBe(snapshot.interaction_id);
  expect(response.tool_call_count).toBe(3);
  expect(response.tool_breakdown).toEqual(withoutFoldedOutcomes);
});

it('writes the outcome of a settled call kept past the cap as group totals, which released readers ignore', async () => {
  const a = setup({ limits: { maxCallsPerInteraction: 1 }, toolBreakdown: true });
  const i = startInteraction({ userId: 'u' });
  i.recordCall({ provider: 'openai', model: 'gpt-4o', inputTokens: 10 });
  const track = a.track.bind(a);
  a.track = (message) => {
    track(message);
    if (message.properties?.response_status !== 'paused') return;
    i.recordToolCall(1, [{ id: 'x', name: 'lookup' }]);
    // Kept past the cap, as a pause may wait on it; its failure arrives in the same delivery.
    i.recordToolCall(1, [{ id: 'y', name: 'lookup' }]);
    i.recordToolResult('y', { error: true, durationMs: 100 });
  };
  const snapshot = JSON.parse(JSON.stringify(i.pause())) as PausedInteraction;
  a.track = track;
  const kept = snapshot.pending_tools?.find((t) => t.tool_call_id === 'y');
  expect(kept).toMatchObject({
    overflow: true,
    settled: true,
    error_count: 1,
    error_types: { api_error: 1 },
    measured_count: 1,
    total_duration_ms: 100,
    max_duration_ms: 100,
  });
  expect(kept).not.toHaveProperty('error');
  expect(kept).not.toHaveProperty('duration_ms');
  const later = (r: Pick<Released, 'recordToolCall'>) => {
    r.recordToolCall(1, [{ id: 'z', name: 'lookup', error: false }]);
    r.recordToolCall(1, [{ id: 'w', name: 'lookup', error: false }]);
  };
  // The released reader drops the outcome, as it did before; it never multiplies it by later calls.
  const released = await releasedReader(structuredClone(snapshot), later);
  expect(released.response.tool_breakdown).toEqual([{ tool_name: 'lookup', call_count: 4 }]);
  const b = setup({ limits: { maxCallsPerInteraction: 1 }, toolBreakdown: true });
  const restored = startInteraction({ resume: snapshot });
  later(restored);
  restored.end();
  expect(lastResponse(b).tool_breakdown).toEqual([
    {
      tool_name: 'lookup',
      call_count: 4,
      error_count: 1,
      error_types: { api_error: 1 },
      duration_ms: 100,
      measured_count: 1,
      max_duration_ms: 100,
    },
  ]);
});

it('ignores an error_types key on a pending call record, as released readers do', () => {
  const a = setup();
  const i = startInteraction({ userId: 'u' });
  const track = a.track.bind(a);
  a.track = (message) => {
    track(message);
    if (message.properties?.response_status === 'paused')
      i.recordCall({ provider: 'openai', model: 'gpt-4o', inputTokens: 10 });
  };
  const snapshot = JSON.parse(JSON.stringify(i.pause())) as PausedInteraction;
  a.track = track;
  expect(snapshot.pending_calls).toHaveLength(1);
  snapshot.pending_calls![0]!.error_types = null;
  const restored = startInteraction({ resume: snapshot });
  restored.end();
  expect(restored.id).toBe(snapshot.interaction_id);
  expect(lastResponse(a).llm_call_count).toBe(1);
});
