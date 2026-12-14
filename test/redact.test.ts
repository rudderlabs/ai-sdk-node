import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { aiInteraction, configure, maskText, trackAction } from '../src/index.ts';
import {
  FOLD_CACHE_MAX,
  FORMAT_CHARACTERS,
  foldCacheSize,
  maskBuiltIn,
  maskSpans,
  ownSpans,
  replaceRules,
  redactText,
  RULE_SOURCES,
  type Span,
} from '../src/core/redact.ts';
import { setup } from './helpers.ts';

interface FixtureCase {
  name: string;
  input: string;
  expected: string | null;
  repeat?: number;
}
const fixture = JSON.parse(
  readFileSync(new URL('../spec/fixtures/redaction-v0.1.json', import.meta.url), 'utf8'),
) as {
  rules: unknown[];
  format_characters: string[];
  cases: FixtureCase[];
};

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

it('lists exactly the format characters the fixture lists', () => {
  expect(FORMAT_CHARACTERS).toEqual(fixture.format_characters);
});

// Today's engine ties tracking to: each rule replaces its matches in the previous rule's output.
const applySpans = (text: string, spans: Span[]): string => {
  let out = '';
  let pos = 0;
  for (const { s, e, token } of spans) {
    out += text.slice(pos, s) + token;
    pos = e;
  }
  return out + text.slice(pos);
};
const covered = (spans: Span[]): Set<number> => {
  const set = new Set<number>();
  for (const { s, e } of spans) for (let i = s; i < e; i++) set.add(i);
  return set;
};

describe('masking guarantee', () => {
  const INSERTS = ['\u200B', '\u00AD', '\uFEFF', '\u{E0020}'];
  function* variants(input: string): Generator<string> {
    yield input;
    const cps = Array.from(input);
    for (let i = 0; i <= cps.length; i++) {
      const head = cps.slice(0, i).join('');
      const tail = cps.slice(i).join('');
      for (const ch of INSERTS) yield head + ch + tail;
      const cp = cps[i]?.codePointAt(0);
      if (cp === undefined) continue;
      const rest = cps.slice(i + 1).join('');
      if (cp >= 0x21 && cp <= 0x7e) yield head + String.fromCodePoint(cp + 0xfee0) + rest;
      else if (cp === 0x20) yield `${head}\u3000${rest}`;
    }
  }

  it('never unmasks what the own view masks, and the own view equals the plain engine', () => {
    let n = 0;
    for (const c of fixture.cases) {
      if (c.repeat) continue;
      for (const v of variants(c.input)) {
        n++;
        const own = ownSpans(v);
        const plain = applySpans(v, own);
        const merged = maskSpans(v) ?? own;
        const mergedCovered = covered(merged);
        const left = [...covered(own)].filter((i) => !mergedCovered.has(i));
        if (plain !== replaceRules(v) || left.length) {
          expect.fail(`${JSON.stringify(v)}: plain ${plain} left ${left.join()}`);
        }
      }
    }
    expect(n).toBeGreaterThan(20_000);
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

  it('keeps a lone surrogate inside a secret value', () => {
    expect(maskText('token=abcd\ud800efgh pwd=ab\udc00cd')).toBe('token=[secret] pwd=[secret]');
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

describe('fold cache', () => {
  it('stays bounded however many distinct code points it sees', () => {
    let text = '';
    for (let cp = 0x4e00; cp < 0x4e00 + FOLD_CACHE_MAX + 500; cp++)
      text += String.fromCodePoint(cp) + '\u200b';
    for (let i = 0; i < text.length; i += 30_000) maskBuiltIn(text.slice(i, i + 30_000));
    expect(foldCacheSize()).toBeLessThanOrEqual(FOLD_CACHE_MAX);
    expect(maskBuiltIn('\u9fa5\u200b4111 1111 1111 1111')).toBe('\u9fa5\u200b[card]');
  });
});
