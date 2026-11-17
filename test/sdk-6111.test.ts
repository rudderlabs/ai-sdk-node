// SDK-6111 / SDK-6017: call merging and pending usage across pause edge cases.
import { readFileSync } from 'node:fs';
import { afterEach, expect, it } from 'vitest';
import { configure, startInteraction, type LlmCall, type PausedInteraction } from '../src/index.ts';
import { setup, type FakeAnalytics } from './helpers.ts';
import { withCallDetails } from '../src/core/interaction.ts';

afterEach(() => configure({ limits: null }));

const span: LlmCall = {
  provider: 'openai',
  model: 'gpt-4.1',
  integration: 'tracing',
  startedAt: 100,
  endedAt: 110,
};
const portable = (s: PausedInteraction | undefined) =>
  JSON.parse(JSON.stringify(s)) as PausedInteraction;
const callTokens = (a: FakeAnalytics) =>
  a
    .named('ai_llm_response_received')
    .map((e) => Number(e.properties.input_tokens))
    .sort((x, y) => x - y);
const segments = (a: FakeAnalytics) => a.named('ai_response_received').map((e) => e.properties);

it('credits reentry shares the per-call retry budget', () => {
  let armed = false;
  let attempts = 0;
  const a = setup({
    emitLlmCalls: true,
    credits(c) {
      if (armed && ++attempts < 6)
        i.recordCall({ ...span, responseId: 'budget', inputTokens: 10, byok: !c.byok });
      return c.inputTokens * (c.byok ? 2 : 1);
    },
  });
  const i = startInteraction({ userId: 'u' });
  i.recordCall({ ...span, responseId: 'budget', inputTokens: 10 });
  armed = true;
  i.recordCall({ ...span, integration: 'openai', responseId: 'budget', inputTokens: 100 });
  i.end();
  expect(attempts).toBe(3);
  expect(segments(a).at(-1)).not.toHaveProperty('total_credits');
});

it.each(['wrapper', 'span'])(
  'P2 a call recorded by a synchronous track callback during paused call delivery keeps its usage and event (%s)',
  (kind) => {
    const a = setup({ emitLlmCalls: true });
    const i = startInteraction({ userId: 'u' });
    // A timed span's call event waits until pause delivers it.
    i.recordCall({ ...span, inputTokens: 10 });
    expect(a.named('ai_llm_response_received')).toHaveLength(0);
    let entered = false;
    const track = a.track.bind(a);
    a.track = (m) => {
      track(m);
      if (m.event !== 'ai_llm_response_received' || entered) return;
      entered = true;
      expect(
        i.recordCall(
          kind === 'span'
            ? { ...span, startedAt: 300, endedAt: 310, inputTokens: 20 }
            : {
                provider: 'openai',
                model: 'gpt-4.1',
                startedAt: 300,
                endedAt: 310,
                inputTokens: 20,
              },
        ),
      ).toBe(true);
    };
    i.pause();
    expect(entered).toBe(true);
    i.resume();
    i.end();
    const sent = segments(a);
    expect(sent.reduce((n, p) => n + Number(p.llm_call_count), 0)).toBe(2);
    expect(sent.reduce((n, p) => n + Number(p.total_input_tokens), 0)).toBe(30);
    expect(callTokens(a)).toEqual([10, 20]);
  },
);

it('P2 a tool recorded by a synchronous track callback during paused call delivery fires its declared event', () => {
  const a = setup({ emitLlmCalls: true, eventRules: { tools: { lookup: 'Looked Up' } } });
  const i = startInteraction({ userId: 'u' });
  i.recordCall({ ...span, inputTokens: 10 });
  let entered = false;
  const track = a.track.bind(a);
  a.track = (m) => {
    track(m);
    if (m.event !== 'ai_llm_response_received' || entered) return;
    entered = true;
    i.recordToolCall(1, [{ id: 'call_1', name: 'lookup' }]);
  };
  i.pause();
  expect(entered).toBe(true);
  expect(segments(a)[0]).toMatchObject({ tool_call_count: 1 });
  expect(a.named('Looked Up')).toHaveLength(1);
});

it.each([undefined, 'same-response'])(
  'P3 a credits hook that pauses while a timed twin merges keeps the wrapper usage (responseId=%s)',
  (responseId) => {
    const hookCalls: number[] = [];
    const pauses: Array<PausedInteraction | undefined> = [];
    const a = setup({
      emitLlmCalls: true,
      credits: (c) => {
        hookCalls.push(c.inputTokens);
        pauses.push(i.pause());
        return 7;
      },
    });
    const i = startInteraction({ userId: 'u' });
    expect(i.recordCall({ ...span, usageKnown: false, responseId })).toBe(true);
    const accepted = i.recordCall({ ...span, integration: 'openai', inputTokens: 100, responseId });
    expect(pauses).toHaveLength(1);
    expect(pauses[0]).toBeDefined();
    expect(accepted).toBe(true);
    expect(i.paused).toBe(false);
    i.end();
    const sent = segments(a);
    expect(sent.map((p) => p.response_status)).toEqual(['paused', 'success']);
    expect(sent.map((p) => p.total_input_tokens)).toEqual([0, 100]);
    expect(sent.reduce((n, p) => n + Number(p.total_credits ?? 0), 0)).toBe(7);
    const calls = a.named('ai_llm_response_received').map((e) => e.properties);
    expect(calls.reduce((n, p) => n + Number(p.input_tokens), 0)).toBe(100);
    expect(calls.reduce((n, p) => n + Number(p.credits ?? 0), 0)).toBe(7);
    expect(hookCalls).toEqual([100]);
  },
);

it.each(['cost_usd', 'credits'] as const)(
  'P4 overflow reports behind a provisional call keep the first report flags (%s)',
  (field) => {
    const a = setup({ emitLlmCalls: true, limits: { maxCallsPerInteraction: 1 } });
    const i = startInteraction({ userId: 'u' });
    const model = 'unpriced-model';
    // Priced and credited, so the interaction totals depend on the overflow group alone.
    i.recordCall({ ...span, model, inputTokens: 10, costUsd: 0.001, credits: 1 });
    const wrapper: LlmCall = { provider: 'openai', model, integration: 'openai' };
    // Unpriced and uncredited, then priced or credited, in one breakdown group past the cap.
    i.recordCall({ ...wrapper, startedAt: 200, endedAt: 210, inputTokens: 20 });
    i.recordCall({
      ...wrapper,
      startedAt: 300,
      endedAt: 310,
      inputTokens: 30,
      ...(field === 'cost_usd' ? { costUsd: 0.004 } : { credits: 7 }),
    });
    expect(a.named('ai_llm_response_received')).toHaveLength(0);
    i.end();
    expect(a.response()).not.toHaveProperty(
      field === 'cost_usd' ? 'total_cost_usd' : 'total_credits',
    );
    const overflow = a
      .named('ai_llm_response_received')
      .map((e) => e.properties)
      .find((p) => p.input_tokens === 50);
    expect(overflow).toBeDefined();
    expect(overflow).not.toHaveProperty(field);
  },
);

const wrapper: LlmCall = {
  provider: 'openai',
  model: 'gpt-4o',
  integration: 'openai',
  responseId: 'resp_1',
  inputTokens: 10,
  outputTokens: 2,
  startedAt: 100,
  endedAt: 110,
};

