import { stripBinary } from './normalize.js';
import { debug, reportError } from './debug.js';
import { state } from './state.js';

/**
 * Built-in masking of opt-in text (`prompt_text`, `response_text`, `feedback_text`,
 * `intent_summary`). The patterns are shared with the Python SDK through
 * `spec/fixtures/redaction-v0.1.json`: no `\b`, `\d`, `\w` or flags, because Python's
 * `re` makes those Unicode-aware; boundaries are explicit ASCII classes instead.
 *
 * The rules also run over a folded view of the text (format characters dropped, each code
 * point NFKC-normalised on its own) and the masked spans of both views are united, so values
 * split by invisible characters or written in fullwidth forms are masked and the rest of the
 * text is sent as written.
 *
 * Not caught: names, postal addresses, free-form IDs and anything else without a fixed shape.
 */

/** Customer masking hook, run after the built-in patterns. */
export type RedactFn = (text: string) => string;

const TOKEN = '(?<![A-Za-z0-9_-])';
// Letters a mail address may use beyond ASCII (no surrogates, so both SDKs agree on astral characters).
const U = '\\u00C0-\\uD7FF';
const OCTET = '(?:25[0-5]|2[0-4][0-9]|1[0-9]{2}|[1-9]?[0-9])';
// ASCII case-insensitive spelling of a key name without flags; `_` also matches `-` or nothing.
const ci = (word: string): string =>
  word.replace(/[a-z_]/g, (c) => (c === '_' ? '[_-]?' : `[${c.toUpperCase()}${c}]`));
const SECRET_KEYS = [
  '[Aa][Pp][Ii][_-]?[Kk][Ee][Yy]',
  ...[
    'access_token',
    'auth_token',
    'client_secret',
    'secret_key',
    'token',
    'password',
    'passwd',
    'pwd',
  ].map(ci),
].join('|');

type CheckName = 'luhn' | 'card_trailing_group' | 'ipv6' | 'phone' | 'ssn' | 'iban';

/** One built-in rule, exactly as `spec/fixtures/redaction-v0.1.json` lists it. */
export interface RuleSource {
  name: string;
  pattern: string;
  token: 'secret' | 'email' | 'ip' | 'card' | 'phone' | 'ssn' | 'iban';
  check?: CheckName;
  /** Only the text after this capture group is replaced. */
  keep_group?: 1;
}

