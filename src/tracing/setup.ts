import { trace, type Context } from '@opentelemetry/api';
import {
  BatchSpanProcessor,
  SimpleSpanProcessor,
  type BufferConfig,
  type ReadableSpan,
  type Span,
  type SpanProcessor,
} from '@opentelemetry/sdk-trace-base';
import { NodeTracerProvider, type NodeTracerConfig } from '@opentelemetry/sdk-trace-node';
import { pendingClassifications } from '../core/classify.js';
import { currentContext, currentInteraction } from '../core/context.js';
import { safe } from '../core/debug.js';
import { state } from '../core/state.js';
import { ANONYMOUS_ID_ATTRIBUTE, INTERACTION_ID_ATTRIBUTE } from './constants.js';
import { RudderStackSpanExporter } from './exporter.js';
import { isAiSpan } from './filter.js';
import { OTEL_PRESET } from './mapper.js';
import { recordSpan } from './product-events.js';
import type { IntegrationPreset, RudderStackTracingOptions } from './types.js';

/** Options for {@link createSpanProcessor}. */
export interface SpanProcessorOptions extends RudderStackTracingOptions {
  /**
   * `batch` (default) buffers spans and exports in the background. `simple` exports each span as it
   * ends, for serverless runtimes that may freeze between invocations (still call `forceFlush()`
   * before returning so the RudderStack client sends its queue).
   */
  processor?: 'batch' | 'simple';
  /** BatchSpanProcessor tuning (`maxQueueSize`, `scheduledDelayMillis`, ...). */
  batchConfig?: BufferConfig;
  /**
   * Copy identity attributes (`user.id`, `session.id`, plus integration-specific ones) from a parent
   * span to child spans that lack them when they start, so every span of a request resolves to the
   * same user. Default `true`.
   */
  propagateIdentity?: boolean;
  /**
   * Build product events from spans: each finished LLM-call span (and tool-call span) that belongs
   * to an open `aiInteraction` is recorded as a call of that interaction, as a wrapper would
   * report it, so its `ai_response_received` (and `ai_llm_response_received` with `emitLlmCalls`)
   * needs no wrapper. Spans outside an interaction produce no product events. A call reported both
   * by a wrapper and by a span counts once. Default `false`.
   */
  productEvents?: boolean;
}

/** Identity attributes copied from parent to child spans by the span processor. */
export const IDENTITY_ATTRIBUTES: readonly string[] = ['user.id', 'session.id'];

/**
 * Creates a span processor wrapping {@link RudderStackSpanExporter}. Add it to your tracer
 * provider's `spanProcessors` (OpenTelemetry JS 2.x providers take processors at construction).
 *
 * @example
 * ```ts
 * const provider = new NodeTracerProvider({
 *   spanProcessors: [createSpanProcessor({ analytics })],
 * });
 * provider.register();
 * ```
 */
export function createSpanProcessor(
  options: SpanProcessorOptions = {},
  preset: IntegrationPreset = OTEL_PRESET,
): SpanProcessor {
  const {
    processor = 'batch',
    batchConfig,
    propagateIdentity = true,
    productEvents = false,
    ...exporterOptions
  } = options;
  const exporter = new RudderStackSpanExporter(exporterOptions, preset);
  const inner =
    processor === 'simple'
      ? new SimpleSpanProcessor(exporter)
      : new BatchSpanProcessor(exporter, batchConfig);
  const identityKeys = propagateIdentity
    ? [...IDENTITY_ATTRIBUTES, ...(preset.identityAttributes ?? [])]
    : [];
  return new RudderStackSpanProcessor(inner, exporter, identityKeys, preset, productEvents);
}

/**
 * Tags a starting span with the active `aiContext` / interaction identity, never overwriting what
 * the instrumentation set, and links the interaction to the span's trace for the join.
 */
function applyAiContext(span: Span, isAi: (span: ReadableSpan) => boolean): void {
  const ctx = currentContext();
  const interaction = currentInteraction();
  if (!ctx && !interaction) return;
  const setIfMissing = (key: string, value: string | undefined): void => {
    if (value && span.attributes[key] === undefined) span.setAttribute(key, value);
  };
  setIfMissing('user.id', interaction?.userId ?? ctx?.userId);
  setIfMissing(ANONYMOUS_ID_ATTRIBUTE, interaction?.anonymousId ?? ctx?.anonymousId);
  // A gen_ai.* attribute would make HTTP or DB spans pass the default AI-span filter.
  if (isAi(span))
    setIfMissing('gen_ai.conversation.id', interaction?.conversationId ?? ctx?.conversationId);
  if (interaction) {
    setIfMissing(INTERACTION_ID_ATTRIBUTE, interaction.id);
    interaction.traceId ??= span.spanContext().traceId;
  }
}

/**
 * Delegates to a Batch/Simple processor; `onStart` adds AI-context identity, `forceFlush` also
 * flushes the RudderStack client.
 */