it.each([
  ['enriching repeat', 'in-process'],
  ['enriching repeat', 'json'],
  ['span twin for 2 calls', 'in-process'],
  ['span twin for 2 calls', 'json'],
])('D3 keeps explicit credits of a pending call through a %s (%s)', (later, mode) => {
  const a = setup({ credits: () => 1 });
  const original = startInteraction({ userId: 'u' });
  const track = a.track.bind(a);
  a.track = (message) => {
    track(message);
    // Accepted during paused delivery: pending for the next segment.
    if (message.properties?.response_status === 'paused')
      original.recordCall({ ...wrapper, credits: 7 });
  };
  const snapshot = original.pause();
  a.track = track;
  let i = original;
  if (mode === 'in-process') original.resume();
  else i = startInteraction({ resume: portable(snapshot) });
  i.recordCall(
    later === 'enriching repeat'
      ? { ...wrapper, callPurpose: 'answer' }
      : { ...wrapper, integration: 'tracing', responseId: undefined, callCount: 2 },
  );
  i.end();
  expect(a.named('ai_response_received').at(-1)!.properties).toMatchObject({
    llm_call_count: later === 'enriching repeat' ? 1 : 2,
    total_credits: 7,
  });
});

it('D3 restores the shared explicit-credits pending call and keeps its credits through a span twin', () => {
  const { explicit_credits: fixture } = JSON.parse(
    readFileSync(
      new URL('../spec/fixtures/pause-pending-usage-v0.1.json', import.meta.url),
      'utf8',
    ),
  ) as {
    explicit_credits: {
      hook_credits: number;
      snapshot: PausedInteraction;
      span: Record<string, string | number>;
      expected: Record<string, unknown>;
    };
  };
  const a = setup({ credits: () => fixture.hook_credits });
  const i = startInteraction({ resume: fixture.snapshot });
  const s = fixture.span;
  i.recordCall({
    integration: 'tracing',
    provider: s.provider as string,
    model: s.model as string,
    responseId: s.response_id as string,
    callCount: s.call_count as number,
    inputTokens: s.input_tokens as number,
    outputTokens: s.output_tokens as number,
  });
  i.end();
  expect(a.response()).toMatchObject(fixture.expected);
});

it.each(['span first', 'wrapper first'] as const)(
  'F3 a credits hook that pauses prices the report it leaves as a new call by itself (%s)',
  (order) => {
    const hookCalls: number[] = [];
    const a = setup({
      emitLlmCalls: true,
      credits: (c) => {
        hookCalls.push(c.callCount);
        // Only the report that follows its twin pauses.
        if (hookCalls.length === (order === 'span first' ? 1 : 2)) i.pause();
        return c.callCount;
      },
    });
    const i = startInteraction({ userId: 'u' });
    // One aggregate of three calls with unknown usage, and its twin for one call with usage.
    const aggregate: LlmCall = {
      ...span,
      model: 'gpt-4o-2024-08-06',
      usageKnown: false,
      callCount: 3,
    };
    const wrapper: LlmCall = { ...span, model: 'gpt-4o', integration: 'openai', inputTokens: 10 };
    for (const call of order === 'span first' ? [aggregate, wrapper] : [wrapper, aggregate])
      expect(i.recordCall(call)).toBe(true);
    i.end();
    const sent = segments(a);
    expect(sent.map((p) => p.response_status)).toEqual(['paused', 'success']);
    // The pause closed the twin's segment, so the later report is a call of its own count.
    const [first, second] = order === 'span first' ? [3, 1] : [1, 3];
    expect(sent.map((p) => p.llm_call_count)).toEqual([first, second]);
    // Only the wrapper's one call has usage to price: never the aggregate's count.
    expect(sent.map((p) => p.total_credits)).toEqual(
      order === 'span first' ? [undefined, 1] : [1, undefined],
    );
    expect(
      a
        .named('ai_llm_response_received')
        .map((e) => [e.properties.input_tokens, e.properties.credits]),
    ).toEqual(
      order === 'span first'
        ? [
            [0, undefined],
            [10, 1],
          ]
        : [
            [10, 1],
            [0, undefined],
          ],
    );
    expect(hookCalls).toEqual(order === 'span first' ? [3, 1] : [1, 3]);
  },
);

it.each(['openai', 'tracing'] as const)(
  'F7 a same-source repeat whose credits hook pauses stays a repeat (%s)',
  (integration) => {
    let hookCalls = 0;
    const a = setup({
      emitLlmCalls: true,
      credits: () => {
        if (++hookCalls === 2) i.pause();
        return undefined;
      },
    });
    const i = startInteraction({ userId: 'u' });
    const call: LlmCall = {
      provider: 'openai',
      model: 'gpt-4.1',
      integration,
      responseId: 'resp_1',
      inputTokens: 10,
    };
    expect(i.recordCall(call)).toBe(true);
    // The repeat adds an agent, so it is priced again: the hook runs, and pauses.
    expect(i.recordCall({ ...call, agentName: 'planner' })).toBe(false);
    expect(hookCalls).toBe(2);
    i.end();
    const sent = segments(a);
    expect(sent.reduce((n, p) => n + Number(p.llm_call_count), 0)).toBe(1);
    expect(sent.reduce((n, p) => n + Number(p.total_input_tokens), 0)).toBe(10);
    expect(callTokens(a)).toEqual([10]);
  },
);

it.each(
  (['same segment', 'pending in-process', 'pending json'] as const).flatMap((mode) =>
    [undefined, 'resp_1'].map((responseId) => ({ mode, responseId })),
  ),
)(
  'F8 a span twin of a wrapper with explicit credits does not run the credits hook ($mode, responseId=$responseId)',
  ({ mode, responseId }) => {
    const hookCalls: number[] = [];
    const a = setup({
      credits: (c) => {
        hookCalls.push(c.inputTokens);
        return 1;
      },
    });
    let i = startInteraction({ userId: 'u' });
    const wrapper = () =>
      expect(
        i.recordCall({ ...span, integration: 'openai', inputTokens: 10, responseId, credits: 7 }),
      ).toBe(true);
    if (mode === 'same segment') wrapper();
    else {
      const track = a.track.bind(a);
      a.track = (m) => {
        track(m);
        // Accepted during paused delivery: pending for the next segment.
        if (m.event === 'ai_response_received' && m.properties?.response_status === 'paused')
          wrapper();
      };
      const snapshot = i.pause();
      a.track = track;
      if (mode === 'pending json') i = startInteraction({ resume: portable(snapshot) });
      else i.resume();
    }
    // The span stands for the same single call: the wrapper's own credits already cover it.
    i.recordCall({ ...span, inputTokens: 3, responseId });
    i.end();
    expect(segments(a).at(-1)).toMatchObject({
      llm_call_count: 1,
      total_input_tokens: 10,
      total_credits: 7,
    });
    expect(hookCalls).toEqual([]);
  },
);

