// Runs that pause more than once (pause / resume, in process and from a snapshot) and ai_task_started.
import { afterEach, describe, expect, it, vi } from 'vitest';
import { readFileSync } from 'node:fs';
import {
  aiContext,
  trackAction,
  trackLimitReached,
  aiInteraction,
  aiTask,
  shutdown,
  flush,
  startInteraction,
  type PausedInteraction,
} from '../src/index.ts';
import { openInteraction } from '../src/core/interaction.ts';
import { state } from '../src/core/state.ts';
import { MAX_PROPERTIES_BYTES } from '../src/core/emit.ts';
import { RudderStackCallbackHandler } from '../src/langchain/index.ts';
import { captureWarnings, setup } from './helpers.ts';

const call = { provider: 'openai', model: 'gpt-4o-mini', inputTokens: 10, outputTokens: 2 };
const last = (analytics: ReturnType<typeof setup>) =>
  analytics.named('ai_response_received').at(-1)!.properties;

it.each([false, true])('restores the shared pending usage snapshot (unpriced=%s)', (unpriced) => {
  const rule = vi.fn(() => {
    throw new Error('portable outcome must bypass rules');
  });
  const analytics = setup({
    emitLlmCalls: true,
    toolBreakdown: true,
    eventRules: {
      tools: {
        'late-tool': { event: 'Late', when: rule, properties: rule },
        'overflow-tool': 'Overflow',
      },
    },
  });
  const fixture = JSON.parse(
    readFileSync(
      new URL('../spec/fixtures/pause-pending-usage-v0.1.json', import.meta.url),
      'utf8',
    ),
  ) as {
    snapshot: PausedInteraction;
    expected: Record<string, unknown>;
  };
  if (unpriced) {
    fixture.snapshot.pending_calls![0]!.unpriced = true;
    delete fixture.expected.total_cost_usd;
    delete fixture.expected.total_cost_source;
  }
  const i = startInteraction({ resume: fixture.snapshot });
  expect(analytics.events).toHaveLength(0);
  expect(i.recordCall({ ...call, responseId: 'late' })).toBe(false);
  i.end();
  expect(last(analytics)).toMatchObject(fixture.expected);
  expect(analytics.one('Late').properties).toMatchObject({
    result_kind: 'list',
    result_size_bytes: 42,
  });
  expect(analytics.named('Overflow')).toHaveLength(0);
  expect(rule).not.toHaveBeenCalled();
  if (unpriced) expect(last(analytics).total_cost_usd).toBeUndefined();
  expect(analytics.named('ai_llm_response_received')).toHaveLength(0);
});

it.each(['finalizer', 'redactor'])('returns immediately on %s pause reentry', (source) => {
  const nested: Array<PausedInteraction | undefined> = [];
  const reenter = () => {
    nested.push(i.pause());
    i.recordCall({ ...call, responseId: 'buffered' });
  };
  const analytics = setup({
    captureContent: true,
    redact: (text) => {
      if (source === 'redactor') reenter();
      return text;
    },
  });
  const i = startInteraction({ userId: 'u', emitPrompt: false });
  if (source === 'finalizer') i.beforeEnd(reenter);
  const snapshot = i.pause({ responseText: 'approval' });
  expect(nested).toEqual([undefined]);
  expect(snapshot?.seen_response_ids).toEqual([['openai', 'buffered']]);
  expect(last(analytics).llm_call_count).toBe(1);
});

it.each([false, true])(
  'carries writes during pause delivery into the next segment (restore=%s)',
  (restore) => {
    const analytics = setup();
    let i = startInteraction({ userId: 'u' });
    i.recordCall({ ...call, responseId: 'first' });
    const track = analytics.track.bind(analytics);
    let delivered = false;
    analytics.track = (message) => {
      track(message);
      if (
        message.event === 'ai_response_received' &&
        message.properties?.response_status === 'paused'
      ) {
        delivered = true;
        expect(i.recordCall({ ...call, inputTokens: 5, responseId: 'late', costUsd: 0.01 })).toBe(
          true,
        );
        i.recordToolCall(1, [{ name: 'late-tool', id: 'late-tool' }]);
      }
    };
    const snapshot = i.pause();
    expect(delivered).toBe(true);
    expect(snapshot?.seen_response_ids).toEqual([
      ['openai', 'first'],
      ['openai', 'late'],
    ]);
    expect(i.pause()).toEqual(snapshot);
    if (restore)
      i = startInteraction({ resume: JSON.parse(JSON.stringify(snapshot)) as PausedInteraction });
    i.resume();
    expect(state.openInteractions.get(i.id)?.deref()).toBe(i);
    expect(i.recordCall({ ...call, responseId: 'late' })).toBe(false);
    i.end();
    const segments = analytics.named('ai_response_received').map((e) => e.properties);
    expect(segments.map((p) => p.llm_call_count)).toEqual([1, 1]);
    expect(segments.map((p) => p.total_tokens)).toEqual([12, 7]);
    expect(segments.map((p) => p.tool_call_count)).toEqual([0, 1]);
    expect(segments[1]?.total_cost_usd).toBe(0.01);
  },
);

it('marks a hinted pause before adapter finalization and end reentry', () => {
  const analytics = setup();
  const i = startInteraction({ userId: 'u' });
  i.hintOutcome('paused', undefined, 'approval');
  i.beforeEnd(() => {
    i.recordCall(call);
    i.end({ status: 'error' });
  });
  i.end();
  expect(i.paused && !i.ended).toBe(true);
  expect(analytics.named('ai_response_received')).toHaveLength(1);
  expect(last(analytics)).toMatchObject({
    response_status: 'paused',
    pause_reason: 'approval',
    llm_call_count: 1,
  });
});

it('keeps a pause requested by a finalizer when end() has no explicit status', () => {
  const analytics = setup();
  const i = startInteraction({ userId: 'u' });
  i.recordCall(call);
  i.beforeEnd(() => i.pause({ reason: 'approval' }));
  i.end();
  expect(i.paused && !i.ended).toBe(true);
  expect(analytics.named('ai_response_received').map((e) => e.properties.response_status)).toEqual([
    'paused',
  ]);
  i.resume();
  i.end();
  expect(last(analytics)).toMatchObject({ response_status: 'success', pause_count: 1 });
});

it.each(['when', 'properties'] as const)(
  'refuses a pause requested by a declared-tool %s callback when end() has no explicit status',
  (hook) => {
    const analytics = setup({
      eventRules: {
        tools: {
          lookup: {
            event: 'lookup_done',
            when: () => {
              if (hook === 'when') i.pause({ reason: 'approval' });
              return true;
            },
            properties: () => {
              if (hook === 'properties') i.pause({ reason: 'approval' });
              return {};
            },
          },
        },
      },
    });
    const i = startInteraction({ userId: 'u' });
    i.recordCall(call);
    i.recordToolCall(1, [{ id: 'tool', name: 'lookup' }]);
    i.end();
    expect(i.ended && !i.paused).toBe(true);
    expect(
      analytics.named('ai_response_received').map((e) => e.properties.response_status),
    ).toEqual(['success']);
    i.resume();
    i.end();
    expect(last(analytics)).toMatchObject({ response_status: 'success' });
  },
);

it('lets an explicit error status end a run its finalizer paused', () => {
  const analytics = setup();
  const i = startInteraction({ userId: 'u' });
  i.beforeEnd(() => i.pause());
  i.end({ status: 'error' });
  expect(i.ended).toBe(true);
  expect(last(analytics)).toMatchObject({ response_status: 'error' });
});

it('re-arms one LangChain handler across buffered pause segments', () => {
  const analytics = setup();
  const handler = new RudderStackCallbackHandler();
  const i = startInteraction({ userId: 'u' });
  for (const runId of ['first', 'second']) {
    i.run(() => {
      handler.handleChatModelStart({ lc: 1, type: 'not_implemented', id: [] }, [[]], runId);
      handler.handleLLMNewToken('', undefined, runId, undefined, undefined, {
        chunk: {
          message: { usage_metadata: { input_tokens: 10, output_tokens: 2, total_tokens: 12 } },
        },
      });
    });
    i.pause();
    i.resume();
  }
  i.end();
  const segments = analytics.named('ai_response_received').map((e) => e.properties);
  expect(segments.map((p) => p.llm_call_count)).toEqual([1, 1, 0]);
  expect(segments.map((p) => p.total_tokens)).toEqual([12, 12, 0]);
});

it('does not hand off an unfinished snapshot during synchronous hook reentry', () => {
  setup();
  const i = startInteraction({ userId: 'u' });
  let nested: PausedInteraction | undefined;
  i.beforeEnd(() => {
    nested = i.pause();
    i.recordCall({ ...call, responseId: 'buffered' });
  });
  const snapshot = i.pause();
  expect(nested).toBeUndefined();
  expect(snapshot?.seen_response_ids).toEqual([['openai', 'buffered']]);
  expect(i.pause()).toEqual(snapshot);
});

