import { pauseAndContinue } from './interaction-helpers.ts';
// a tool call the pause waits on is counted once, in the segment that runs it.
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  startInteraction,
  type Interaction,
  type LlmCall,
  type PausedInteraction,
} from '../src/index.ts';
import { setup, type FakeAnalytics } from './helpers.ts';

const call = (agentName?: string, inputTokens = 10): LlmCall => ({
  provider: 'openai',
  model: 'gpt-4o',
  inputTokens,
  ...(agentName ? { agentName } : {}),
});
const portable = (s: PausedInteraction | undefined) =>
  JSON.parse(JSON.stringify(s)) as PausedInteraction;
const segments = (a: FakeAnalytics) => a.named('ai_response_received').map((e) => e.properties);
const toolCounts = (a: FakeAnalytics) => segments(a).map((p) => p.tool_call_count);
const toolEvents = (a: FakeAnalytics, event: string) =>
  a.named(event).map((e) => [e.properties.tool_call_id, e.properties.tool_status]);

describe.each(['in-process', 'json'] as const)('a tool the pause waits on (%s)', (mode) => {
  // Pauses, then continues in process or in an interaction restored from the JSON snapshot.
  const continued = pauseAndContinue(mode, portable);

  it('is counted once, after resume, with its declared event fired once', () => {
    const a = setup({ eventRules: { tools: { approve_me: 'Approved' } }, toolBreakdown: true });
    const first = startInteraction({ userId: 'u' });
    first.recordCall(call());
    first.recordToolCall(1, [{ id: 'call_1', name: 'approve_me' }]);
    const i = continued(first);
    i.recordToolCall(1, [{ id: 'call_1', name: 'approve_me', result: 'ok', error: false }]);
    i.recordCall(call(undefined, 20));
    i.end();
    expect(toolCounts(a)).toEqual([0, 1]);
    expect(segments(a)[0]).not.toHaveProperty('tool_breakdown');
    expect(segments(a)[1]!.tool_breakdown).toEqual([
      { tool_name: 'approve_me', call_count: 1, error_count: 0 },
    ]);
    expect(toolEvents(a, 'Approved')).toEqual([['call_1', 'success']]);
  });

  it('counts a denied execution once, with its error, after resume', () => {
    const a = setup({ eventRules: { tools: { approve_me: 'Approved' } }, toolBreakdown: true });
    const first = startInteraction({ userId: 'u' });
    first.recordCall(call());
    first.recordToolCall(1, [{ id: 'call_1', name: 'approve_me' }]);
    const i = continued(first);
    i.recordToolCall(1, [{ id: 'call_1', name: 'approve_me', error: true, errorType: 'denied' }]);
    i.end();
    expect(toolCounts(a)).toEqual([0, 1]);
    expect(segments(a)[1]!.tool_breakdown).toEqual([
      { tool_name: 'approve_me', call_count: 1, error_count: 1, error_types: { denied: 1 } },
    ]);
    expect(toolEvents(a, 'Approved')).toEqual([['call_1', 'denied']]);
  });

  it('merges a recordToolResult after resume into the carried tool', () => {
    const a = setup({ eventRules: { tools: { approve_me: 'Approved' } } });
    const first = startInteraction({ userId: 'u' });
    first.recordCall(call());
    first.recordToolCall(1, [{ id: 'call_1', name: 'approve_me' }]);
    const i = continued(first);
    i.recordToolResult('call_1', { result: 'ok', error: false, durationMs: 5 });
    i.end();
    expect(toolCounts(a)).toEqual([0, 1]);
    expect(toolEvents(a, 'Approved')).toEqual([['call_1', 'success']]);
  });

  it('counts a tool still unresolved at the resumed End there, as unknown', () => {
    const a = setup({ eventRules: { tools: { approve_me: 'Approved' } } });
    const first = startInteraction({ userId: 'u' });
    first.recordCall(call());
    first.recordToolCall(1, [{ id: 'call_1', name: 'approve_me' }]);
    const i = continued(first);
    i.end();
    expect(toolCounts(a)).toEqual([0, 1]);
    expect(toolEvents(a, 'Approved')).toEqual([['call_1', 'unknown']]);
  });

  it("counts a tool from an agent's earlier call at pause and carries one from its latest call", () => {
    const a = setup({ eventRules: { tools: { lookup: 'Looked Up' } } });
    const first = startInteraction({ userId: 'u' });
    first.recordCall(call('researcher'));
    first.recordToolCall(1, [{ id: 'early', name: 'lookup' }]);
    first.recordCall(call('researcher'));
    first.recordToolCall(1, [{ id: 'late', name: 'lookup' }]);
    const i = continued(first);
    expect(toolEvents(a, 'Looked Up')).toEqual([['early', 'unknown']]);
    i.recordToolCall(1, [{ id: 'late', name: 'lookup', result: 'ok', error: false }]);
    i.end();
    expect(toolCounts(a)).toEqual([1, 1]);
    expect(toolEvents(a, 'Looked Up')).toEqual([
      ['early', 'unknown'],
      ['late', 'success'],
    ]);
  });

  it("inherits the previous call's agent and is re-evaluated at a second pause", () => {
    const a = setup({ eventRules: { tools: { search: 'Searched' } } });
    const first = startInteraction({ userId: 'u' });
    first.recordCall(call('researcher'));
    // No agent of its own: the researcher's, so the planner's later call leaves it pending.
    first.recordToolCall(1, [{ id: 'r1', name: 'search' }]);
    first.recordCall(call('planner'));
    const second = continued(first);
    expect(toolCounts(a)).toEqual([0]);
    second.recordCall(call('planner'));
    const third = continued(second);
    // Still no later researcher call: carried again.
    expect(toolCounts(a)).toEqual([0, 0]);
    third.recordCall(call('researcher'));
    third.pause();
    // The researcher moved on without running it: counted at this pause, as unknown.
    expect(toolCounts(a)).toEqual([0, 0, 1]);
    expect(toolEvents(a, 'Searched')).toEqual([['r1', 'unknown']]);
  });

  it('runs its declared rules when it settles after resume, not at pause', () => {
    const when = vi.fn(() => true);
    const properties = vi.fn((args: unknown, result: unknown) => ({
      query: (args as { q?: string } | undefined)?.q ?? 'none',
      kind: typeof result,
    }));
    const a = setup({ eventRules: { tools: { search: { event: 'Searched', when, properties } } } });
    const first = startInteraction({ userId: 'u' });
    first.recordCall(call());
    first.recordToolCall(1, [{ id: 'call_1', name: 'search', args: { q: 'raw-query' } }]);
    const snapshot = first.pause();
    expect(when).not.toHaveBeenCalled();
    expect(properties).not.toHaveBeenCalled();
    expect(snapshot?.pending_tools).toEqual([
      expect.not.objectContaining({ rule_outcome: expect.anything() }),
    ]);
    expect(JSON.stringify(snapshot)).not.toContain('raw-query');
    let i = first;
    if (mode === 'in-process') first.resume();
    else i = startInteraction({ resume: portable(snapshot) });
    i.recordToolCall(1, [{ id: 'call_1', name: 'search', result: 'ok', error: false }]);
    i.end();
    expect(when).toHaveBeenCalledTimes(1);
    // Snapshots carry no arguments: after a JSON restore only the execution record's are seen.
    expect(a.one('Searched').properties).toMatchObject({
      query: mode === 'in-process' ? 'raw-query' : 'none',
      kind: 'string',
      tool_status: 'success',
    });
  });

  it('counts tools without an ID or with an outcome at pause, as before', () => {
    const a = setup({ eventRules: { tools: { lookup: 'Looked Up' } } });
    const first = startInteraction({ userId: 'u' });
    first.recordCall(call());
    first.recordToolCall(1, [
      { name: 'lookup' },
      { id: 'done', name: 'lookup', result: 'ok', error: false },
    ]);
    const i = continued(first);
    i.end();
    expect(toolCounts(a)).toEqual([2, 0]);
    expect(toolEvents(a, 'Looked Up')).toEqual([
      ['done', 'success'],
      [undefined, 'unknown'],
    ]);
  });
});

