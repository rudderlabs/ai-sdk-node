const PREFIX = '[rudderstack-ai]';

/** Logs only when `RUDDERSTACK_AI_DEBUG` is set. */
export function debug(...args: unknown[]): void {
  if (process.env.RUDDERSTACK_AI_DEBUG) console.debug(PREFIX, ...args);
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
    debug('tracking error (ignored)', err);
    return undefined;
  }
}