// Applied in this order; each replaces matches in the output of the previous one. Every rule
// starts a match only where its lookbehind says a token begins, so masking stays linear.
export const RULE_SOURCES: readonly RuleSource[] = [
  {
    // The body stops at the next `-----`, so an unterminated key is masked to there and never rescanned.
    name: 'pem_private_key',
    pattern:
      '-----BEGIN[A-Z0-9 ]*PRIVATE KEY-----(?:[^-]|-(?!----))*(?:-----END[A-Z0-9 ]*PRIVATE KEY-----)?',
    token: 'secret',
  },
  { name: 'bearer', pattern: `${TOKEN}[Bb]earer[ \\t]+[A-Za-z0-9._~+/-]{16,}=*`, token: 'secret' },
  {
    name: 'jwt',
    pattern: `${TOKEN}eyJ[A-Za-z0-9_-]+\\.eyJ[A-Za-z0-9_-]+\\.[A-Za-z0-9_-]+`,
    token: 'secret',
  },
  { name: 'openai_anthropic_key', pattern: `${TOKEN}sk-[A-Za-z0-9_-]{16,}`, token: 'secret' },
  {
    name: 'stripe_key',
    pattern: `${TOKEN}(?:sk|rk)_(?:live|test)_[A-Za-z0-9]{10,}`,
    token: 'secret',
  },
  {
    name: 'google_api_key',
    pattern: `${TOKEN}AIza[0-9A-Za-z_-]{35}(?![0-9A-Za-z_-])`,
    token: 'secret',
  },
  { name: 'google_oauth_token', pattern: `${TOKEN}ya29\\.[0-9A-Za-z_-]{20,}`, token: 'secret' },
  { name: 'slack_token', pattern: `${TOKEN}xox[abposr]-[A-Za-z0-9-]{10,}`, token: 'secret' },
  { name: 'github_token', pattern: `${TOKEN}gh[pousr]_[A-Za-z0-9]{20,}`, token: 'secret' },
  {
    name: 'aws_access_key',
    pattern: '(?<![A-Za-z0-9])(?:AKIA|ASIA)[A-Z0-9]{16}(?![A-Za-z0-9])',
    token: 'secret',
  },
  {
    name: 'url_password',
    pattern:
      '((?<![A-Za-z0-9+.-])[A-Za-z][A-Za-z0-9+.-]*://[^ \\t\\r\\n:/@]*:)[^ \\t\\r\\n/@]+(?=@)',
    token: 'secret',
    keep_group: 1,
  },
  {
    name: 'key_value_secret',
    // The value's four characters are code points: a surrogate pair counts once, as in Python and Go.
    pattern: `((?<![A-Za-z0-9_-])(?:${SECRET_KEYS})["']?[ \\t]*[:=][ \\t]*["']?)(?:[\\uD800-\\uDBFF][\\uDC00-\\uDFFF]|[\\uD800-\\uDBFF](?![\\uDC00-\\uDFFF])|(?<![\\uD800-\\uDBFF])[\\uDC00-\\uDFFF]|[^ \\t\\r\\n"'&,;\\uD800-\\uDFFF]){4,}`,
    token: 'secret',
    keep_group: 1,
  },
  {
    name: 'email',
    pattern: `(?<![A-Za-z0-9._%+${U}-])[A-Za-z0-9._%+${U}-]+@[A-Za-z0-9${U}-]+(?:\\.[A-Za-z0-9${U}-]+)*\\.[A-Za-z${U}]{2,}`,
    token: 'email',
  },
  {
    name: 'ipv4',
    pattern: `(?<![A-Za-z0-9.])(?:${OCTET}\\.){3}${OCTET}(?![0-9]|\\.[0-9])`,
    token: 'ip',
  },
  {
    name: 'ipv6',
    pattern: '(?<![A-Za-z0-9:.])(?:[0-9A-Fa-f]{0,4}:){2,7}[0-9A-Fa-f]{0,4}(?![A-Za-z0-9:])',
    token: 'ip',
    check: 'ipv6',
  },
  {
    name: 'iban',
    pattern:
      '(?<![A-Za-z0-9])[A-Z]{2}[0-9]{2}(?: ?[A-Z0-9]{4}){2,7}(?: ?[A-Z0-9]{1,4})?(?![A-Za-z0-9])',
    token: 'iban',
    check: 'iban',
  },
  {
    name: 'us_ssn',
    pattern: '(?<![0-9-])[0-9]{3}-[0-9]{2}-[0-9]{4}(?![0-9-])',
    token: 'ssn',
    check: 'ssn',
  },
  {
    name: 'card',
    pattern: '(?<![0-9])[0-9](?:[ -]?[0-9]){12,18}(?![0-9])',
    token: 'card',
    check: 'luhn',
  },
  {
    name: 'phone',
    pattern:
      '(?<![A-Za-z0-9+])(?<![0-9][ .-])(?:\\+[0-9]{1,3}(?:[ .-]?(?:\\([0-9]{1,4}\\)|[0-9]{1,4})){2,6}|(?:\\([0-9]{2,4}\\)[ .-]?|[0-9]{2,4}[ .-])[0-9]{3,4}[ .-][0-9]{3,4}|[0-9]{4,5}[ .-][0-9]{5,6})(?![0-9A-Za-z]|[ .-][0-9])',
    token: 'phone',
    check: 'phone',
  },
  {
    // Runs after phone and card, so it only takes an SSN with a lone trailing hyphen they did not take.
    name: 'us_ssn_trailing_hyphen',
    pattern: '(?<![0-9-])[0-9]{3}-[0-9]{2}-[0-9]{4}(?=-(?![0-9]))',
    token: 'ssn',
    check: 'ssn',
  },
  {
    // Runs last, so a phone number the phone rule took keeps `[phone]`; a card's short last group is masked with it.
    name: 'card_trailing_group',
    pattern: '(?<![0-9])[0-9](?:[ -]?[0-9]){12,18}(?![0-9])',
    token: 'card',
    check: 'card_trailing_group',
  },
  // AI provider keys added after the rules above, so nothing those rules mask changes.
  { name: 'groq_api_key', pattern: `${TOKEN}gsk_[A-Za-z0-9]{52,}`, token: 'secret' },
  { name: 'xai_api_key', pattern: `${TOKEN}xai-[A-Za-z0-9_]{80,}`, token: 'secret' },
  { name: 'huggingface_token', pattern: `${TOKEN}hf_[A-Za-z0-9]{34,}`, token: 'secret' },
  // The key rules above, after one `_` that follows none of [A-Za-z0-9_-] (a key in Markdown emphasis).
  // Last, so nothing the rules above mask changes.
  {
    name: 'key_after_underscore',
    pattern: `(?<=_)(?<![A-Za-z0-9_-]_)(?:[Bb]earer[ \\t]+[A-Za-z0-9._~+/-]{16,}=*|eyJ[A-Za-z0-9_-]+\\.eyJ[A-Za-z0-9_-]+\\.[A-Za-z0-9_-]+|sk-[A-Za-z0-9_-]{16,}|(?:sk|rk)_(?:live|test)_[A-Za-z0-9]{10,}|AIza[0-9A-Za-z_-]{35}(?![0-9A-Za-z-]|_[0-9A-Za-z_-])|ya29\\.[0-9A-Za-z_-]{20,}|xox[abposr]-[A-Za-z0-9-]{10,}|gh[pousr]_[A-Za-z0-9]{20,}|gsk_[A-Za-z0-9]{52,}|xai-[A-Za-z0-9_]{80,}|hf_[A-Za-z0-9]{34,})`,
    token: 'secret',
  },
];

