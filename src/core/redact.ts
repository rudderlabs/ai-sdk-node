import { stripBinary } from './normalize.js';
import { debug, reportError } from './debug.js';
import { state } from './state.js';

/**
 * Built-in masking of opt-in text (`prompt_text`, `response_text`, `feedback_text`,
 * `intent_summary`). The patterns are shared with the Python SDK through
 * `spec/fixtures/redaction-v0.1.json`: no `\b`, `\d`, `\w` or flags, because Python's
 * `re` makes those Unicode-aware; boundaries are explicit ASCII classes instead.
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

type CheckName = 'luhn' | 'ipv6' | 'phone' | 'ssn' | 'iban';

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
    pattern: `((?<![A-Za-z0-9_-])(?:${SECRET_KEYS})["']?[ \\t]*[:=][ \\t]*["']?)[^ \\t\\r\\n"'&,;]{4,}`,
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

const CHECKS: Record<CheckName, (match: string) => boolean> = { luhn, ipv6, phone, ssn, iban };
const TOKENS: Record<RuleSource['token'], string> = {
  secret: '[secret]',
  email: '[email]',
  ip: '[ip]',
  card: '[card]',
  phone: '[phone]',
  ssn: '[ssn]',
  iban: '[iban]',
};

const RULES = RULE_SOURCES.map((r) => ({
  pattern: new RegExp(r.pattern, 'g'),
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

/** Replaces emails, phone numbers, payment cards, IP addresses, IDs and API keys/tokens with tokens. */
export function maskBuiltIn(text: string): string {
  let out = text;
  for (const { pattern, token, check, keep } of RULES) {
    out = out.replace(pattern, (m: string, group: unknown) => {
      if (check && !check(m)) return m;
      return keep && typeof group === 'string' ? group + token : token;
    });
  }
  return out;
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