it('orders lone surrogates as UTF-16 code units through JSON restoration', () => {
  setup();
  const i = startInteraction({ userId: 'u' });
  for (const responseId of ['\ue000', '\u{10000}', '\ud800', 'a', '\udfff'])
    i.recordCall({ ...call, responseId });
  const snapshot = JSON.parse(JSON.stringify(i.pause())) as PausedInteraction;
  expect(snapshot.seen_response_ids?.map((pair) => pair[1])).toEqual([
    'a',
    '\ud800',
    '\u{10000}',
    '\udfff',
    '\ue000',
  ]);
  expect(startInteraction({ resume: snapshot }).pause()?.seen_response_ids).toEqual(
    snapshot.seen_response_ids,
  );
});

it('persists provider/response ID pairs in shared snapshot order', () => {
  setup();
  const fixture = JSON.parse(
    readFileSync(new URL('../spec/fixtures/pause-snapshot-v0.1.json', import.meta.url), 'utf8'),
  ) as { calls: Array<[string, string]>; seen_response_ids: Array<[string, string]> };
  const i = startInteraction({ userId: 'u' });
  for (const [provider, responseId] of fixture.calls)
    i.recordCall({ ...call, provider, responseId });
  const snapshot = JSON.parse(JSON.stringify(i.pause())) as PausedInteraction;
  expect(snapshot.seen_response_ids).toEqual(fixture.seen_response_ids);
  const resumed = startInteraction({ resume: snapshot });
  expect(resumed.pause()?.seen_response_ids).toEqual(fixture.seen_response_ids);
});

afterEach(() => {
  vi.useRealTimers();
});

it.each(['tracing', 'unknown-usage'] as const)(
  'emits a pending %s call exactly once after JSON restoration',
  (source) => {
    const analytics = setup({ emitLlmCalls: true });
    const i = startInteraction({ userId: 'u', emitPrompt: false });
    const track = analytics.track.bind(analytics);
    analytics.track = (message) => {
      track(message);
      if (message.properties?.response_status === 'paused')
        i.recordCall({
          ...call,
          integration: source === 'tracing' ? 'tracing' : 'openai',
          usageKnown: source !== 'unknown-usage',
          startedAt: 100,
          endedAt: 200,
        });
    };
    const snapshot = JSON.parse(JSON.stringify(i.pause())) as PausedInteraction;
    expect(snapshot.pending_calls).toHaveLength(1);
    expect(analytics.named('ai_llm_response_received')).toHaveLength(0);
    const resumed = startInteraction({ resume: snapshot });
    resumed.resume();
    resumed.end();
    resumed.end();
    expect(analytics.named('ai_response_received').map((e) => e.properties.llm_call_count)).toEqual(
      [0, 1],
    );
    expect(last(analytics)).toMatchObject({ total_input_tokens: 10, total_output_tokens: 2 });
    expect(analytics.one('ai_llm_response_received').properties).toMatchObject({
      input_tokens: 10,
      output_tokens: 2,
    });
  },
);

it.each(['openai', 'tracing'] as const)(
  'deduplicates pending adapter/span twins after JSON restoration (first=%s)',
  (first) => {
    const run = (restore: boolean) => {
      const analytics = setup();
      let i = startInteraction({ userId: 'u', emitPrompt: false });
      const pending = {
        ...call,
        inputTokens: 5,
        startedAt: 100,
        endedAt: 200,
        integration: first,
      };
      const track = analytics.track.bind(analytics);
      analytics.track = (message) => {
        track(message);
        if (message.properties?.response_status === 'paused') i.recordCall(pending);
      };
      const snapshot = i.pause();
      if (restore)
        i = startInteraction({ resume: JSON.parse(JSON.stringify(snapshot)) as PausedInteraction });
      i.resume();
      const accepted = i.recordCall({
        ...pending,
        integration: first === 'openai' ? 'tracing' : 'openai',
      });
      // Once matched, a third report is a new call; a nonoverlapping window is too.
      const third = i.recordCall(pending);
      const separate = i.recordCall({ ...pending, startedAt: 300, endedAt: 400 });
      i.end();
      return {
        accepted,
        third,
        separate,
        calls: last(analytics).llm_call_count,
        tokens: last(analytics).total_tokens,
      };
    };
    const expected = run(false);
    expect(expected).toEqual({
      accepted: first === 'tracing',
      third: true,
      separate: true,
      calls: 3,
      tokens: 21,
    });
    expect(run(true)).toEqual(expected);
  },
);

it.each([false, true])(
  'restores pending span matching and partial usage (matched=%s)',
  (matched) => {
    const run = (restore: boolean) => {
      const analytics = setup();
      let i = startInteraction({ userId: 'u', emitPrompt: false });
      const pending = { ...call, startedAt: 100, endedAt: 200, inputTokens: 5 };
      const track = analytics.track.bind(analytics);
      analytics.track = (message) => {
        track(message);
        if (message.properties?.response_status !== 'paused') return;
        i.recordCall({
          ...pending,
          inputTokens: 0,
          outputTokens: 0,
          integration: 'openai',
          usageKnown: false,
        });
        if (matched) i.recordCall({ ...pending, integration: 'tracing' });
      };
      const snapshot = i.pause();
      if (restore)
        i = startInteraction({ resume: JSON.parse(JSON.stringify(snapshot)) as PausedInteraction });
      i.resume();
      const accepted = i.recordCall({ ...pending, integration: 'tracing' });
      i.end();
      return {
        accepted,
        calls: last(analytics).llm_call_count,
        tokens: last(analytics).total_tokens,
        cost: last(analytics).total_cost_usd,
      };
    };
    const expected = run(false);
    expect(expected).toMatchObject({
      accepted: matched,
      calls: matched ? 2 : 1,
      tokens: matched ? 14 : 7,
    });
    expect(run(true)).toEqual(expected);
  },
);

it('emits declared events for tools added by a pause redactor before clearing them', () => {
  const analytics = setup({
    captureContent: true,
    toolBreakdown: true,
    redact: (text) => {
      // With an ID the pause would wait on it; without one it is counted now.
      i.recordToolCall(1, [{ name: 'lookup' }]);
      return text;
    },
    eventRules: {
      tools: {
        lookup: {
          event: 'lookup_done',
          properties: () => {
            i.recordCall(call);
            return {};
          },
        },
      },
    },
  });
  const i = startInteraction({ userId: 'u', emitPrompt: false });
  i.pause({ responseText: 'approval' });
  expect(analytics.names()).toEqual(['lookup_done', 'ai_response_received']);
  expect(analytics.one('lookup_done').properties).toMatchObject({ tool_status: 'unknown' });
  expect(last(analytics).tool_call_count).toBe(1);
  expect(last(analytics).total_tokens).toBe(12);
  i.resume();
  i.end();
  expect(last(analytics).tool_call_count).toBe(0);
  expect(analytics.named('lookup_done')).toHaveLength(1);
});

it('preserves outcome and integration in JSON snapshots across empty segments', () => {
  const analytics = setup();
  const i = startInteraction({ userId: 'u', emitPrompt: false });
  i.setOutcome('escalated');
  i.recordCall({ ...call, integration: 'openai' });
  const snapshot = JSON.parse(JSON.stringify(i.pause())) as PausedInteraction;
  const restored = startInteraction({ resume: snapshot });
  const second = JSON.parse(JSON.stringify(restored.pause())) as PausedInteraction;
  startInteraction({ resume: second }).end();
  expect(analytics.named('ai_response_received').map((e) => e.properties.outcome)).toEqual([
    'escalated',
    'escalated',
    'escalated',
  ]);
  expect(analytics.integrations()).toEqual(['openai', 'openai', 'openai']);
});

it.each(['finalizer', 'redactor'])('starts paused time after the %s completes', (source) => {
  vi.useFakeTimers();
  const analytics = setup({
    captureContent: true,
    redact: (text) => {
      if (source === 'redactor') vi.advanceTimersByTime(1000);
      return text;
    },
  });
  const i = startInteraction({ userId: 'u', emitPrompt: false });
  if (source === 'finalizer') i.beforeEnd(() => vi.advanceTimersByTime(1000));
  const snapshot = i.pause({ responseText: 'approval' });
  expect(snapshot?.paused_at).toBe(Date.now());
  expect(last(analytics).latency_ms).toBe(1000);
  vi.advanceTimersByTime(250);
  i.resume();
  i.end();
  expect(last(analytics).total_paused_ms).toBe(250);
  expect(last(analytics).latency_ms).toBe(0);
});

it('remains resumable when a finalizer first supplies a paused outcome', () => {
  const analytics = setup();
  const i = startInteraction({ userId: 'u', emitPrompt: false });
  i.beforeEnd(() => i.hintOutcome('paused', undefined, 'approval'));
  i.end();
  expect(i.paused && !i.ended).toBe(true);
  i.resume();
  expect(i.recordCall(call)).toBe(true);
  i.end();
  expect(analytics.named('ai_response_received').map((e) => e.properties.response_status)).toEqual([
    'paused',
    'success',
  ]);
});