it('F6 a folded call event restored from JSON equals the one sent in process', () => {
  const run = (json: boolean) => {
    const a = setup({ emitLlmCalls: true, limits: { maxCallsPerInteraction: 1 } });
    let i = startInteraction({ userId: 'u', interactionId: 'run', conversationId: 'thread' });
    const model = 'unpriced-model';
    const wrapper: LlmCall = { provider: 'openai', model, integration: 'openai' };
    const track = a.track.bind(a);
    a.track = (m) => {
      track(m);
      if (m.event !== 'ai_response_received' || m.properties?.response_status !== 'paused') return;
      // A held span, then two calls past the cap in one group: only the first is priced and credited.
      i.recordCall({ ...span, model, inputTokens: 10 });
      i.recordCall({ ...wrapper, inputTokens: 20, costUsd: 0.002, credits: 2 });
      i.recordCall({ ...wrapper, inputTokens: 30 });
    };
    const snapshot = i.pause();
    a.track = track;
    if (json) i = startInteraction({ resume: portable(snapshot) });
    // Folded after the restore into the same unsent event.
    i.recordCall({ ...wrapper, inputTokens: 40, costUsd: 0.001, credits: 1 });
    i.end();
    return {
      calls: a.named('ai_llm_response_received').map((e) => e.properties),
      last: segments(a).at(-1),
    };
  };
  const [inProcess, restored] = [run(false), run(true)];
  expect(inProcess.calls.map((p) => [p.input_tokens, p.call_index, p.cost_usd, p.credits])).toEqual(
    [
      [10, 1, undefined, undefined],
      [90, 2, undefined, undefined],
    ],
  );
  expect(restored.calls).toEqual(inProcess.calls);
  expect(restored.last).toMatchObject({ llm_call_count: 4, total_input_tokens: 100 });
  expect(inProcess.last).toMatchObject({ llm_call_count: 4, total_input_tokens: 100 });
});

interface CrossSdk {
  snapshots: Array<{ written_by: string; snapshot: PausedInteraction }>;
  reports: Array<{
    source: 'wrapper' | 'span';
    provider: string;
    model: string;
    input_tokens: number;
    output_tokens: number;
    started_ms: number;
    ended_ms: number;
  }>;
  expected: { response: Record<string, unknown>; call_events: Array<Record<string, unknown>> };
}
const crossSdk = (
  JSON.parse(
    readFileSync(
      new URL('../spec/fixtures/pause-pending-usage-v0.1.json', import.meta.url),
      'utf8',
    ),
  ) as { cross_sdk: CrossSdk }
).cross_sdk;

it.each(
  crossSdk.snapshots.flatMap((entry) => [false, true].map((reverse) => ({ ...entry, reverse }))),
)(
  'F11 restores the pending calls $written_by wrote and merges their twins (reverse=$reverse)',
  ({ snapshot, reverse }) => {
    const a = setup({ emitLlmCalls: true });
    const i = startInteraction({ resume: portable(snapshot) });
    for (const report of reverse ? [...crossSdk.reports].reverse() : crossSdk.reports)
      i.recordCall({
        provider: report.provider,
        model: report.model,
        integration: report.source === 'span' ? 'tracing' : 'openai',
        inputTokens: report.input_tokens,
        outputTokens: report.output_tokens,
        startedAt: report.started_ms,
        endedAt: report.ended_ms,
      });
    i.end();
    expect(segments(a).at(-1)).toMatchObject(crossSdk.expected.response);
    const calls = a.named('ai_llm_response_received').map((e) => e.properties);
    expect(calls).toHaveLength(crossSdk.expected.call_events.length);
    crossSdk.expected.call_events.forEach((want, n) => expect(calls[n]).toMatchObject(want));
  },
);

it('F11 writes shared pending-call keys with staged timestamp encodings', () => {
  const a = setup({ emitLlmCalls: true });
  const i = startInteraction({ userId: 'u' });
  const track = a.track.bind(a);
  a.track = (m) => {
    track(m);
    if (m.event !== 'ai_response_received') return;
    // Accepted during paused delivery: a timed span, and a timed wrapper call with unknown usage.
    i.recordCall({ ...span, model: 'example-model', inputTokens: 3 });
    i.recordCall({
      provider: 'openai',
      model: 'example-model',
      integration: 'openai',
      usageKnown: false,
      startedAt: 200,
      endedAt: 210,
    });
    i.primaryModel('selected-model', 'aws.bedrock', true);
    i.hintOutcome('cancelled', 'cancelled');
  };
  const writtenSnapshot = portable(i.pause());
  const nodeSnapshot = crossSdk.snapshots.find((s) => s.written_by === 'node')!.snapshot;
  expect(writtenSnapshot.primary).toEqual(nodeSnapshot.primary);
  expect(writtenSnapshot.outcome_hint).toEqual(nodeSnapshot.outcome_hint);
  const written = writtenSnapshot.pending_calls;
  const fixture = (by: string) =>
    crossSdk.snapshots.find((s) => s.written_by === by)?.snapshot.pending_calls ?? [];
  expect(written).toEqual(fixture('node'));
  for (const by of ['python', 'go'])
    fixture('node').forEach((record, n) => {
      const other = { ...fixture(by)[n] } as Record<string, unknown>;
      if (by === 'go')
        for (const key of ['started_at', 'ended_at']) {
          expect(typeof other[key]).toBe('string');
          other[key] = Date.parse(other[key] as string);
        }
      expect(other).toMatchObject(record);
    });
});

it.each(
  (['in-process', 'json'] as const).flatMap((mode) =>
    [false, true].flatMap((enrichedFirst) =>
      [false, true].map((explicit) => ({ mode, enrichedFirst, explicit })),
    ),
  ),
)(
  'G-a enriching same-source repeats reprice retained usage ($mode, enrichedFirst=$enrichedFirst, explicit=$explicit)',
  ({ mode, enrichedFirst, explicit }) => {
    const priced: Array<[number, string | undefined]> = [];
    const a = setup({
      credits: (c) => {
        priced.push([c.inputTokens, c.callPurpose]);
        return c.callPurpose === 'answer' ? 7 : 1;
      },
    });
    let i = startInteraction({ userId: 'u' });
    const track = a.track.bind(a);
    a.track = (m) => {
      track(m);
      if (m.event === 'ai_response_received' && m.properties?.response_status === 'paused')
        i.recordCall({
          ...wrapper,
          ...(enrichedFirst ? { callPurpose: 'answer' } : {}),
          ...(explicit ? { credits: 9 } : {}),
        });
    };
    const snapshot = i.pause();
    a.track = track;
    if (mode === 'json') i = startInteraction({ resume: portable(snapshot) });
    else i.resume();
    expect(
      i.recordCall({
        ...wrapper,
        inputTokens: 999,
        ...(enrichedFirst ? {} : { callPurpose: 'answer' }),
      }),
    ).toBe(false);
    i.end();
    expect(segments(a).at(-1)).toMatchObject({
      llm_call_count: 1,
      total_input_tokens: 10,
      total_credits: explicit ? 9 : 7,
    });
    expect(priced).toEqual(
      explicit
        ? []
        : enrichedFirst
          ? [[10, 'answer']]
          : [
              [10, undefined],
              [10, 'answer'],
            ],
    );
  },
);

