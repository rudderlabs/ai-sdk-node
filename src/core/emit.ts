import { VERSION } from '../version.js';
import { LIBRARY_NAME, SPEC_VERSION, SYSTEM_ANONYMOUS_ID } from './constants.js';
import { debug, warnOnce } from './debug.js';
import { state } from './state.js';
import type { AnalyticsClient, Integration, MessageContext, TrackMessage } from './types.js';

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

/** Remembers a client the SDK sent through, so `flush()` reaches it. */
export function rememberClient(analytics: AnalyticsClient | null | undefined): void {
  if (!analytics || typeof analytics !== 'object' || state.clientSeen.has(analytics)) return;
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
      `RudderStack client track() failed (${err instanceof Error ? err.name : typeof err}); events may be lost`,
    );
    debug('track() threw', err);
    return;
  }
  // An async client's rejection must not become an unhandled rejection in the caller's process.
  if (result && typeof (result as PromiseLike<unknown>).then === 'function') {
    (result as PromiseLike<unknown>).then(undefined, (err: unknown) => {
      debug('analytics client rejected (ignored)', err);
    });
  }
}