it.each(['in-process', 'json'] as const)(
  'leaves the rules of an unsettled tool for its result when a paused run is snapshotted again (%s)',
  (mode) => {
    const when = vi.fn((_args: unknown, result: unknown) => result === 'raw-result');
    const a = setup({ eventRules: { tools: { search: { event: 'Searched', when } } } });
    let i = startInteraction({ userId: 'u' });
    i.recordCall(call());
    i.recordToolCall(1, [{ id: 'call_1', name: 'search' }]);
    i.pause();
    // Seen, so no longer waited on, but without an outcome yet.
    i.recordToolResult('call_1', { durationMs: 5 });
    const snapshot = i.pause();
    expect(when).not.toHaveBeenCalled();
    if (mode === 'in-process') i.resume();
    else i = startInteraction({ resume: portable(snapshot) });
    i.recordToolResult('call_1', { result: 'raw-result', error: false });
    i.end();
    expect(toolCounts(a)).toEqual([0, 1]);
    expect(toolEvents(a, 'Searched')).toEqual([['call_1', 'success']]);
  },
);

describe.each(['in-process', 'json'] as const)('a duration-only result (%s)', (mode) => {
  const continued = pauseAndContinue(mode, portable);

  it('recorded while paused ends the wait: the next pause counts the tool', () => {
    const a = setup({ eventRules: { tools: { approve_me: 'Approved' } } });
    const first = startInteraction({ userId: 'u' });
    first.recordCall(call());
    first.recordToolCall(1, [{ id: 'call_1', name: 'approve_me' }]);
    first.pause();
    first.recordToolResult('call_1', { durationMs: 5 });
    const i = continued(first);
    i.pause();
    expect(toolCounts(a)).toEqual([0, 1]);
    expect(toolEvents(a, 'Approved')).toEqual([['call_1', 'unknown']]);
  });

  it('recorded during paused delivery ends the wait: the next pause counts the tool', () => {
    const a = setup({ eventRules: { tools: { approve_me: 'Approved' } } });
    const first = startInteraction({ userId: 'u' });
    first.recordCall(call());
    first.recordToolCall(1, [{ id: 'call_1', name: 'approve_me' }]);
    const track = a.track.bind(a);
    a.track = (message) => {
      track(message);
      if (message.event === 'ai_response_received' && a.named('ai_response_received').length === 1)
        first.recordToolResult('call_1', { durationMs: 5 });
    };
    const i = continued(first);
    i.pause();
    expect(toolCounts(a)).toEqual([0, 1]);
    expect(toolEvents(a, 'Approved')).toEqual([['call_1', 'unknown']]);
  });
});