describe('pause', () => {
  it('returns a JSON snapshot of the paused run', () => {
    setup();
    const interaction = startInteraction({
      userId: 'u',
      conversationId: 'c',
      feature: 'f',
      accountId: 'acme',
      intent: 'refund',
      traceId: 't',
    });
    interaction.recordCall(call);
    const paused = interaction.pause({ reason: 'approval' });
    expect(paused).toEqual({
      pause_token: expect.any(String),
      interaction_id: interaction.id,
      conversation_id: 'c',
      user_id: 'u',
      feature: 'f',
      trigger: 'user',
      account_id: 'acme',
      intent: 'refund',
      trace_id: 't',
      pause_count: 1,
      total_paused_ms: 0,
      paused_at: expect.any(Number),
      report_count: 0,
      successful_call_sequence: 0,
      pending_compactions: 0,
    });
    expect(JSON.parse(JSON.stringify(paused))).toEqual(paused);
    expect(interaction.paused).toBe(true);
    expect(interaction.ended).toBe(false);
    interaction.end();
  });

  it('sends the response text and extra properties on the paused event', () => {
    const analytics = setup({ captureContent: true });
    const interaction = startInteraction({ userId: 'u' });
    interaction.pause({
      reason: 'human_input',
      responseText: 'Which account?',
      extraProperties: { step: 'ask', response_status: 'success' },
    });
    expect(analytics.response()).toMatchObject({
      response_status: 'paused',
      pause_reason: 'human_input',
      response_text: 'Which account?',
      step: 'ask',
    });
    interaction.end();
  });

  it('takes the interaction off the open list, so the TTL and shutdown leave it paused', async () => {
    vi.useFakeTimers();
    const analytics = setup({ limits: { interactionTtlMs: 1000, maxOpenInteractions: 1000 } });
    const interaction = startInteraction({ userId: 'u' });
    interaction.pause();
    expect(state.openInteractions.has(interaction.id)).toBe(false);
    vi.advanceTimersByTime(1001);
    startInteraction({ userId: 'u' }).end();
    await shutdown();
    expect(interaction.ended).toBe(false);
    expect(
      analytics.named('ai_response_received').map((e) => e.properties.response_status),
    ).toEqual(['paused', 'success']);
    interaction.resume();
    expect(state.openInteractions.has(interaction.id)).toBe(true);
    interaction.end();
  });

  it('leaves the run paused when the aiInteraction or aiTask body returns', async () => {
    const analytics = setup();
    const a = await aiInteraction({ userId: 'u' }, (i) => {
      i.pause();
      return i;
    });
    const t = await aiTask('job', {}, (i) => {
      i.pause();
      return i;
    });
    expect([a.ended, t.ended]).toEqual([false, false]);
    expect(analytics.named('ai_response_received')).toHaveLength(2);
  });

  it('ends a paused run when its body throws', async () => {
    const analytics = setup();
    await expect(
      aiInteraction({ userId: 'u' }, (i) => {
        i.pause();
        throw new Error('boom');
      }),
    ).rejects.toThrow('boom');
    expect(last(analytics)).toMatchObject({
      response_status: 'error',
      error_type: 'app_error',
      pause_count: 1,
    });
  });

  it('counts paused time between segments, not in latency', () => {
    vi.useFakeTimers();
    const analytics = setup();
    const interaction = startInteraction({ userId: 'u' });
    interaction.pause();
    vi.advanceTimersByTime(5000);
    interaction.resume();
    interaction.recordCall(call);
    interaction.end();
    const final = last(analytics);
    expect(final.total_paused_ms).toBeGreaterThanOrEqual(5000);
    expect(final.latency_ms).toBeLessThan(5000);
  });
});

describe('resume from a snapshot', () => {
  it('continues the same interaction with the snapshot identity and counters', () => {
    vi.useFakeTimers();
    const analytics = setup();
    const first = startInteraction({ userId: 'u', conversationId: 'c', taskName: 'loop' });
    first.recordCall(call);
    const paused = JSON.parse(JSON.stringify(first.pause())) as PausedInteraction;
    vi.advanceTimersByTime(3000);
    const resumed = startInteraction({ resume: paused, userId: 'other', promptText: 'ignored' });
    expect(resumed.id).toBe(first.id);
    resumed.recordCall(call);
    resumed.end();
    expect(analytics.named('ai_user_prompt_created')).toHaveLength(1);
    const final = last(analytics);
    expect(analytics.named('ai_response_received').at(-1)?.userId).toBe('u');
    expect(final).toMatchObject({
      interaction_id: first.id,
      conversation_id: 'c',
      task_name: 'loop',
      pause_count: 1,
      llm_call_count: 1,
    });
    expect(final.total_paused_ms).toBeGreaterThanOrEqual(3000);
  });

  it('starts a fresh interaction, with a warning, from an unusable snapshot', async () => {
    setup();
    let interaction: ReturnType<typeof startInteraction> | undefined;
    const warnings = await captureWarnings(() => {
      interaction = startInteraction({
        userId: 'u',
        resume: { pause_count: 1 } as unknown as PausedInteraction,
      });
    });
    expect(interaction!.id).toMatch(/^[0-9a-f-]{36}$/);
    expect(warnings.join('\n')).toContain('resume');
    interaction!.end();
  });
});

describe('ai_task_started', () => {
  it('is off by default', async () => {
    const analytics = setup();
    await aiTask('job', {}, () => undefined);
    expect(analytics.named('ai_task_started')).toHaveLength(0);
  });

  it('is sent when a task starts, before its answer', async () => {
    const analytics = setup({ emitTaskStarted: true });
    await aiTask('job', { triggerSource: 'schedule', accountId: 'acme' }, () => {
      expect(analytics.named('ai_task_started')).toHaveLength(1);
    });
    expect(analytics.one('ai_task_started').properties).toEqual({
      conversation_id: expect.any(String),
      interaction_id: expect.any(String),
      account_id: 'acme',
      trigger_source: 'schedule',
      task_name: 'job',
    });
  });
});

it('end with paused status remains resumable and counts each segment once', () => {
  const analytics = setup();
  const i = startInteraction({ userId: 'u' });
  for (let n = 0; n < 2; n++) {
    i.recordCall({ ...call, costUsd: 0.01 });
    expect(i.end({ status: 'paused', pauseReason: 'approval' })).toMatchObject({
      response_status: 'paused',
    });
    expect(i.paused).toBe(true);
    expect(i.ended).toBe(false);
    i.resume();
  }
  i.recordCall({ ...call, costUsd: 0.01 });
  i.end();
  const segments = analytics.named('ai_response_received').map((e) => e.properties);
  expect(segments.map((p) => p.response_status)).toEqual(['paused', 'paused', 'success']);
  expect(segments.map((p) => p.llm_call_count)).toEqual([1, 1, 1]);
  expect(segments.map((p) => p.total_cost_usd)).toEqual([0.01, 0.01, 0.01]);
  expect(segments.map((p) => p.interaction_id)).toEqual([i.id, i.id, i.id]);
  expect(segments[2]).toMatchObject({ pause_count: 2, total_paused_ms: expect.any(Number) });
});

it('a resume never inherits a different actor or account from context', () => {
  const analytics = setup();
  const first = startInteraction({ anonymousId: 'visitor' });
  const snapshot = first.pause()!;
  aiContext({ userId: 'other', accountId: 'other-account', feature: 'other-feature' }, () => {
    const resumed = startInteraction({ resume: snapshot });
    resumed.end();
  });
  const final = analytics.named('ai_response_received').at(-1)!;
  expect(final.userId).toBeUndefined();
  expect(final.anonymousId).toBe('visitor');
  expect(final.properties).not.toHaveProperty('account_id');
  expect(final.properties).not.toHaveProperty('feature');
});

it('rejects snapshots without pause timestamps and counters', async () => {
  setup();
  const first = startInteraction({ userId: 'u' });
  let resumed: ReturnType<typeof startInteraction> | undefined;
  const warnings = await captureWarnings(() => {
    resumed = startInteraction({
      userId: 'u',
      resume: {
        interaction_id: first.id,
        conversation_id: first.conversationId,
      } as PausedInteraction,
    });
  });
  expect(resumed!.id).not.toBe(first.id);
  expect(warnings.every((w) => w.includes('resume'))).toBe(true);
  first.end();
  resumed!.end();
});

it('masks a paused response exactly once', () => {
  const seen: string[] = [];
  setup({
    captureContent: true,
    redact: (text) => {
      seen.push(text);
      return text;
    },
  });
  const interaction = startInteraction({ userId: 'u', emitPrompt: false });
  interaction.end({ status: 'paused', responseText: 'Approve refund?' });
  expect(seen).toEqual(['Approve refund?']);
});

it.each([false, true])('deduplicates across pauses (JSON restore: %s)', (restore) => {
  const analytics = setup();
  let i = startInteraction({ userId: 'u' });
  const reported = { ...call, responseId: 'same', costUsd: 0.01 };
  i.recordCall(reported);
  for (let n = 0; n < 2; n++) {
    const snapshot = JSON.parse(JSON.stringify(i.pause())) as PausedInteraction;
    if (restore) i = startInteraction({ resume: snapshot });
    else i.resume();
    expect(i.recordCall(reported)).toBe(false);
  }
  i.recordCall({ ...reported, responseId: 'fresh' });
  i.end();
  const segments = analytics.named('ai_response_received').map((e) => e.properties);
  expect(segments.map((p) => p.llm_call_count)).toEqual([1, 0, 1]);
  expect(segments.map((p) => p.total_tokens)).toEqual([12, 0, 12]);
  expect(segments.map((p) => p.total_cost_usd)).toEqual([0.01, undefined, 0.01]);
});

