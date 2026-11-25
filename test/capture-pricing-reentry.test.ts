import { expect, it } from 'vitest';
import { startInteraction } from '../src/index.ts';
import { setup } from './helpers.ts';

it.each(
  (['byok', 'fallbackUsed'] as const).flatMap((flag) =>
    ['redactor', 'getter'].map((source) => ({ flag, source })),
  ),
)('capture before the third pricing attempt: $flag/$source', ({ flag, source }) => {
  let armed = false;
  let attempts = 0;
  const errors: string[] = [];
  const call = {
    provider: 'openai',
    model: 'gpt-4o',
    responseId: 'budget',
    inputTokens: 10,
    startedAt: 100,
    endedAt: 110,
    integration: 'tracing' as const,
    [flag]: false,
  };
  const enrich = () => {
    if (armed) i.recordCall({ ...call, [flag]: true });
  };
  const a = setup({
    emitLlmCalls: true,
    captureContent: true,
    onError: (_error, info) => errors.push(info.kind),
    credits: (basis) => {
      if (armed && basis.inputTokens === 100 && ++attempts < 3)
        i.recordCall({ ...call, [flag]: !basis[flag] });
      return basis.inputTokens * (basis[flag] ? 2 : 1);
    },
    redact: (text) => {
      if (source === 'redactor' && text === 'late-change') enrich();
      return text;
    },
  });
  const i = startInteraction({ userId: 'u' });
  i.recordCall(call);
  armed = true;
  const message = {
    role: 'user',
    get parts() {
      if (source === 'getter') enrich();
      return [{ type: 'text', content: 'prompt' }];
    },
  };
  i.recordCall({
    ...call,
    integration: 'openai',
    inputTokens: 100,
    inputMessages: [message],
    outputText: 'late-change',
  });
  armed = false;
  i.end();
  expect(attempts).toBe(3);
  expect(errors).toEqual([]);
  expect(a.one('ai_llm_response_received').properties).toMatchObject({
    input_tokens: 100,
    [flag === 'byok' ? 'byok' : 'fallback_used']: true,
    credits: 200,
  });
  expect(a.response().total_credits).toBe(200);
});