describe.each(['in-process', 'json'] as const)('declared rules around a pause (%s)', (mode) => {
  // `when` passes only the real result, so an outcome frozen without it suppresses the event.
  const rules = () => {
    const when = vi.fn((_args: unknown, result: unknown) => result === 'raw-result');
    const a = setup({ eventRules: { tools: { search: { event: 'Searched', when } } } });
    return { a, when };
  };
  // Runs `fn` once, inside delivery of the first paused response, as a transport callback can.
  const duringPausedDelivery = (a: FakeAnalytics, fn: () => void) => {
    const track = a.track.bind(a);
    let done = false;
    a.track = (message) => {
      track(message);
      if (message.event !== 'ai_response_received' || done) return;
      done = true;
      fn();
    };
  };
  // Continues from a fresh snapshot: the one taken at the pause predates what was recorded since.
  const continued = (i: Interaction): Interaction => {
    const snapshot = i.pause();
    expect(JSON.stringify(snapshot)).not.toContain('raw-result');
    if (mode === 'in-process') {
      i.resume();
      return i;
    }
    return startInteraction({ resume: portable(snapshot) });
  };

  it('run when a tool recorded unresolved during paused delivery settles after resume', () => {
    const { a, when } = rules();
    const first = startInteraction({ userId: 'u' });
    first.recordCall(call());
    duringPausedDelivery(a, () => first.recordToolCall(1, [{ id: 'late', name: 'search' }]));
    const i = continued(first);
    expect(when).not.toHaveBeenCalled();
    i.recordToolResult('late', { result: 'raw-result', error: false });
    i.end();
    expect(toolCounts(a)).toEqual([0, 1]);
    expect(toolEvents(a, 'Searched')).toEqual([['late', 'success']]);
    expect(when).toHaveBeenCalledTimes(1);
  });

  it('are frozen with the result when an awaited tool settles during paused delivery', () => {
    const { a, when } = rules();
    const first = startInteraction({ userId: 'u' });
    first.recordCall(call());
    first.recordToolCall(1, [{ id: 'call_1', name: 'search' }]);
    duringPausedDelivery(a, () =>
      first.recordToolResult('call_1', { result: 'raw-result', error: false }),
    );
    const i = continued(first);
    i.end();
    expect(toolCounts(a)).toEqual([0, 1]);
    expect(toolEvents(a, 'Searched')).toEqual([['call_1', 'success']]);
    expect(when).toHaveBeenCalledTimes(1);
  });

  it('are frozen with the result of a tool settled while paused, for a later snapshot', () => {
    const { a, when } = rules();
    const first = startInteraction({ userId: 'u' });
    first.recordCall(call());
    first.recordToolCall(1, [{ id: 'call_1', name: 'search' }]);
    first.pause();
    // Held: the run is still paused.
    first.recordToolResult('call_1', { result: 'raw-result', error: false });
    expect(when).not.toHaveBeenCalled();
    const i = continued(first);
    i.end();
    expect(toolCounts(a)).toEqual([0, 1]);
    expect(toolEvents(a, 'Searched')).toEqual([['call_1', 'success']]);
    expect(when).toHaveBeenCalledTimes(1);
  });
});