it.each([false, true])(
  'flushes adapter finalization before a pause snapshot (via end: %s)',
  (viaEnd) => {
    const analytics = setup();
    const i = startInteraction({ userId: 'u' });
    const done = i.streamOpened();
    i.endAfterStreams();
    const finalize = vi.fn(() => {
      i.recordCall(call);
      done();
      i.end({ status: 'error' });
    });
    i.beforeEnd(finalize);
    if (viaEnd) i.end({ status: 'paused' });
    const snapshot = JSON.parse(JSON.stringify(i.pause())) as PausedInteraction;
    expect(finalize).toHaveBeenCalledTimes(1);
    expect(last(analytics).llm_call_count).toBe(1);
    expect(i.paused && !i.ended).toBe(true);
    const resumed = startInteraction({ resume: snapshot });
    resumed.end();
    expect(last(analytics).llm_call_count).toBe(0);
  },
);

it.each(['iterable', 'readable', 'response'] as const)(
  'keeps a paused %s stream resumable on completion',
  async (kind) => {
    const analytics = setup();
    const i = startInteraction({ userId: 'u' });
    if (kind === 'iterable') {
      const bound = i.bind(
        (async function* () {
          i.pause();
          yield 'approval';
        })(),
      );
      for await (const _ of bound);
    } else {
      const stream = new ReadableStream<string>({
        start(c) {
          i.pause();
          c.enqueue('approval');
          c.close();
        },
      });
      if (kind === 'readable') {
        for await (const _ of i.bind(stream));
      } else {
        i.bind(new Response(null));
      }
    }
    expect(i.paused && !i.ended).toBe(true);
    expect(analytics.named('ai_response_received')).toHaveLength(1);
    i.resume();
    i.end();
  },
);

it('marks pause before redactor reentry and ignores a nested end', () => {
  let observed = false;
  const analytics = setup({
    captureContent: true,
    redact: (text) => {
      observed = i.paused;
      i.end({ status: 'error' });
      i.pause();
      return text;
    },
  });
  const i = startInteraction({ userId: 'u', emitPrompt: false });
  i.recordCall(call);
  i.pause({ responseText: 'approval' });
  expect(observed).toBe(true);
  expect(i.paused && !i.ended).toBe(true);
  expect(analytics.named('ai_response_received')).toHaveLength(1);
  expect(last(analytics)).toMatchObject({ response_status: 'paused', llm_call_count: 1 });
});

it.each(['ttl_expired', 'shutdown'] as const)('rechecks pause after %s selection', (endReason) => {
  const analytics = setup();
  const i = startInteraction({ userId: 'u' });
  const selected = [...state.openInteractions.values()].map((ref) => ref.deref()!);
  i.pause();
  for (const interaction of selected) interaction.end({ status: 'incomplete', endReason });
  expect(i.paused && !i.ended).toBe(true);
  expect(analytics.named('ai_response_received')).toHaveLength(1);
});

it('applies client disconnection to a paused end', () => {
  const analytics = setup();
  const i = startInteraction({ userId: 'u' });
  i.end({ status: 'paused', clientDisconnected: true });
  expect(last(analytics).client_disconnected).toBe(true);
});

// Every synchronous hook runs in the pause flight; accepted usage belongs to one segment.
it.each([
  'onError-call',
  'onError-tool',
  'redactor',
  'finalizer',
  'when',
  'properties',
  'delivery',
])('allows all lifecycle operations from %s', (source) => {
  let entered = false;
  const results: unknown[] = [];
  const reenter = () => {
    if (entered) return;
    entered = true;
    results.push(i.pause(), i.end(), i.recordCall({ ...call, responseId: 'callback' }));
  };
  const analytics = setup({
    emitLlmCalls: true,
    captureContent: true,
    toolBreakdown: true,
    limits: { maxCallsPerInteraction: 1 },
    onError: () => {
      if (source.startsWith('onError')) reenter();
    },
    redact: (text) => {
      if (source === 'redactor') reenter();
      return text;
    },
    eventRules: {
      tools: {
        lookup: {
          event: 'lookup_done',
          when: () => {
            if (source === 'when') reenter();
            return true;
          },
          properties: () => {
            if (source === 'properties') reenter();
            return {};
          },
        },
      },
    },
  });
  const i = startInteraction({ userId: 'u', emitPrompt: false });
  i.recordCall({ ...call, responseId: 'initial' });
  // No ID: the pause does not wait on it, so its rules run at pause.
  i.recordToolCall(1, [{ name: 'lookup' }]);
  i.beforeEnd(() => {
    if (source === 'finalizer') reenter();
    if (source === 'onError-call') i.recordCall({ ...call, responseId: 'overflow' });
    if (source === 'onError-tool') i.recordToolCall(1, [{ id: 'overflow', name: 'other' }]);
  });
  const track = analytics.track.bind(analytics);
  analytics.track = (message) => {
    track(message);
    if (source === 'delivery' && message.event === 'ai_response_received') reenter();
  };
  const snapshot = i.pause({ responseText: 'approval' });
  expect(entered).toBe(true);
  expect(results).toEqual([undefined, undefined, true]);
  expect(snapshot).toBeDefined();
  i.resume();
  i.end();
  const segments = analytics.named('ai_response_received').map((e) => e.properties);
  expect(segments).toHaveLength(2);
  const calls = source === 'onError-call' ? 3 : 2;
  expect(segments.reduce((n, p) => n + Number(p.llm_call_count), 0)).toBe(calls);
  expect(segments.reduce((n, p) => n + Number(p.total_tokens), 0)).toBe(calls * 12);
  expect(analytics.named('ai_llm_response_received')).toHaveLength(calls);
  expect(analytics.named('lookup_done')).toHaveLength(1);
});

it.each(['classifier', 'evaluator'])(
  'allows lifecycle reentry from the background %s',
  async (source) => {
    let called = 0;
    const results: unknown[] = [];
    const reenter = () => {
      called++;
      results.push(i.pause(), i.end(), i.recordCall(call));
    };
    const analytics = setup({
      classifier:
        source === 'classifier'
          ? {
              classify: () => {
                reenter();
                return { intent: 'other', outcome: 'resolved' };
              },
            }
          : null,
      evaluator:
        source === 'evaluator'
          ? () => {
              reenter();
              return { evaluationName: 'quality', evaluator: 'code', scoreValue: 1 };
            }
          : null,
    });
    const i = startInteraction({ userId: 'u', emitPrompt: false });
    i.recordCall(call);
    i.end({ responseText: 'done' });
    await flush();
    expect(called).toBe(1);
    expect(results).toEqual([undefined, undefined, false]);
    expect(analytics.named('ai_response_received')).toHaveLength(1);
    expect(last(analytics).total_tokens).toBe(12);
    expect(
      analytics.named(
        source === 'classifier' ? 'ai_interaction_classified' : 'ai_interaction_scored',
      ),
    ).toHaveLength(1);
  },
);

it('classifies a resumed segment alike in process and after JSON restoration', async () => {
  const counts = [false, true].map(() => 0);
  for (const restore of [false, true]) {
    const analytics = setup({
      captureContent: true,
      classifier: {
        classify: () => {
          counts[Number(restore)]!++;
          return { intent: 'other', outcome: 'resolved' };
        },
      },
    });
    let i = startInteraction({ userId: 'u', emitPrompt: false, promptText: 'hello' });
    i.recordCall(call);
    const snapshot = i.pause({ responseText: 'approval?' });
    if (restore)
      i = startInteraction({ resume: JSON.parse(JSON.stringify(snapshot)) as PausedInteraction });
    i.resume();
    i.end();
    await flush();
    expect(analytics.named('ai_response_received')).toHaveLength(2);
  }
  expect(counts[1]).toBe(counts[0]);
});

it.each(['call', 'tool'])('publishes the capped %s before onError can pause', (kind) => {
  let snapshot: PausedInteraction | undefined;
  const analytics = setup({
    limits: { maxCallsPerInteraction: 1 },
    toolBreakdown: true,
    onError: () => {
      snapshot = i.pause();
    },
  });
  const i = startInteraction({ userId: 'u', emitPrompt: false });
  if (kind === 'call') {
    i.recordCall(call);
    i.recordCall(call);
  } else {
    // Ran already: the pause does not wait on it.
    i.recordToolCall(1, [{ id: 'a', name: 'a', error: false }]);
    i.recordToolCall(1, [{ id: 'b', name: 'b', error: false }]);
  }
  expect(snapshot).toBeDefined();
  expect(last(analytics)[kind === 'call' ? 'llm_call_count' : 'tool_call_count']).toBe(2);
  i.resume();
  i.end();
  expect(last(analytics)[kind === 'call' ? 'llm_call_count' : 'tool_call_count']).toBe(0);
});

