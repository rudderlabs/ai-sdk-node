import { expect, it, vi } from 'vitest';
import { startInteraction, type ErrorInfo, type PausedInteraction } from '../src/index.ts';
import { setup } from './helpers.ts';

const call = {
  provider: 'openai',
  model: 'gpt-4o',
  inputTokens: 10,
  responseId: 'r',
  integration: 'tracing',
  startedAt: 100,
  endedAt: 110,
  byok: false,
} as const;

it.each([
  'credits',
  'retry',
  'redact',
  'track',
  'capture getter',
  'tool getter',
  'serializer',
  'when',
  'properties',
] as const)('refuses same-interaction pause from %s without dropping credits', (kind) => {
  let armed = false;
  let attempts = 0;
  const refusals: ErrorInfo[] = [];
  const pause = () => {
    if (!armed) return;
    armed = false;
    expect(i.pause()).toBeUndefined();
    expect(i.paused).toBe(false);
  };
  const a = setup({
    emitLlmCalls: true,
    captureContent: true,
    onError: (_error, info) => refusals.push(info),
    credits: (basis) => {
      attempts++;
      if (kind === 'credits') pause();
      if (kind === 'retry' && armed) {
        if (attempts === 2) i.recordCall({ ...call, byok: true });
        else pause();
      }
      return basis.inputTokens * (basis.byok ? 2 : 1);
    },
    redact: (text) => {
      if (kind === 'redact') pause();
      return text;
    },
    eventRules: {
      tools: {
        lookup: {
          event: 'Looked Up',
          when: () => {
            if (kind === 'when') pause();
            return true;
          },
          properties: () => {
            if (kind === 'properties') pause();
            return {};
          },
        },
      },
    },
  });
  const i = startInteraction({ userId: 'u' });
  const track = a.track.bind(a);
  a.track = (m) => {
    if (kind === 'track') pause();
    return track(m);
  };
  if (kind === 'retry') i.recordCall(call);
  armed = true;
  const incoming = { ...call, integration: 'openai' as const, outputText: 'answer' };
  if (kind === 'capture getter')
    Object.defineProperty(incoming, 'outputText', {
      get() {
        pause();
        return 'answer';
      },
    });
  if (kind === 'serializer') {
    i.end({
      extraProperties: {
        app: {
          toJSON() {
            pause();
            return 'value';
          },
        },
      },
    });
  } else {
    i.recordCall(kind === 'retry' ? { ...call, agentName: 'enriched' } : incoming);
    if (kind === 'tool getter') {
      const tool = { id: 'tool', name: 'lookup', error: false };
      Object.defineProperty(tool, 'args', {
        get() {
          pause();
          return {};
        },
      });
      i.recordToolCall(1, [tool]);
    }
    if (kind === 'when' || kind === 'properties')
      i.recordToolCall(1, [{ id: 'tool', name: 'lookup', error: false }]);
    i.end();
  }
  expect(refusals).toEqual([
    expect.objectContaining({ kind: 'pause_refused', reason: 'in_callback' }),
  ]);
  expect(a.named('ai_response_received')).toHaveLength(1);
  if (kind !== 'serializer')
    expect(a.response()).toMatchObject({
      llm_call_count: 1,
      total_credits: kind === 'retry' ? 20 : 10,
    });
});

it('permits another interaction and onError to pause, and application pause to round-trip', () => {
  const other = startInteraction({ userId: 'other', emitPrompt: false });
  const a = setup({
    credits: () => {
      expect(other.pause()).toBeDefined();
      expect(i.pause()).toBeUndefined();
      return 10;
    },
    onError: (_e, info) => {
      if (info.kind === 'pause_refused') expect(i.pause()).toBeDefined();
    },
  });
  const i = startInteraction({ userId: 'u' });
  i.recordCall(call);
  // onError pauses before this new call is published; it resumes into the next segment.
  expect(other.paused).toBe(true);
  const snapshot = i.pause()!;
  expect(JSON.stringify(snapshot)).not.toContain('pricing_pending');
  const restored = startInteraction({
    resume: JSON.parse(JSON.stringify(snapshot)) as PausedInteraction,
  });
  restored.end();
  expect(
    a
      .named('ai_response_received')
      .reduce((n, e) => n + Number(e.properties.total_credits ?? 0), 0),
  ).toBe(10);
  other.end();
});