describe.each(['first segment', 'after a JSON restore'] as const)(
  'a merge that names the agent of a call (%s)',
  (where) => {
    const started = (): Interaction => {
      const first = startInteraction({ userId: 'u' });
      if (where === 'first segment') return first;
      return startInteraction({ resume: portable(first.pause()) });
    };
    const counts = (a: FakeAnalytics) => toolCounts(a).slice(where === 'first segment' ? 0 : 1);
    const timed = (from: number, extra: Partial<LlmCall> = {}): LlmCall => ({
      ...call(),
      startedAt: from,
      endedAt: from + 100,
      ...extra,
    });
    const tool = { id: 's1', name: 'search' };

    it.each(['tool after', 'tool before'] as const)(
      'by response ID moves its stamp and its tools to that agent (%s)',
      (order) => {
        const a = setup({ eventRules: { tools: { search: 'Searched' } } });
        const i = started();
        i.recordCall({ ...call(), responseId: 'resp_1' });
        if (order === 'tool before') i.recordToolCall(1, [tool]);
        // A framework reports the same response again and knows the agent.
        i.recordCall({ ...call('researcher'), responseId: 'resp_1' });
        if (order === 'tool after') i.recordToolCall(1, [tool]);
        i.recordCall(call('researcher'));
        i.pause();
        // The researcher moved on: the pause does not wait on its tool.
        expect(counts(a)).toEqual([1]);
        expect(toolEvents(a, 'Searched')).toEqual([['s1', 'unknown']]);
      },
    );

    it('leaves a tool of an earlier agentless call waiting on that call', () => {
      const a = setup({});
      const i = started();
      i.recordCall(timed(1000));
      i.recordToolCall(1, [tool]);
      i.recordCall(timed(3000));
      // The second call turns out to be the planner's: no agentless call follows the tool.
      i.recordCall(timed(3000, { integration: 'tracing', agentName: 'planner' }));
      i.pause();
      expect(counts(a)).toEqual([0]);
      i.recordToolResult('s1', { error: false });
      i.end();
      expect(counts(a)).toEqual([0, 1]);
    });

    it('recorded while a pause settles its tool events ends the wait before the totals', () => {
      const a = setup({ eventRules: { tools: { search: 'Searched', lookup: 'Looked Up' } } });
      const i = started();
      i.recordToolCall(1, [{ ...tool, agentName: 'researcher' }]);
      i.recordCall(timed(1000));
      i.recordToolCall(1, [{ name: 'lookup' }]);
      const track = a.track.bind(a);
      a.track = (message) => {
        track(message);
        // The span twin names the researcher for the call after its tool, in the last callback.
        if (message.event === 'Looked Up')
          i.recordCall(timed(1000, { integration: 'tracing', agentName: 'researcher' }));
      };
      i.pause();
      expect(counts(a)).toEqual([2]);
      expect(toolEvents(a, 'Searched')).toEqual([['s1', 'unknown']]);
    });
  },
);