const digits = (s: string): string => s.replace(/[^0-9]/g, '');

function luhn(match: string): boolean {
  const ds = digits(match);
  let sum = 0;
  for (let i = 0; i < ds.length; i++) {
    let d = Number(ds[ds.length - 1 - i]);
    if (i % 2 === 1) {
      d *= 2;
      if (d > 9) d -= 9;
    }
    sum += d;
  }
  return sum % 10 === 0;
}

// Exactly 8 groups, or fewer with a single `::`.
function ipv6(match: string): boolean {
  if (!/[0-9A-Fa-f]/.test(match)) return false;
  const halves = match.split('::');
  if (halves.length > 2) return false;
  const groups = (s: string) => (s === '' ? [] : s.split(':'));
  const parts = halves.flatMap(groups);
  if (parts.some((p) => p === '')) return false;
  return halves.length === 2 ? parts.length <= 7 : parts.length === 8;
}

function phone(match: string): boolean {
  const n = digits(match).length;
  return match.startsWith('+') ? n >= 9 && n <= 15 : n >= 10 && n <= 12;
}

// The match ends in a space or hyphen and one or two digits, and what precedes them is a card number.
function cardTrailingGroup(match: string): boolean {
  const m = /[ -][0-9]{1,2}$/.exec(match);
  if (!m) return false;
  const head = match.slice(0, m.index);
  return digits(head).length >= 13 && luhn(head);
}

// Area 000, 666 and 900-999, group 00 and serial 0000 are never issued.
function ssn(match: string): boolean {
  const [area = '', group = '', serial = ''] = match.split('-');
  return (
    area !== '000' && area !== '666' && !area.startsWith('9') && group !== '00' && serial !== '0000'
  );
}

// ISO 13616: country + check digits moved to the end, letters as 10..35, mod 97 is 1.
function iban(match: string): boolean {
  const compact = match.replace(/ /g, '');
  if (compact.length < 15 || compact.length > 34) return false;
  let rest = 0;
  for (const c of compact.slice(4) + compact.slice(0, 4)) {
    const v = c >= 'A' && c <= 'Z' ? String(c.charCodeAt(0) - 55) : c;
    for (const d of v) rest = (rest * 10 + Number(d)) % 97;
  }
  return rest === 1;
}

const CHECKS: Record<CheckName, (match: string) => boolean> = {
  luhn,
  card_trailing_group: cardTrailingGroup,
  ipv6,
  phone,
  ssn,
  iban,
};
const TOKENS: Record<RuleSource['token'], string> = {
  secret: '[secret]',
  email: '[email]',
  ip: '[ip]',
  card: '[card]',
  phone: '[phone]',
  ssn: '[ssn]',
  iban: '[iban]',
};