it('serializes a folded call that is both last and last successful once', () => {
  const analytics = setup({ limits: { maxCallsPerInteraction: 1 } });
  const track = analytics.track.bind(analytics);
  const i = startInteraction({ userId: 'u', emitPrompt: false });
  // Calls reported while the pause is delivered stay pending in the snapshot.
  analytics.track = (message) => {
    track(message);
    if (
      message.event === 'ai_response_received' &&
      message.properties?.response_status === 'paused'
    ) {
      i.recordCall({ ...call, integration: 'openai', responseId: 'first' });
      i.recordCall({ ...call, integration: 'openai', responseId: 'folded' });
    }
  };
  const snapshot = portable(i.pause());
  expect(snapshot.pending_calls?.filter((p) => p.history_only)).toEqual([
    expect.objectContaining({ response_id: 'folded', last: true, last_ok: true }),
  ]);
  const resumed = startInteraction({ resume: snapshot });
  resumed.recordCall({
    ...call,
    integration: 'tracing',
    responseId: 'folded',
    finishReason: 'length',
  });
  resumed.end();
  expect(last(analytics)).toMatchObject({ response_status: 'incomplete', error_type: 'length' });
});

it('keeps pause in progress through synchronous delivery callbacks', () => {
  const analytics = setup();
  const i = startInteraction({ userId: 'u', emitPrompt: false });
  i.recordCall(call);
  const nested: Array<PausedInteraction | undefined> = [];
  const track = analytics.track.bind(analytics);
  analytics.track = (message) => {
    track(message);
    if (
      message.event === 'ai_response_received' &&
      message.properties?.response_status === 'paused'
    ) {
      nested.push(i.pause());
      i.end();
      expect(i.recordCall({ ...call, responseId: 'delivery' })).toBe(true);
      nested.push(i.pause());
    }
  };
  const snapshot = i.pause();
  expect(nested).toEqual([undefined, undefined]);
  expect(snapshot?.pending_calls).toHaveLength(1);
  expect(i.pause()).toEqual(snapshot);
  i.resume();
  i.end();
  expect(analytics.named('ai_response_received').map((e) => e.properties.llm_call_count)).toEqual([
    1, 1,
  ]);
});

const roundTrips = [1, 1000].flatMap((cap) =>
  [1, 3].flatMap((aggregate) =>
    [false, true].flatMap((failed) =>
      ['none', 'failure', 'success'].map((suffix) => ({ cap, aggregate, failed, suffix })),
    ),
  ),
);
it.each(roundTrips)(
  'preserves mixed emitted events across JSON restoration ($cap/$aggregate/$failed/$suffix)',
  ({ cap, aggregate, failed, suffix }) => {
    const run = (restore: boolean) => {
      const analytics = setup({
        emitLlmCalls: true,
        toolBreakdown: true,
        limits: { maxCallsPerInteraction: cap },
      });
      let i = startInteraction({
        userId: 'u',
        interactionId: 'round-trip',
        conversationId: 'conversation',
        emitPrompt: false,
      });
      i.recordCall({ ...call, responseId: 'first', costUsd: 0.01 });
      i.primaryModel('initial-choice', 'chosen');
      i.recordToolCall(1, [{ id: 'first-tool', name: 'first-tool' }]);
      const track = analytics.track.bind(analytics);
      let pauses = 0;
      analytics.track = (message) => {
        track(message);
        if (
          message.event !== 'ai_response_received' ||
          message.properties?.response_status !== 'paused'
        )
          return;
        pauses++;
        if (pauses !== 1) return;
        i.recordCall({
          ...call,
          model: 'actual',
          responseId: 'pending-a',
          callCount: aggregate,
          costUsd: 0.02,
        });
        i.recordCall({
          ...call,
          model: 'actual',
          responseId: 'pending-b',
          callCount: aggregate,
          costUsd: 0.03,
        });
        if (failed)
          i.recordCall({
            ...call,
            model: 'failed',
            responseId: 'pending-fail',
            errorType: 'api_error',
            costUsd: 0.04,
          });
        i.recordToolCall(1, [
          { id: 'pending-a', name: 'tool-a' },
          { id: 'pending-b', name: 'tool-b' },
        ]);
      };
      const snapshot = i.pause({ reason: 'approval' });
      if (restore)
        i = startInteraction({ resume: JSON.parse(JSON.stringify(snapshot)) as PausedInteraction });
      i.resume();
      i.primaryModel('override', 'chosen');
      // at the limit, current-segment IDs displace completed-segment history
      if (cap > 1) expect(i.recordCall({ ...call, responseId: 'first' })).toBe(false);
      if (suffix !== 'none')
        i.recordCall({
          ...call,
          model: 'later',
          responseId: 'suffix',
          ...(suffix === 'failure' ? { errorType: 'api_error' } : {}),
          costUsd: 0.05,
        });
      const second = i.pause({ reason: 'human_input' });
      if (restore)
        i = startInteraction({ resume: JSON.parse(JSON.stringify(second)) as PausedInteraction });
      i.resume();
      i.recordCall({ ...call, model: 'final', responseId: 'final', costUsd: 0.06 });
      i.recordToolCall(1, [{ id: 'final-tool', name: 'final-tool' }]);
      i.end();
      return analytics.events.map((e) => ({
        event: e.event,
        properties: Object.fromEntries(
          Object.entries(e.properties).filter(
            ([key]) => !['latency_ms', 'total_paused_ms'].includes(key),
          ),
        ),
      }));
    };
    const expected = run(false);
    const restored = run(true);
    expect(restored).toEqual(expected);
    const responses = restored.filter((e) => e.event === 'ai_response_received');
    expect(responses).toHaveLength(3);
    expect(responses[1]?.properties.primary_model).toBe(
      suffix === 'success' ? 'later' : 'override',
    );
    expect(responses[1]?.properties.primary_provider).toBe(
      suffix === 'success' ? 'openai' : 'chosen',
    );
  },
);

it('preserves stacked server fields through pending usage JSON restore', () => {
  const analytics = setup({ emitLlmCalls: true });
  const original = startInteraction({ userId: 'u', agentVersion: 'v2', variant: 'treatment' });
  const track = analytics.track.bind(analytics);
  analytics.track = (message) => {
    track(message);
    if (message.properties?.response_status !== 'paused') return;
    original.recordCall({
      ...call,
      credits: 0,
      callPurpose: 'planning',
      fallbackUsed: true,
      byok: false,
      startedAt: 100,
      endedAt: 125,
      firstTokenAt: 110,
    });
  };
  const snapshot = JSON.parse(JSON.stringify(original.pause())) as PausedInteraction;
  const restored = aiContext({ agentVersion: 'v3', variant: 'control' }, () =>
    startInteraction({ resume: snapshot }),
  );
  restored.end();
  expect(last(analytics)).toMatchObject({
    agent_version: 'v2',
    variant: 'treatment',
    total_credits: 0,
    usage_breakdown: [expect.objectContaining({ credits: 0, call_purpose: 'planning' })],
  });
  expect(snapshot.pending_calls).toEqual([
    expect.objectContaining({
      credits: 0,
      call_purpose: 'planning',
      fallback_used: true,
      byok: false,
      latency_ms: 25,
      time_to_first_token_ms: 10,
    }),
  ]);
});