it.each(
  (['in-process', 'json'] as const).flatMap((mode) =>
    [false, true].map((rawFirst) => ({ mode, rawFirst })),
  ),
)('G-b pending raw model survives restore ($mode, rawFirst=$rawFirst)', ({ mode, rawFirst }) => {
  const models: Array<string | null | undefined> = [];
  const a = setup({
    credits: (c) => {
      models.push(c.model);
      return c.model === 'claude-sonnet-4-5-20250929' ? 7 : 1;
    },
  });
  let i = startInteraction({ userId: 'u' });
  const first = rawFirst ? 'claude-sonnet-4-5-20250929' : 'claude-sonnet-4-5';
  const track = a.track.bind(a);
  a.track = (m) => {
    track(m);
    if (m.event === 'ai_response_received' && m.properties?.response_status === 'paused')
      i.recordCall({ ...wrapper, provider: 'anthropic', model: first });
  };
  const snapshot = portable(i.pause());
  a.track = track;
  if (mode === 'json') i = startInteraction({ resume: snapshot });
  else i.resume();
  i.recordCall({
    ...wrapper,
    provider: 'anthropic',
    model: rawFirst ? 'claude-sonnet-4-5' : 'claude-sonnet-4-5-20250929',
    callPurpose: 'answer',
  });
  i.end();
  expect(models).toEqual([first, first]);
  expect(snapshot.pending_calls?.[0]).toMatchObject({
    model: 'claude-sonnet-4-5',
    raw_model: first,
  });
  expect(segments(a).at(-1)).toMatchObject({
    total_credits: rawFirst ? 7 : 1,
    primary_model: 'claude-sonnet-4-5',
  });
});

it.each(
  (['in-process', 'json'] as const).flatMap((mode) =>
    [false, true].map((hintFirst) => ({ mode, hintFirst })),
  ),
)(
  'G-c primary and outcome hints preserve call ordering ($mode, hintFirst=$hintFirst)',
  ({ mode, hintFirst }) => {
    const a = setup();
    let i = startInteraction({ userId: 'u' });
    const track = a.track.bind(a);
    a.track = (m) => {
      track(m);
      if (m.event !== 'ai_response_received' || m.properties?.response_status !== 'paused') return;
      i.primaryModel('selected-model', 'aws.bedrock', true);
      if (hintFirst) i.hintOutcome('blocked', 'content_filter');
      i.recordCall(wrapper);
      if (!hintFirst) i.hintOutcome('blocked', 'content_filter');
    };
    const snapshot = portable(i.pause());
    a.track = track;
    expect(snapshot.primary).toEqual({
      model: 'selected-model',
      provider: 'aws.bedrock',
      calls: 0,
      persistent: true,
    });
    if (mode === 'json') i = startInteraction({ resume: snapshot });
    else i.resume();
    i.end();
    expect(segments(a).at(-1)).toMatchObject({
      primary_model: 'selected-model',
      primary_provider: 'aws.bedrock',
      response_status: hintFirst ? 'success' : 'blocked',
    });
  },
);

it.each(['object', 'snake_case', 'list'])(
  'G-c restores pause reason from %s selection metadata',
  (form) => {
    const a = setup();
    const s = {
      interaction_id: 'selection-run',
      conversation_id: 'selection-thread',
      trigger: 'user',
      user_id: 'u',
      pause_count: 1,
      total_paused_ms: 0,
      paused_at: 1,
      primary: { model: 'selected-model', provider: 'aws.bedrock', calls: 0 },
      outcome_hint:
        form === 'list'
          ? ['paused', null, 0, 'approval']
          : form === 'snake_case'
            ? { status: 'paused', calls: 0, pause_reason: 'approval' }
            : { status: 'paused', calls: 0, pauseReason: 'approval' },
    };
    if (form === 'list') Object.assign(s, { primary: ['aws.bedrock', 'selected-model', 0] });
    const i = startInteraction({ resume: s as unknown as PausedInteraction });
    i.end();
    expect(segments(a).at(-1)).toMatchObject({
      response_status: 'paused',
      pause_reason: 'approval',
      primary_model: 'selected-model',
      primary_provider: 'aws.bedrock',
    });
  },
);

it('G-a enriching repeats price the larger reported call count without replacing retained usage', () => {
  const priced: Array<[number, number]> = [];
  const a = setup({
    credits: (call) => {
      priced.push([call.inputTokens, call.callCount]);
      return call.callCount;
    },
  });
  const i = startInteraction({ userId: 'u' });
  i.recordCall(wrapper);
  i.recordCall({ ...wrapper, inputTokens: 999, callCount: 3, byok: false });
  i.end();
  expect(priced).toEqual([
    [10, 1],
    [10, 3],
  ]);
  expect(a.response()).toMatchObject({
    llm_call_count: 1,
    total_input_tokens: 10,
    total_credits: 3,
  });
});

it('restores a pending call whose unused extension field is a throwing getter', () => {
  const a = setup({});
  const original = startInteraction({ userId: 'original-run' });
  const track = a.track.bind(a);
  a.track = (m) => {
    track(m);
    if (m.properties?.response_status === 'paused')
      original.recordCall({ provider: 'openai', model: 'gpt-4.1', inputTokens: 23 });
  };
  const snapshot = original.pause() as PausedInteraction & {
    pending_calls: Array<Record<string, unknown>>;
  };
  a.track = track;
  expect(snapshot.pending_calls).toHaveLength(1);
  Object.defineProperty(snapshot.pending_calls[0], 'app_extension', {
    enumerable: true,
    get() {
      throw new Error('not for the SDK');
    },
  });
  const i = startInteraction({ resume: snapshot });
  i.end();
  expect(segments(a).at(-1)).toMatchObject({ total_input_tokens: 23 });
  expect(a.named('ai_response_received').at(-1)!.userId).toBe('original-run');
});

it('prices a report whose credits hook paused with its own agent, not the detached twin', () => {
  let paused = false;
  const a = setup({
    emitLlmCalls: true,
    credits: (c) => {
      if (!paused) {
        paused = true;
        i.pause();
      }
      return c.agentName === 'wrapper-agent' ? 7 : 2;
    },
  });
  const i = startInteraction({ userId: 'u' });
  i.recordCall({ ...span, usageKnown: false, responseId: 'r1', agentName: 'span-agent' });
  i.recordCall({
    ...span,
    integration: 'openai',
    inputTokens: 100,
    responseId: 'r1',
    agentName: 'wrapper-agent',
  });
  i.end();
  const wrapperEvent = a
    .named('ai_llm_response_received')
    .find((e) => e.properties.agent_name === 'wrapper-agent');
  expect(wrapperEvent?.properties).toMatchObject({ input_tokens: 100, credits: 7 });
});

it('sends whole-millisecond latencies for a pending call restored with fractional ones', () => {
  const a = setup({ emitLlmCalls: true });
  const original = startInteraction({ userId: 'u' });
  const track = a.track.bind(a);
  a.track = (m) => {
    track(m);
    if (m.properties?.response_status === 'paused')
      original.recordCall({ ...span, inputTokens: 10 });
  };
  const snapshot = portable(original.pause()) as PausedInteraction & {
    pending_calls: Array<Record<string, unknown>>;
  };
  a.track = track;
  expect(a.named('ai_llm_response_received')).toHaveLength(0);
  // As a Go-written snapshot carries them.
  Object.assign(snapshot.pending_calls[0]!, { ended_at: 110.5, latency_ms: 10.5 });
  startInteraction({ resume: snapshot }).end();
  expect(a.named('ai_llm_response_received').at(-1)!.properties).toMatchObject({
    latency_ms: 11,
  });
});

