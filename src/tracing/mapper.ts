import { SpanKind, SpanStatusCode, diag } from '@opentelemetry/api';
import type { ReadableSpan } from '@opentelemetry/sdk-trace-base';
import { LIBRARY_NAME } from '../core/constants.js';
import { VERSION } from '../version.js';
import { asString, spanOrResourceString } from './attributes.js';
import {
  DEFAULT_EVENT_NAME,
  DEFAULT_MAX_EVENT_BYTES,
  INTERACTION_ID_ATTRIBUTE,
  SCHEMA_VERSION,
  TRACING_INTEGRATION,
} from './constants.js';
import { maskContent, stripContent } from './content.js';
import { summarizeGenAi } from './genai.js';
import { defaultIdentity } from './identity.js';
import { getScopeAttributes, hrTimeToNanos, spanToOtlp } from './otlp.js';
import { jsonByteLength, truncateToFit } from './truncate.js';
import type {
  GenAiSummary,
  IntegrationPreset,
  RudderStackTracingOptions,
  SpanIdentity,
  SpanTrackMessage,
  WrapperLibrary,
} from './types.js';

const SPAN_KIND_NAMES: Record<SpanKind, string> = {
  [SpanKind.INTERNAL]: 'internal',
  [SpanKind.SERVER]: 'server',
  [SpanKind.CLIENT]: 'client',
  [SpanKind.PRODUCER]: 'producer',
  [SpanKind.CONSUMER]: 'consumer',
};

const STATUS_NAMES: Record<SpanStatusCode, string> = {
  [SpanStatusCode.UNSET]: 'unset',
  [SpanStatusCode.OK]: 'ok',
  [SpanStatusCode.ERROR]: 'error',
};

/** The generic OpenTelemetry preset (`context.wrapperLibrary.integration = "tracing"`). */
export const OTEL_PRESET: IntegrationPreset = { integration: TRACING_INTEGRATION };

type MapperOptions = Omit<RudderStackTracingOptions, 'analytics'>;

/** UTC ISO 8601 with millisecond precision, truncating (not rounding) sub-millisecond digits. */
function nanosToIso(nanos: bigint): string {
  return new Date(Number(nanos / 1_000_000n)).toISOString();
}

function resolveIdentity(
  span: ReadableSpan,
  options: MapperOptions,
  preset: IntegrationPreset,
): SpanIdentity {
  const fallback = preset.resolveIdentity ?? defaultIdentity;
  if (options.resolveIdentity) {
    try {
      const custom = options.resolveIdentity(span);
      if (custom?.userId || custom?.anonymousId) return custom;
    } catch (error) {
      diag.warn('[rudderstack-ai] resolveIdentity threw; using the default identity', error);
    }
  }
  return fallback(span) ?? {};
}

function resolveExtraProperties(
  span: ReadableSpan,
  options: MapperOptions,
): Record<string, unknown> | undefined {
  const extra = options.extraProperties;
  if (typeof extra !== 'function') return extra;
  try {
    return extra(span);
  } catch (error) {
    diag.warn('[rudderstack-ai] extraProperties threw; ignoring it', error);
    return undefined;
  }
}

function wrapperLibrary(preset: IntegrationPreset): WrapperLibrary {
  const library: WrapperLibrary = {
    name: LIBRARY_NAME,
    version: VERSION,
    integration: preset.integration,
  };
  if (preset.wrapperLibrary) library.wrapperLibrary = preset.wrapperLibrary;
  return library;
}

/**
 * Maps one finished span to a RudderStack `ai_otel_span` track message, or `undefined` when it
 * cannot fit `maxEventBytes` even after truncation.
 */
export function spanToTrackMessage(
  span: ReadableSpan,
  options: MapperOptions = {},
  preset: IntegrationPreset = OTEL_PRESET,
): SpanTrackMessage | undefined {
  const ctx = span.spanContext();
  const startNanos = hrTimeToNanos(span.startTime);
  const endNanos = hrTimeToNanos(span.endTime);
  const durationNanos = endNanos > startNanos ? endNanos - startNanos : 0n;

  const rawContent = {
    attributes: span.attributes,
    events: span.events,
    resourceAttributes: span.resource.attributes,
    scopeAttributes: getScopeAttributes(span),
    links: span.links,
    status: span.status,
  };
  const content = options.captureContent ? maskContent(rawContent) : stripContent(rawContent);
  const otlp = spanToOtlp(span, content);

  const properties: Record<string, unknown> = {
    schema_version: SCHEMA_VERSION,
    trace_id: ctx.traceId,
    span_id: ctx.spanId,
    parent_span_id: asString(span.parentSpanContext?.spanId) ?? null,
    span_name: span.name,
    span_kind: SPAN_KIND_NAMES[span.kind] ?? 'internal',
    start_time: nanosToIso(startNanos),
    end_time: nanosToIso(endNanos),
    duration_ms: Number(durationNanos / 1000n) / 1000,
    status_code: STATUS_NAMES[span.status.code] ?? 'unset',
  };
  if (content.status?.message) properties.status_message = content.status.message;
  const sessionId = spanOrResourceString(span, 'session.id') ?? preset.resolveSessionId?.(span);
  if (sessionId) properties.session_id = sessionId;
  const interactionId = asString(span.attributes[INTERACTION_ID_ATTRIBUTE]);
  if (interactionId) properties.interaction_id = interactionId;
  const conversationId =
    asString(span.attributes['gen_ai.conversation.id']) ?? preset.resolveConversationId?.(span);
  if (conversationId) properties.conversation_id = conversationId;
  let genAi: GenAiSummary = summarizeGenAi(span);
  if (preset.summarizeGenAi) genAi = preset.summarizeGenAi(span, genAi);
  if (Object.keys(genAi).length > 0) properties.gen_ai = genAi;
  properties.truncated = false;
  properties.otlp = otlp;
  const extra = resolveExtraProperties(span, options);
  for (const [key, value] of Object.entries(extra ?? {})) {
    if (!(key in properties)) properties[key] = value;
  }

  const identity = resolveIdentity(span, options, preset);
  const timestamp = new Date(Number(endNanos / 1_000_000n));
  const message: SpanTrackMessage = {
    event: options.eventName ?? DEFAULT_EVENT_NAME,
    ...(identity.userId ? { userId: identity.userId } : {}),
    // Always set so every span of a trace shares one anonymous profile, stitched to the user by
    // the span(s) that carry `user.id`.
    anonymousId: asString(identity.anonymousId) ?? ctx.traceId,
    messageId: `${ctx.traceId}-${ctx.spanId}`,
    timestamp,
    properties,
    context: { wrapperLibrary: wrapperLibrary(preset) },
  };

  const maxBytes = options.maxEventBytes ?? DEFAULT_MAX_EVENT_BYTES;
  const { truncated, fits } = truncateToFit(otlp, () => jsonByteLength(message), maxBytes);
  properties.truncated = truncated;
  if (!fits) {
    diag.warn(
      `[rudderstack-ai] span ${ctx.spanId} (${span.name}) exceeds maxEventBytes=${maxBytes} after truncation; dropped`,
    );
    return undefined;
  }
  return message;
}