describe('review regressions', () => {
  it('keeps accepted usage after refusing a credits callback pause', async () => {
    let active: ReturnType<typeof startInteraction>;
    const a = setup({
      credits: () => {
        active.pause();
        return 1;
      },
    });
    await aiInteraction({ userId: 'u' }, (i) => {
      active = i;
      i.recordCall(call);
    });
    expect(a.named('ai_response_received')).toHaveLength(1);
    expect(last(a)).toMatchObject({ llm_call_count: 1, total_credits: 1 });
  });
  it('deduplicates a call recorded and paused by its credits callback', async () => {
    let active: ReturnType<typeof startInteraction>;
    const a = setup({
      credits: () => {
        active.recordCall({ ...call, responseId: 'same', credits: 0 });
        active.pause();
        return 1;
      },
    });
    await aiInteraction({ userId: 'u' }, (i) => {
      active = i;
      expect(i.recordCall({ ...call, responseId: 'same' })).toBe(false);
    });
    expect(a.named('ai_response_received')).toHaveLength(1);
    expect(last(a).llm_call_count).toBe(1);
  });
  it('keeps a duplicate report from resuming a paused run', () => {
    const a = setup();
    const i = startInteraction({ userId: 'u' });
    i.recordCall({ ...call, responseId: 'same' });
    i.pause();
    expect(i.recordCall({ ...call, responseId: 'same' })).toBe(false);
    expect(i.paused).toBe(true);
    expect(a.named('ai_response_received')).toHaveLength(1);
  });
  it('emits compactions once per segment', () => {
    const a = setup();
    const i = startInteraction({ userId: 'u' });
    i.recordCompaction(2);
    i.pause();
    i.resume();
    i.recordCompaction();
    i.end();
    expect(a.named('ai_response_received').map((e) => e.properties.compaction_count)).toEqual([
      2, 1,
    ]);
  });
  it('captures tracing output on paused end', () => {
    const a = setup({ captureContent: true });
    const i = startInteraction({ userId: 'u' });
    i.recordCall({
      ...call,
      integration: 'tracing',
      outputText: 'approval text',
    });
    i.end({ status: 'paused' });
    expect(last(a).response_text).toBe('approval text');
  });
  it('restores confidence from JSON', () => {
    const a = setup();
    const i = startInteraction({ userId: 'u' });
    i.setConfidence('high');
    const snapshot = JSON.parse(JSON.stringify(i.pause()));
    startInteraction({ resume: snapshot }).end();
    expect(last(a).confidence).toBe('high');
  });
  it.each(['user', 'system'] as const)(
    'uses restored %s identity and scope in callbacks',
    async (trigger) => {
      const a = setup({ serverFeedback: true });
      const i = startInteraction({
        userId: 'saved',
        conversationId: 'saved-c',
        feature: 'saved-f',
        trigger,
      });
      const snapshot = JSON.parse(JSON.stringify(i.pause()));
      await aiContext(
        {
          userId: 'worker',
          conversationId: 'worker-c',
          feature: 'worker-f',
          agentVersion: 'worker-v',
          variant: 'worker-a',
          cookies: 'rl_user_id=worker',
        },
        () =>
          aiInteraction({ resume: snapshot }, (resumed) => {
            trackAction({ interactionId: resumed.id, actionType: 'accepted' });
            trackLimitReached({ interactionId: resumed.id, limitType: 'credits' });
          }),
      );
      for (const event of [...a.named('ai_user_action'), ...a.named('ai_limit_reached')]) {
        expect(event.userId).toBe('saved');
        expect(event.properties.conversation_id).toBe('saved-c');
        expect(event.properties).not.toHaveProperty('agent_version');
        expect(event.properties).not.toHaveProperty('variant');
      }
      expect(a.named('ai_user_action')).toHaveLength(1);
    },
  );
  it('keeps the saved scope for an in-process continuation run under another request', async () => {
    const a = setup({ serverFeedback: true });
    const i = startInteraction({ userId: 'saved', conversationId: 'saved-c' });
    i.pause();
    i.resume();
    await aiContext({ userId: 'worker', conversationId: 'worker-c' }, async () => {
      i.run(() => trackAction({ interactionId: i.id, actionType: 'accepted' }));
    });
    i.end();
    const [event] = a.named('ai_user_action');
    expect(event?.userId).toBe('saved');
    expect(event?.properties.conversation_id).toBe('saved-c');
  });
  it('finalizes a continuation in its saved scope when end() is called under another request', async () => {
    const a = setup({ serverFeedback: true });
    const saved = startInteraction({ userId: 'saved', conversationId: 'saved-c' });
    const snapshot = JSON.parse(JSON.stringify(saved.pause()));
    const resumed = startInteraction({ resume: snapshot });
    resumed.beforeEnd(() => trackAction({ interactionId: resumed.id, actionType: 'accepted' }));
    await aiContext({ userId: 'worker', conversationId: 'worker-c' }, async () => {
      resumed.end();
    });
    const [event] = a.named('ai_user_action');
    expect(event?.userId).toBe('saved');
    expect(event?.properties.conversation_id).toBe('saved-c');
  });
  it('pauses a continuation in its saved scope when pause() is called under another request', async () => {
    const a = setup({ serverFeedback: true });
    const saved = startInteraction({ userId: 'saved', conversationId: 'saved-c' });
    const resumed = startInteraction({ resume: JSON.parse(JSON.stringify(saved.pause())) });
    resumed.beforeEnd(() => trackAction({ interactionId: resumed.id, actionType: 'accepted' }));
    await aiContext({ userId: 'worker', conversationId: 'worker-c' }, async () => {
      resumed.pause();
    });
    const [event] = a.named('ai_user_action');
    expect(event?.userId).toBe('saved');
    expect(event?.properties.conversation_id).toBe('saved-c');
  });
  it.each(['iterable', 'readable'] as const)(
    'runs a returned %s stream in the restored scope',
    async (kind) => {
      const a = setup({ serverFeedback: true });
      const i = startInteraction({ userId: 'saved', conversationId: 'saved-c' });
      const snapshot = JSON.parse(JSON.stringify(i.pause()));
      const act = () => trackAction({ interactionId: i.id, actionType: 'accepted' });
      const stream = await aiContext({ userId: 'worker' }, () =>
        aiInteraction({ resume: snapshot }, () =>
          kind === 'iterable'
            ? (async function* () {
                act();
                yield 'x';
              })()
            : new ReadableStream<string>({
                pull(c) {
                  act();
                  c.enqueue('x');
                  c.close();
                },
              }),
        ),
      );
      // consumed outside the restored scope
      await aiContext({ userId: 'consumer' }, async () => {
        for await (const _ of stream as AsyncIterable<string>);
      });
      const [event] = a.named('ai_user_action');
      expect(event?.userId).toBe('saved');
      expect(event?.properties.conversation_id).toBe('saved-c');
    },
  );
  it('ignores the resuming request cookies, session included', async () => {
    const a = setup();
    const cookies = JSON.parse(
      readFileSync(new URL('../spec/fixtures/cookies-v3.json', import.meta.url), 'utf8'),
    ).values.find((v: { name: string }) => v.name === 'session_auto').raw as string;
    const i = startInteraction({ userId: 'saved', conversationId: 'c' });
    const snapshot = JSON.parse(JSON.stringify(i.pause()));
    await aiInteraction(
      { resume: snapshot, cookies: `rl_session=${cookies}`, identityFromCookies: true },
      () => undefined,
    );
    const sent = a.named('ai_response_received').at(-1)!;
    expect(sent.userId).toBe('saved');
    expect(sent.context).not.toHaveProperty('sessionId');
  });
  it('remembers current response IDs when retained keys fill the limit', () => {
    const a = setup({ limits: { maxCallsPerInteraction: 1 } });
    const i = startInteraction({ userId: 'u' });
    i.recordCall({ ...call, responseId: 'A' });
    i.pause();
    i.recordCall({ ...call, responseId: 'B' });
    i.recordCall({ ...call, responseId: 'B' });
    i.end();
    expect(last(a)).toMatchObject({ llm_call_count: 1 });
  });
  it('restores primary and outcome selections made during pause delivery', () => {
    const a = setup();
    const track = a.track.bind(a);
    const i = startInteraction({ userId: 'u' });
    a.track = (message) => {
      track(message);
      if (
        message.event === 'ai_response_received' &&
        message.properties?.response_status === 'paused'
      ) {
        i.recordCall(call);
        i.primaryModel('override', 'openai');
        i.hintOutcome('incomplete', 'length');
      }
    };
    const snapshot = JSON.parse(JSON.stringify(i.pause()));
    startInteraction({ resume: snapshot }).end();
    expect(last(a)).toMatchObject({
      primary_model: 'override',
      response_status: 'incomplete',
      error_type: 'length',
    });
  });
  it('declares optional task-start sampling and version fields in the catalog', () => {
    const catalog = readFileSync(
      new URL('../spec/rudderstack-catalog/tracking-plan.yaml', import.meta.url),
      'utf8',
    );
    const task = catalog.slice(
      catalog.indexOf('      id: ai_task_started_rule'),
      catalog.indexOf('      id: ai_llm_response_received_rule'),
    );
    for (const field of ['sample_rate', 'agent_version', 'variant'])
      expect(task).toContain("'#property:" + field + "'");
  });
});

it('finalizes a resumed segment after a bound stream completed while paused', async () => {
  const analytics = setup();
  await aiInteraction({ userId: 'u' }, async (i) => {
    const bound = i.bind(
      (async function* () {
        i.pause();
        yield 'approval';
      })(),
    );
    for await (const _ of bound);
    i.resume();
    i.recordCall(call);
    return 'done';
  });
  const sent = analytics.named('ai_response_received').map((e) => e.properties.response_status);
  expect(sent).toEqual(['paused', 'success']);
});

const portable = (snapshot: PausedInteraction | undefined) =>
  JSON.parse(JSON.stringify(snapshot)) as PausedInteraction;

it.each([false, true])(
  'keeps report ordering separate from aggregate totals (folded=%s)',
  (folded) => {
    const run = (json: boolean) => {
      const a = setup({ limits: { maxCallsPerInteraction: folded ? 1 : 100 } });
      let i = startInteraction({ userId: 'u', emitPrompt: false });
      const track = a.track.bind(a);
      a.track = (message) => {
        track(message);
        if (message.properties?.response_status !== 'paused') return;
        if (folded) i.recordCall({ ...call, errorType: 'api_error' });
        i.recordCall({ ...call, callCount: 3 });
        i.primaryModel('override', 'openai');
        i.hintOutcome('incomplete', 'length');
      };
      const snapshot = i.pause();
      if (json) i = startInteraction({ resume: portable(snapshot) });
      i.resume();
      i.end();
      return last(a);
    };
    const expected = run(false);
    expect(expected).toMatchObject({
      primary_model: 'override',
      response_status: 'incomplete',
      llm_call_count: folded ? 4 : 3,
    });
    expect(run(true)).toMatchObject({
      primary_model: expected.primary_model,
      response_status: expected.response_status,
      llm_call_count: expected.llm_call_count,
      total_tokens: expected.total_tokens,
    });
  },
);

