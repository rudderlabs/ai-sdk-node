import { appValues, encodableEntries, filterAppMap, stripBinary } from '../core/normalize.js';
import { debug } from '../core/debug.js';
import type { NormalizedSpan } from './normalized-types.js';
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
import { captureSpanContent } from './content.js';
import type { SpanCapture } from '../core/capture.js';
import { summarizeGenAi } from './genai.js';
import { defaultIdentity } from './identity.js';
import { getScopeAttributes, hrTimeToNanos, spanToOtlp, type OtlpTraceRequest } from './otlp.js';
import { jsonByteLength, truncateToFit } from './truncate.js';
import {
  mandatorySpanCore,
  shedSpanAttributes,
  SPAN_COMPLETION_RESERVE_BYTES,
} from './span-budget.js';
import type { GenAiSummary, SpanIdentity, SpanTrackMessage, WrapperLibrary } from './types.js';

const SPAN_KIND_NAMES: Record<number, string> = {
  0: 'internal',
  1: 'server',
  2: 'client',
  3: 'producer',
  4: 'consumer',
};

const STATUS_NAMES: Record<number, string> = {
  0: 'unset',
  1: 'ok',
  2: 'error',
};

export interface NormalizedSpanOptions {
  /** A boolean keeps (masked) or removes message and tool-call content; URLs need `http`. */
  captureContent?: boolean | SpanCapture | undefined;
  contentMasked?: boolean | undefined;
  eventName?: string | undefined;
  maxEventBytes?: number | undefined;
  identity?: SpanIdentity | undefined;
  /** SDK spans use product identity; only the OTel processor defaults to trace identity. */
  traceIdentityFallback?: boolean | undefined;
  messageContext?: Record<string, unknown> | undefined;
  extraProperties?: Record<string, unknown> | undefined;
  sessionId?: string | undefined;
  conversationId?: string | undefined;
  genAi?: GenAiSummary | undefined;
  integration?: string | undefined;
  wrapperLibrary?: WrapperLibrary | undefined;
  /** Core captured only when this SDK span committed suppression of an OTel span. */
  deliveryCore?: SpanTrackMessage | undefined;
}

/** UTC ISO 8601 with millisecond precision, truncating (not rounding) sub-millisecond digits. */
function nanosToIso(nanos: bigint): string {
  return new Date(Number(nanos / 1_000_000n)).toISOString();
}

function wrapperLibrary(options: NormalizedSpanOptions): WrapperLibrary {
  const library: WrapperLibrary = {
    name: LIBRARY_NAME,
    version: VERSION,
    integration: options.integration ?? TRACING_INTEGRATION,
  };
  if (options.wrapperLibrary) library.wrapperLibrary = options.wrapperLibrary;
  return library;
}

/** The untrimmable destination fields must fit the same UTF-8 budget as span delivery. */
export function normalizedSpanDeliveryCore(
  span: NormalizedSpan,
  options: NormalizedSpanOptions,
): SpanTrackMessage | undefined {
  const core = encodable(buildSpanTrackMessage(span, options), mandatorySpanCore);
  return jsonByteLength(core) + SPAN_COMPLETION_RESERVE_BYTES <=
    Math.min(options.maxEventBytes ?? DEFAULT_MAX_EVENT_BYTES, DEFAULT_MAX_EVENT_BYTES)
    ? core
    : undefined;
}
/** A value with no JSON form leaves out only its nearest object key, not the span. */
function encodable<T>(message: SpanTrackMessage, use: (message: SpanTrackMessage) => T): T {
  try {
    return use(message);
  } catch {
    message.properties = encodableEntries(message.properties) ?? message.properties;
    message.context = (encodableEntries(message.context) ??
      message.context) as SpanTrackMessage['context'];
    return use(message);
  }
}
function spanMessageContext(options: NormalizedSpanOptions) {
  return { ...options.messageContext, wrapperLibrary: wrapperLibrary(options) };
}

