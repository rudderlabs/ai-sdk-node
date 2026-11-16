import { openInteraction } from '../core/interaction.js';
import { asString } from './attributes.js';
import { trace, TraceFlags, type Context } from '@opentelemetry/api';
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
import { resolveIdentity, type CookieIdentity } from '../core/cookies.js';
import { RudderStackAiError, reportError, safe } from '../core/debug.js';
import { sdkOwnsCall } from '../core/span.js';
import { state, type AiContextValues } from '../core/state.js';
import { CLIENT_FLUSH_TIMEOUT_MS, deadline } from '../core/task.js';
import type { AnalyticsClient } from '../core/types.js';
import { ANONYMOUS_ID_ATTRIBUTE, INTERACTION_ID_ATTRIBUTE } from './constants.js';
import { RudderStackSpanExporter } from './exporter.js';
import { isAiSpan } from './filter.js';
import { OTEL_PRESET } from './mapper.js';
import { recordSpan, spanRole } from './product-events.js';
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
  /**
   * Set the interaction's `trace_id` from the first span started inside it, when the app passed
   * none. Off by default: `trace_id` is the app's own tracing ID, never set automatically.
   */
  linkTraceId?: boolean;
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
    linkTraceId = false,
    ...exporterOptions
  } = options;
  const exporter = new RudderStackSpanExporter(exporterOptions, preset);
  // Span-built product events go to the tracing setup's client, as a wrapper's go to its own.
  const analytics = (exporterOptions.analytics ?? state.config.analytics ?? undefined) as
    AnalyticsClient | undefined;
  const inner =
    processor === 'simple'
      ? new SimpleSpanProcessor(exporter)
      : new BatchSpanProcessor(exporter, batchConfig);
  const identityKeys = propagateIdentity
    ? [...IDENTITY_ATTRIBUTES, ...(preset.identityAttributes ?? [])]
    : [];
  return new RudderStackSpanProcessor(
    inner,
    exporter,
    identityKeys,
    preset,
    productEvents ? analytics : false,
    linkTraceId,
    processor === 'batch'
      ? Math.min(
          batchConfig?.exportTimeoutMillis ?? CLIENT_FLUSH_TIMEOUT_MS,
          CLIENT_FLUSH_TIMEOUT_MS,
        )
      : CLIENT_FLUSH_TIMEOUT_MS,
  );
}

type Identity = Record<string, string>;

// Cookie identity of an aiContext outside any interaction, decoded once per context.
const contextIdentities = new WeakMap<AiContextValues, CookieIdentity>();

function contextIdentity(ctx: AiContextValues): CookieIdentity {
  let identity = contextIdentities.get(ctx);
  if (!identity) {
    identity = resolveIdentity({}, ctx);
    contextIdentities.set(ctx, identity);
  }
  return identity;
}

/**
 * Attributes the active interaction (or, outside one, the `aiContext` and its cookies) gives a
 * span, and (with `linkTraceId`) links the interaction to the span's trace.
 */
function aiContextAttributes(span: Span, linkTraceId: boolean): Identity {
  const ctx = currentContext();
  const interaction = currentInteraction();
  const out: Identity = {};
  const put = (key: string, value: string | number | undefined): void => {
    if (value !== undefined && value !== '') out[key] = String(value);
  };
  if (interaction) {
    put('user.id', interaction.userId);
    put(ANONYMOUS_ID_ATTRIBUTE, interaction.anonymousId);
    put('gen_ai.conversation.id', interaction.conversationId);
    put(INTERACTION_ID_ATTRIBUTE, interaction.id);
    if (linkTraceId) {
      interaction.traceId ??= span.spanContext().traceId;
      state.traceLinked.add(interaction);
    }
  } else if (ctx) {
    const identity = contextIdentity(ctx);
    put('user.id', identity.userId);
    put(ANONYMOUS_ID_ATTRIBUTE, identity.anonymousId);
    put('session.id', identity.sessionId);
    put('gen_ai.conversation.id', ctx.conversationId);
  }
  return out;
}

/**
 * Delegates to a Batch/Simple processor; `onStart` adds AI-context identity, `forceFlush` also
 * flushes the RudderStack client, and both it and `shutdown` wait for pending classifications.
 */
