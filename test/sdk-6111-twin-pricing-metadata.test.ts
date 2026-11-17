import { it, expect } from 'vitest';
import { startInteraction, type LlmCall, type PausedInteraction } from '../src/index.ts';
import { setup, type FakeAnalytics } from './helpers.ts';
export const span: LlmCall = Object.freeze({
  provider: 'openai',
  model: 'gpt-4o',
  responseId: 'r',
  integration: 'tracing',
  inputTokens: 10,
  startedAt: 100,
  endedAt: 110,
});
export function pending(a: FakeAnalytics, mode: string, c: LlmCall) {
  let i = startInteraction({ userId: 'u' });
  if (mode === 'segment') {
    i.recordCall(c);
    return i;
  }
  const track = a.track.bind(a);
  a.track = (m) => {
    track(m);
    if (m.event === 'ai_response_received' && m.properties.response_status === 'paused')
      i.recordCall(c);
  };
  const snapshot = i.pause();
  a.track = track;
  if (mode === 'json')
    i = startInteraction({ resume: JSON.parse(JSON.stringify(snapshot)) as PausedInteraction });
  else i.resume();
  return i;
}
for (const mode of ['segment', 'in-process', 'json']) {
  for (const field of ['callPurpose', 'agentName', 'fallbackUsed', 'byok']) {
    it(`retained twin metadata/${mode}/${field}`, () => {
      const value = field === 'byok' || field === 'fallbackUsed' ? true : 'answer';
      const a = setup({ emitLlmCalls: true, credits: (c) => (c[field] === value ? 20 : 10) });
      const i = pending(a, mode, { ...span, [field]: value });
      i.recordCall({ ...span, integration: 'openai', inputTokens: 100 });
      i.end();
      const p = a.named('ai_response_received').at(-1).properties;
      expect(p.total_input_tokens).toBe(100);
      expect(p.total_credits).toBe(20);
    });
  }
}
