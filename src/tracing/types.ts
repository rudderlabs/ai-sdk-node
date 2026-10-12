import type { ReadableSpan } from '@opentelemetry/sdk-trace-base';

/**
 * The subset of a RudderStack client tracing uses. `@rudderstack/rudder-sdk-node`'s `Analytics`
 * satisfies it; any object with the same shape works (useful for tests and custom transports).
 * `flush` is optional so the client given to `configure()` works too; without it nothing is flushed.
 */
export interface RudderStackClient {
  // `any` keeps rudder-sdk-node's narrower `TrackParams` assignable; callers always pass a SpanTrackMessage.
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  track(message: any, callback?: (error?: unknown) => void): unknown;
  flush?(callback?: (error?: unknown) => void): unknown;
}

/** An `ai_otel_span` track call as built by the exporter. */
export interface SpanTrackMessage {
  event: string;
  userId?: string;
  anonymousId?: string;
  messageId: string;
  timestamp: Date;
  properties: Record<string, unknown>;
  context: { wrapperLibrary: WrapperLibrary };
}

/** `context.wrapperLibrary`: identifies this SDK (and any outer layer) beside `context.library`. */
export interface WrapperLibrary {
  name: string;
  version: string;
  integration?: string;
  wrapperLibrary?: WrapperLibrary;
}

/** RudderStack identity for a span's event. */
export interface SpanIdentity {
  userId?: string | undefined;
  anonymousId?: string | undefined;
}

/** Maps a span to a RudderStack identity. Return `undefined` fields to fall back to the defaults. */
export type IdentityResolver = (span: ReadableSpan) => SpanIdentity | undefined;

/** Summary of GenAI semantic-convention attributes, `properties.gen_ai`. */
export interface GenAiSummary {
  provider_name?: string;
  operation_name?: string;
  request_model?: string;
  response_model?: string;
  input_tokens?: number;
  output_tokens?: number;
  finish_reasons?: string[];
  conversation_id?: string;
}

/** Options shared by the exporter, the span processor and the one-call setup. */
export interface RudderStackTracingOptions {
  /**
   * RudderStack client, e.g. `new Analytics(writeKey, { dataPlaneUrl })` from
   * `@rudderstack/rudder-sdk-node`. Defaults to the client passed to `configure()`.
   */
  analytics?: RudderStackClient | undefined;
  /**
   * Keep prompt/completion content (messages, tool arguments/results, span events). Defaults to
   * `configure()`'s `captureContent` (off): content attributes listed in
   * `CONTENT_ATTRIBUTE_KEYS`/`CONTENT_ATTRIBUTE_PREFIXES` are removed.
   */
  captureContent?: boolean | undefined;
  /** Export every span, not only AI spans. Default `false`. Ignored when `filter` is set. */
  exportAllSpans?: boolean;
  /** Custom span predicate; replaces the default AI-span filter (`isAiSpan`) when set. */
  filter?: (span: ReadableSpan) => boolean;
  /** Custom identity resolver; defaults to `user.id` / `session.id` span then resource attributes. */
  resolveIdentity?: IdentityResolver;
  /** Max serialized event size in UTF-8 bytes before attribute values get truncated. Default 32000. */
  maxEventBytes?: number;
  /** Track event name. Default `ai_otel_span`. */
  eventName?: string;
  /** Extra properties merged into every event; cannot override the SDK's own properties. */
  extraProperties?:
    Record<string, unknown> | ((span: ReadableSpan) => Record<string, unknown> | undefined);
}

/**
 * Hooks for framework integrations such as `@rudderstack/ai/tracing/vercel-ai-sdk`. Not needed for
 * the generic OpenTelemetry exporter.
 */
export interface IntegrationPreset {
  /** `context.wrapperLibrary.integration`. */
  integration: string;
  /** Outer wrapper layer nested as `context.wrapperLibrary.wrapperLibrary`. */
  wrapperLibrary?: WrapperLibrary;
  /** Identity used when `resolveIdentity` is not set or returns nothing. */
  resolveIdentity?: IdentityResolver;
  /** Fills `gen_ai` fields the GenAI semconv attributes did not provide. */
  summarizeGenAi?: (span: ReadableSpan, summary: GenAiSummary) => GenAiSummary;
  /** Session id used when the span has no `session.id` attribute. */
  resolveSessionId?: (span: ReadableSpan) => string | undefined;
  /** Conversation id used when the span has no `gen_ai.conversation.id` attribute. */
  resolveConversationId?: (span: ReadableSpan) => string | undefined;
  /** Default AI-span predicate for this integration. */
  isAiSpan?: (span: ReadableSpan) => boolean;
  /** Extra identity attributes the span processor copies from parent to child spans. */
  identityAttributes?: readonly string[];
}
