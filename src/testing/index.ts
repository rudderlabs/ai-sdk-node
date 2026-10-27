/**
 * `@rudderstack/ai/testing`: a RudderStack client that records every call to a JSONL file, for
 * `npx @rudderstack/ai check`. Use it in the harness or test that drives your app, never in production.
 *
 * Make it the app's own RudderStack client where the app builds that client (its factory, module or
 * dependency injection; in tests, the existing mock), before the app calls `configure()` and reads its
 * switches. Then the AI events, the app's legacy calls and the captures with a switch off all go
 * through it. Calling `configure({ analytics: new Recorder() })` after the app started would miss the
 * legacy calls.
 *
 * ```ts
 * import { Recorder } from '@rudderstack/ai/testing';
 *
 * // wherever the app creates its `new Analytics(writeKey, options)`:
 * const analytics = process.env.CAPTURE_FILE ? new Recorder(process.env.CAPTURE_FILE) : new Analytics(...);
 * configure({ analytics });
 * ```
 *
 * @packageDocumentation
 */
import { appendFileSync, closeSync, fstatSync, openSync, readSync, writeSync } from 'node:fs';
import type { AnalyticsClient } from '../core/types.js';

/**
 * Stands in for a `@rudderstack/rudder-sdk-node` `Analytics` client: appends each call as one
 * `{"type": "<method>", ...message}` line, written as the call arrives (synchronously), so a crash or
 * `process.exit` still leaves a capture. Fields set to `null` or `undefined` are left out, and the
 * method always names the `type`. A set `userId` or `anonymousId` that is not a string is turned
 * into one with `JSON.stringify`, as rudder-sdk-node does before sending. Messages are any object
 * (`{ userId, event, ... }`), interface types included. Per-call callbacks run once the line is
 * written.
 */
export class Recorder implements AnalyticsClient {
  /**
   * @param path - File the calls are appended to; created here (so a run that sends nothing still
   *   leaves a capture), never truncated. An existing capture without a final line break gets one.
   */
  constructor(readonly path = 'events.jsonl') {
    // a capture without a final line break gets one, so the next record starts its own line
    const fd = openSync(path, 'a+');
    try {
      const { size } = fstatSync(fd);
      const last = Buffer.alloc(1);
      if (size && readSync(fd, last, 0, 1, size - 1) === 1 && !'\n\r'.includes(last.toString())) {
        writeSync(fd, '\n');
      }
    } finally {
      closeSync(fd);
    }
  }

  #record(type: string, message: object, callback?: () => void): this {
    // only the fields that are set, as rudder-sdk-python records them; the method names the type
    const fields = Object.entries(message)
      .filter(([k, v]) => v !== undefined && v !== null && k !== 'type')
      .map(([k, v]): [string, unknown] =>
        // rudder-sdk-node coerces a set, non-string userId or anonymousId with JSON.stringify
        (k === 'userId' || k === 'anonymousId') && v && typeof v !== 'string'
          ? [k, JSON.stringify(v)]
          : [k, v],
      );
    appendFileSync(this.path, JSON.stringify({ type, ...Object.fromEntries(fields) }) + '\n');
    callback?.();
    return this;
  }

  /** Records a track call. */
  track(message: object, callback?: () => void): this {
    return this.#record('track', message, callback);
  }

  /** Records an identify call. */
  identify(message: object, callback?: () => void): this {
    return this.#record('identify', message, callback);
  }

  /** Records a page call. */
  page(message: object, callback?: () => void): this {
    return this.#record('page', message, callback);
  }

  /** Records a screen call. */
  screen(message: object, callback?: () => void): this {
    return this.#record('screen', message, callback);
  }

  /** Records a group call. */
  group(message: object, callback?: () => void): this {
    return this.#record('group', message, callback);
  }

  /** Records an alias call. */
  alias(message: object, callback?: () => void): this {
    return this.#record('alias', message, callback);
  }

  /** Writes are unbuffered: nothing to send, so `callback` runs at once. */
  flush(callback?: (error?: Error, data?: unknown) => void): Promise<void> {
    callback?.();
    return Promise.resolve();
  }

  /** Nothing is queued: `callback` runs at once without an error. */
  createPersistenceQueue(_options: unknown, callback: (error?: Error | string) => void): void {
    callback();
  }
}
