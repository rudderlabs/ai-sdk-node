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
import { appendFileSync } from 'node:fs';
import type { AnalyticsClient, TrackMessage } from '../core/types.js';

/** A RudderStack call's message, as the app passes it (`userId`, `event`, `traits`, ...). */
export type RecordedMessage = Record<string, unknown>;

/**
 * Stands in for a `@rudderstack/rudder-sdk-node` `Analytics` client: appends each call as one
 * `{"type": "<method>", ...message}` line (fields set to `null` or `undefined` left out), written as the call arrives (synchronously), so a crash or
 * `process.exit` still leaves a capture. Per-call callbacks run once the line is written.
 */
export class Recorder implements AnalyticsClient {
  /**
   * @param path - File the calls are appended to; created here (so a run that sends nothing still
   *   leaves a capture), never truncated.
   */
  constructor(readonly path = 'events.jsonl') {
    appendFileSync(path, '');
  }

  #record(type: string, message: object, callback?: () => void): this {
    // only the fields that are set, as rudder-sdk-python records them
    const fields = Object.entries(message).filter(([, v]) => v !== undefined && v !== null);
    appendFileSync(this.path, JSON.stringify({ type, ...Object.fromEntries(fields) }) + '\n');
    callback?.();
    return this;
  }

  /** Records a track call. */
  track(message: TrackMessage | RecordedMessage, callback?: () => void): this {
    return this.#record('track', message, callback);
  }

  /** Records an identify call. */
  identify(message: RecordedMessage, callback?: () => void): this {
    return this.#record('identify', message, callback);
  }

  /** Records a page call. */
  page(message: RecordedMessage, callback?: () => void): this {
    return this.#record('page', message, callback);
  }

  /** Records a screen call. */
  screen(message: RecordedMessage, callback?: () => void): this {
    return this.#record('screen', message, callback);
  }

  /** Records a group call. */
  group(message: RecordedMessage, callback?: () => void): this {
    return this.#record('group', message, callback);
  }

  /** Records an alias call. */
  alias(message: RecordedMessage, callback?: () => void): this {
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
