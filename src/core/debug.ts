const PREFIX = '[rudderstack-ai]';

/** Logs only when `RUDDERSTACK_AI_DEBUG` is set. */
export function debug(...args: unknown[]): void {
  if (process.env.RUDDERSTACK_AI_DEBUG) console.debug(PREFIX, ...args);
}

export function warn(message: string): void {
  console.warn(`${PREFIX} ${message}`);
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