// Literals (rare first characters: the search is fast) of which every match holds at least one, so a text without any skips the regex scan.
const NEEDS: Record<string, string[]> = {
  pem_private_key: ['-----BEGIN'],
  bearer: ['Bearer', 'bearer'],
  jwt: ['J'],
  openai_anthropic_key: ['-'],
  stripe_key: ['_live_', '_test_'],
  google_api_key: ['AIza'],
  google_oauth_token: ['ya29.'],
  slack_token: ['xox'],
  github_token: ['_'],
  aws_access_key: ['IA'],
  url_password: ['://'],
  key_value_secret: [':', '='],
  email: ['@'],
  ipv4: ['.'],
  ipv6: [':'],
  us_ssn: ['-'],
  us_ssn_trailing_hyphen: ['-'],
  groq_api_key: ['gsk_'],
  xai_api_key: ['xai-'],
  huggingface_token: ['hf_'],
  key_after_underscore: ['_'],
};

const LOCAL = new RegExp(`[A-Za-z0-9._%+${U}-]`);
/**
 * Where the email rule's next match can start at or after `from`: a match starts at the start of a
 * local-part run (the lookbehind) and that run ends at an `@`, so text between `@`s is skipped.
 */
function emailStart(s: string, from: number): number {
  for (let p = s.indexOf('@', from); p >= 0; p = s.indexOf('@', p + 1)) {
    let r = p;
    while (r > from && LOCAL.test(s.charAt(r - 1))) r--;
    if (r < p) return r;
  }
  return -1;
}

const RULES = RULE_SOURCES.map((r) => ({
  pattern: new RegExp(r.pattern, 'g'),
  needs: NEEDS[r.name] ?? [],
  start: r.name === 'email' ? emailStart : undefined,
  token: TOKENS[r.token],
  check: r.check && CHECKS[r.check],
  keep: r.keep_group === 1,
}));

/** Text longer than this (in code points) is withheld rather than masked. */
export const MAX_MASKED_CODE_POINTS = 32_000;

export function tooLong(text: string): boolean {
  if (text.length <= MAX_MASKED_CODE_POINTS) return false;
  let n = 0;
  for (const _ of text) if (++n > MAX_MASKED_CODE_POINTS) return true;
  return false;
}

// Unicode 17.0 Cf code points, as in `format_characters` of the fixture (hex, single or range).
export const FORMAT_CHARACTERS: readonly string[] = [
  '00AD',
  '0600-0605',
  '061C',
  '06DD',
  '070F',
  '0890-0891',
  '08E2',
  '180E',
  '200B-200F',
  '202A-202E',
  '2060-2064',
  '2066-206F',
  'FEFF',
  'FFF9-FFFB',
  '110BD',
  '110CD',
  '13430-1343F',
  '1BCA0-1BCA3',
  '1D173-1D17A',
  'E0001',
  'E0020-E007F',
];

const FORMAT_RANGES = FORMAT_CHARACTERS.map((item) => {
  const [lo = '', hi = lo] = item.split('-');
  return [parseInt(lo, 16), parseInt(hi, 16)] as const;
});
const FORMAT_CLASS = new RegExp(
  `[${FORMAT_RANGES.map(([lo, hi]) => `\\u{${lo.toString(16)}}-\\u{${hi.toString(16)}}`).join('')}]`,
  'u',
);
const FORMAT_SET = new Set<number>();
for (const [lo, hi] of FORMAT_RANGES) for (let c = lo; c <= hi; c++) FORMAT_SET.add(c);

/** Index into an array known to hold `i`. */
const at = <T>(items: readonly T[], i: number): T => items[i] as T;

const NON_ASCII = /[\u0080-\uffff]/;
// How one code point folds: 0 not seen yet, 1 unchanged, 2 dropped or changed (see `foldOf`).
const bmpClass = new Uint8Array(0x10000);
bmpClass.fill(1, 0, 0x80);
// Code points the cache remembers; later ones are recomputed on each lookup, so memory stays bounded.
export const FOLD_CACHE_MAX = 8192;
const foldCache = new Map<number, string>();