it.each([false, true])('carries compactions recorded during pause delivery (JSON=%s)', (json) => {
  const a = setup();
  let i = startInteraction({ userId: 'u' });
  const track = a.track.bind(a);
  a.track = (message) => {
    track(message);
    if (message.properties?.response_status === 'paused') i.recordCompaction();
  };
  const snapshot = i.pause();
  if (json) i = startInteraction({ resume: portable(snapshot) });
  i.resume();
  i.end();
  expect(last(a).compaction_count).toBe(1);
});

it.each([false, true])('keeps overflow tools out of declared events (JSON=%s)', (json) => {
  const a = setup({
    limits: { maxCallsPerInteraction: 1 },
    eventRules: { tools: { first: 'First', second: 'Second' } },
  });
  let i = startInteraction({ userId: 'u' });
  const track = a.track.bind(a);
  a.track = (message) => {
    track(message);
    if (message.properties?.response_status === 'paused')
      i.recordToolCall(2, [
        { id: 'first', name: 'first' },
        { id: 'second', name: 'second' },
      ]);
  };
  const snapshot = i.pause();
  if (json) i = startInteraction({ resume: portable(snapshot) });
  i.resume();
  i.end();
  expect(last(a).tool_call_count).toBe(2);
  expect(a.named('First')).toHaveLength(1);
  expect(a.named('Second')).toHaveLength(0);
});

it.each([false, true])(
  'freezes tool rule outcomes at pause without retaining raw values (suppressed=%s)',
  (suppressed) => {
    for (const json of [false, true]) {
      const when = vi.fn(() => !suppressed);
      const properties = vi.fn((_args: unknown, result: unknown) => ({ kind: typeof result }));
      const a = setup({ eventRules: { tools: { lookup: { event: 'Lookup', when, properties } } } });
      let i = startInteraction({ userId: 'u' });
      const track = a.track.bind(a);
      a.track = (message) => {
        track(message);
        if (message.properties?.response_status === 'paused') {
          i.recordToolCall(1, [
            {
              id: 'tool',
              name: 'lookup',
              args: { secret: 'raw-secret' },
              result: 'raw-result',
              error: false,
            },
          ]);
        }
      };
      const snapshot = i.pause();
      expect(a.named('Lookup')).toHaveLength(0);
      expect(when).toHaveBeenCalledTimes(1);
      expect(JSON.stringify(snapshot)).not.toContain('raw-secret');
      expect(JSON.stringify(snapshot)).not.toContain('raw-result');
      expect(snapshot?.pending_tools?.[0]?.rule_outcome).toMatchObject({
        suppressed,
        properties: suppressed ? {} : { kind: 'string' },
      });
      when.mockImplementation(() => {
        throw new Error('must not rerun');
      });
      properties.mockImplementation(() => {
        throw new Error('must not rerun');
      });
      if (json) i = startInteraction({ resume: portable(snapshot) });
      i.resume();
      i.end();
      expect(when).toHaveBeenCalledTimes(1);
      expect(a.named('Lookup')).toHaveLength(suppressed ? 0 : 1);
      if (!suppressed)
        expect(a.one('Lookup').properties).toMatchObject({ kind: 'string', result_size_bytes: 10 });
    }
  },
);

it('forgets the original paused object after in-process snapshot restoration', () => {
  setup();
  const original = startInteraction({ userId: 'u' });
  const restored = startInteraction({ resume: portable(original.pause()) });
  restored.end();
  expect(openInteraction(original.id)).toBeUndefined();
});

it('uses the same response-ID eviction order in both resume paths', () => {
  const run = (json: boolean) => {
    setup({ limits: { maxCallsPerInteraction: 2 } });
    let i = startInteraction({ userId: 'u' });
    i.recordCall({ ...call, responseId: 'z' });
    i.recordCall({ ...call, responseId: 'a' });
    const snapshot = i.pause();
    if (json) i = startInteraction({ resume: portable(snapshot) });
    i.resume();
    i.recordCall({ ...call, responseId: 'b' });
    const accepted = i.recordCall({ ...call, responseId: 'z' });
    i.end();
    return accepted;
  };
  expect(run(true)).toBe(run(false));
});

it('ignores first-token hooks and output during paused delivery', () => {
  const a = setup({ captureContent: true });
  const i = startInteraction({ userId: 'u' });
  const track = a.track.bind(a);
  a.track = (message) => {
    track(message);
    if (message.properties?.response_status === 'paused') {
      i.firstTokenAt();
      i.recordCall({ ...call, integration: 'tracing', outputText: 'delivery-text' });
      i.firstTokenAt();
    }
  };
  i.pause();
  i.resume();
  i.end();
  expect(last(a)).not.toHaveProperty('time_to_first_token_ms');
  expect(last(a)).not.toHaveProperty('response_text');
});

it('does not resume a paused run for an empty tool-call report', () => {
  setup();
  const i = startInteraction({ userId: 'u' });
  i.pause();
  i.recordToolCall(0, []);
  expect(i.paused).toBe(true);
  i.end();
});

it('preserves call output when a credits hook pauses and resumes the call', () => {
  const a = setup({
    captureContent: true,
    credits: () => {
      i.pause();
      return 1;
    },
  });
  const i = startInteraction({ userId: 'u' });
  i.recordCall({ ...call, integration: 'tracing', outputText: 'answer' });
  i.end();
  expect(last(a).response_text).toBe('answer');
});

it.each([
  { report_count: -1 },
  { report_count: 1.5 },
  { successful_call_sequence: '1' },
  { pending_compactions: true },
  { pending_compactions: -1 },
  { pending_tools: [{ overflow: 'true' }] },
  { pending_tools: [{ rule_outcome: { suppressed: 0, properties: {} } }] },
  { pending_tools: [{ rule_outcome: { suppressed: false, properties: [] } }] },
  {
    pending_tools: [{ rule_outcome: { suppressed: false, properties: {}, result_size_bytes: -1 } }],
  },
])('rejects malformed new snapshot fields: %j', (extra) => {
  setup();
  const i = startInteraction({ userId: 'u' });
  const snapshot = portable(i.pause());
  const restored = startInteraction({
    resume: { ...snapshot, ...extra } as unknown as PausedInteraction,
  });
  expect(restored.id).not.toBe(i.id);
  restored.end();
});

it('admits snapshot restoration with one permitted open interaction', () => {
  const a = setup({ limits: { maxOpenInteractions: 1 } });
  const original = startInteraction({ userId: 'u' });
  const restored = startInteraction({ resume: portable(original.pause()) });
  restored.recordCall(call);
  restored.end();
  expect(last(a).llm_call_count).toBe(1);
});

describe('paused runs hold their max-open slot', () => {
  it('rejects a new run while one is paused, and admits it once the paused run ends', () => {
    setup({ limits: { maxOpenInteractions: 1 } });
    const a = startInteraction({ userId: 'u' });
    a.pause();
    const b = startInteraction({ userId: 'u' });
    expect(b.recordCall(call)).toBe(false);
    a.resume();
    a.end();
    const c = startInteraction({ userId: 'u' });
    expect(c.recordCall(call)).toBe(true);
    c.end();
  });

  it('resumes a counted run in process at the limit', () => {
    const an = setup({ limits: { maxOpenInteractions: 1 } });
    const a = startInteraction({ userId: 'u' });
    a.pause();
    startInteraction({ userId: 'u' });
    a.resume();
    expect(a.recordCall(call)).toBe(true);
    a.end();
    expect(last(an).llm_call_count).toBe(1);
  });

  it('restores a counted snapshot at the limit, but admits an uncounted one normally', () => {
    const an = setup({ limits: { maxOpenInteractions: 1 } });
    const a = startInteraction({ userId: 'u' });
    const snapshot = portable(a.pause());
    startInteraction({ userId: 'u' });
    const restored = startInteraction({ resume: snapshot });
    expect(restored.recordCall(call)).toBe(true);
    restored.end();
    expect(last(an).llm_call_count).toBe(1);
    // Another worker's snapshot (id not counted here) goes through normal admission.
    const other = startInteraction({ userId: 'u' });
    const foreign = { ...snapshot, interaction_id: 'foreign-run' };
    const refused = startInteraction({ resume: foreign });
    expect(refused.recordCall(call)).toBe(false);
    other.end();
  });
});

it('rechecks TTL eligibility when an earlier expiry hook resumes another run', () => {
  const now = Date.now();
  setup({ limits: { interactionTtlMs: 1000, maxOpenInteractions: 1000 } });
  const first = startInteraction({ userId: 'u' });
  const second = startInteraction({ userId: 'u' });
  first.beforeEnd(() => {
    second.pause();
    second.resume();
  });
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(now + 5000);
  const third = startInteraction({ userId: 'u' });
  expect(first.ended).toBe(true);
  expect(second.ended).toBe(false);
  second.end();
  third.end();
});