class RudderStackSpanProcessor implements SpanProcessor {
  constructor(
    private readonly inner: SpanProcessor,
    private readonly exporter: RudderStackSpanExporter,
    private readonly identityKeys: readonly string[],
    private readonly preset: IntegrationPreset,
    private readonly productEvents: boolean,
  ) {}

  // Spans of the SDK's own calls (the classifier): neither exported nor recorded.
  readonly #untracked = new WeakSet<object>();

  onStart(span: Span, parentContext: Context): void {
    if (state.untracked.getStore()) {
      this.#untracked.add(span);
      return;
    }
    safe(() => applyAiContext(span, this.preset.isAiSpan ?? isAiSpan));
    if (this.identityKeys.length > 0) {
      // SDK spans expose their attributes; foreign Span implementations simply yield nothing.
      const parent = trace.getSpan(parentContext) as Partial<ReadableSpan> | undefined;
      const inherited = parent?.attributes;
      if (inherited) {
        for (const key of this.identityKeys) {
          if (span.attributes[key] === undefined && inherited[key] !== undefined) {
            span.setAttribute(key, inherited[key]);
          }
        }
      }
    }
    this.inner.onStart(span, parentContext);
  }

  onEnd(span: ReadableSpan): void {
    if (this.#untracked.has(span)) return;
    if (this.productEvents) safe(() => recordSpan(span, this.preset));
    this.inner.onEnd(span);
  }

  async forceFlush(): Promise<void> {
    // Labels still being computed go out with this flush.
    await pendingClassifications();
    // BatchSpanProcessor never calls the exporter's forceFlush, so the client queue needs a nudge.
    await this.inner.forceFlush();
    await this.exporter.forceFlush();
  }

  shutdown(): Promise<void> {
    return this.inner.shutdown();
  }
}

/** Options for {@link registerTracing}. */
export interface RegisterTracingOptions extends SpanProcessorOptions {
  /** OTel resource for the new provider, e.g. `resourceFromAttributes({ 'service.name': 'chat-api' })`. */
  resource?: NodeTracerConfig['resource'];
  /** Other span processors to run alongside RudderStack's (e.g. an OTLP exporter to your APM). */
  spanProcessors?: SpanProcessor[];
  /**
   * Register the provider as the global OTel tracer provider, with the Node AsyncLocalStorage
   * context manager and W3C propagators. Default `true`.
   */
  setGlobal?: boolean;
}

/** Handle returned by {@link registerTracing}. */
export interface TracingHandle {
  /** The tracer provider created for you. */
  tracerProvider: NodeTracerProvider;
  /** RudderStack's span processor inside `tracerProvider`. */
  spanProcessor: SpanProcessor;
  /** Exports pending spans and flushes the RudderStack client. */
  forceFlush(): Promise<void>;
  /** Flushes and shuts the provider down. Call it before the process exits. */
  shutdown(): Promise<void>;
}

const ownProviders = new WeakSet<object>();

// The global API hands out a proxy; its delegate is the provider that actually got registered.
function globalProvider(): object {
  const global = trace.getTracerProvider() as { getDelegate?: () => object };
  return global.getDelegate?.() ?? global;
}

/**
 * One-call setup: creates a `NodeTracerProvider` with RudderStack's span processor (plus any
 * `spanProcessors` you pass) and registers it globally.
 *
 * If you already build a tracer provider (or use `NodeSDK`), add
 * {@link createSpanProcessor} to its `spanProcessors` instead: with `setGlobal` (the default)
 * this throws when a global tracer provider is already registered, rather than export nothing.
 *
 * @example
 * ```ts
 * configure({ analytics }); // or registerTracing({ analytics })
 * const tracing = registerTracing();
 * // ... instrumented code ...
 * await tracing.shutdown();
 * ```
 */
export function registerTracing(
  options: RegisterTracingOptions = {},
  preset: IntegrationPreset = OTEL_PRESET,
): TracingHandle {
  const { resource, spanProcessors = [], setGlobal = true, ...processorOptions } = options;
  const spanProcessor = createSpanProcessor(processorOptions, preset);
  const tracerProvider = new NodeTracerProvider({
    ...(resource ? { resource } : {}),
    spanProcessors: [spanProcessor, ...spanProcessors],
  });
  if (setGlobal) {
    const previous = globalProvider();
    tracerProvider.register();
    // OpenTelemetry JS keeps the first global provider and 2.x providers cannot take processors
    // later, so losing this race would silently export nothing.
    if (globalProvider() !== tracerProvider) {
      void tracerProvider.shutdown();
      throw new Error(
        ownProviders.has(previous)
          ? '[rudderstack-ai] tracing is already registered; reuse the TracingHandle instead of registering again'
          : "[rudderstack-ai] a global OpenTelemetry tracer provider is already registered, so registerTracing() would export nothing. Add createSpanProcessor() to that provider's spanProcessors instead, or pass setGlobal: false",
      );
    }
    ownProviders.add(tracerProvider);
  }
  return {
    tracerProvider,
    spanProcessor,
    forceFlush: () => tracerProvider.forceFlush(),
    shutdown: () => tracerProvider.shutdown(),
  };
}
