// Writes spec/fixtures/cookies-v3.json: RudderStack JavaScript SDK (v3) cookie values encrypted
// and decoded with @rudderstack/analytics-js-cookies, plus the identity each Cookie header yields.
// Both SDKs must reproduce `decoded` and `expected` exactly. Run: node scripts/generate-cookies-fixture.mjs
import { readFileSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { getDecryptedValue, getEncryptedValue } = require('@rudderstack/analytics-js-cookies');
const { version } = JSON.parse(
  readFileSync(
    new URL('../node_modules/@rudderstack/analytics-js-cookies/package.json', import.meta.url),
    'utf8',
  ),
);

const ANONYMOUS_ID = '9f7e1c2a-4b3d-4e5f-8a6b-7c8d9e0f1a2b';
const USER_ID = 'usér_42 ✓';
// Far-future expiry, so the sessions stay live; EXPIRED_SESSION is in the past.
const SESSION = {
  id: 1760342400123,
  expiresAt: 4102444800000,
  timeout: 1800000,
  autoTrack: true,
  sessionStart: true,
};
const MANUAL_SESSION = { id: 1760342499999, manualTrack: true };
const CUTOFF_SESSION = {
  id: 1760342455555,
  expiresAt: 4102444855555,
  timeout: 1800000,
  autoTrack: true,
  cutOff: { enabled: true, duration: 43200000, expiresAt: 4102488055555 },
};
const EXPIRED_SESSION = {
  id: 1760342411111,
  expiresAt: 1760344211111,
  timeout: 1800000,
  autoTrack: true,
};
const CUT_OFF_PASSED_SESSION = {
  id: 1760342422222,
  expiresAt: 4102444822222,
  timeout: 1800000,
  autoTrack: true,
  cutOff: { enabled: true, duration: 43200000, expiresAt: 1760385622222 },
};

const enc = (v) => getEncryptedValue(v);
// As the browser writes it: the cookie library URL-encodes the encrypted value.
const browser = (v) => encodeURIComponent(enc(v));

// Mirrors decodeCookieValue in src/core/cookies.ts with the package doing the decryption.
function decode(raw) {
  let value;
  try {
    value = decodeURIComponent(raw);
  } catch {
    return null;
  }
  return value === '' ? null : (getDecryptedValue(value) ?? null);
}

const values = [
  [
    'anonymous_id',
    'An anonymousId as the browser writes it: encrypted, then URL-encoded.',
    browser(ANONYMOUS_ID),
  ],
  [
    'anonymous_id_not_url_encoded',
    'The same value without URL encoding (base64 "=" kept), as some servers set it.',
    enc(ANONYMOUS_ID),
  ],
  [
    'user_id_unicode',
    'A userId with non-ASCII characters: base64 of the UTF-8 JSON.',
    browser(USER_ID),
  ],
  ['session_auto', 'An auto-tracked session object.', browser(SESSION)],
  ['session_manual', 'A manual session object.', browser(MANUAL_SESSION)],
  ['session_cut_off', 'A session object with a cut-off.', browser(CUTOFF_SESSION)],
  ['encrypted_number', 'An encrypted JSON number.', browser(42)],
  ['encrypted_null', 'An encrypted JSON null.', browser(null)],
  ['encrypted_empty_string', 'An encrypted empty string.', browser('')],
  [
    'missing_base64_padding',
    'Base64 without its "=" padding still decodes.',
    enc(ANONYMOUS_ID).replace(/=+$/, ''),
  ],
  [
    'unencrypted_json_string',
    'No prefix: the value is parsed as JSON (a quoted string).',
    encodeURIComponent(JSON.stringify('plain-anonymous-id')),
  ],
  ['unencrypted_json_number', 'No prefix: a JSON number.', '1760342400123'],
  ['unencrypted_bare_string', 'No prefix and not JSON: unreadable.', 'plain-anonymous-id'],
  ['prefix_only', 'The prefix with nothing after it: unreadable.', 'RS_ENC_v3_'],
  ['malformed_base64', 'Not base64 after the prefix: unreadable.', 'RS_ENC_v3_not*base64!'],
  ['truncated', 'Base64 of a JSON value cut short: unreadable.', enc(SESSION).slice(0, 40)],
  [
    'malformed_url_encoding',
    'Invalid percent-encoding: unreadable.',
    `${enc(ANONYMOUS_ID).slice(0, 20)}%E0%A4%A`,
  ],
  [
    'legacy_v1_1',
    'A legacy v1.1 AES value ("RudderEncrypt:"): not supported, unreadable.',
    encodeURIComponent('RudderEncrypt:U2FsdGVkX1+5q8gZ3tqk6H5Hc5m3Qm1XbQkGd0Q5Hq0='),
  ],
  ['empty', 'An empty value: unreadable.', ''],
].map(([name, description, raw]) => ({ name, description, raw, decoded: decode(raw) }));

const header = (pairs) => pairs.map(([k, v]) => `${k}=${v}`).join('; ');
const identities = [
  {
    name: 'all_three',
    description: 'All three cookies among unrelated ones.',
    cookies: header([
      ['_ga', 'GA1.1.1'],
      ['rl_anonymous_id', browser(ANONYMOUS_ID)],
      ['rl_user_id', browser(USER_ID)],
      ['rl_session', browser(SESSION)],
      ['theme', 'dark'],
    ]),
  },
  {
    name: 'no_spaces_and_padding',
    description:
      'No space after ";", unencoded base64 padding in values: split on the first "=" only.',
    cookies: `rl_anonymous_id=${enc(ANONYMOUS_ID)};rl_session=${enc(MANUAL_SESSION)}`,
  },
  {
    name: 'whitespace_around_names_and_values',
    description: 'Whitespace around names and values is trimmed; a segment without "=" is skipped.',
    cookies: ` flag ;  rl_anonymous_id = ${browser(ANONYMOUS_ID)} ; rl_session=${browser(CUTOFF_SESSION)}  `,
  },
  {
    name: 'duplicate_name_last_wins',
    description: 'A repeated cookie name keeps the last value, as the browser SDK reads it.',
    cookies: header([
      ['rl_anonymous_id', browser('first-anonymous-id')],
      ['rl_anonymous_id', browser(ANONYMOUS_ID)],
    ]),
  },
  {
    name: 'map_decoded_values',
    description:
      'A name-to-value map with values already URL-decoded (cookie-parser, Next.js cookies()).',
    cookies: {
      rl_anonymous_id: enc(ANONYMOUS_ID),
      rl_user_id: enc(USER_ID),
      rl_session: enc(SESSION),
      other: 'x',
    },
  },
  {
    name: 'map_url_encoded_values',
    description: 'A name-to-value map with raw URL-encoded values.',
    cookies: { rl_anonymous_id: browser(ANONYMOUS_ID), rl_session: browser(MANUAL_SESSION) },
  },
  {
    name: 'malformed_anonymous_id_valid_session',
    description: 'An unreadable cookie is skipped; the others are still read.',
    cookies: header([
      ['rl_anonymous_id', 'RS_ENC_v3_not*base64!'],
      ['rl_session', browser(SESSION)],
    ]),
  },
  {
    name: 'session_expired',
    description: 'A session whose expiresAt is in the past has ended: no sessionId.',
    cookies: header([
      ['rl_anonymous_id', browser(ANONYMOUS_ID)],
      ['rl_session', browser(EXPIRED_SESSION)],
    ]),
  },
  {
    name: 'session_cut_off_passed',
    description: 'A session past its enabled cut-off (cutOff.expiresAt) has ended: no sessionId.',
    cookies: header([['rl_session', browser(CUT_OFF_PASSED_SESSION)]]),
  },
  {
    name: 'session_manual_no_expiry',
    description: 'A manual session has no expiresAt and stays valid.',
    cookies: header([['rl_session', browser(MANUAL_SESSION)]]),
  },
  {
    name: 'session_without_id',
    description: 'A session object without an id gives no sessionId.',
    cookies: header([['rl_session', browser({ autoTrack: true, timeout: 1800000 })]]),
  },
  {
    name: 'session_id_string',
    description:
      'A string session id is not a session id (the JavaScript SDK always stores a number).',
    cookies: header([['rl_session', browser({ id: '1760342400123', autoTrack: true })]]),
  },
  {
    name: 'session_id_zero',
    description: 'Session id 0, as the JavaScript SDK drops it (`id || undefined`).',
    cookies: header([['rl_session', browser({ id: 0 })]]),
  },
  {
    name: 'session_id_not_integer',
    description: 'A non-integer session id is ignored.',
    cookies: header([['rl_session', browser({ id: 1760342400.5 })]]),
  },
  {
    name: 'session_number_not_object',
    description: 'A bare number in rl_session is not a session object.',
    cookies: header([['rl_session', browser(1760342400123)]]),
  },
  {
    name: 'non_string_ids',
    description: 'Ids that are not non-empty strings are ignored.',
    cookies: header([
      ['rl_anonymous_id', browser(42)],
      ['rl_user_id', browser('')],
    ]),
  },
  {
    name: 'user_id_null',
    description: 'rl_user_id holding null (after a reset) gives no userId.',
    cookies: header([
      ['rl_anonymous_id', browser(ANONYMOUS_ID)],
      ['rl_user_id', browser(null)],
    ]),
  },
  {
    name: 'legacy_cookies',
    description: 'Legacy v1.1 AES cookies are not supported: no identity.',
    cookies: header([
      [
        'rl_anonymous_id',
        encodeURIComponent('RudderEncrypt:U2FsdGVkX1+5q8gZ3tqk6H5Hc5m3Qm1XbQkGd0Q5Hq0='),
      ],
    ]),
  },
  {
    name: 'no_rudderstack_cookies',
    description: 'Only unrelated cookies.',
    cookies: '_ga=GA1.1.1; theme=dark',
  },
  { name: 'empty_header', description: 'An empty header.', cookies: '' },
];

// The expected identity, from the package's decoded values (see identityFromCookies).
function identity(cookies) {
  const raw =
    typeof cookies === 'string'
      ? Object.fromEntries(
          cookies
            .split(';')
            .filter((p) => p.includes('='))
            .map((p) => [p.slice(0, p.indexOf('=')).trim(), p.slice(p.indexOf('=') + 1).trim()])
            .filter(([k]) => k),
        )
      : cookies;
  const read = (name) => (typeof raw[name] === 'string' ? decode(raw[name]) : null);
  const out = {};
  const anonymousId = read('rl_anonymous_id');
  if (typeof anonymousId === 'string' && anonymousId) out.anonymous_id = anonymousId;
  const userId = read('rl_user_id');
  if (typeof userId === 'string' && userId) out.user_id = userId;
  const session = read('rl_session');
  const now = Date.now();
  const ended =
    (typeof session?.expiresAt === 'number' && session.expiresAt < now) ||
    (session?.cutOff?.enabled === true &&
      typeof session.cutOff.expiresAt === 'number' &&
      session.cutOff.expiresAt < now);
  if (
    session &&
    typeof session === 'object' &&
    Number.isSafeInteger(session.id) &&
    session.id > 0 &&
    !ended
  )
    out.session_id = session.id;
  return out;
}

const fixture = {
  fixture_version: 1,
  description:
    'RudderStack JavaScript SDK (v3) cookies: each `raw` value (as in a Cookie header) URL-decodes, then decrypts ("RS_ENC_v3_" + base64 of UTF-8 JSON, or plain JSON without the prefix) to `decoded`; null means unreadable. Each `cookies` input (a Cookie header or a name-to-value map) yields `expected`: anonymous_id from rl_anonymous_id, user_id from rl_user_id, session_id from rl_session.id unless the session has ended (a numeric expiresAt in the past, or an enabled cutOff whose numeric expiresAt is in the past). Legacy v1.1 "RudderEncrypt:" (AES) values are not supported.',
  generated_with: `@rudderstack/analytics-js-cookies@${version} getEncryptedValue / getDecryptedValue (scripts/generate-cookies-fixture.mjs)`,
  values,
  identities: identities.map((c) => ({ ...c, expected: identity(c.cookies) })),
};
writeFileSync(
  new URL('../spec/fixtures/cookies-v3.json', import.meta.url),
  `${JSON.stringify(fixture, null, 2)}\n`,
);
console.log(`wrote ${values.length} values and ${identities.length} identities`);