/** Number of cached folds. Exported for tests. */
export const foldCacheSize = (): number => foldCache.size;

/** What a code point becomes in the folded view: '' for a format character, else its own NFKC form. */
function foldOf(cp: number): string {
  let folded = foldCache.get(cp);
  if (folded === undefined) {
    folded = FORMAT_SET.has(cp) ? '' : String.fromCodePoint(cp).normalize('NFKC');
    if (foldCache.size < FOLD_CACHE_MAX) foldCache.set(cp, folded);
  }
  return folded;
}

/** The replaced range `[s, e)` of the text and its token. */
export interface Span {
  s: number;
  e: number;
  token: string;
}

/** Today's engine, the fast path (exported for tests): each rule replaces matches in the previous rule's output. */
export function replaceRules(text: string): string {
  let out = text;
  for (const { pattern, needs, token, check, keep } of RULES) {
    if (needs.length && !needs.some((n) => out.includes(n))) continue;
    out = out.replace(pattern, (m: string, group: unknown) => {
      if (check && !check(m)) return m;
      return keep && typeof group === 'string' ? group + token : token;
    });
  }
  return out;
}

/**
 * A view of the text the rules run over: `cur` is its current string and `src(o)` the text position
 * where the view's `o`th original character came from (equal positions: one source code point).
 */
interface View {
  cur: string;
  src: (o: number) => number;
}

/**
 * A stretch of `cur` that a replacement produced: `cur[cs, cs+len)` is part of token `id`, standing
 * for `vw` original characters (a replacement a later match cut apart keeps `vw` on its first piece).
 */
interface Tok {
  cs: number;
  len: number;
  id: number;
  vw: number;
  /** Current minus original positions after this piece (all pieces up to it). */
  d: number;
}

/** The text itself; both units of a surrogate pair share one origin. */
function ownView(text: string): View {
  const src = (o: number): number => {
    const c = text.charCodeAt(o);
    return c >= 0xdc00 && c <= 0xdfff && o > 0 && (text.charCodeAt(o - 1) & 0xfc00) === 0xd800
      ? o - 1
      : o;
  };
  return { cur: text, src };
}

/**
 * Every code point of `text` without its format characters, NFKC-normalised on its own, or
 * `undefined` when that is the text itself. Unchanged stretches are runs, so building it and
 * finding an origin cost per change, not per character.
 */
function foldedView(text: string): View | undefined {
  let cur = '';
  // Runs as [folded start, text start, width] triples; width 0 is an unchanged stretch, else the one source code point's.
  const runs: number[] = [];
  let from = 0;
  let changed = false;
  for (let i = 0; i < text.length;) {
    const c = text.charCodeAt(i);
    const bmp = c < 0xd800 || c > 0xdfff;
    if (bmp && bmpClass[c] === 1) {
      i++;
      continue;
    }
    const cp = bmp ? c : (text.codePointAt(i) ?? c);
    const w = cp > 0xffff ? 2 : 1;
    const folded = foldOf(cp);
    const same = folded.length === w && folded.codePointAt(0) === cp;
    if (bmp && bmpClass[c] === 0) bmpClass[c] = same ? 1 : 2;
    if (same) {
      i += w;
      continue;
    }
    changed = true;
    if (i > from) {
      runs.push(cur.length, from, 0);
      cur += text.slice(from, i);
    }
    if (folded) {
      runs.push(cur.length, i, w);
      cur += folded;
    }
    i += w;
    from = i;
  }
  if (!changed) return undefined;
  if (from < text.length) {
    runs.push(cur.length, from, 0);
    cur += text.slice(from);
  }
  const src = (o: number): number => {
    let lo = 0;
    let hi = runs.length / 3 - 1;
    while (lo < hi) {
      const mid = (lo + hi + 1) >> 1;
      if (at(runs, mid * 3) <= o) lo = mid;
      else hi = mid - 1;
    }
    const t = at(runs, lo * 3 + 1);
    return at(runs, lo * 3 + 2) ? t : t + o - at(runs, lo * 3);
  };
  return { cur, src };
}

/**
 * Runs the rules over a view as `replaceRules` does and returns its final replacements in text
 * positions: a match replaces exactly its own range of the view, and a token takes the origin of
 * its first and last replaced characters. Only the (few) tokens are tracked, never every character.
 */
