import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { aiInteraction, configure, maskText, trackAction } from '../src/index.ts';
import { maskBuiltIn, redactText, RULE_SOURCES } from '../src/core/redact.ts';
import { setup } from './helpers.ts';

interface FixtureCase {
  name: string;
  input: string;
  expected: string | null;
  repeat?: number;
}
const fixture = JSON.parse(
  readFileSync(new URL('../spec/fixtures/redaction-v0.1.json', import.meta.url), 'utf8'),
) as { rules: unknown[]; cases: FixtureCase[] };

describe('built-in masking (shared fixture)', () => {
  it.each(fixture.cases.map((c) => [c.name, c] as const))('%s', (_name, c) => {
    setup();
    const input = c.input.repeat(c.repeat ?? 1);
    const expected = c.expected === null ? undefined : c.expected.repeat(c.repeat ?? 1);
    expect(redactText(input)).toBe(expected);
  });

  it('compiles exactly the rule sources the fixture lists', () => {
    expect(RULE_SOURCES).toEqual(fixture.rules);
  });
});

describe('public maskText', () => {
  it.each(fixture.cases.map((c) => [c.name, c] as const))('%s', (_name, c) => {
    const input = c.input.repeat(c.repeat ?? 1);
    const expected = c.expected === null ? undefined : c.expected.repeat(c.repeat ?? 1);
    expect(maskText(input)).toBe(expected);
  });

  it('ignores redaction settings and hooks', () => {
    setup({ redact: false });
    expect(maskText('jane@example.com')).toBe('[email]');
    let calls = 0;
    configure({
      redact: () => {
        calls++;
        return 'hook';
      },
    });
    expect(maskText('jane@example.com')).toBe('[email]');
    expect(calls).toBe(0);
  });

  it('masks exactly 32000 code points and withholds 32001, including astral characters', () => {
    setup({ redact: false });
    for (const char of ['a', '😀']) {
      const suffix = ' jane@example.com';
      const text = char.repeat(32_000 - suffix.length) + suffix;
      expect(maskText(text)).toBe(char.repeat(32_000 - suffix.length) + ' [email]');
      expect(maskText(char + text)).toBeUndefined();
    }
  });
});

describe('masking cost', () => {
  const adversarial: Record<string, string> = {
    word: 'a'.repeat(100_000),
    digits: '7'.repeat(100_000),
    dotted: 'a.'.repeat(50_000),
    hexColons: 'a:'.repeat(50_000),
    longDomain: `a@${'a.'.repeat(50_000)}`,
    manyAts: 'a@'.repeat(50_000),
    dashedDigits: '1-'.repeat(50_000),
    spacedDigits: '1 '.repeat(50_000),
    urlish: `x://${'a'.repeat(100_000)}`,
    keyish: `token=${'a'.repeat(100_000)}`,
    upper: 'AB12'.repeat(25_000),
    pemBegins: '-----BEGIN PRIVATE KEY-----'.repeat(3_700),
    dashes: '-'.repeat(100_000),
  };
  it.each(Object.entries(adversarial))('%s (100 KB) masks in linear time', (_name, text) => {
    const started = performance.now();
    maskBuiltIn(text);
    expect(performance.now() - started).toBeLessThan(500);
  });
});

describe('size cap', () => {
  it('withholds text over 32000 code points, unless masking is off', () => {
    setup();
    expect(redactText('a'.repeat(32_001))).toBeUndefined();
    expect(redactText('😀'.repeat(16_001))).toBe('😀'.repeat(16_001));
    configure({ redact: false });
    expect(redactText('a'.repeat(40_000))).toBe('a'.repeat(40_000));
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