it.each(['agentName', 'callPurpose', 'fallbackUsed', 'byok'] as const)(
  'R1 cancelled calls never gain credits through %s enrichment',
  (field) => {
    for (const mode of ['segment', 'in-process', 'json'])
      for (const integration of ['openai', 'tracing'] as const) {
        const a = setup({
          emitLlmCalls: true,
          credits: () => {
            throw new Error('cancelled call priced');
          },
        });
        const original = startInteraction({ userId: 'u' });
        const first = { ...wrapper, integration, errorType: 'cancelled' };
        let i = original;
        if (mode === 'segment') i.recordCall(first);
        else {
          const track = a.track.bind(a);
          a.track = (m) => {
            track(m);
            if (m.properties?.response_status === 'paused') original.recordCall(first);
          };
          const snapshot = original.pause();
          a.track = track;
          if (mode === 'json') i = startInteraction({ resume: portable(snapshot) });
          else i.resume();
        }
        i.recordCall({
          ...wrapper,
          integration,
          credits: 7,
          [field]: field.endsWith('Used') || field === 'byok' ? true : 'answer',
        });
        i.end();
        const sent = segments(a);
        expect(sent.reduce((n, p) => n + Number(p.llm_call_count), 0)).toBe(1);
        expect(sent.reduce((n, p) => n + Number(p.total_input_tokens), 0)).toBe(10);
        expect(sent.at(-1)).toMatchObject({ response_status: 'cancelled' });
        for (const p of sent) expect(p).not.toHaveProperty('total_credits');
        for (const e of a.named('ai_llm_response_received'))
          expect(e.properties).not.toHaveProperty('credits');
      }
  },
);

it('R2 legacy failed pending calls keep credits through every metadata enrichment', () => {
  const fixture = JSON.parse(
    readFileSync(
      new URL('../spec/fixtures/pause-pending-usage-v0.1.json', import.meta.url),
      'utf8',
    ),
  ).legacy_failed_credits;
  for (const error of fixture.error_types)
    for (const field of ['agentName', 'callPurpose', 'fallbackUsed', 'byok'])
      for (const explicit of [undefined, true, false]) {
        const a = setup({
          emitLlmCalls: true,
          credits: () => {
            throw new Error('failed call priced');
          },
        });
        const snapshot = portable(fixture.snapshot);
        const pending = snapshot.pending_calls![0]!;
        pending.error_type = error;
        if (explicit !== undefined) pending.credits_explicit = explicit;
        const i = startInteraction({ resume: snapshot });
        i.recordCall({
          ...wrapper,
          responseId: 'legacy',
          [field]: field === 'byok' || field === 'fallbackUsed' ? true : 'answer',
        });
        i.end();
        expect(a.response()).toMatchObject(fixture.expected);
        expect(a.named('ai_llm_response_received')[0]!.properties).toMatchObject({
          credits: 7,
          error_type: error,
        });
      }
});

function reviewPending(
  a: FakeAnalytics,
  mode: string,
  record: (i: ReturnType<typeof startInteraction>) => void,
) {
  const original = startInteraction({ userId: 'u' });
  if (mode === 'segment') {
    record(original);
    return original;
  }
  const track = a.track.bind(a);
  a.track = (m) => {
    track(m);
    if (m.properties?.response_status === 'paused') record(original);
  };
  const snapshot = original.pause();
  a.track = track;
  if (mode === 'json') return startInteraction({ resume: portable(snapshot) });
  original.resume();
  return original;
}
it.each(['segment', 'in-process', 'json'])(
  'R3 repeat hooks retain newer enrichment and pricing (%s)',
  (mode) => {
    for (const source of ['openai', 'tracing'] as const)
      for (const field of ['agentName', 'callPurpose', 'fallbackUsed', 'byok'] as const) {
        const fields = ['agentName', 'callPurpose', 'fallbackUsed', 'byok'] as const;
        const inner = fields[(fields.indexOf(field) + 1) % 4]!;
        const value = (f: string) => (f === 'byok' || f === 'fallbackUsed' ? true : 'answer');
        let inject = false;
        const a = setup({
          emitLlmCalls: true,
          credits: (c) => {
            if (inject) {
              inject = false;
              i.recordCall({ ...wrapper, integration: source, [inner]: value(inner) });
            }
            return c[field] !== undefined && c[inner] !== undefined ? 7 : 1;
          },
        });
        const i = reviewPending(a, mode, (i) => i.recordCall({ ...wrapper, integration: source }));
        inject = true;
        i.recordCall({ ...wrapper, integration: source, [field]: value(field) });
        i.end();
        expect(segments(a).at(-1)).toMatchObject({
          llm_call_count: 1,
          total_input_tokens: 10,
          total_credits: 7,
        });
        expect(segments(a).reduce((n, p) => n + Number(p.llm_call_count), 0)).toBe(1);
        const last = a.named('ai_llm_response_received').at(-1)!.properties;
        if (source === 'tracing')
          expect(last).toMatchObject({
            credits: 7,
            [field === 'agentName'
              ? 'agent_name'
              : field === 'callPurpose'
                ? 'call_purpose'
                : field === 'fallbackUsed'
                  ? 'fallback_used'
                  : 'byok']: value(field),
          });
      }
  },
);

it.each(['segment', 'in-process', 'json'])(
  'R4 late twins after aggregate reports preserve primary order (%s)',
  (mode) => {
    for (const count of [3, 10])
      for (const late of [false, true]) {
        const a = setup({ emitLlmCalls: true });
        const older = {
          ...wrapper,
          model: 'older-model',
          responseId: 'older',
          startedAt: 200,
          endedAt: 210,
          costUsd: 0.01,
        };
        const i = reviewPending(a, mode, (i) => {
          i.recordCall({
            ...wrapper,
            model: 'aggregate-model',
            responseId: 'aggregate',
            callCount: count,
            inputTokens: 30,
            costUsd: 0.03,
          });
          i.recordCall({ ...older, integration: 'tracing', errorType: 'timeout' });
        });
        const latest = {
          ...wrapper,
          model: 'latest-model',
          responseId: 'latest',
          startedAt: 300,
          endedAt: 310,
          inputTokens: 20,
          costUsd: 0.02,
        };
        if (!late) i.recordCall(older);
        i.recordCall(latest);
        if (late) i.recordCall(older);
        i.end();
        expect(segments(a).at(-1)).toMatchObject({
          primary_model: 'latest-model',
          llm_call_count: count + 2,
          total_input_tokens: 60,
          total_cost_usd: 0.06,
        });
        expect(segments(a).reduce((n, p) => n + Number(p.llm_call_count), 0)).toBe(count + 2);
      }
  },
);

