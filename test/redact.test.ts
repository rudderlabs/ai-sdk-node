import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { aiInteraction, trackAction } from '../src/index.ts';
import { maskBuiltIn } from '../src/core/redact.ts';
import { setup } from './helpers.ts';

const fixture = JSON.parse(
  readFileSync(new URL('../spec/fixtures/redaction-v0.1.json', import.meta.url), 'utf8'),
) as { cases: Array<{ name: string; input: string; expected: string }> };

describe('built-in masking (shared fixture)', () => {
  it.each(fixture.cases.map((c) => [c.name, c] as const))('%s', (_name, c) => {
    expect(maskBuiltIn(c.input)).toBe(c.expected);
  });
});

const PROMPT = 'Refund order 7 for jane@example.com, card 4111 1111 1111 1111';
const MASKED = 'Refund order 7 for [email], card [card]';

async function run(): Promise<void> {
  await aiInteraction({ userId: 'u1', conversationId: 'c1', promptText: PROMPT }, (i) => {
    i.end({ responseText: `Done, ${PROMPT}` });
  });
  trackAction({
    actionType: 'feedback_given',
    interactionId: 'i1',
    conversationId: 'c1',
    userId: 'u1',
    actionDetails: { feedback_type: 'thumbs', feedback_value: 1, feedback_text: PROMPT },
  });
}

const texts = (analytics: ReturnType<typeof setup>) => [
  analytics.one('ai_user_prompt_created').properties.prompt_text,
  analytics.one('ai_response_received').properties.response_text,
  (analytics.one('ai_user_action').properties.action_details as Record<string, unknown>)
    .feedback_text,
];

describe('masking of opt-in text fields', () => {
  it('masks prompt_text, response_text and feedback_text by default', async () => {
    const analytics = setup({ captureContent: true });
    await run();
    expect(texts(analytics)).toEqual([MASKED, `Done, ${MASKED}`, MASKED]);
  });

  it('runs the redact hook after the built-ins', async () => {
    const seen: string[] = [];
    const analytics = setup({
      captureContent: true,
      redact: (text) => {
        seen.push(text);
        return text.replace('Refund', '[verb]');
      },
    });
    await run();
    expect(seen).toContain(MASKED);
    expect(texts(analytics)).toEqual([
      '[verb] order 7 for [email], card [card]',
      'Done, [verb] order 7 for [email], card [card]',
      '[verb] order 7 for [email], card [card]',
    ]);
  });

  it('drops the field when the hook throws or returns a non-string', async () => {
    for (const redact of [
      () => {
        throw new Error('boom');
      },
      () => 42 as unknown as string,
    ]) {
      const analytics = setup({ captureContent: true, redact });
      await run();
      expect(texts(analytics)).toEqual([undefined, undefined, undefined]);
      expect(analytics.one('ai_user_action').properties.action_details).toEqual({
        feedback_type: 'thumbs',
        feedback_value: 1,
      });
    }
  });

  it('redact: false sends the text unmasked', async () => {
    const analytics = setup({ captureContent: true, redact: false });
    await run();
    expect(texts(analytics)).toEqual([PROMPT, `Done, ${PROMPT}`, PROMPT]);
  });

  it('never calls the hook when content capture is off', async () => {
    let calls = 0;
    const analytics = setup({
      redact: (t) => {
        calls++;
        return t;
      },
    });
    await run();
    expect(texts(analytics)).toEqual([undefined, undefined, undefined]);
    expect(calls).toBe(0);
  });
});
