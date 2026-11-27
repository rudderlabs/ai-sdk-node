import { callInteraction, openInteraction, type Interaction } from '../core/interaction.js';
import { asString } from './attributes.js';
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
import { resolveIdentity, type CookieIdentity } from '../core/cookies.js';
import { reportError, safe, warnOnce } from '../core/debug.js';
import { sdkOwnsCall } from '../core/span.js';
import {
  continuedInteraction,
  interactionOwners,
  state,
  type AiContextValues,
} from '../core/state.js';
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
function aiContextAttributes(
  span: Span,
  linkTraceId: boolean,
  interaction: Interaction | undefined,
): Identity {
  const ctx = currentContext();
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

const LATE_ID_REGISTRY =
  'an older copy of @rudderstack/ai loaded first owns the shared interaction registry; spans that get their interaction ID after they start are dropped from product events';

/** Delegate with AI-context identity, classification waits and an additional client force-flush. */
class RudderStackSpanProcessor implements SpanProcessor {
  constructor(
    private readonly inner: SpanProcessor,
    private readonly exporter: RudderStackSpanExporter,
    private readonly identityKeys: readonly string[],
    private readonly preset: IntegrationPreset,
    /** `productEvents` off: `false`; on: the setup's client (if any) for span-built events. */
    private readonly analytics: AnalyticsClient | undefined | false,
    private readonly linkTraceId: boolean,
  ) {}

  // Spans of the SDK's own calls (the classifier): neither exported nor recorded.
  readonly #untracked = new WeakSet<object>();
  // Shut down: exports nothing, so it never claims or covers a call.
  #closed = false;
  // Identity a non-AI span would carry, kept off the span (it reaches other exporters) so AI
  // descendants can still inherit it.
  readonly #heldIdentity = new WeakMap<object, Identity>();
  // Keep owners strong while spans are open, then weak for descendants: IDs can be reused.
  // null or a collected owner forbids completion and descendants from retrying the ID.
  readonly #productOwners = new WeakMap<object, Interaction | WeakRef<Interaction> | null>();
  // Registry tick when a span with no interaction ID started; -1 when the registry has no clock.
  readonly #lateStarts = new WeakMap<object, number>();

  onStart(span: Span, parentContext: Context): void {
    if (state.untracked.getStore()) {
      this.#untracked.add(span);
      return;
    }
    safe(() => {
      // Read application/instrumentation routing before identity tagging adds an ambient ID.
      const explicitId = asString(span.attributes[INTERACTION_ID_ATTRIBUTE]);
      // A model call in a tracked framework run counts for the run's owner, as a wrapped call
      // does (even inside joinInteraction); product events record it from this span.
      const interaction =
        state.callOwnerResolvers.size > 0 && spanRole(span, this.preset) === 'llm'
          ? callInteraction(this.analytics !== false)
          : currentInteraction();
      const ambient = interaction;
      const parentIdentity = trace.getSpan(parentContext) as
        (Partial<ReadableSpan> & object) | undefined;
      const inheritedId =
        ambient?.id ??
        (ambient?.trigger !== 'system' && this.identityKeys.includes(INTERACTION_ID_ATTRIBUTE)
          ? asString(
              parentIdentity?.attributes?.[INTERACTION_ID_ATTRIBUTE] ??
                (parentIdentity
                  ? this.#heldIdentity.get(parentIdentity)?.[INTERACTION_ID_ATTRIBUTE]
                  : undefined),
            )
          : undefined);
      const id = explicitId ?? inheritedId;
      // Pin every start ID before classification or tagging can run application code.
      // Matching ambient context proves ownership even when other objects reuse its ID.
      // An ended one still owns it: the span drops instead of reaching a reused ID's owner.
      const inheritOwner =
        explicitId === undefined &&
        !ambient &&
        inheritedId !== undefined &&
        parentIdentity !== undefined &&
        this.#productOwners.has(parentIdentity);
      const inheritedOwner = inheritOwner ? this.#productOwners.get(parentIdentity) : undefined;
      const owner = inheritOwner
        ? inheritedOwner instanceof WeakRef
          ? inheritedOwner.deref()
          : (inheritedOwner ?? undefined)
        : ambient && ambient.id === id
          ? ambient.ended
            ? undefined
            : ambient
          : id
            ? interactionOwners.uniqueLookup(id)
            : undefined;
      if (this.analytics !== false && id) this.#productOwners.set(span, owner ?? null);
      else if (this.analytics !== false) {
        // An older copy's shared registry has no retirement clock: its late IDs drop.
        const clock = typeof interactionOwners.retiredSince === 'function';
        if (!clock) warnOnce('tracing:late-id-registry', LATE_ID_REGISTRY);
        this.#lateStarts.set(span, clock ? interactionOwners.tick : -1);
      }
      if (
        this.analytics !== false &&
        owner === ambient &&
        (this.preset.isAiSpan ?? isAiSpan)(span) &&
        spanRole(span, this.preset)
      )
        owner?.resume();
      this.#tag(span, parentContext, interaction);
      if (this.analytics !== false) this.#recordAncestry(span, owner);
      const parent = trace.getSpan(parentContext);
      if (
        parent &&
        span.parentSpanContext?.spanId === parent.spanContext().spanId &&
        span.parentSpanContext.traceId === parent.spanContext().traceId
      ) {
        state.otelSpanParents.set(span, parent);
        if (state.rawOtelSpansSent.has(span)) state.publishedOtelParents.add(parent);
      }
      if (state.config.emitSpans) this.#dedup(span, explicitId, interaction);
    });
    this.inner.onStart(span, parentContext);
  }

  /** Observe nesting once; SDK calls replace outer spans independently of export decisions. */
  #dedup(span: Span, explicitId: string | undefined, current: Interaction | undefined): void {
    if (this.#closed) return;
    const ambient = current ?? state.spanStore.getStore()?.interaction;
    const foreign = explicitId !== undefined && explicitId !== ambient?.id;
    // A foreign route never falls back to the ambient SDK call, even when it is unavailable.
    const interaction = foreign ? openInteraction(explicitId) : ambient;
    if (
      !interaction ||
      interaction.ended ||
      (foreign && interaction.paused) ||
      spanRole(span, this.preset) !== 'llm'
    )
      return;
    const owner = sdkOwnsCall(interaction);
    if (owner) {
      const original = span.spanContext();
      // A preceding processor can synchronously export a child before this onStart.
      // Keep that published tree; buffering can still project unsent children at export.
      if (
        state.publishedOtelParents.has(span) &&
        (original.traceId !== owner.traceId || original.spanId !== owner.spanId)
      )
        return;
      owner.otelCovered = true;
      state.coveredOtelCallSpans.add(span);
      state.otelSpanDelivery.set(span, { owner });
      return;
    }
    if (!state.otelCallSpans.has(span))
      state.otelCallSpans.set(span, {
        interactionId: interaction.id,
        seq: ++state.spanSeq,
        replaced: false,
      });
  }

  /**
   * Identity goes on AI spans only: the AI context's values first, then identity inherited from
   * the parent span. A system run (`aiTask`) inherits nothing personal from its parent.
   */
  #tag(span: Span, parentContext: Context, interaction: Interaction | undefined): void {
    const values = aiContextAttributes(span, this.linkTraceId, interaction);
    const system = interaction?.trigger === 'system';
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

  #recordAncestry(span: ReadableSpan, owner?: Interaction): void {
    if (!owner || owner.ended) return;
    const context = span.spanContext();
    owner.recordSpanAncestry(context.traceId, context.spanId, span.parentSpanContext?.spanId);
  }

  /**
   * An ID absent at start resolves only to the one live interaction with it, and only if no other
   * with that ID ended or was collected while the span was open. A span never seen at start
   * resolves as before.
   */
  #lateOwner(span: ReadableSpan, id: string): Interaction | null {
    // Look up first: it records collected owners as retired. Only a still-displaced original
    // stands for its restored run; an independently resumed original owns its new spans.
    const found = interactionOwners.uniqueLookup(id);
    const owner =
      found && interactionOwners.displaced?.(found) ? continuedInteraction(found) : found;
    if (!owner || owner.ended) return null;
    const started = this.#lateStarts.get(span);
    if (started === undefined) return owner;
    return typeof interactionOwners.retiredSince === 'function' &&
      !interactionOwners.retiredSince(id, started)
      ? owner
      : null;
  }

  onEnd(span: ReadableSpan): void {
    if (this.#untracked.has(span)) return;
    safe(() => {
      if (this.analytics !== false) {
        const id = asString(span.attributes[INTERACTION_ID_ATTRIBUTE]);
        const saved = this.#productOwners.get(span);
        const pinned = saved instanceof WeakRef ? (saved.deref() ?? null) : saved;
        const owner =
          pinned === undefined
            ? id
              ? this.#lateOwner(span, id)
              : null
            : pinned
              ? (continuedInteraction(pinned) ?? null)
              : null;
        // Save the end-time decision before application code can start descendants.
        this.#productOwners.set(span, owner ? new WeakRef(owner) : null);
        this.#recordAncestry(span, owner ?? undefined);
        recordSpan(span, this.preset, this.analytics, owner);
      }
    });
    // Descendants still need the covered call's IDs, but not the SDK wrapper and its owner.
    const delivery = state.otelSpanDelivery.get(span);
    if (delivery)
      state.otelSpanDelivery.set(span, {
        owner: { traceId: delivery.owner.traceId, spanId: delivery.owner.spanId },
      });
    if (state.otelCallSpans.get(span)?.replaced || state.coveredOtelCallSpans.has(span)) return;
    if (!this.#closed) {
      this.exporter.setDeliverySpan(span, () => this.#deliverySpan(span));
      this.inner.onEnd(span);
    }
  }

  /** Resolve after user callbacks and batching, so an earlier processor's child sees its owner. */
  #deliverySpan(span: ReadableSpan): ReadableSpan {
    let current: object | undefined = span;
    const seen = new Set<object>();
    let delivery = state.otelSpanDelivery.get(current);
    while (!delivery && current && !seen.has(current)) {
      seen.add(current);
      current = state.otelSpanParents.get(current);
      if (current) delivery = state.otelSpanDelivery.get(current);
    }
    if (!delivery) return span;
    const { owner } = delivery;
    const parent = state.otelSpanParents.get(span);
    const parentSpanId =
      parent && state.coveredOtelCallSpans.has(parent)
        ? owner.spanId
        : span.parentSpanContext?.spanId;
    return Object.create(span, {
      spanContext: { value: () => ({ ...span.spanContext(), traceId: owner.traceId }) },
      parentSpanContext: {
        value: parentSpanId
          ? {
              ...span.parentSpanContext,
              traceId: owner.traceId,
              spanId: parentSpanId,
            }
          : undefined,
      },
    }) as ReadableSpan;
  }

  async forceFlush(): Promise<void> {
    // Labels still being computed go out with this flush.
    await pendingClassifications();
    // BatchSpanProcessor never calls the exporter's forceFlush, so the client queue needs a nudge.
    await this.inner.forceFlush();
    await this.exporter.forceFlush();
  }

  async shutdown(): Promise<void> {
    this.#closed = true;
    await pendingClassifications();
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