it.each(['segment', 'in-process', 'json'])(
  'R5 aggregate twin pricing retains metadata with usage (%s)',
  (mode) => {
    const fixture = JSON.parse(
      readFileSync(
        new URL('../spec/fixtures/pause-pending-usage-v0.1.json', import.meta.url),
        'utf8',
      ),
    ).aggregate_twin_metadata;
    for (const spanFirst of [false, true])
      for (const field of ['agentName', 'callPurpose', 'fallbackUsed', 'byok'] as const) {
        const value = field === 'byok' || field === 'fallbackUsed' ? true : 'answer';
        const a = setup({
          emitLlmCalls: true,
          credits: (c) => c.callCount * (c[field] === value ? fixture.credits_per_call : 1),
        });
        const w = {
          ...wrapper,
          inputTokens: fixture.input_tokens,
          costUsd: fixture.cost_usd,
          [field]: value,
        };
        const s: LlmCall = {
          ...wrapper,
          integration: 'tracing',
          usageKnown: false,
          inputTokens: 0,
          callCount: fixture.call_count,
        };
        const i = reviewPending(a, mode, (i) => i.recordCall(spanFirst ? s : w));
        i.recordCall(spanFirst ? w : s);
        i.end();
        expect(segments(a).at(-1)).toMatchObject(fixture.expected);
        expect(segments(a).reduce((n, p) => n + Number(p.total_credits ?? 0), 0)).toBe(21);
      }
  },
);

it.each(['segment', 'in-process', 'json'])(
  'R6 typed nested buffers stay out of telemetry (%s)',
  (mode) => {
    class Payload {
      readonly body = Buffer.from('customer-binary-S3cr3t');
      readonly nested = Object.freeze({ body: new Uint8Array([83, 51]), keep: 'ok' });
    }
    for (const captureContent of [false, { answerText: true }, { llmCalls: true }]) {
      const a = setup({ emitLlmCalls: true, captureContent });
      const value = Object.freeze(new Payload());
      const i = reviewPending(a, mode, (i) =>
        i.recordCall({
          ...wrapper,
          outputToolCalls: [{ name: 'lookup', arguments: value }],
          inputMessages: [
            {
              role: 'user',
              parts: [{ type: 'tool_call', id: 't', name: 'lookup', arguments: value }],
            },
          ],
        }),
      );
      i.end();
      const telemetry = JSON.stringify(a.events);
      expect(telemetry).not.toContain('customer-binary-S3cr3t');
      expect(telemetry).not.toContain('"body"');
      if (typeof captureContent === 'object' && 'llmCalls' in captureContent)
        expect(telemetry).toContain('ok');
    }
  },
);

it('R8 restored fractional timing rounds half up for every snapshot writer', () => {
  const fixture = JSON.parse(
    readFileSync(
      new URL('../spec/fixtures/pause-pending-usage-v0.1.json', import.meta.url),
      'utf8',
    ),
  ).fractional_timing;
  for (const entry of fixture.snapshots) {
    const a = setup({ emitLlmCalls: true });
    const i = startInteraction({ resume: entry.snapshot });
    i.end();
    expect(a.response()).toMatchObject(fixture.expected.response);
    const calls = a.named('ai_llm_response_received');
    expect(calls).toHaveLength(3);
    calls.forEach((e, n) => expect(e.properties).toMatchObject(fixture.expected.call_events[n]));
  }
});
it.each(['segment', 'in-process', 'json'])(
  'R8 fractional call windows preserve timing across resume (%s)',
  (mode) => {
    const a = setup({ emitLlmCalls: true });
    const i = reviewPending(a, mode, (i) =>
      i.recordCall({
        ...wrapper,
        integration: 'tracing',
        startedAt: 100.25,
        endedAt: 110.75,
        firstTokenAt: 110.75,
      }),
    );
    i.end();
    expect(a.named('ai_llm_response_received')).toHaveLength(1);
    expect(a.named('ai_llm_response_received')[0]!.properties).toMatchObject({
      latency_ms: 11,
      time_to_first_token_ms: 11,
    });
  },
);

it('R1 credits follow retained status and successful twin replacement', () => {
  for (const errorType of [undefined, 'timeout', 'cancelled'])
    for (const integration of ['openai', 'tracing'] as const)
      for (const mode of ['segment', 'in-process', 'json']) {
        const a = setup({ credits: () => 1 });
        const i = reviewPending(a, mode, (i) =>
          i.recordCall({ ...wrapper, integration, errorType }),
        );
        i.recordCall({
          ...wrapper,
          integration,
          errorType: 'cancelled',
          agentName: 'agent',
          credits: 7,
        });
        i.end();
        if (errorType === 'cancelled')
          expect(segments(a).at(-1)).not.toHaveProperty('total_credits');
        else expect(segments(a).at(-1)).toMatchObject({ total_credits: 7 });
      }
  for (const mode of ['segment', 'in-process', 'json']) {
    const a = setup({ credits: () => 1 });
    const i = reviewPending(a, mode, (i) =>
      i.recordCall({ ...wrapper, integration: 'tracing', errorType: 'cancelled' }),
    );
    i.recordCall({ ...wrapper, agentName: 'agent', credits: 7 });
    i.end();
    expect(segments(a).at(-1)).toMatchObject({ response_status: 'success', total_credits: 7 });
  }
});

it.each(['segment', 'in-process', 'json'])(
  'review137 filtered reports retain primary order during late twin delivery (%s)',
  (mode) => {
    for (const removed of [1, 3]) {
      const a = setup({ emitLlmCalls: true });
      const older = {
        ...span,
        model: 'older-model',
        responseId: 'older',
        inputTokens: 10,
        startedAt: 200,
        endedAt: 210,
      };
      const i = reviewPending(a, mode, (i) => {
        for (let n = 0; n < removed; n++)
          i.recordCall({
            ...span,
            model: 'prep',
            usageKnown: false,
            spanSource: {
              traceId: 'trace',
              spanId: `prep-${n}`,
              requestModel: 'prep',
              start: 100,
              end: 110,
              usage: false,
              output: false,
              error: false,
              llm: true,
              ancestors: [],
            },
          });
        i.recordCall({
          ...older,
          spanSource: {
            traceId: 'trace',
            spanId: 'older',
            requestModel: 'older-model',
            start: 200,
            end: 210,
            usage: true,
            output: false,
            error: false,
            llm: true,
            ancestors: [],
          },
        });
        i.recordCall({
          ...span,
          integration: 'openai',
          model: 'latest-model',
          responseId: 'latest',
          inputTokens: 10,
          startedAt: 300,
          endedAt: 310,
        });
      });
      const track = a.track.bind(a);
      let entered = false;
      a.track = (m) => {
        track(m);
        if (
          m.event === 'ai_llm_response_received' &&
          m.properties?.response_id === 'older' &&
          !entered
        ) {
          entered = true;
          i.recordCall({ ...older, integration: 'openai' });
        }
      };
      i.pause();
      expect(entered).toBe(true);
      expect(segments(a).at(-1)).toMatchObject({
        primary_model: 'latest-model',
        llm_call_count: 2,
        total_input_tokens: 20,
      });
      expect(segments(a).reduce((n, p) => n + Number(p.llm_call_count), 0)).toBe(2);
    }
  },
);