it.each(['in-process', 'json'] as const)(
  'fires a tool whose wait a call ends after the pass that skipped it (%s)',
  (mode) => {
    const raced = new Set<string>();
    // Records the agent's next call once, from inside a rule of the pause's tool-event pass.
    const during = (agent: string) => {
      if (!raced.has(agent)) {
        raced.add(agent);
        i.recordCall(call(agent, 20));
      }
      return true;
    };
    const a = setup({
      eventRules: {
        tools: {
          lookup: { event: 'Looked Up', when: () => during('researcher') },
          search: { event: 'Searched', when: () => during('planner') },
          plan: 'Planned',
        },
      },
    });
    let i = startInteraction({ userId: 'u' });
    i.recordCall(call('researcher'));
    i.recordToolCall(3, [
      { id: 's1', name: 'search', agentName: 'researcher' },
      { id: 'p1', name: 'plan', agentName: 'planner' },
      { name: 'lookup' },
    ]);
    const snapshot = i.pause();
    expect(toolCounts(a)).toEqual([3]);
    expect(toolEvents(a, 'Searched')).toEqual([['s1', 'unknown']]);
    expect(toolEvents(a, 'Planned')).toEqual([['p1', 'unknown']]);
    if (mode === 'in-process') i.resume();
    else i = startInteraction({ resume: portable(snapshot) });
    i.end();
    expect(toolCounts(a)).toEqual([3, 0]);
    expect(a.named('Planned')).toHaveLength(1);
  },
);

describe.each(['in-process', 'json'] as const)(
  'a tool recorded past maxCallsPerInteraction (%s)',
  (mode) => {
    afterEach(() => {
      setup({ limits: { maxCallsPerInteraction: 1000 } });
    });
    const capped = () =>
      setup({
        limits: { maxCallsPerInteraction: 1 },
        eventRules: { tools: { approve_me: 'Approved', lookup: 'Looked Up' } },
        toolBreakdown: true,
        onError: () => undefined,
      });
    const continued = pauseAndContinue(mode, portable);
    // One settled tool fills the cap; the next one is recorded past it.
    const started = (): Interaction => {
      const i = startInteraction({ userId: 'u' });
      i.recordCall(call());
      i.recordToolCall(1, [{ id: 'done', name: 'lookup', result: 'ok', error: false }]);
      return i;
    };

    it('is carried when the pause waits on it, and counted once when it runs', () => {
      const a = capped();
      const first = started();
      first.recordToolCall(1, [{ id: 'wait', name: 'approve_me' }]);
      const i = continued(first);
      i.recordToolCall(1, [{ id: 'wait', name: 'approve_me', result: 'ok', error: false }]);
      i.end();
      expect(toolCounts(a)).toEqual([1, 1]);
      // Carried into a segment with room: an ordinary tool there, with its event.
      expect(toolEvents(a, 'Approved')).toEqual([['wait', 'success']]);
    });

    it('is counted at pause, without an event, when its agent made a later call', () => {
      const a = capped();
      const first = started();
      first.recordToolCall(1, [{ id: 'wait', name: 'approve_me' }]);
      first.recordCall(call());
      const i = continued(first);
      i.end();
      expect(toolCounts(a)).toEqual([2, 0]);
      expect(a.named('Approved')).toHaveLength(0);
    });

    it('is counted once when it runs in the segment that recorded it', () => {
      const a = capped();
      const first = started();
      first.recordToolCall(1, [{ id: 'wait', name: 'approve_me' }]);
      first.recordToolCall(1, [{ id: 'wait', name: 'approve_me', result: 'ok', error: false }]);
      const i = continued(first);
      i.end();
      expect(toolCounts(a)).toEqual([2, 0]);
      // Past the cap its outcome counts, with no event.
      expect(segments(a)[0]!.tool_breakdown).toHaveLength(2);
      expect(segments(a)[0]!.tool_breakdown).toContainEqual({
        tool_name: 'approve_me',
        call_count: 1,
        error_count: 0,
      });
      expect(a.named('Approved')).toHaveLength(0);
    });

    it('is counted once when its result arrives in the segment that recorded it', () => {
      const a = capped();
      const first = started();
      first.recordToolCall(1, [{ id: 'wait', name: 'approve_me' }]);
      first.recordToolResult('wait', { durationMs: 5 });
      const i = continued(first);
      i.end();
      expect(toolCounts(a)).toEqual([2, 0]);
      expect(a.named('Approved')).toHaveLength(0);
    });

    it('recorded during paused delivery stays past the cap: no event, carried by the next pause', () => {
      const a = capped();
      const first = startInteraction({ userId: 'u' });
      first.recordCall(call());
      const track = a.track.bind(a);
      let done = false;
      a.track = (message) => {
        track(message);
        if (message.event !== 'ai_response_received' || done) return;
        done = true;
        first.recordToolCall(2, [
          { id: 'kept', name: 'lookup' },
          { id: 'wait', name: 'approve_me' },
        ]);
      };
      const second = continued(first);
      second.recordToolResult('kept', { error: false });
      const third = continued(second);
      expect(toolCounts(a)).toEqual([0, 1]);
      third.recordToolResult('wait', { error: false });
      third.end();
      expect(toolCounts(a)).toEqual([0, 1, 1]);
      expect(toolEvents(a, 'Looked Up')).toEqual([['kept', 'success']]);
      expect(toolEvents(a, 'Approved')).toEqual([['wait', 'success']]);
    });

    it('is never counted when the run ends while paused', () => {
      const a = capped();
      const first = started();
      first.recordToolCall(1, [{ id: 'wait', name: 'approve_me' }]);
      first.pause();
      first.end();
      expect(toolCounts(a)).toEqual([1, 0]);
    });

    it('counts as unknown at the end of the segment that recorded it', () => {
      const a = capped();
      const first = started();
      first.recordToolCall(1, [{ id: 'wait', name: 'approve_me' }]);
      first.end();
      expect(toolCounts(a)).toEqual([2]);
      expect(a.named('Approved')).toHaveLength(0);
    });
  },
);

