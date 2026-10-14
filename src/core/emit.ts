import { VERSION } from '../version.js';
import { LIBRARY_NAME, SPEC_VERSION, SYSTEM_ANONYMOUS_ID } from './constants.js';
import { debug, debugError, errorKind, warnOnce } from './debug.js';
import { state } from './state.js';
import type { AnalyticsClient, Integration, MessageContext, TrackMessage } from './types.js';

const FLUSH_GUARD = Symbol.for('@rudderstack/ai.flushGuard');
type GuardedFlush = NonNullable<AnalyticsClient['flush']> & { [FLUSH_GUARD]?: true };

/**
 * Adds `context.wrapperLibrary` (with the AI events `specVersion`). `context.library` belongs to the core RudderStack SDK;
 * a `wrapperLibrary` set by an outer layer is nested inside ours, never replaced.
 */
export function messageContext(
  context: MessageContext | undefined,
  integration: Integration | undefined,
): MessageContext {
  const ours: Record<string, unknown> = {
    name: LIBRARY_NAME,
    version: VERSION,
    specVersion: SPEC_VERSION,
    integration: integration ?? 'manual',
  };
  if (context?.wrapperLibrary) ours.wrapperLibrary = context.wrapperLibrary;
  return { ...(context ?? {}), wrapperLibrary: ours };
}

export interface EmitOptions {
  context?: MessageContext | undefined;
  integration?: Integration | undefined;
  timestamp?: Date | undefined;
}

/** Marks a promise rejection handled without exposing its potentially secret-bearing reason. */
export function ignoreRejection(result: unknown, message: string): void {
  if (!result || typeof (result as PromiseLike<unknown>).then !== 'function') return;
  (result as PromiseLike<unknown>).then(undefined, (error: unknown) => {
    debugError(message, error);
  });
}

/**
 * Rudder's Node client can call its async `flush()` without observing the returned promise. Guard
 * every flush invocation so a data-plane outage cannot become an unhandled rejection in the host.
 */
function guardFlush(analytics: AnalyticsClient): void {
  let flush: unknown;
  try {
    flush = Reflect.get(analytics, 'flush');
  } catch {
    return;
  }
  if (typeof flush !== 'function' || (flush as GuardedFlush)[FLUSH_GUARD]) return;
  try {
    const originalFlush = flush as (
      this: AnalyticsClient,
      callback?: (error?: unknown) => void,
    ) => unknown;
    const guardedFlush = function (callback?: (error?: unknown) => void): unknown {
      const result =
        callback === undefined
          ? originalFlush.call(analytics)
          : originalFlush.call(analytics, callback);
      ignoreRejection(result, 'analytics flush rejected (ignored)');
      return result;
    } as GuardedFlush;
    for (const [key, descriptor] of Object.entries(Object.getOwnPropertyDescriptors(flush))) {
      if (key !== 'length' && key !== 'name' && key !== 'prototype')
        Object.defineProperty(guardedFlush, key, descriptor);
    }
    Object.defineProperty(guardedFlush, 'length', { value: flush.length });
    Object.defineProperty(guardedFlush, FLUSH_GUARD, { value: true });
    analytics.flush = guardedFlush;
  } catch {
    // A frozen/custom client cannot be patched; explicit SDK flushes are still guarded by flushClient.
  }
}

/** Remembers and guards a client the SDK sent through, so `flush()` reaches it safely. */
export function rememberClient(analytics: AnalyticsClient | null | undefined): void {
  if (!analytics || typeof analytics !== 'object') return;
  guardFlush(analytics);
  if (state.clientSeen.has(analytics)) return;
  state.clientSeen.add(analytics);
  state.clients.add(new WeakRef(analytics));
}

/** Sends one track call. Never throws. */
export function emit(
  analytics: AnalyticsClient | null | undefined,
  event: string,
  userId: string | undefined,
  anonymousId: string | undefined,
  properties: Record<string, unknown>,
  { context, integration, timestamp }: EmitOptions = {},
): void {
  if (!analytics || typeof analytics.track !== 'function') {
    warnOnce(
      'no-client',
      'no RudderStack client configured (configure({ analytics })); AI events are dropped',
    );
    debug('dropped', event);
    return;
  }
  rememberClient(analytics);
  const message: TrackMessage = {
    event,
    properties,
    context: messageContext(context, integration),
  };
  message.timestamp = timestamp ?? new Date();
  if (userId) message.userId = userId;
  if (anonymousId) message.anonymousId = anonymousId;
  if (!userId && !anonymousId) message.anonymousId = SYSTEM_ANONYMOUS_ID;
  let result: unknown;
  try {
    result = analytics.track(message);
  } catch (err) {
    warnOnce(
      'track-failed',
      `RudderStack client track() failed (${errorKind(err)}); events may be lost`,
    );
    debugError('track() threw', err);
    return;
  }
  // An async client's rejection must not become an unhandled rejection in the caller's process.
  ignoreRejection(result, 'analytics client rejected (ignored)');
}
