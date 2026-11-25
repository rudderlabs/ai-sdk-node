import { readFileSync } from 'node:fs';
import { expect, it } from 'vitest';
import { startInteraction, type LlmCall } from '../src/index.ts';
import { setup } from './helpers.ts';
const call: LlmCall = {
  provider: 'openai',
  model: 'gpt-4o',
  responseId: 'r',
  startedAt: 100,
  endedAt: 110,
  integration: 'tracing',
  inputTokens: 10,
};
it.each(
  ['segment', 'in-process', 'json'].flatMap((mode) =>
    [false, true].map((sameCredits) => ({ mode, sameCredits })),
  ),
)(
  'SDK-6942 blocked/reentrant pricing preserves authoritative usage and metadata ($mode, same credits=$sameCredits)',
  ({ mode, sameCredits }) => {
    let entered = false;
    const a = setup({
      emitLlmCalls: true,
      credits: (c) => {
        if (c.agentName === 'planner' && c.inputTokens === 10 && !entered) {
          entered = true;
          i.recordCall({ ...call, integration: 'openai', inputTokens: 100, callPurpose: 'answer' });
        }
        return sameCredits && c.inputTokens === 100 ? 10 : c.inputTokens;
      },
    });
    let i = startInteraction({ userId: 'u' });
    if (mode === 'segment') i.recordCall(call);
    else {
      const track = a.track.bind(a);
      a.track = (m) => {
        track(m);
        if (m.event === 'ai_response_received' && m.properties?.response_status === 'paused')
          i.recordCall(call);
      };
      const snapshot = i.pause();
      a.track = track;
      if (mode === 'json') i = startInteraction({ resume: JSON.parse(JSON.stringify(snapshot)) });
      else i.resume();
    }
    i.recordCall({ ...call, agentName: 'planner' });
    i.end();
    expect(a.named('ai_response_received').at(-1)?.properties).toMatchObject({
      total_input_tokens: 100,
      total_credits: sameCredits ? 10 : 100,
      usage_breakdown: [{ call_purpose: 'answer', agent_name: 'planner' }],
    });
  },
);
it.each(['segment', 'in-process', 'json'])(
  'SDK-6942 repeat flags update held events across %s',
  (mode) => {
    for (const matched of [false, true])
      for (const field of ['byok', 'fallbackUsed'] as const)
        for (const initial of [false, true]) {
          const a = setup({ emitLlmCalls: true, credits: (c) => (c[field] ? 20 : 10) });
          let i = startInteraction({ userId: 'u' });
          const record = (target: typeof i) => {
            target.recordCall({
              ...call,
              responseId: 'barrier',
              model: 'barrier',
              inputTokens: 0,
              costUsd: 0,
              credits: 0,
              startedAt: 50,
              endedAt: 60,
            });
            const c = { ...call, [field]: initial };
            target.recordCall(c);
            if (matched) target.recordCall({ ...c, integration: 'openai' });
          };
          if (mode === 'segment') record(i);
          else {
            const track = a.track.bind(a);
            a.track = (m) => {
              track(m);
              if (m.event === 'ai_response_received' && m.properties?.response_status === 'paused')
                record(i);
            };
            const snapshot = i.pause();
            a.track = track;
            if (mode === 'json')
              i = startInteraction({ resume: JSON.parse(JSON.stringify(snapshot)) });
            else i.resume();
          }
          i.recordCall({ ...call, [field]: !initial });
          i.end();
          expect(a.named('ai_response_received').at(-1)?.properties.total_credits).toBe(
            initial ? 10 : 20,
          );
          const event = a
            .named('ai_llm_response_received')
            .find((e) => e.properties.response_id === 'r');
          expect(event?.properties[field === 'byok' ? 'byok' : 'fallback_used']).toBe(!initial);
        }
  },
);
it('SDK-6942 aggregate pending snapshots rank reports independently of call counts', () => {
  const fixture = JSON.parse(
    readFileSync(
      new URL('../spec/fixtures/pause-pending-usage-v0.1.json', import.meta.url),
      'utf8',
    ),
  ).cross_sdk.aggregate_report_order;
  for (const entry of fixture.snapshots) {
    const a = setup({ emitLlmCalls: true });
    const i = startInteraction({ resume: entry.snapshot });
    i.recordCall({
      ...call,
      integration: 'openai',
      model: 'gpt-4.1',
      responseId: 'second',
      inputTokens: 10,
      startedAt: 200,
      endedAt: 210,
    });
    i.recordCall({
      ...call,
      integration: 'openai',
      model: 'gpt-4o-mini',
      responseId: 'third',
      inputTokens: 20,
      startedAt: 300,
      endedAt: 310,
    });
    i.end();
    expect(a.one('ai_response_received').properties).toMatchObject(fixture.expected);
  }
});
it.each(['', 'r'])(
  'SDK-6942 authoritative twins reprice shared-ID and window matches (%s)',
  (responseId) => {
    const priced: number[] = [];
    const a = setup({
      credits: (c) => {
        priced.push(c.inputTokens);
        return c.inputTokens;
      },
    });
    const i = startInteraction({ userId: 'u' });
    i.recordCall({ ...call, responseId, inputTokens: 3, credits: 7 });
    i.recordCall({ ...call, responseId, integration: 'openai', inputTokens: 10 });
    i.end();
    expect(a.one('ai_response_received').properties.total_credits).toBe(10);
    expect(priced).toEqual([10]);
  },
);

it('SDK-6942 credit callback scalar changes cannot mutate retained usage or flags', () => {
  const a = setup({
    emitLlmCalls: true,
    credits: (c) => {
      c.costUsd = 900;
      c.reasoningTokens = 900;
      c.byok = true;
      c.fallbackUsed = true;
      return null;
    },
  });
  const i = startInteraction({ userId: 'u' });
  i.recordCall({
    ...call,
    outputTokens: 10,
    reasoningTokens: 2,
    costUsd: 0.01,
    byok: false,
    fallbackUsed: false,
  });
  i.recordCall({ ...call, callPurpose: 'answer' });
  i.end();
  expect(a.one('ai_response_received').properties).toMatchObject({
    total_cost_usd: 0.01,
    total_reasoning_tokens: 2,
  });
  expect(a.one('ai_llm_response_received').properties).toMatchObject({
    byok: false,
    fallback_used: false,
  });
});

it.each(['segment', 'in-process', 'json'])(
  'SDK-6942 pricing revision rejects stale equal-credit hooks across %s',
  (mode) => {
    let nested = false;
    const a = setup({
      emitLlmCalls: true,
      credits: (c) => {
        if (c.inputTokens === 10 && c.agentName === 'planner' && !nested) {
          nested = true;
          i.recordCall({ ...call, integration: 'openai', inputTokens: 100 });
          return 10;
        }
        return 5;
      },
    });
    let i = startInteraction({ userId: 'u' });
    if (mode === 'segment') i.recordCall(call);
    else {
      const track = a.track.bind(a);
      a.track = (m) => {
        track(m);
        if (m.event === 'ai_response_received' && m.properties?.response_status === 'paused')
          i.recordCall(call);
      };
      const snapshot = i.pause();
      a.track = track;
      if (mode === 'json') i = startInteraction({ resume: JSON.parse(JSON.stringify(snapshot)) });
      else i.resume();
    }
    i.recordCall({ ...call, agentName: 'planner' });
    i.end();
    expect(a.named('ai_response_received').at(-1)?.properties).toMatchObject({
      total_input_tokens: 100,
      total_credits: 5,
    });
  },
);