class RudderStackSpanProcessor implements SpanProcessor {
  constructor(
    private readonly inner: SpanProcessor,
    private readonly exporter: RudderStackSpanExporter,
    private readonly identityKeys: readonly string[],
    private readonly preset: IntegrationPreset,
    /** `productEvents` off: `false`; on: the setup's client (if any) for span-built events. */
    private readonly analytics: AnalyticsClient | undefined | false,
    private readonly linkTraceId: boolean,
    private readonly ownerExportTimeoutMs: number,
  ) {}

  // Spans of the SDK's own calls (the classifier): neither exported nor recorded.
  readonly #untracked = new WeakSet<object>();
  // Model-call spans inside a call an SDK span already sends: recorded, never exported.
  readonly #covered = new WeakSet<object>();
  #coveredAny = false;
  // Owner spans this processor registered and has not decided on yet.
  readonly #owned = new Set<object>();
  // Registration survives settlement: a span ending during shutdown must never enter the batch.
  readonly #registered = new WeakSet<object>();
  readonly #exporting = new Map<object, Promise<void>>();
  // Shut down: exports nothing, so it never claims or covers a call.
  #closed = false;
  // Identity a non-AI span would carry, kept off the span (it reaches other exporters) so AI
  // descendants can still inherit it.
  readonly #heldIdentity = new WeakMap<object, Identity>();

  onStart(span: Span, parentContext: Context): void {
    if (state.untracked.getStore()) {
      this.#untracked.add(span);
      return;
    }
    safe(() => {
      if (
        this.analytics !== false &&
        (this.preset.isAiSpan ?? isAiSpan)(span) &&
        spanRole(span, this.preset)
      )
        currentInteraction()?.resume();
      this.#tag(span, parentContext);
      this.#recordAncestry(span, currentInteraction()?.id);
      if (state.config.emitSpans) this.#dedup(span);
    });
    this.inner.onStart(span, parentContext);
  }

  /** One span per call: the outer of an SDK call span and an OTel model-call span owns it. */
  #dedup(span: Span): void {
    if (this.#closed) return;
    const interaction = currentInteraction() ?? state.spanStore.getStore()?.interaction;
    if (!interaction || interaction.ended || spanRole(span, this.preset) !== 'llm') return;
    if (sdkOwnsCall(interaction)) {
      this.#covered.add(span);
      this.#coveredAny = true;
      return;
    }
    if (!(span.spanContext().traceFlags & TraceFlags.SAMPLED)) return;
    let owner = state.otelCallSpans.get(span);
    if (!owner) {
      owner = {
        interactionId: interaction.id,
        seq: ++state.spanSeq,
        registered: 0,
        settled: 0,
        exported: false,
        done: false,
        eligible: false,
      };
      state.otelCallSpans.set(span, owner);
    }
    if (this.#owned.size >= state.config.limits.maxMapEntries) {
      if (!owner.blocked)
        reportError(
          'limit_reached',
          'span.owner',
          new RudderStackAiError(
            'open model-call spans exceed maxMapEntries; calls inside send their own span',
          ),
        );
      owner.blocked = true;
      return;
    }
    // Every processor that sees it decides at its end; it can own a call only if one would export it now.
    const accepts = this.#exports(span);
    // User filters may synchronously shut this processor down.
    if (this.#closed) return;
    owner.registered++;
    owner.eligible ||= accepts;
    this.#owned.add(span);
    this.#registered.add(span);
  }

  /** The export filter's answer; a throwing user filter means no. */
  #exports(span: ReadableSpan): boolean {
    try {
      return this.exporter.shouldExport(span);
    } catch (error) {
      reportError('user_callback', 'tracing.filter', error);
      return false;
    }
  }

  /**
   * Settles once on whether this processor actually sent an owner span. Once every processor
   * that registered it has settled and none sent it, the SDK spans that joined it are sent in its place.
   */
  #settleOwner(span: ReadableSpan, exported: boolean): void {
    if (!this.#owned.delete(span)) return;
    const owner = state.otelCallSpans.get(span);
    if (!owner) return;
    owner.exported ||= exported;
    if (++owner.settled < owner.registered) return;
    owner.done = true;
    const fallbacks = owner.fallbacks;
    owner.fallbacks = undefined;
    if (!owner.exported) for (const send of fallbacks ?? []) safe(send, 'span.fallback');
  }