function viewSpans(text: string, view: View): Span[] {
  const { src } = view;
  let { cur } = view;
  let toks: Tok[] = [];
  const meta: { os: number; oe: number; text: string }[] = [];
  const width = (s: number): number => ((text.codePointAt(s) ?? 0) > 0xffff ? 2 : 1);
  // The last piece starting at or before `p`.
  const find = (p: number): number => {
    let lo = 0;
    let hi = toks.length - 1;
    let found = -1;
    while (lo <= hi) {
      const mid = (lo + hi) >> 1;
      if (at(toks, mid).cs <= p) {
        found = mid;
        lo = mid + 1;
      } else hi = mid - 1;
    }
    return found;
  };
  const inside = (j: number, p: number): boolean => j >= 0 && p < at(toks, j).cs + at(toks, j).len;
  // The view position of the plain character at `p`.
  const origin = (j: number, p: number): number => p - (j >= 0 ? at(toks, j).d : 0);
  // The text range `[s, e)` the character at `p` came from.
  const ends = (p: number): { s: number; e: number } => {
    const j = find(p);
    if (inside(j, p)) {
      const m = at(meta, at(toks, j).id);
      return { s: m.os, e: m.oe };
    }
    const s = src(origin(j, p));
    return { s, e: s + width(s) };
  };

  for (const { pattern, needs, start, token, check, keep } of RULES) {
    if (needs.length && !needs.some((n) => cur.includes(n))) continue;
    const cuts: { a: number; b: number; os: number; oe: number }[] = [];
    pattern.lastIndex = 0;
    const next = (): RegExpExecArray | null => {
      const from = start ? start(cur, pattern.lastIndex) : pattern.lastIndex;
      if (from < 0) return null;
      pattern.lastIndex = from;
      return pattern.exec(cur);
    };
    for (let m = next(); m; m = next()) {
      const kept = keep && typeof m[1] === 'string' ? m[1].length : 0;
      if (check && !check(m[0].slice(kept))) continue;
      const a = m.index + kept;
      const b = m.index + m[0].length;
      cuts.push({ a, b, os: ends(a).s, oe: ends(b - 1).e });
    }
    if (!cuts.length) continue;
    const nextToks: Tok[] = [];
    const pieces: string[] = [];
    let pos = 0;
    let shift = 0;
    let t = 0;
    for (const { a, b, os, oe } of cuts) {
      let vw = b - a;
      for (; t < toks.length && at(toks, t).cs < b; t++) {
        const k = at(toks, t);
        const end = k.cs + k.len;
        if (end <= a) {
          nextToks.push({ ...k, cs: k.cs + shift });
          continue;
        }
        vw -= Math.min(end, b) - Math.max(k.cs, a);
        if (k.cs < a) nextToks.push({ ...k, cs: k.cs + shift, len: a - k.cs });
        if (end > b) {
          // The rest of this piece follows the new token and may be cut again.
          toks[t] = { ...k, cs: b, len: end - b, vw: k.cs < a ? 0 : k.vw };
          break;
        }
        if (k.cs >= a) vw += k.vw;
      }
      meta.push({ os, oe, text: token });
      nextToks.push({ cs: a + shift, len: token.length, id: meta.length - 1, vw, d: 0 });
      pieces.push(cur.slice(pos, a), token);
      shift += token.length - (b - a);
      pos = b;
    }
    for (; t < toks.length; t++) nextToks.push({ ...at(toks, t), cs: at(toks, t).cs + shift });
    pieces.push(cur.slice(pos));
    let d = 0;
    for (const k of nextToks) {
      d += k.len - k.vw;
      k.d = d;
    }
    cur = pieces.join('');
    toks = nextToks;
  }
  const seen = new Set<number>();
  const out: Span[] = [];
  for (const { id } of toks) {
    if (seen.has(id)) continue;
    seen.add(id);
    const m = at(meta, id);
    out.push({ s: m.os, e: m.oe, token: m.text });
  }
  return out;
}

/** Spans of the text's own view: what today's engine replaces. Exported for tests. */
export function ownSpans(text: string): Span[] {
  return viewSpans(text, ownView(text));
}

