// SDK-7226: a tool call counted in a paused segment and reported again later counts once.
import { afterEach, describe, expect, it } from 'vitest';
import { configure, startInteraction, type PausedInteraction } from '../src/index.ts';
import { captureWarnings, setup } from './helpers.ts';

const call = { provider: 'openai', model: 'gpt-4o-mini', inputTokens: 10, outputTokens: 2 };
const tick = () => new Promise<void>((resolve) => setImmediate(resolve));
const rules = { eventRules: { tools: { lookup: 'lookup_done' } } };
type Analytics = ReturnType<typeof setup>;
const toolCalls = (a: Analytics) =>
  a.named('ai_response_received').reduce((n, e) => n + (e.properties.tool_call_count as number), 0);

/** A tool recorded without a result, then a later model call of its agent: a pause counts it as unknown. */
function unresolved(ids: string[] = ['t1']) {
  const i = startInteraction({ userId: 'u', emitPrompt: false });
  i.recordCall({ ...call, responseId: 'r1', agentName: 'A' });
  i.recordToolCall(
    ids.length,
    ids.map((id) => ({ name: 'lookup', id, agentName: 'A' })),
  );
  i.recordCall({ ...call, responseId: 'r2', agentName: 'A' });
  return i;
}
const rerecord = (id: string) => [
  { name: 'lookup', id, agentName: 'A', result: 'ok', error: false },
];
const json = (s: PausedInteraction | undefined) =>
  JSON.parse(JSON.stringify(s)) as PausedInteraction;

describe('late report of a tool call the paused segment counted', () => {
  it('ignores a re-record after the resume (a)', () => {
    const analytics = setup(rules);
    const i = unresolved();
    i.pause();
    i.resume();
    i.recordToolCall(1, rerecord('t1'));
    i.end();
    expect(analytics.named('lookup_done')).toHaveLength(1);
    expect(toolCalls(analytics)).toBe(1);
  });

  it('ignores a re-record while still paused for counting but resumes the run (a2)', () => {
    const analytics = setup(rules);
    const i = unresolved();
    i.pause();
    i.recordToolCall(1, rerecord('t1'));
    expect(i.paused).toBe(false);
    i.end();
    expect(analytics.named('lookup_done')).toHaveLength(1);
    expect(toolCalls(analytics)).toBe(1);
  });

  it('keeps ignoring a result-only report (b)', () => {
    const analytics = setup(rules);
    const i = unresolved();
    i.pause();
    i.resume();
    i.recordToolResult('t1', { result: 'ok', error: false });
    i.end();
    expect(analytics.named('lookup_done')).toHaveLength(1);
  });

  it('merges a re-record without a pause (c)', () => {
    const analytics = setup(rules);
    const i = unresolved();
    i.recordToolCall(1, rerecord('t1'));
    i.end();
    expect(analytics.named('lookup_done')).toHaveLength(1);
    expect(toolCalls(analytics)).toBe(1);
  });

  it('skips only the counted entries of a multi-tool report', () => {
    const analytics = setup(rules);
    const i = unresolved();
    i.pause();
    i.resume();
    i.recordToolCall(2, [...rerecord('t1'), { name: 'lookup', id: 't2', result: 'ok' }]);
    i.end();
    expect(toolCalls(analytics)).toBe(2);
    expect(analytics.named('lookup_done')).toHaveLength(2);
  });
});

describe('counted_tool_ids in snapshots', () => {
  it('is written, restored from JSON and ignores the re-record', () => {
    const analytics = setup(rules);
    const snapshot = json(unresolved(['t1', 't2']).pause());
    expect(snapshot.counted_tool_ids).toEqual(['t1', 't2']);
    const restored = startInteraction({ resume: snapshot });
    restored.recordToolCall(1, rerecord('t1'));
    restored.recordToolCall(1, rerecord('t2'));
    restored.end();
    expect(analytics.named('lookup_done')).toHaveLength(2);
    expect(toolCalls(analytics)).toBe(2);
  });

  it('writes the same set when paused again while paused, and omits it when empty', () => {
    setup(rules);
    const i = unresolved();
    const first = i.pause();
    expect(i.pause()?.counted_tool_ids).toEqual(first?.counted_tool_ids);
    const plain = startInteraction({ userId: 'u', emitPrompt: false });
    expect('counted_tool_ids' in plain.pause()!).toBe(false);
  });

  it('restores a snapshot without the field as before: the re-record counts again', () => {
    const analytics = setup(rules);
    const snapshot = json(unresolved().pause());
    delete snapshot.counted_tool_ids;
    const restored = startInteraction({ resume: snapshot });
    restored.recordToolCall(1, rerecord('t1'));
    restored.end();
    expect(analytics.named('lookup_done')).toHaveLength(2);
  });

  it('starts a fresh interaction, with a warning, when it is not an array of nonempty strings', async () => {
    setup(rules);
    const warnings = await captureWarnings(() => {
      for (const bad of [null, 't1', { t1: true }, ['t1', ''], ['t1', 2]]) {
        const snapshot = json(unresolved().pause());
        (snapshot as unknown as Record<string, unknown>).counted_tool_ids = bad;
        const restored = startInteraction({ resume: snapshot });
        expect(restored.id, JSON.stringify(bad)).not.toBe(snapshot.interaction_id);
      }
    });
    // warnOnce: one warning per process, however many snapshots were refused.
    expect(warnings.join('\n')).toContain('resume');
  });
});

