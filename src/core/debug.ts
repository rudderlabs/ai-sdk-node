const PREFIX = '[rudderstack-ai]';

/** A non-secret description for failures that may contain request credentials or headers. */
export function errorKind(error: unknown): string {
  return error instanceof Error ? error.name : typeof error;
}

/** Logs only when `RUDDERSTACK_AI_DEBUG` is set. */
export function debug(...args: unknown[]): void {
  if (process.env.RUDDERSTACK_AI_DEBUG) console.debug(PREFIX, ...args);
}

/** Logs a failure without passing its potentially secret-bearing value to the console. */
export function debugError(message: string, error: unknown): void {
  debug(`${message} (${errorKind(error)})`);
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

/** Runs tracking logic and swallows any failure: tracking must never break the caller. */
export function safe<T>(fn: () => T): T | undefined {
  try {
    return fn();
  } catch (err) {
    debugError('tracking error (ignored)', err);
    return undefined;
  }
}