it('ignores unknown pricing_pending values without repricing restored usage', () => {
  let prices = 0;
  const a = setup({
    credits: () => {
      prices++;
      return 10;
    },
  });
  const i = startInteraction({ userId: 'u' });
  const track = a.track.bind(a);
  a.track = (m) => {
    track(m);
    if (m.properties?.response_status === 'paused') i.recordCall(call);
  };
  const snapshot = i.pause()!;
  a.track = track;
  snapshot.pending_calls![0]!.pricing_pending = 'unknown';
  const before = prices;
  const restored = startInteraction({
    resume: JSON.parse(JSON.stringify(snapshot)) as PausedInteraction,
  });
  expect(restored.id).toBe(i.id);
  expect(prices).toBe(before);
  restored.end();
  expect(a.named('ai_response_received').at(-1)!.properties).toMatchObject({
    llm_call_count: 1,
    total_credits: 10,
  });
});

it('End during repeat pricing counts held usage once without late credits', () => {
  let armed = false;
  const a = setup({
    emitLlmCalls: true,
    credits: () => {
      if (armed) i.end();
      return 10;
    },
  });
  const i = startInteraction({ userId: 'u' });
  i.recordCall(call);
  armed = true;
  i.recordCall({ ...call, byok: true });
  expect(a.response()).toMatchObject({ llm_call_count: 1, total_input_tokens: 10 });
  expect(a.response().total_credits).toBeUndefined();
  expect(a.named('ai_llm_response_received')).toHaveLength(1);
});

it('warns once without onError and keeps credits for every refused call', () => {
  const a = setup({
    credits: () => {
      expect(i.pause()).toBeUndefined();
      return 10;
    },
  });
  const i = startInteraction({ userId: 'u' });
  const warning = vi.spyOn(console, 'warn').mockImplementation(() => {});
  try {
    i.recordCall({ ...call, responseId: 'first' });
    i.recordCall({ ...call, responseId: 'second' });
    i.end();
    expect(
      warning.mock.calls.filter((args) => String(args[0]).includes('pause_refused')),
    ).toHaveLength(1);
    expect(a.response()).toMatchObject({ llm_call_count: 2, total_credits: 20 });
  } finally {
    warning.mockRestore();
  }
});

it('onError may pause but its newly invoked SDK callbacks must still refuse', () => {
  const errors: ErrorInfo[] = [];
  const a = setup({
    credits: (basis) => {
      if (basis.model === 'outer') throw new Error('credits failed');
      expect(i.pause()).toBeUndefined();
      return 10;
    },
    onError: (_error, info) => {
      errors.push(info);
      if (info.kind === 'user_callback') {
        expect(i.pause()).toBeDefined();
        i.recordCall({
          provider: 'openai',
          model: 'nested',
          responseId: 'nested',
          inputTokens: 10,
        });
      }
    },
  });
  const i = startInteraction({ userId: 'u' });
  i.recordCall({ provider: 'openai', model: 'outer', responseId: 'outer', inputTokens: 10 });
  i.end();
  expect(errors.map((info) => info.kind)).toEqual(['user_callback', 'pause_refused']);
  expect(errors[1]?.reason).toBe('in_callback');
  const response = a.named('ai_response_received').at(-1)!.properties;
  expect(response.llm_call_count).toBe(2);
  expect(response.total_credits).toBeUndefined();
  expect(response.usage_breakdown).toEqual(
    expect.arrayContaining([expect.objectContaining({ model: 'nested', credits: 10 })]),
  );
});