it.each(['twin_matched', 'usage_unknown', 'rfc3339', 'nanoseconds'])(
  'review137 legacy normalization ignores unused getters (%s)',
  (encoding) => {
    const a = setup({ emitLlmCalls: true });
    const original = startInteraction({ userId: 'original-run' });
    const track = a.track.bind(a);
    a.track = (m) => {
      track(m);
      if (m.properties?.response_status === 'paused')
        original.recordCall({ ...span, responseId: 'legacy', inputTokens: 10 });
    };
    const snapshot = original.pause() as PausedInteraction & {
      pending_calls: Array<Record<string, unknown>>;
    };
    a.track = track;
    const record = snapshot.pending_calls[0]!;
    if (encoding === 'twin_matched') {
      record.twin_matched = record.matched;
      delete record.matched;
    } else if (encoding === 'usage_unknown') {
      record.usage_unknown = !record.usage_known;
      delete record.usage_known;
    } else
      for (const edge of ['started', 'ended']) {
        const at = Number(record[`${edge}_at`]);
        if (encoding === 'rfc3339') record[`${edge}_at`] = new Date(at).toISOString();
        else {
          record[`${edge}_ns`] = at * 1e6;
          Reflect.deleteProperty(record, `${edge}_at`);
        }
      }
    let reads = 0;
    Object.defineProperty(record, 'app_extension', {
      enumerable: true,
      get() {
        reads++;
        throw new Error('unused');
      },
    });
    const restored = startInteraction({ resume: snapshot });
    restored.end();
    expect(reads).toBe(0);
    expect(restored.id).toBe(original.id);
    expect(segments(a).at(-1)).toMatchObject({ llm_call_count: 1, total_input_tokens: 10 });
    expect(a.named('ai_response_received').at(-1)!.userId).toBe('original-run');
  },
);

it.each(['segment', 'in-process', 'json'])(
  'review137 twin pricing retains newer enrichment (%s)',
  (mode) => {
    for (const spanFirst of [true, false])
      for (const field of ['agentName', 'callPurpose', 'fallbackUsed', 'byok'] as const) {
        const value = field === 'byok' || field === 'fallbackUsed' ? true : 'answer';
        let inject = false;
        const first: LlmCall = {
          ...wrapper,
          integration: spanFirst ? 'tracing' : 'openai',
          inputTokens: spanFirst ? 10 : 100,
        };
        const later: LlmCall = {
          ...wrapper,
          integration: spanFirst ? 'openai' : 'tracing',
          inputTokens: spanFirst ? 100 : 10,
          callCount: spanFirst ? 1 : 2,
        };
        const a = setup({
          emitLlmCalls: true,
          credits: (c) => {
            if (inject) {
              inject = false;
              i.recordCall({ ...first, [field]: value });
            }
            return c[field] === value ? 20 : 10;
          },
        });
        const i = reviewPending(a, mode, (i) => i.recordCall(first));
        inject = true;
        i.recordCall(later);
        expect(inject).toBe(false);
        i.end();
        expect(segments(a).at(-1)).toMatchObject({
          total_input_tokens: 100,
          llm_call_count: spanFirst ? 1 : 2,
          total_credits: 20,
        });
        if (spanFirst)
          expect(a.named('ai_llm_response_received').at(-1)!.properties).toMatchObject({
            credits: 20,
            [field === 'agentName'
              ? 'agent_name'
              : field === 'callPurpose'
                ? 'call_purpose'
                : field === 'fallbackUsed'
                  ? 'fallback_used'
                  : 'byok']: value,
          });
        expect(segments(a).reduce((n, p) => n + Number(p.total_credits ?? 0), 0)).toBe(20);
      }
  },
);

it.each(['segment', 'in-process', 'json'])(
  'pricing usage and metadata remain coherent across %s',
  (mode) => {
    for (const spanFirst of [true, false])
      for (const responseId of ['r', undefined])
        for (const field of ['agentName', 'callPurpose', 'fallbackUsed', 'byok'] as const) {
          let inject = false;
          const enriched = field === 'agentName' || field === 'callPurpose' ? 'planner' : true;
          const first: LlmCall = {
            provider: 'openai',
            model: 'gpt-4o',
            responseId: 'r',
            integration: spanFirst ? 'tracing' : 'openai',
            inputTokens: spanFirst ? 10 : 100,
            startedAt: 100,
            endedAt: 110,
          };
          const a = setup({
            emitLlmCalls: true,
            credits(c) {
              if (inject) {
                inject = false;
                i.recordCall({ ...first, [field]: enriched });
              }
              return c.inputTokens * c.callCount * (c[field] === enriched ? 2 : 1);
            },
          });
          let i = startInteraction({ userId: 'u' });
          if (mode === 'segment') i.recordCall(first);
          else {
            const track = a.track.bind(a);
            a.track = (m) => {
              track(m);
              if (m.properties?.response_status === 'paused') i.recordCall(first);
            };
            const snapshot = i.pause();
            a.track = track;
            if (mode === 'json')
              i = startInteraction({ resume: JSON.parse(JSON.stringify(snapshot)) });
            else i.resume();
          }
          inject = true;
          i.recordCall({
            ...first,
            responseId,
            integration: spanFirst ? 'openai' : 'tracing',
            inputTokens: spanFirst ? 100 : 10,
            callCount: 2,
          });
          i.end();
          const p = a.named('ai_response_received').at(-1)!.properties;
          expect(p, `${spanFirst}/${responseId ?? 'window'}/${field}`).toMatchObject({
            total_input_tokens: 100,
            llm_call_count: 2,
            total_credits: 400,
          });
        }
  },
);

it('final pricing retries are bounded and omit unstable credits', () => {
  let armed = false;
  let attempts = 0;
  const a = setup({
    emitLlmCalls: true,
    credits(c) {
      if (armed && c.inputTokens === 100) {
        attempts++;
        i.recordCall({ ...span, responseId: 'unstable', inputTokens: 10, byok: !c.byok });
      }
      return c.inputTokens * (c.byok ? 2 : 1);
    },
  });
  const i = startInteraction({ userId: 'u' });
  i.recordCall({ ...span, responseId: 'unstable', inputTokens: 10 });
  armed = true;
  i.recordCall({ ...span, integration: 'openai', responseId: 'unstable', inputTokens: 100 });
  i.end();
  expect(attempts).toBe(3);
  expect(segments(a).at(-1)).not.toHaveProperty('total_credits');
  expect(a.named('ai_llm_response_received').at(-1)?.properties).not.toHaveProperty('credits');
});

it.each(['agentName', 'callPurpose', 'fallbackUsed', 'byok'] as const)(
  'repeat pricing retries after authoritative usage replaces its basis (%s)',
  (field) => {
    let armed = false;
    const enriched = field === 'agentName' || field === 'callPurpose' ? 'planner' : true;
    const a = setup({
      emitLlmCalls: true,
      credits(c) {
        if (armed && c.inputTokens === 10) {
          armed = false;
          i.recordCall({
            ...span,
            integration: 'openai',
            responseId: 'replacement',
            model: 'gpt-4o-2024-08-06',
            inputTokens: 100,
            callCount: 2,
          });
        }
        return c.inputTokens * c.callCount * (c[field] === enriched ? 2 : 1);
      },
    });
    const i = startInteraction({ userId: 'u' });
    i.recordCall({ ...span, model: 'gpt-4o', responseId: 'replacement', inputTokens: 10 });
    armed = true;
    i.recordCall({
      ...span,
      model: 'gpt-4o',
      responseId: 'replacement',
      inputTokens: 10,
      [field]: enriched,
    });
    i.end();
    expect(segments(a).at(-1)).toMatchObject({
      total_input_tokens: 100,
      llm_call_count: 2,
      total_credits: 400,
    });
  },
);

