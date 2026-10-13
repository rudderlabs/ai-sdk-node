/**
 * `@rudderstack/ai/tracing`: sends OpenTelemetry AI spans to RudderStack as `ai_otel_span`
 * track events. Needs the optional peers `@opentelemetry/api`, `@opentelemetry/sdk-trace-base`
 * and `@opentelemetry/sdk-trace-node`.
 *
 * Spans started inside `aiContext` / an interaction carry its identity and `interaction_id`,
 * and the interaction's `ai_response_received` carries the span's `trace_id`.
 *
 * @packageDocumentation
 */
export { RudderStackSpanExporter } from './exporter.js';
export {
  createSpanProcessor,
  registerTracing,
  IDENTITY_ATTRIBUTES,
  type RegisterTracingOptions,
  type SpanProcessorOptions,
  type TracingHandle,
} from './setup.js';
export { spanToTrackMessage } from './mapper.js';
export { isAiSpan } from './filter.js';
export { defaultIdentity } from './identity.js';
export { summarizeGenAi } from './genai.js';
export { isContentAttribute, isContentEvent } from './content.js';
export { asCount, asString } from './attributes.js';
export {
  ANONYMOUS_ID_ATTRIBUTE,
  CONTENT_ATTRIBUTE_KEYS,
  CONTENT_ATTRIBUTE_PREFIXES,
  CONTENT_EVENT_NAMES,
  CONTENT_EVENT_NAME_PATTERN,
  DEFAULT_EVENT_NAME,
  DEFAULT_MAX_EVENT_BYTES,
  INTERACTION_ID_ATTRIBUTE,
  SCHEMA_VERSION,
  TRACELOOP_SESSION_ID_ATTRIBUTE,
  TRACELOOP_USER_ID_ATTRIBUTE,
  TRACING_INTEGRATION,
} from './constants.js';
export type { OtlpTraceRequest, OtlpSpan, OtlpKeyValue, OtlpAnyValue } from './otlp.js';
export type {
  GenAiSummary,
  IdentityResolver,
  IntegrationPreset,
  RudderStackClient,
  RudderStackTracingOptions,
  SpanIdentity,
  SpanTrackMessage,
  WrapperLibrary,
} from './types.js';
