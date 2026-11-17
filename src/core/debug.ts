import { types } from 'node:util';
import { state } from './state.js';

const PREFIX = '[rudderstack-ai]';

/** Exception type only: never inspect message, stack, cause, or an instance's mutable name. */
export function errorKind(error: unknown): string {
  // eslint-disable-next-line @typescript-eslint/no-deprecated -- Error.isError is outside our ES2024 type target
  const fallback = types.isNativeError(error) ? 'Error' : typeof error;
  try {
    // Even reflection invokes proxy traps. Native checks do not execute application code.
    if (fallback !== 'Error' || types.isProxy(error)) return fallback;
    const prototype: unknown = Object.getPrototypeOf(error);
    if (!prototype || types.isProxy(prototype)) return fallback;
    const constructor = Object.getOwnPropertyDescriptor(prototype, 'constructor');
    if (!constructor || !('value' in constructor)) return fallback;
    const value: unknown = constructor.value;
    if (typeof value !== 'function' || types.isProxy(value)) return fallback;
    const name = Object.getOwnPropertyDescriptor(value, 'name');
    return name && 'value' in name && typeof name.value === 'string' && name.value
      ? name.value
      : fallback;
  } catch {
    // Hostile proxies must not turn logging into a failure.
  }
  return fallback;
}

/** Logs only when `RUDDERSTACK_AI_DEBUG` is set. */
export function debug(...args: unknown[]): void {
  if (process.env.RUDDERSTACK_AI_DEBUG) console.debug(PREFIX, ...args);
}

/** Logs a failure without passing its potentially secret-bearing value to the console. */
export function debugError(message: string, error: unknown): void {
  if (process.env.RUDDERSTACK_AI_DEBUG) debug(`${message} (${errorKind(error)})`);
}

export function warn(message: string): void {
  console.warn(`${PREFIX} ${message}`);
}

const warned = new Map<string, number>();

/** Lets a warnOnce key warn again (the option it is about was configured anew). */
export function rearmWarning(key: string): void {
  warned.delete(key);
}

/**
 * Warns once per `key` per process, or again after `everyMs` (rate-limited warnings); otherwise
 * logs at debug level.
 */
export function warnOnce(key: string, message: string, everyMs = Infinity): void {
  const last = warned.get(key);
  const now = Date.now();
  if (last !== undefined && now - last < everyMs) {
    debug(message);
    return;
  }
  warned.set(key, now);
  warn(message);
}

/**
 * What failed, for `onError`: `internal` (an SDK bug or a value it could not handle),
 * `credits_unstable` (pricing changed during all three credits attempts),
 * `pause_refused` (pause left the interaction unchanged: reason in_callback or pricing_in_flight;
 * the shared pricing wait bound is 5 s, unreachable with Node synchronous pricing),
 * `user_callback` (your redact, classifier, evaluator or event-rule function threw),
 * `limit_reached` (a memory cap refused or dropped data), `redaction_timeout`, `flush_timeout`
 * (a flush or shutdown gave up waiting), `flush_failed` (your RudderStack client's own flush()
 * failed; the error passed is your client's, unchanged) and `client_outdated` (the RudderStack
 * client is too old).
 */
export type ErrorKind =
  | 'internal'
  | 'user_callback'
  | 'pause_refused'
  | 'credits_unstable'
  | 'limit_reached'
  | 'redaction_timeout'
  | 'flush_timeout'
  | 'flush_failed'
  | 'client_outdated';

export const ERROR_KINDS: readonly ErrorKind[] = [
  'internal',
  'user_callback',
  'pause_refused',
  'credits_unstable',
  'limit_reached',
  'redaction_timeout',
  'flush_timeout',
  'flush_failed',
  'client_outdated',
];

/** The second argument of `onError`: the failure kind and the SDK step that failed. */
export interface ErrorInfo {
  kind: ErrorKind;
  where: string;
  /** Why pause was refused; the interaction is unchanged. */
  reason?: 'in_callback' | 'pricing_in_flight';
}

/** `configure({ onError })`: called at most once per kind per minute, never allowed to throw. */
export type OnErrorFn = (error: unknown, info: ErrorInfo) => void;

/** An error the SDK raises itself (a cap, a timeout): its message holds no user data. */
export class RudderStackAiError extends Error {
  override name = 'RudderStackAiError';
}

/** Shortest gap between two `onError` calls of the same kind. */
export const ON_ERROR_EVERY_MS = 60_000;

const reported = new Map<ErrorKind, number>();

/** Lets the default warning (or the hook) of `kind` fire again. */
export function rearmError(kind: ErrorKind): void {
  reported.delete(kind);
  warned.delete(`error:${kind}`);
}

/**
 * Reports a contained failure: to `onError` when configured (rate-limited per kind), otherwise as
 * one console warning per kind. Default warnings never include the error's message, which can
 * hold secrets; only SDK-made errors ({@link RudderStackAiError}) print theirs. Never throws.
 */
export const inErrorHandler = (entry: number): boolean =>
  state.errorHandlerDepth > 0 && entry <= state.errorHandlerCallbackEntry;

export function reportError(
  kind: ErrorKind,
  where: string,
  error: unknown,
  reason?: ErrorInfo['reason'],
): void {
  try {
    debugError(`${kind} in ${where}`, error);
    const hook = state.config.onError;
    if (typeof hook === 'function') {
      const now = Date.now();
      const last = reported.get(kind);
      if (last !== undefined && now - last < ON_ERROR_EVERY_MS) return;
      reported.set(kind, now);
      try {
        const previousEntry = state.errorHandlerCallbackEntry;
        state.errorHandlerCallbackEntry = ++state.callbackSequence;
        state.errorHandlerDepth++;
        try {
          hook(error, { kind, where, ...(reason ? { reason } : {}) });
        } finally {
          state.errorHandlerDepth--;
          state.errorHandlerCallbackEntry = previousEntry;
        }
      } catch (err) {
        debugError('onError threw (ignored)', err);
      }
      return;
    }
    const detail =
      error instanceof RudderStackAiError ? error.message : `${where} failed (${errorKind(error)})`;
    warnOnce(`error:${kind}`, `${detail} [${kind}]; your code is unaffected`);
  } catch {
    // Reporting must never be the failure.
  }
}

/** Runs tracking logic and swallows any failure: tracking must never break the caller. */
export function safe<T>(fn: () => T, where = 'tracking'): T | undefined {
  try {
    return fn();
  } catch (err) {
    reportError('internal', where, err);
    return undefined;
  }
}