/**
 * Maps one finished span to a RudderStack `ai_otel_span` track message, or `undefined` when it
 * cannot fit `maxEventBytes` even after truncation.
 */
export function normalizedSpanToTrackMessage(
  span: NormalizedSpan,
  options: NormalizedSpanOptions = {},
): SpanTrackMessage | undefined {
  const message = buildSpanTrackMessage(span, options);
  // Capped: the RudderStack client logs a message over 32 KiB with its payload.
  const maxBytes = Math.min(
    options.maxEventBytes ?? DEFAULT_MAX_EVENT_BYTES,
    DEFAULT_MAX_EVENT_BYTES,
  );
  // The first measure runs before truncation changes anything.
  const { truncated, fits } = encodable(message, () =>
    truncateToFit(
      message.properties.otlp as OtlpTraceRequest,
      () => jsonByteLength(message),
      maxBytes,
    ),
  );
  message.properties.truncated = truncated;
  if (!fits) {
    if (options.deliveryCore) {
      shedSpanAttributes(message, options.deliveryCore, maxBytes);
      return message;
    }
    debug(
      `[rudderstack-ai] span ${span.spanContext().spanId} (${span.name}) exceeds maxEventBytes=${maxBytes} after truncation; dropped`,
    );
    return undefined;
  }
  return message;
}

/** Shared message construction keeps eligibility and delivery's untrimmable fields identical. */
function buildSpanTrackMessage(
  span: NormalizedSpan,
  options: NormalizedSpanOptions,
): SpanTrackMessage {
  const ctx = span.spanContext();
  const startNanos = hrTimeToNanos(span.startTime);
  const endNanos = hrTimeToNanos(span.endTime);
  const durationNanos = endNanos > startNanos ? endNanos - startNanos : 0n;

  const rawContent = {
    attributes: stripBinary(span.attributes) as typeof span.attributes,
    events: span.events,
    resourceAttributes: span.resource.attributes,
    scopeAttributes: getScopeAttributes(span),
    scopeName: span.instrumentationScope?.name,
    links: span.links,
    status: span.status,
  };
  const kinds = options.captureContent ?? false;
  const content = captureSpanContent(
    rawContent,
    typeof kinds === 'boolean' ? { messages: kinds, toolCalls: kinds, http: false } : kinds,
    options.contentMasked,
  );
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
  const sessionId = spanOrResourceString(span, 'session.id') ?? options.sessionId;
  if (sessionId) properties.session_id = sessionId;
  const interactionId = asString(span.attributes[INTERACTION_ID_ATTRIBUTE]);
  if (interactionId) properties.interaction_id = interactionId;
  const conversationId =
    asString(span.attributes['gen_ai.conversation.id']) ?? options.conversationId;
  if (conversationId) properties.conversation_id = conversationId;
  const genAi = options.genAi ?? summarizeGenAi(span);
  if (Object.keys(genAi).length > 0) properties.gen_ai = genAi;
  properties.truncated = false;
  properties.otlp = otlp;
  const extra = appValues(
    filterAppMap(options.extraProperties ?? {}, (key) => !(key in properties)),
  );
  for (const [key, value] of Object.entries(extra ?? {})) {
    if (!(key in properties)) properties[key] = value;
  }

  const identity = options.identity ?? defaultIdentity(span);
  const timestamp = new Date(Number(endNanos / 1_000_000n));
  const anonymousId =
    asString(identity.anonymousId) ??
    (options.traceIdentityFallback === false ? undefined : ctx.traceId);
  const message: SpanTrackMessage = {
    event: options.eventName ?? DEFAULT_EVENT_NAME,
    ...(identity.userId ? { userId: identity.userId } : {}),
    ...(anonymousId ? { anonymousId } : {}),
    messageId: `${ctx.traceId}-${ctx.spanId}`,
    timestamp,
    properties,
    context: spanMessageContext(options),
  };

  return message;
}
