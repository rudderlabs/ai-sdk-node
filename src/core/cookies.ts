import { mergeAppMaps } from './normalize.js';
import { createRequire } from 'node:module';
import { debug, debugError, safe } from './debug.js';
import { state, type AiContextValues } from './state.js';
import type { MessageContext } from './types.js';

/** Identity read from the RudderStack JavaScript SDK (v3) cookies. */
export interface CookieIdentity {
  anonymousId?: string | undefined;
  userId?: string | undefined;
  /** `rl_session` id, sent as `context.sessionId` (a number, as the JavaScript SDK sends it). */
  sessionId?: number | undefined;
}

/** A raw `Cookie` header, or cookie values by name (`{ rl_anonymous_id, rl_session, rl_user_id }`). */
export type CookieInput = string | Readonly<Record<string, string | undefined>>;

/**
 * An incoming request: a Node `IncomingMessage`, a Fetch `Request`, or anything with a `cookie`
 * header in `headers` (a `Headers`-like object with `get()` or a plain object).
 */
export interface RequestLike {
  headers?:
    | { get(name: string): string | null | undefined }
    | Readonly<Record<string, string | readonly string[] | undefined>>
    | undefined;
}

type Decrypt = (value: string) => unknown;
let decrypt: Decrypt | undefined;

// Loaded on the first cookie read, so importing the package without cookies never loads it.
function decryptor(): Decrypt {
  decrypt ??= (
    createRequire(import.meta.url)('@rudderstack/analytics-js-cookies') as {
      getDecryptedValue: Decrypt;
    }
  ).getDecryptedValue;
  return decrypt;
}

/** The `Cookie` header of a request, or `undefined`. Never throws. */
export function cookieHeader(request: RequestLike | null | undefined): string | undefined {
  try {
    const headers = request?.headers;
    if (!headers) return undefined;
    const value =
      typeof (headers as { get?: unknown }).get === 'function'
        ? (headers as { get(name: string): string | null | undefined }).get('cookie')
        : ((headers as Record<string, unknown>).cookie ??
          (headers as Record<string, unknown>).Cookie);
    if (Array.isArray(value))
      return value.filter((v) => typeof v === 'string').join('; ') || undefined;
    return typeof value === 'string' && value !== '' ? value : undefined;
  } catch (err) {
    debugError('could not read the cookie header (ignored)', err);
    return undefined;
  }
}

/** Splits a `Cookie` header into raw (still URL-encoded) values; a repeated name keeps the last value. */
function parseCookieHeader(header: string): Map<string, string> {
  const out = new Map<string, string>();
  for (const pair of header.split(';')) {
    const at = pair.indexOf('=');
    if (at < 0) continue;
    const name = pair.slice(0, at).trim();
    if (name) out.set(name, pair.slice(at + 1).trim());
  }
  return out;
}

/** Reads one cookie from a `Cookie` header (parsed into a `Map`, so names never become object keys) or a map. */
function cookieReader(input: CookieInput): (name: string) => string | undefined {
  if (typeof input !== 'string') return (name) => input[name];
  const cookies = parseCookieHeader(input);
  return (name) => cookies.get(name);
}

/**
 * Decodes one cookie value as the JavaScript SDK wrote it: URL-decoded, then `RS_ENC_v3_` +
 * base64 JSON (or plain JSON) via `@rudderstack/analytics-js-cookies`. `null` when unreadable.
 */
export function decodeCookieValue(raw: string): unknown {
  let value: string;
  try {
    value = decodeURIComponent(raw);
  } catch {
    return null;
  }
  if (value === '') return null;
  try {
    return decryptor()(value) ?? null;
  } catch {
    return null;
  }
}

const isSessionId = (v: unknown): v is number => Number.isSafeInteger(v) && (v as number) > 0;

interface SessionCookie {
  id?: unknown;
  expiresAt?: unknown;
  cutOff?: { enabled?: unknown; expiresAt?: unknown } | null;
}

