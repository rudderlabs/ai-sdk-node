import { VERSION } from '../version.js';
import { LIBRARY_NAME, SPEC_VERSION, SYSTEM_ANONYMOUS_ID } from './constants.js';
import { debug, safe } from './debug.js';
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

/** Sends one track call. Never throws. */
export function emit(
  analytics: AnalyticsClient | null | undefined,
  event: string,
  userId: string | undefined,
  anonymousId: string | undefined,
  properties: Record<string, unknown>,
  { context, integration, timestamp }: EmitOptions = {},
): void {
  if (!analytics) {
    debug('no analytics client; dropping', event);
    return;
  }
  const message: TrackMessage = {
    event,
    properties,
    context: messageContext(context, integration),
  };
  if (timestamp) message.timestamp = timestamp;
  if (userId) message.userId = userId;
  if (anonymousId) message.anonymousId = anonymousId;
  if (!userId && !anonymousId) message.anonymousId = SYSTEM_ANONYMOUS_ID;
  safe(() => analytics.track(message));
}
