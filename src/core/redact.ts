import { debug } from './debug.js';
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

type Check = (match: string) => boolean;
type Rule = [pattern: RegExp, token: string, check?: Check];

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

const OCTET = '(?:25[0-5]|2[0-4][0-9]|1[0-9]{2}|[1-9]?[0-9])';

// Applied in this order; each replaces matches in the output of the previous one.
const RULES: Rule[] = [
  [new RegExp(`${TOKEN}[Bb]earer[ \\t]+[A-Za-z0-9._~+/-]{16,}=*`, 'g'), '[secret]'],
  [new RegExp(`${TOKEN}eyJ[A-Za-z0-9_-]+\\.eyJ[A-Za-z0-9_-]+\\.[A-Za-z0-9_-]+`, 'g'), '[secret]'],
  [new RegExp(`${TOKEN}sk-[A-Za-z0-9_-]{16,}`, 'g'), '[secret]'],
  [new RegExp(`${TOKEN}xox[abposr]-[A-Za-z0-9-]{10,}`, 'g'), '[secret]'],
  [new RegExp(`${TOKEN}gh[pousr]_[A-Za-z0-9]{20,}`, 'g'), '[secret]'],
  [/(?<![A-Za-z0-9])(?:AKIA|ASIA)[A-Z0-9]{16}(?![A-Za-z0-9])/g, '[secret]'],
  [
    new RegExp(
      `[A-Za-z0-9._%+${U}-]+@[A-Za-z0-9${U}-]+(?:\\.[A-Za-z0-9${U}-]+)*\\.[A-Za-z${U}]{2,}`,
      'g',
    ),
    '[email]',
  ],
  [new RegExp(`(?<![A-Za-z0-9.])(?:${OCTET}\\.){3}${OCTET}(?![0-9]|\\.[0-9])`, 'g'), '[ip]'],
  [/(?<![A-Za-z0-9:.])(?:[0-9A-Fa-f]{0,4}:){2,7}[0-9A-Fa-f]{0,4}(?![A-Za-z0-9:])/g, '[ip]', ipv6],
  [/(?<![0-9])[0-9](?:[ -]?[0-9]){12,18}(?![0-9])/g, '[card]', luhn],
  [
    /(?<![A-Za-z0-9+])(?<![0-9][ .-])(?:\+[0-9]{1,3}(?:[ .-]?(?:\([0-9]{1,4}\)|[0-9]{1,4})){2,6}|(?:\([0-9]{2,4}\)[ .-]?|[0-9]{2,4}[ .-])[0-9]{3,4}[ .-][0-9]{3,4})(?![0-9A-Za-z]|[ .-][0-9])/g,
    '[phone]',
    phone,
  ],
];

/** Replaces emails, phone numbers, payment cards, IP addresses and API keys/tokens with tokens. */
export function maskBuiltIn(text: string): string {
  let out = text;
  for (const [pattern, token, check] of RULES) {
    out = out.replace(pattern, (m) => (!check || check(m) ? token : m));
  }
  return out;
}

/** Whether any built-in pattern matches `text`. */
export function hasSensitive(text: string): boolean {
  return maskBuiltIn(text) !== text;
}

/**
 * Masks one opt-in text field per `configure({ redact })`: built-ins, then the customer hook.
 * Returns `undefined` (drop the field) when the hook fails, so unmasked text is never sent.
 */
export function redactText(text: string): string | undefined {
  const redact = state.config.redact;
  if (redact === false) return text;
  const masked = maskBuiltIn(text);
  if (typeof redact !== 'function') return masked;
  try {
    const result = redact(masked);
    if (typeof result === 'string') return result;
    debug('redact hook returned a non-string; dropping the text field');
  } catch (err) {
    debug('redact hook threw; dropping the text field', err);
  }
  return undefined;
}