it('never counts a pending tool of a run that is not resumed', () => {
  const a = setup({ eventRules: { tools: { approve_me: 'Approved' } } });
  const i = startInteraction({ userId: 'u' });
  i.recordCall(call());
  i.recordToolCall(1, [{ id: 'call_1', name: 'approve_me' }]);
  const snapshot = i.pause();
  expect(toolCounts(a)).toEqual([0]);
  expect(a.named('Approved')).toHaveLength(0);
  expect(snapshot?.pending_tools).toEqual([
    expect.objectContaining({ tool_call_id: 'call_1', tool_name: 'approve_me', settled: false }),
  ]);
});

it.each([undefined, 'cancelled', 'error'] as const)(
  'never counts a tool the pause still waits on when the run ends while paused (status %s)',
  (status) => {
    const a = setup({ eventRules: { tools: { approve_me: 'Approved' } }, toolBreakdown: true });
    const i = startInteraction({ userId: 'u' });
    i.recordCall(call());
    i.recordToolCall(1, [{ id: 'call_1', name: 'approve_me' }]);
    i.pause();
    i.end(status ? { status } : {});
    expect(toolCounts(a)).toEqual([0, 0]);
    expect(segments(a)[1]).not.toHaveProperty('tool_breakdown');
    expect(a.named('Approved')).toHaveLength(0);
  },
);

it('counts a tool settled while paused, and not one still waited on, when the run ends paused', () => {
  const a = setup({ eventRules: { tools: { approve_me: 'Approved' } } });
  const i = startInteraction({ userId: 'u' });
  i.recordCall(call());
  i.recordToolCall(1, [
    { id: 'denied', name: 'approve_me' },
    { id: 'waiting', name: 'approve_me' },
  ]);
  i.pause();
  i.recordToolResult('denied', { error: true, errorType: 'denied' });
  i.end({ status: 'cancelled' });
  expect(toolCounts(a)).toEqual([0, 1]);
  expect(toolEvents(a, 'Approved')).toEqual([['denied', 'denied']]);
});

describe('a snapshot written before agent_key', () => {
  const restoredWithoutAgentKey = (agentName?: string) => {
    const first = startInteraction({ userId: 'u' });
    first.recordCall(call('planner'));
    first.recordToolCall(1, [{ id: 'call_1', name: 'approve_me', agentName }]);
    const snapshot = portable(first.pause()) as PausedInteraction & {
      pending_tools?: Array<Record<string, unknown>>;
    };
    expect(snapshot.pending_tools).toHaveLength(1);
    delete snapshot.pending_tools![0]!.agent_key;
    return startInteraction({ resume: snapshot });
  };

  it('restores its pending tool and counts it once with its outcome', () => {
    const a = setup({ eventRules: { tools: { approve_me: 'Approved' } } });
    const i = restoredWithoutAgentKey();
    i.recordToolResult('call_1', { error: false });
    i.end();
    expect(toolCounts(a)).toEqual([0, 1]);
    expect(toolEvents(a, 'Approved')).toEqual([['call_1', 'success']]);
  });

  it('keys a pending tool by its own agent_name', () => {
    const a = setup({});
    const i = restoredWithoutAgentKey('planner');
    // The planner's next call settles its wait, so a later pause counts the tool.
    i.recordCall(call('planner'));
    i.pause();
    expect(toolCounts(a)).toEqual([0, 1]);
  });
});

