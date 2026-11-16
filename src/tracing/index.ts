/**
 * `@rudderstack/ai/tracing`: sends OpenTelemetry AI spans to RudderStack as `ai_otel_span`
 * track events. Needs the optional peers `@opentelemetry/api`, `@opentelemetry/sdk-trace-base`
 * and `@opentelemetry/sdk-trace-node`.
 *
 * Spans started inside `aiContext` / an interaction carry its identity and `interaction_id`.
 * With `linkTraceId`, the interaction's `ai_response_received` also carries the span's `trace_id`.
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
export { isAiSpan } from './filter.js';
export { defaultIdentity } from './identity.js';
export { isContentAttribute, isContentEvent } from './content.js';
export {
  ALWAYS_STRIPPED_ATTRIBUTE_PREFIXES,
  CONTENT_ATTRIBUTE_KEYS,
  CONTENT_ATTRIBUTE_PREFIXES,
  CONTENT_EVENT_NAMES,
  CONTENT_EVENT_NAME_PATTERN,
  DEFAULT_EVENT_NAME,
  DEFAULT_MAX_EVENT_BYTES,
  SCHEMA_VERSION,
  SCOPED_CONTENT_ATTRIBUTE_KEYS,
} from './constants.js';
/* eslint-disable @typescript-eslint/no-deprecated -- 0.2.0 exports, removed in 1.0 */
export {
  ANONYMOUS_ID_ATTRIBUTE,
  INTERACTION_ID_ATTRIBUTE,
  TRACELOOP_SESSION_ID_ATTRIBUTE,
  TRACELOOP_USER_ID_ATTRIBUTE,
  TRACING_INTEGRATION,
  asCount,
  asString,
  spanToTrackMessage,
  summarizeGenAi,
} from './deprecated.js';
export type { OtlpTraceRequest, OtlpSpan, OtlpKeyValue, OtlpAnyValue } from './otlp.js';
export type { IntegrationPreset } from './deprecated.js';
/* eslint-enable @typescript-eslint/no-deprecated */
export type {
  GenAiSummary,
  IdentityResolver,
  RudderStackClient,
  RudderStackTracingOptions,
  SpanIdentity,
  SpanTrackMessage,
  WrapperLibrary,
} from './types.js';