/** Whether F (the folded view) can differ from `text`: cheap whole-string checks first. */
function mayFold(text: string): boolean {
  if (!NON_ASCII.test(text)) return false;
  return text.normalize('NFKC') !== text || FORMAT_CLASS.test(text);
}

/**
 * The spans to replace: the union of the rules' spans over the text's own view and its folded
 * view, or `undefined` when only today's engine applies. Exported for tests.
 */
export function maskSpans(text: string): Span[] | undefined {
  // Untyped callers can pass parsed JSON; a non-string threw in the string engine before too.
  if (typeof text !== 'string') throw new TypeError('masking expects a string');
  if (!mayFold(text)) return undefined;
  const folded = foldedView(text);
  if (!folded || folded.cur === text) return undefined;
  const foldSpans = viewSpans(text, folded);
  if (!foldSpans.length) return undefined;
  const parts = [
    ...ownSpans(text).map((p) => ({ ...p, view: 0 })),
    ...foldSpans.map((p) => ({ ...p, view: 1 })),
  ];
  parts.sort((x, y) => x.s - y.s || y.e - x.e || x.view - y.view);
  const merged: Span[] = [];
  for (const { s, e, token } of parts) {
    const last = merged[merged.length - 1];
    if (last && s < last.e) last.e = Math.max(last.e, e);
    else merged.push({ s, e, token });
  }
  return merged;
}

/** Replaces emails, phone numbers, payment cards, IP addresses, IDs and API keys/tokens with tokens. */
export function maskBuiltIn(text: string): string {
  const spans = maskSpans(text);
  if (!spans) return replaceRules(text);
  let out = '';
  let pos = 0;
  for (const { s, e, token } of spans) {
    out += text.slice(pos, s) + token;
    pos = e;
  }
  return out + text.slice(pos);
}

/**
 * Masks text with the built-in patterns, the ones that mask captured text: emails, phone
 * numbers, payment cards, IP addresses, IDs and API keys or tokens become [email], [phone],
 * [card], [ip], [ssn], [iban] and [secret]. Use it on free text you send yourself, such as what
 * a `ToolEventRule`'s `properties` returns: the SDK sends those properties as returned.
 * It ignores `configure({ redact })` and the redact hooks. Returns `undefined` when the text
 * is over 32,000 code points: do not send it. Built-in masking in Node.js cannot time out.
 */
export function maskText(text: string): string | undefined {
  return tooLong(text) ? undefined : maskBuiltIn(text);
}

/** Whether any built-in pattern matches `text`. */
export function hasSensitive(text: string): boolean {
  return maskBuiltIn(text) !== text;
}

/**
 * Masks one opt-in text field per `configure({ redact })`: built-ins, then the customer hook.
 * Returns `undefined` (drop the field) when the hook fails or the text is over
 * {@link MAX_MASKED_CODE_POINTS}, so unmasked text is never sent.
 */
export function redactText(text: string): string | undefined {
  const redact = state.config.redact;
  if (redact === false) return text;
  if (tooLong(text)) {
    debug('text over the masking size cap; dropping the text field');
    return undefined;
  }
  const masked = maskBuiltIn(text);
  if (typeof redact !== 'function') return masked;
  try {
    const result = redact(masked);
    if (typeof result === 'string') return result;
    debug('redact hook returned a non-string; dropping the text field');
  } catch (err) {
    reportError('user_callback', 'redact', err);
  }
  return undefined;
}

/** Every nested string through `configure({ redact })`; any withheld string drops the whole value (`undefined`). */
export function maskValue(value: unknown): unknown {
  return maskNormal(stripBinary(value));
}

function maskNormal(value: unknown): unknown {
  if (typeof value === 'string') return redactText(value);
  if (Array.isArray(value)) {
    const masked: unknown[] = [];
    for (const item of value) {
      const m = maskNormal(item);
      if (m === undefined && item !== undefined) return undefined;
      masked.push(m);
    }
    return masked;
  }
  if (value !== null && typeof value === 'object') {
    const masked: [string, unknown][] = [];
    for (const [key, item] of Object.entries(value)) {
      const m = maskNormal(item);
      if (m === undefined && item !== undefined) return undefined;
      masked.push([key, m]);
    }
    return Object.fromEntries(masked);
  }
  return value;
}