it('accepts older pending snapshots without the new counters or rule fields', () => {
  const fixture = JSON.parse(
    readFileSync(
      new URL('../spec/fixtures/pause-pending-usage-v0.1.json', import.meta.url),
      'utf8',
    ),
  ) as { snapshot: PausedInteraction };
  const snapshot = fixture.snapshot;
  delete snapshot.report_count;
  delete snapshot.successful_call_sequence;
  delete snapshot.pending_compactions;
  snapshot.pending_tools = [snapshot.pending_tools![0]!];
  delete snapshot.pending_tools[0]!.rule_outcome;
  const a = setup({ eventRules: { tools: { 'late-tool': 'Late' } } });
  startInteraction({ resume: snapshot }).end();
  expect(last(a)).toMatchObject({
    llm_call_count: 3,
    tool_call_count: 2,
    primary_model: 'm',
    response_status: 'success',
  });
  expect(last(a)).not.toHaveProperty('compaction_count');
  expect(a.named('Late')).toHaveLength(1);
});

it.each([
  { pending_calls: [{ call_count: -1 }] },
  { pending_calls: [{ call_count: 1.5 }] },
  { pending_tools: [{ call_count: '2' }] },
  {
    pending_tools: [
      { rule_outcome: { suppressed: false, properties: {}, result_size_bytes: 1.5 } },
    ],
  },
  { pending_tools: [{ overflow: true, error_count: 1.5 }] },
  { pending_tools: [{ overflow: true, measured_count: -1 }] },
  { pending_tools: [{ overflow: true, total_duration_ms: '5' }] },
  { pending_tools: [{ overflow: true, max_duration_ms: -1 }] },
  { pending_tools: [{ overflow: true, error_types: [] }] },
  { pending_tools: [{ overflow: true, error_types: { api_error: 1.5 } }] },
])('rejects malformed portable pending values: %j', (extra) => {
  setup();
  const i = startInteraction({ userId: 'u' });
  const snapshot = portable(i.pause());
  const restored = startInteraction({ resume: { ...snapshot, ...extra } });
  expect(restored.id).not.toBe(i.id);
  restored.end();
});

describe('review round 4', () => {
  const deliverDuring = (analytics: ReturnType<typeof setup>, write: () => void) => {
    const track = analytics.track.bind(analytics);
    analytics.track = (message) => {
      track(message);
      if (message.properties?.response_status === 'paused') write();
    };
  };

  it('restores pending calls with fractional epoch-ms timestamps', () => {
    const analytics = setup();
    let i = startInteraction({ userId: 'u', emitPrompt: false });
    deliverDuring(analytics, () => {
      i.recordCall({ ...call, startedAt: 1_700_000_000_000.25, endedAt: 1_700_000_000_100.5 });
    });
    const snapshot = JSON.parse(JSON.stringify(i.pause())) as PausedInteraction;
    const id = i.id;
    i = startInteraction({ resume: snapshot });
    expect(i.id).toBe(id);
    i.end();
    expect(last(analytics).llm_call_count).toBe(1);
  });

  it.each([false, true])(
    'ends while paused with a declared event for a tool recorded in delivery (restore=%s)',
    (restore) => {
      const analytics = setup({ toolBreakdown: true, eventRules: { tools: { lookup: 'Lookup' } } });
      let i = startInteraction({ userId: 'u', emitPrompt: false });
      deliverDuring(analytics, () => {
        i.recordToolCall(1, [{ name: 'lookup', id: 't1', result: { a: 1 } }]);
      });
      const snapshot = JSON.parse(JSON.stringify(i.pause())) as PausedInteraction;
      if (restore) i = startInteraction({ resume: snapshot });
      i.end();
      expect(analytics.named('Lookup')).toHaveLength(1);
    },
  );

  it('keeps result_size_bytes of a plain-rule tool after JSON restoration', () => {
    const analytics = setup({ toolBreakdown: true, eventRules: { tools: { lookup: 'Lookup' } } });
    let i = startInteraction({ userId: 'u', emitPrompt: false });
    deliverDuring(analytics, () => {
      i.recordToolCall(1, [{ name: 'lookup', id: 't1', result: { a: 1 } }]);
    });
    const snapshot = JSON.parse(JSON.stringify(i.pause())) as PausedInteraction;
    i = startInteraction({ resume: snapshot });
    i.end();
    expect(analytics.one('Lookup').properties.result_size_bytes).toBeGreaterThan(0);
  });

  it('restores a direct snapshot of a tool recorded without a result in delivery', () => {
    const analytics = setup({ toolBreakdown: true, eventRules: { tools: { lookup: 'Lookup' } } });
    const original = startInteraction({ userId: 'u', emitPrompt: false });
    deliverDuring(analytics, () => {
      original.recordToolCall(1, [{ name: 'lookup', id: 't1' }]);
      // Its agent's next call ends the wait, so its rules are frozen at pause.
      original.recordCall(call);
    });
    const snapshot = original.pause();
    expect(snapshot?.pending_tools?.[0]?.rule_outcome).toBeDefined();
    expect(snapshot?.pending_tools?.[0]?.rule_outcome).not.toHaveProperty('result_size_bytes');
    const i = startInteraction({ resume: snapshot });
    expect(i.id).toBe(original.id);
  });

  it.each([false, true])(
    'measures a result recorded after resume for a frozen outcome (JSON=%s)',
    (json) => {
      const analytics = setup({ toolBreakdown: true, eventRules: { tools: { lookup: 'Lookup' } } });
      let i = startInteraction({ userId: 'u', emitPrompt: false });
      deliverDuring(analytics, () => {
        i.recordToolCall(1, [{ name: 'lookup', id: 't1' }]);
        // Its agent's next call ends the wait, so its rules are frozen at pause.
        i.recordCall(call);
      });
      const snapshot = i.pause();
      expect(snapshot?.pending_tools?.[0]?.rule_outcome).toBeDefined();
      if (json) i = startInteraction({ resume: portable(snapshot) });
      i.resume();
      i.recordToolResult('t1', { result: 'abcd', error: false });
      expect(analytics.one('Lookup').properties.result_size_bytes).toBe(4);
    },
  );

  it('refuses transport pauses and keeps the whole tool batch', () => {
    const analytics = setup({
      eventRules: { tools: { first: 'First', second: 'Second' } },
    });
    const i = startInteraction({ userId: 'u', emitPrompt: false });
    const track = analytics.track.bind(analytics);
    analytics.track = (message) => {
      track(message);
      if (message.event === 'First') i.pause();
    };
    i.recordToolCall(2, [
      { id: 'a', name: 'first', error: false },
      { id: 'b', name: 'second', error: false },
    ]);
    expect(analytics.named('Second')).toHaveLength(1);
    i.end();
    expect(last(analytics).tool_call_count).toBe(2);
  });

  it('shares paused runs across module copies through the SDK state', () => {
    setup();
    const i = startInteraction({ userId: 'u' });
    i.pause();
    expect(state.pausedInteractions.get(i.id)?.deref()).toBe(i);
    i.resume();
    expect(state.pausedInteractions.has(i.id)).toBe(false);
    i.end();
  });

  it('keeps SDK-built fields when oversized pause extras are dropped', () => {
    const analytics = setup();
    const i = startInteraction({ userId: 'u', emitPrompt: false, variant: 'control' });
    i.pause({ extraProperties: { variant: 'app', padding: 'x'.repeat(MAX_PROPERTIES_BYTES) } });
    expect(last(analytics)).toMatchObject({ variant: 'control' });
    expect(last(analytics)).not.toHaveProperty('padding');
  });
});

describe('unknown snapshot keys', () => {
  // A snapshot written by a newer SDK may carry fields this one does not know, such as
  // `counted_tool_ids`: restore ignores them, in process and from JSON, with the same totals.
  const totals = (analytics: ReturnType<typeof setup>) => {
    const p = last(analytics);
    return {
      llm: p.llm_call_count,
      tools: p.tool_call_count,
      input: p.input_tokens,
      output: p.output_tokens,
      pauses: p.pause_count,
    };
  };
  const run = (mode: 'baseline' | 'json' | 'process') => {
    const analytics = setup();
    const original = startInteraction({ userId: 'u' });
    original.recordCall(call);
    original.recordToolCall(1, [{ id: 'call_1', name: 'search', error: false }]);
    const snapshot = original.pause()!;
    expect(snapshot.pause_token).toEqual(expect.any(String));
    const withKey = { ...snapshot, counted_tool_ids: ['call_1'] } as PausedInteraction;
    const resume =
      mode === 'baseline'
        ? (JSON.parse(JSON.stringify(snapshot)) as PausedInteraction)
        : mode === 'json'
          ? (JSON.parse(JSON.stringify(withKey)) as PausedInteraction)
          : withKey;
    const restored = startInteraction({ resume });
    restored.recordCall(call);
    restored.end();
    return totals(analytics);
  };

  it.each(['json', 'process'] as const)(
    'restores a snapshot with counted_tool_ids (%s)',
    (mode) => {
      const baseline = run('baseline');
      expect(baseline).toMatchObject({ llm: 1, pauses: 1 });
      expect(run(mode)).toEqual(baseline);
    },
  );
});
