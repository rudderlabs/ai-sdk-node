import { Budget, stripBinary } from '../core/normalize.js';
import { errorKind } from '../core/debug.js';
import { diag } from '@opentelemetry/api';
import type { ReadableSpan } from '@opentelemetry/sdk-trace-base';
import { TRACING_INTEGRATION } from './constants.js';
import { summarizeGenAi } from './genai.js';
import { defaultIdentity } from './identity.js';
import { normalizedSpanToTrackMessage } from './normalized.js';
import { resolveCapture } from '../core/capture.js';
import type {
  IntegrationPreset,
  RudderStackTracingOptions,
  SpanIdentity,
  SpanTrackMessage,
} from './types.js';

/** The generic OpenTelemetry preset (`context.wrapperLibrary.integration = "tracing"`). */
export const OTEL_PRESET: IntegrationPreset = { integration: TRACING_INTEGRATION };

type MapperOptions = Omit<RudderStackTracingOptions, 'analytics'>;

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
      diag.warn(
        '[rudderstack-ai] resolveIdentity threw; using the default identity',
        errorKind(error),
      );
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
    diag.warn('[rudderstack-ai] extraProperties threw; ignoring it', errorKind(error));
    return undefined;
  }
}

/**
 * Maps one finished span to a RudderStack `ai_otel_span` track message, or `undefined` when it
 * cannot fit `maxEventBytes` even after truncation.
 */
export function spanToTrackMessage(
  span: ReadableSpan,
  options: MapperOptions = {},
  preset: IntegrationPreset = OTEL_PRESET,
  deliverySpan?: () => ReadableSpan,
): SpanTrackMessage | undefined {
  const normalized = Object.assign(Object.create(span) as ReadableSpan, {
    attributes: stripBinary(span.attributes, new Budget(Infinity)) as ReadableSpan['attributes'],
  });
  let genAi = summarizeGenAi(normalized);
  if (preset.summarizeGenAi) genAi = preset.summarizeGenAi(normalized, genAi);
  const deliveryOptions = {
    captureContent: resolveCapture([options.captureContent]).spans,
    eventName: options.eventName,
    maxEventBytes: options.maxEventBytes,
    identity: resolveIdentity(span, options, preset),
    extraProperties: resolveExtraProperties(span, options),
    sessionId: preset.resolveSessionId?.(span),
    conversationId: preset.resolveConversationId?.(span),
    genAi,
    integration: preset.integration,
    wrapperLibrary: preset.wrapperLibrary,
  };
  return normalizedSpanToTrackMessage(deliverySpan?.() ?? span, deliveryOptions);
}