  /**
   * Identity goes on AI spans only: the AI context's values first, then identity inherited from
   * the parent span. A system run (`aiTask`) inherits nothing personal from its parent.
   */
  #tag(span: Span, parentContext: Context): void {
    const values = aiContextAttributes(span, this.linkTraceId);
    const system = currentInteraction()?.trigger === 'system';
    if (!system && this.identityKeys.length > 0) {
      // SDK spans expose their attributes; foreign Span implementations simply yield nothing.
      const parent = trace.getSpan(parentContext) as (Partial<ReadableSpan> & object) | undefined;
      const held = parent ? this.#heldIdentity.get(parent) : undefined;
      for (const key of this.identityKeys) {
        const value = parent?.attributes?.[key] ?? held?.[key];
        if (value !== undefined && values[key] === undefined) values[key] = String(value);
      }
    }
    if ((this.preset.isAiSpan ?? isAiSpan)(span)) {
      for (const [key, value] of Object.entries(values)) {
        if (span.attributes[key] === undefined) span.setAttribute(key, value);
      }
      return;
    }
    const held: Identity = {};
    for (const key of this.identityKeys) {
      const own = span.attributes[key];
      const value = own === undefined ? values[key] : String(own);
      if (value !== undefined) held[key] = value;
    }
    if (Object.keys(held).length > 0) this.#heldIdentity.set(span, held);
  }

  #recordAncestry(span: ReadableSpan, interactionId?: string): void {
    if (this.analytics === false) return;
    const id = asString(span.attributes[INTERACTION_ID_ATTRIBUTE]) ?? interactionId;
    const context = span.spanContext();
    if (id)
      openInteraction(id)?.recordSpanAncestry(
        context.traceId,
        context.spanId,
        span.parentSpanContext?.spanId,
      );
  }

  onEnd(span: ReadableSpan): void {
    if (this.#untracked.has(span)) return;
    safe(() => {
      if (this.analytics !== false) {
        this.#recordAncestry(span);
        recordSpan(span, this.preset, this.analytics);
      }
    });
    if (!this.#owned.has(span)) {
      if (this.#registered.has(span)) return;
      if (!this.#coveredAny || !this.#covered.has(span)) this.inner.onEnd(span);
      return;
    }
    if (this.#closed) {
      this.#settleOwner(span, false);
      return;
    }
    // Register before scheduling: flush/shutdown must see even exports not started yet.
    let complete!: () => void;
    const pending = new Promise<void>((resolve) => {
      complete = resolve;
    });
    this.#exporting.set(span, pending);
    // Mapping and track() may block or throw. Keep them off the application's span.end() call.
    setImmediate(() => {
      this.exporter.exportSpan(span, (sent) => {
        this.#settleOwner(span, sent);
        this.#exporting.delete(span);
        complete();
      });
    });
  }

  async #pendingExports(): Promise<void> {
    if (!this.#exporting.size) return;
    const until = deadline(this.ownerExportTimeoutMs);
    try {
      const finished = await Promise.race([
        Promise.all(this.#exporting.values()).then(() => true),
        until.wait,
      ]);
      if (!finished)
        reportError(
          'flush_timeout',
          'tracing.flush',
          new RudderStackAiError('owner span exports did not finish before the flush deadline'),
        );
      // A timeout bounds the wait only: each export still settles on its own delivery result.
    } finally {
      until.clear();
    }
  }

  async forceFlush(): Promise<void> {
    // Labels still being computed go out with this flush.
    await pendingClassifications();
    await this.#pendingExports();
    // BatchSpanProcessor never calls the exporter's forceFlush, so the client queue needs a nudge.
    await this.inner.forceFlush();
    await this.exporter.forceFlush();
  }

  async shutdown(): Promise<void> {
    this.#closed = true;
    // Owners still open never reach this exporter: their joined SDK spans go out instead.
    for (const span of [...this.#owned])
      if (!this.#exporting.has(span)) this.#settleOwner(span as ReadableSpan, false);
    await pendingClassifications();
    await this.#pendingExports();
    await this.inner.shutdown();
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
      tracerProvider.shutdown().catch((err: unknown) => {
        reportError('internal', 'tracing', err);
      });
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
