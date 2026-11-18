import { expect, it } from 'vitest';
import {
  startInteraction,
  type CreditCall,
  type Interaction,
  type LlmCall,
  type PausedInteraction,
} from '../src/index.ts';
import { setup, type FakeAnalytics } from './helpers.ts';

const window: LlmCall = {
  provider: 'openai',
  model: 'gpt-4o',
  startedAt: 100,
  endedAt: 110,
  integration: 'tracing',
};
const modes = ['segment', 'in-process', 'json'];

function pending(a: FakeAnalytics, mode: string, initial: (i: Interaction) => void): Interaction {
  let i = startInteraction({ userId: 'u', emitPrompt: false });
  if (mode === 'segment') {
    initial(i);
    return i;
  }
  const track = a.track.bind(a);
  a.track = (event) => {
    track(event);
    if (event.event === 'ai_response_received' && event.properties?.response_status === 'paused') {
      a.track = track;
      initial(i);
    }
  };
  const snapshot = i.pause();
  a.track = track;
  if (mode === 'json')
    i = startInteraction({ resume: JSON.parse(JSON.stringify(snapshot)) as PausedInteraction });
  else i.resume();
  return i;
}

for (const mode of modes) {
  for (const [drain, overflow] of ['pause', 'ready'].flatMap((drain) =>
    [false, true].map((overflow) => [drain, overflow] as const),
  )) {
    it(`delivers queued calls once/${mode}/${drain}/overflow=${overflow}`, () => {
      const a = setup({
        emitLlmCalls: true,
        limits: { maxCallsPerInteraction: overflow ? 1 : 500 },
      });
      const i = pending(a, mode, (run) => {
        run.recordCall({ ...window, responseId: 'barrier', inputTokens: 10 });
        run.recordCall({
          provider: 'openai',
          model: 'gpt-4o',
          responseId: 'second',
          inputTokens: 20,
        });
      });
      const track = a.track.bind(a);
      a.track = (event) => {
        track(event);
        if (
          event.event === 'ai_llm_response_received' &&
          event.properties?.response_id === 'barrier'
        ) {
          a.track = track;
          i.recordCall({
            provider: 'openai',
            model: 'gpt-4o',
            responseId: 'third',
            inputTokens: 30,
          });
        }
      };
      if (drain === 'ready')
        i.recordCall({ ...window, integration: 'openai', responseId: 'barrier', inputTokens: 10 });
      i.pause();
      i.resume();
      i.end();
      const calls = a.named('ai_llm_response_received').map((e) => e.properties);
      const responses = a.named('ai_response_received').map((e) => e.properties);
      if (!overflow)
        expect(calls.map((c) => c.response_id)).toEqual(['barrier', 'second', 'third']);
      else expect(calls[0]!.response_id).toBe('barrier');
      expect(calls.reduce((sum, c) => sum + Number(c.input_tokens), 0)).toBe(60);
      expect(responses.reduce((sum, r) => sum + Number(r.total_input_tokens), 0)).toBe(60);
      expect(responses.reduce((sum, r) => sum + Number(r.llm_call_count), 0)).toBe(3);
    });
  }
  for (const field of ['agentName', 'callPurpose', 'fallbackUsed', 'byok', 'usage'] as const) {
    it(`throwing retry omits invalidated credits/${mode}/${field}`, () => {
      let armed = false;
      const attempts: CreditCall[] = [];
      const errors: Array<[string, string | undefined]> = [];
      const a = setup({
        emitLlmCalls: true,
        limits: { maxCallsPerInteraction: 500 },
        credits: (c) => {
          if (!armed) return 1;
          attempts.push(c);
          if (attempts.length === 1) {
            if (field === 'usage')
              i.recordCall({
                ...window,
                integration: 'openai',
                responseId: 'retry',
                inputTokens: 100,
              });
            else
              i.recordCall({
                ...window,
                responseId: 'retry',
                inputTokens: 10,
                [field]: field === 'byok' || field === 'fallbackUsed' ? true : 'answer',
              });
            return 10;
          }
          throw new Error('retry failed');
        },
        onError: (_err, info) => errors.push([info.kind, info.where]),
      });
      const i = pending(a, mode, (run) =>
        run.recordCall({ ...window, responseId: 'retry', inputTokens: 10 }),
      );
      armed = true;
      i.recordCall({
        ...window,
        responseId: 'retry',
        inputTokens: 10,
        ...(field === 'agentName' ? { callPurpose: 'seed' } : { agentName: 'seed' }),
      });
      i.end();
      expect(attempts).toHaveLength(2);
      if (field === 'usage') expect(attempts.map((c) => c.inputTokens)).toEqual([10, 100]);
      else expect(attempts[0]![field]).not.toBe(attempts[1]![field]);
      expect(errors).toEqual([['user_callback', 'credits']]);
      expect(a.named('ai_llm_response_received').at(-1)!.properties).not.toHaveProperty('credits');
      const response = a.named('ai_response_received').at(-1)!.properties;
      expect(response).not.toHaveProperty('total_credits');
      for (const row of response.usage_breakdown as Record<string, unknown>[])
        expect(row).not.toHaveProperty('credits');
    });
  }
  for (const path of ['repeat', 'twin']) {
    for (const action of ['pause', 'end', 'record']) {
      it(`unstable error callback can reenter/${mode}/${path}/${action}`, () => {
        let armed = false;
        let attempts = 0;
        let progressed = false;
        const errors: Array<[string, string | undefined]> = [];
        const a = setup({
          emitLlmCalls: true,
          limits: { maxCallsPerInteraction: 500 },
          credits: (c) => {
            if (armed) {
              attempts++;
              i.recordCall({ ...window, responseId: 'unstable', inputTokens: 10, byok: !c.byok });
            }
            return c.inputTokens;
          },
          onError: (_err, info) => {
            errors.push([info.kind, info.where]);
            if (info.kind !== 'credits_unstable') return;
            armed = false;
            if (action === 'pause') i.pause();
            else if (action === 'end') i.end();
            else
              i.recordCall({
                provider: 'openai',
                model: 'gpt-4o',
                responseId: 'worker',
                inputTokens: 20,
              });
            progressed = true;
          },
        });
        const i = pending(a, mode, (run) =>
          run.recordCall({ ...window, responseId: 'unstable', inputTokens: 10 }),
        );
        armed = true;
        i.recordCall({
          ...window,
          integration: path === 'twin' ? 'openai' : 'tracing',
          responseId: 'unstable',
          inputTokens: path === 'twin' ? 100 : 10,
          ...(path === 'repeat' ? { agentName: 'planner' } : {}),
        });
        i.end();
        expect(attempts).toBe(3);
        expect(progressed).toBe(true);
        expect(errors).toEqual([['credits_unstable', 'credits']]);
      });
    }
  }
}