it('writes an empty agent_key for an agentless tool that was given an agent later', () => {
  setup({});
  const i = startInteraction({ userId: 'u' });
  i.recordCall(call());
  i.recordToolCall(1, [{ id: 'keyless', name: 'approve_me' }]);
  i.recordToolCall(1, [{ id: 'keyless', name: 'approve_me', agentName: 'researcher' }]);
  i.recordToolCall(1, [{ id: 'plain', name: 'approve_me' }]);
  i.recordToolCall(1, [{ id: 'own', name: 'approve_me', agentName: 'planner' }]);
  const tools = portable(i.pause()).pending_tools!;
  expect(tools.map((t) => [t.tool_call_id, t.agent_name, t.agent_key])).toEqual([
    ['keyless', 'researcher', ''],
    // The key equals what restore falls back to: left out.
    ['plain', undefined, undefined],
    ['own', 'planner', 'planner'],
  ]);
});

it('resumes the paused run when the awaited tool is recorded', () => {
  const a = setup({});
  const i = startInteraction({ userId: 'u' });
  i.recordCall(call());
  i.recordToolCall(1, [{ id: 'call_1', name: 'approve_me' }]);
  i.pause();
  i.recordToolCall(1, [{ id: 'call_1', name: 'approve_me' }]);
  expect(i.paused).toBe(false);
  i.recordToolResult('call_1', { error: false });
  i.pause();
  expect(toolCounts(a)).toEqual([0, 1]);
});

it('holds the declared event of a tool settled while the run is paused', () => {
  const a = setup({ eventRules: { tools: { approve_me: 'Approved' } } });
  const i = startInteraction({ userId: 'u' });
  i.recordCall(call());
  i.recordToolCall(1, [{ id: 'call_1', name: 'approve_me' }]);
  i.pause();
  i.recordToolResult('call_1', { error: false });
  // A run that is never resumed sends nothing for the tool.
  expect(a.named('Approved')).toHaveLength(0);
  i.end();
  expect(toolEvents(a, 'Approved')).toEqual([['call_1', 'success']]);
  expect(toolCounts(a)).toEqual([0, 1]);
});

it.each([1, 3].flatMap((cap) => [false, true].map((json) => ({ cap, json }))))(
  'bounds an approval-tool flood at twice the cap ($cap, JSON=$json)',
  ({ cap, json }) => {
    const a = setup({ limits: { maxCallsPerInteraction: cap }, toolBreakdown: true });
    let i = startInteraction({ userId: 'u' });
    i.recordCall(call());
    const flood = 20 * cap;
    for (let n = 0; n < flood; n++) i.recordToolCall(1, [{ id: `wait${n}`, name: 'approve_me' }]);
    const snapshot = i.pause();
    expect(snapshot?.pending_tools).toHaveLength(2 * cap);
    expect(i.pause()?.pending_tools).toHaveLength(2 * cap);
    expect(toolCounts(a)).toEqual([flood - 2 * cap]);
    if (json) i = startInteraction({ resume: portable(snapshot) });
    else i.resume();
    for (let n = 0; n < 2 * cap; n++)
      i.recordToolResult(`wait${n}`, { result: 'ok', error: false });
    i.end();
    expect(toolCounts(a)).toEqual([flood - 2 * cap, 2 * cap]);
    expect(
      toolCounts(a)
        .map(Number)
        .reduce((sum, count) => sum + count, 0),
    ).toBe(flood);
  },
);

it('writes a folded group with its outcome totals into the snapshot, without per-call outcome keys', () => {
  const a = setup({ limits: { maxCallsPerInteraction: 1 }, toolBreakdown: true });
  const i = startInteraction({ userId: 'u' });
  i.recordCall(call());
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
  const group = portable(i.pause()).pending_tools?.find((t) => t.overflow === true);
  expect(group).toMatchObject({
    tool_name: 'lookup',
    call_count: 2,
    error_count: 1,
    error_types: { denied: 1 },
    measured_count: 2,
    total_duration_ms: 500,
    max_duration_ms: 300,
  });
  expect(group).not.toHaveProperty('error');
  expect(group).not.toHaveProperty('error_type');
  expect(group).not.toHaveProperty('duration_ms');
});
