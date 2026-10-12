import type { ReadableSpan } from '@opentelemetry/sdk-trace-base';
import { spanOrResourceString } from './attributes.js';
import {
  ANONYMOUS_ID_ATTRIBUTE,
  TRACELOOP_SESSION_ID_ATTRIBUTE,
  TRACELOOP_USER_ID_ATTRIBUTE,
} from './constants.js';
import type { SpanIdentity } from './types.js';

/**
 * Default identity: `user.id`, then Traceloop's `traceloop.association.properties.user_id` →
 * `userId`; `rudderstack.anonymous_id`, then `session.id`, then Traceloop's
 * `traceloop.association.properties.session_id` → `anonymousId`. Each key is read from the span
 * then its resource. The exporter falls back to the trace id for `anonymousId`.
 */
export function defaultIdentity(span: ReadableSpan): SpanIdentity {
  return {
    userId:
      spanOrResourceString(span, 'user.id') ??
      spanOrResourceString(span, TRACELOOP_USER_ID_ATTRIBUTE),
    anonymousId:
      spanOrResourceString(span, ANONYMOUS_ID_ATTRIBUTE) ??
      spanOrResourceString(span, 'session.id') ??
      spanOrResourceString(span, TRACELOOP_SESSION_ID_ATTRIBUTE),
  };
}