it.each(['segment', 'in-process', 'json'])(
  'aggregate twin pricing retains wrapper flags (%s)',
  (mode) => {
    for (const field of ['byok', 'fallbackUsed'] as const)
      for (const responseId of ['flags', undefined])
        for (const context of [false, true]) {
          const a = setup({
            emitLlmCalls: true,
            credits: (c) => c.inputTokens * c.callCount * (c[field] ? 2 : 1),
          });
          const i = reviewPending(a, mode, (i) =>
            i.recordCall({
              ...span,
              integration: 'openai',
              responseId,
              inputTokens: 100,
              [field]: true,
            }),
          );
          const report = { ...span, responseId, inputTokens: 10, callCount: 2 };
          if (context) withCallDetails({ [field]: false }, () => i.recordCall(report));
          else i.recordCall({ ...report, [field]: false });
          i.end();
          expect(segments(a).at(-1)).toMatchObject({
            total_input_tokens: 100,
            llm_call_count: 2,
            total_credits: 400,
          });
          expect(
            a.named('ai_llm_response_received').at(-1)?.properties[
              field === 'byok' ? 'byok' : 'fallback_used'
            ],
          ).toBe(true);
        }
  },
);

it.each(['segment', 'in-process', 'json'])(
  'calls detached by pause publish their own pricing metadata (%s)',
  (mode) => {
    for (const responseId of ['detached', undefined])
      for (const ownFlags of [undefined, false]) {
        let armed = false;
        const a = setup({
          emitLlmCalls: true,
          credits(c) {
            if (armed) {
              armed = false;
              i.pause();
            }
            return c.callPurpose === 'new-purpose' &&
              c.byok === ownFlags &&
              c.fallbackUsed === ownFlags
              ? 7
              : 2;
          },
        });
        const i = reviewPending(a, mode, (i) =>
          i.recordCall({
            ...span,
            responseId,
            usageKnown: false,
            callPurpose: 'old-purpose',
            byok: true,
            fallbackUsed: true,
          }),
        );
        armed = true;
        i.recordCall({
          ...span,
          integration: 'openai',
          responseId,
          inputTokens: 100,
          callPurpose: 'new-purpose',
          byok: ownFlags,
          fallbackUsed: ownFlags,
        });
        i.end();
        const event = a.named('ai_llm_response_received').at(-1)!.properties;
        expect(event).toMatchObject({ input_tokens: 100, credits: 7, call_purpose: 'new-purpose' });
        expect(event.byok).toBe(ownFlags);
        expect(event.fallback_used).toBe(ownFlags);
        expect(segments(a).reduce((n, p) => n + Number(p.total_input_tokens), 0)).toBe(100);
      }
  },
);

it.each(['started_ns', 'ended_ns', 'twin_matched', 'usage_unknown'])(
  'restore never reads a superseded alias %s',
  (key) => {
    const a = setup({ emitLlmCalls: true });
    const original = startInteraction({ userId: 'original' });
    const track = a.track.bind(a);
    a.track = (m) => {
      track(m);
      if (m.properties?.response_status === 'paused')
        original.recordCall({ ...span, responseId: 'aliases', inputTokens: 10 });
    };
    const snapshot = original.pause() as PausedInteraction & {
      pending_calls: Record<string, unknown>[];
    };
    a.track = track;
    const p = snapshot.pending_calls[0]!;
    // Force normalization through an independent legacy field, keeping this alias canonical.
    if (key === 'twin_matched') {
      p.usage_unknown = false;
      delete p.usage_known;
    } else {
      p.twin_matched = false;
      delete p.matched;
    }
    // RFC3339 forces timing normalization too, alongside the supported numeric form.
    p.started_at = new Date(Number(p.started_at)).toISOString();
    let reads = 0;
    Object.defineProperty(p, key, {
      enumerable: true,
      get() {
        reads++;
        throw new Error('superseded alias');
      },
    });
    const restored = startInteraction({ resume: snapshot });
    restored.end();
    expect(reads).toBe(0);
    expect(restored.id).toBe(original.id);
    expect(segments(a).at(-1)).toMatchObject({ total_input_tokens: 10 });
  },
);

it.each(['segment', 'in-process', 'json'] as const)(
  'reprices a call detached by a pause during a credits retry with its own metadata (%s)',
  (mode) => {
    let phase = 0;
    const a = setup({
      emitLlmCalls: true,
      credits: (c) => {
        // The wrapper's first attempt sees a nested repeat set BYOK; its retry pauses the run.
        if (phase === 1) {
          phase = 2;
          i.recordCall({ ...span, responseId: 'r1', inputTokens: 10, byok: true });
        } else if (phase === 2) {
          phase = 3;
          i.pause();
        }
        return c.inputTokens * c.callCount * (c.byok ? 2 : 1);
      },
    });
    let i = startInteraction({ userId: 'u' });
    const initial = () => i.recordCall({ ...span, responseId: 'r1', inputTokens: 10, byok: false });
    if (mode === 'segment') initial();
    else {
      const track = a.track.bind(a);
      a.track = (m) => {
        track(m);
        if (m.properties?.response_status === 'paused') initial();
      };
      const snapshot = i.pause();
      a.track = track;
      if (mode === 'json') i = startInteraction({ resume: portable(snapshot) });
      else i.resume();
    }
    phase = 1;
    i.recordCall({
      ...span,
      integration: 'openai',
      responseId: 'r1',
      inputTokens: 100,
      byok: false,
    });
    i.end();
    expect(a.named('ai_llm_response_received').at(-1)!.properties).toMatchObject({
      input_tokens: 100,
      byok: false,
      credits: 100,
    });
  },
);

it.each(['epoch-ms', 'rfc3339'])(
  'restored fractional timestamps preserve the twin matching boundary (%s)',
  (encoding) => {
    const a = setup({ emitLlmCalls: true });
    const snapshot = portable(crossSdk.snapshots.find((e) => e.written_by === 'node')!.snapshot);
    snapshot.pending_calls = [snapshot.pending_calls![0]!];
    const record = snapshot.pending_calls[0]!;
    record.started_at = encoding === 'epoch-ms' ? 100.25 : '1970-01-01T00:00:00.10025Z';
    record.ended_at = encoding === 'epoch-ms' ? 110.75 : '1970-01-01T00:00:00.11075Z';
    const i = startInteraction({ resume: snapshot });
    expect(i.id).toBe(snapshot.interaction_id);
    i.recordCall({
      ...span,
      model: 'example-model',
      integration: 'openai',
      inputTokens: 10,
      startedAt: 111.5,
      endedAt: 121.5,
    });
    i.end();
    expect(segments(a).at(-1)).toMatchObject({ llm_call_count: 1, total_input_tokens: 10 });
    expect(a.named('ai_llm_response_received')).toHaveLength(1);
  },
);