describe('cap', () => {
  // Limits persist across `setup()`; restore the default for later tests.
  afterEach(() => configure({ limits: { maxCallsPerInteraction: 1000 } }));

  it('remembers only the newest IDs in process and after a restore', () => {
    const analytics = setup({ ...rules, limits: { maxCallsPerInteraction: 2 } });
    const i = unresolved(['t1', 't2', 't3']);
    const snapshot = json(i.pause());
    expect(snapshot.counted_tool_ids).toEqual(['t2', 't3']);
    i.resume();
    i.recordToolCall(1, rerecord('t2'));
    i.recordToolCall(1, rerecord('t1'));
    i.end();
    // t2 is ignored; the evicted t1 counts again.
    expect(toolCalls(analytics)).toBe(3 + 1);

    const restored = startInteraction({ resume: snapshot });
    restored.recordToolCall(1, rerecord('t3'));
    restored.recordToolCall(1, rerecord('t1'));
    restored.end();
    expect(analytics.named('ai_response_received').at(-1)!.properties.tool_call_count).toBe(1);
  });

  it('does not remember a tool call folded past the cap: it counts again after a resume', () => {
    const analytics = setup({ ...rules, limits: { maxCallsPerInteraction: 1 } });
    const i = startInteraction({ userId: 'u', emitPrompt: false });
    i.recordToolCall(2, [
      { name: 'lookup', id: 't1', result: 'ok', error: false },
      { name: 'lookup', id: 't2', result: 'ok', error: false },
    ]);
    const snapshot = json(i.pause());
    expect(snapshot.counted_tool_ids).toEqual(['t1']);
    i.resume();
    i.recordToolCall(1, [{ name: 'lookup', id: 't2', result: 'ok', error: false }]);
    i.end();
    expect(toolCalls(analytics)).toBe(2 + 1);
  });

  it('trims a longer restored list to the reader config, newest kept', () => {
    setup({ ...rules, limits: { maxCallsPerInteraction: 2 } });
    const snapshot = json(unresolved(['t1']).pause());
    snapshot.counted_tool_ids = ['a', 'b', 'c', 'b'];
    const restored = startInteraction({ resume: snapshot });
    expect(restored.pause()?.counted_tool_ids).toEqual(['b', 'c']);
  });
});

it('sends one declared event per tool_call_id for 40 workers racing pause/resume', async () => {
  const N = 40;
  const analytics = setup(rules);
  const i = startInteraction({ userId: 'u', emitPrompt: false });
  let running = N;
  const worker = async (k: number) => {
    await tick();
    i.recordToolCall(1, [{ name: 'lookup', id: `t${k}`, agentName: 'A' }]);
    for (let n = 0; n < k % 4; n++) await tick();
    await tick();
    i.recordToolCall(1, [
      { name: 'lookup', id: `t${k}`, agentName: 'A', result: 'ok', error: false },
    ]);
    running--;
  };
  const driver = async () => {
    for (let n = 0; running > 0 || n < 3; n++) {
      i.recordCall({ ...call, responseId: `d${n}`, agentName: 'A' });
      await tick();
      i.pause();
      await tick();
      i.resume();
    }
  };
  await Promise.all([driver(), ...Array.from({ length: N }, (_, k) => worker(k))]);
  i.end();
  const ids = analytics.named('lookup_done').map((e) => e.properties.tool_call_id);
  expect(ids).toHaveLength(N);
  expect(new Set(ids).size).toBe(N);
  expect(toolCalls(analytics)).toBe(N);
});