/** An `rl_session` the browser SDK has already ended: past its expiry or its enabled cut-off. */
function ended(session: SessionCookie): boolean {
  const now = Date.now();
  const past = (t: unknown) => typeof t === 'number' && t < now;
  return (
    past(session.expiresAt) || (session.cutOff?.enabled === true && past(session.cutOff.expiresAt))
  );
}

/** The RudderStack JavaScript SDK cookies; the only ones kept from a request. */
const RUDDERSTACK_COOKIES = ['rl_anonymous_id', 'rl_user_id', 'rl_session'] as const;

/** Only the RudderStack cookies of a `Cookie` header or map (the app's own cookies are never kept). */
export function rudderstackCookies(
  input: CookieInput | null | undefined,
): Record<string, string> | undefined {
  if (!input) return undefined;
  const cookie = cookieReader(input);
  const out: Record<string, string> = {};
  for (const name of RUDDERSTACK_COOKIES) {
    const value = cookie(name);
    if (typeof value === 'string') out[name] = value;
  }
  return Object.keys(out).length ? out : undefined;
}

/** Reads `rl_anonymous_id`, `rl_user_id` and the `rl_session` id. Unreadable cookies are skipped. */
export function identityFromCookies(input: CookieInput | null | undefined): CookieIdentity {
  const identity: CookieIdentity = {};
  if (!input) return identity;
  const cookie = cookieReader(input);
  const read = (name: string): unknown => {
    const value = cookie(name);
    if (typeof value !== 'string') return undefined;
    const decoded = decodeCookieValue(value);
    if (decoded === null) debug(`unreadable ${name} cookie (ignored)`);
    return decoded;
  };
  const anonymousId = read('rl_anonymous_id');
  if (typeof anonymousId === 'string' && anonymousId !== '') identity.anonymousId = anonymousId;
  const userId = read('rl_user_id');
  if (typeof userId === 'string' && userId !== '') identity.userId = userId;
  const session = read('rl_session') as SessionCookie | null | undefined;
  if (session && typeof session === 'object' && isSessionId(session.id) && !ended(session))
    identity.sessionId = session.id;
  return identity;
}

/** Explicit identity plus cookie inputs, as interactions and `trackAction` take them. */
export interface IdentityInputs {
  userId?: string | undefined;
  anonymousId?: string | undefined;
  request?: RequestLike | undefined;
  cookies?: CookieInput | undefined;
  identityFromCookies?: boolean | undefined;
}

/**
 * Explicit options > explicit `aiContext` values > cookies (the options' own, else the context's).
 * Empty strings are absent. The cookie `userId` is only a fallback for a visitor nobody identified:
 * an explicit anonymous visitor never takes a (possibly stale) cookie `userId`.
 */
export function resolveIdentity(
  options: IdentityInputs,
  ctx: AiContextValues = {},
): CookieIdentity {
  const source = options.cookies ?? cookieHeader(options.request) ?? ctx.cookies;
  const enabled =
    options.identityFromCookies ?? ctx.identityFromCookies ?? state.config.identityFromCookies;
  let cookie: CookieIdentity = {};
  if (source && enabled) cookie = safe(() => identityFromCookies(source)) ?? {};
  else if (source) debug('identityFromCookies is off; cookies ignored');
  const id = (v: unknown) => (typeof v === 'string' && v !== '' ? v : undefined);
  const userId = id(options.userId) ?? id(ctx.userId);
  const anonymousId = id(options.anonymousId) ?? id(ctx.anonymousId);
  return {
    userId: userId ?? (anonymousId ? undefined : cookie.userId),
    anonymousId: anonymousId ?? cookie.anonymousId,
    sessionId: cookie.sessionId,
  };
}

/** Adds `sessionId` to the message context unless the app set one. */
export function withSessionId(
  context: MessageContext | undefined,
  sessionId: number | undefined,
): MessageContext | undefined {
  if (sessionId === undefined || (context && 'sessionId' in context)) return context;
  return mergeAppMaps(context, { sessionId });
}
