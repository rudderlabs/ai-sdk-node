import { captureValue, hasSerializer, serializedBag } from './capture-value.js';
import { currentContext } from './context.js';
import { resolveCapture, type SpanCapture } from './capture.js';
import type * as OtelApi from '@opentelemetry/api';
import { randomBytes } from 'node:crypto';
import { createRequire } from 'node:module';
import type { NormalizedSpan } from '../tracing/normalized-types.js';
import { normalizedSpanDeliveryCore, normalizedSpanToTrackMessage } from '../tracing/normalized.js';
import { isToolSpan, keepsAttribute } from '../tracing/content.js';
import { LIBRARY_NAME, SYSTEM_ANONYMOUS_ID } from './constants.js';
import { resolveIdentity } from './cookies.js';
import { stripBinary, stripEach } from './normalize.js';
import type { AnalyticsClient, MessageContext } from './types.js';
import type {
  WrapperLibrary as SpanTrackWrapper,
  SpanIdentity,
  SpanTrackMessage,
} from '../tracing/types.js';
import { queueFull, rememberClient, reportQueueFull } from './emit.js';
import { reportError, safe } from './debug.js';
import type { CallContent } from './call-content.js';
import type { Interaction, LlmCall } from './interaction.js';
import { activeInteraction, continuedInteraction, state, type OtelCallOwner } from './state.js';
import { VERSION } from '../version.js';
import { readField } from './defensive.js';
import type { OtlpAnyValue, OtlpTraceRequest } from '../tracing/otlp.js';
import { hrTimeToNanos } from '../tracing/otlp.js';

export interface SpanOptions {
  name: string;
  operation: 'execute_tool' | 'retrieval' | 'invoke_agent';
  attributes?: Record<string, unknown>;
}
export interface SpanHandle {
  readonly traceId: string;
  readonly spanId: string;
  setAttributes(attributes: Record<string, unknown>): void;
  end(): void;
}
export interface SdkSpanContext {
  interactionId?: string | undefined;
  interaction?: Interaction | undefined;
  traceId: string;
  spanId: string;
  ended: boolean;
  parent?: SdkSpanContext | undefined;
  integrationSpan?: IntegrationSpan | undefined;
  /** Attributes a provider wrapper set on this integration span already masked: sent as set. */
  maskedContentKeys?: Set<string> | undefined;
  /** Start order, compared with OTel model-call spans to tell which one is nested. */
  seq?: number | undefined;
  /** Epoch ms the span really started; a framework span can be resolved lazily, after later ones. */
  startedAt?: number | undefined;
  /** A provider wrapper's model call. */
  call?: boolean | undefined;
  /** This call adopted an enclosing OTel model-call span’s IDs. */
  otelReplaced?: boolean | undefined;
  otelReplacement?: OtelCallOwner | undefined;
  /** Its event has been handed to the client: its IDs can no longer be rewritten. */
  sent?: boolean;
}
export interface WrapperSpan extends SdkSpanContext {
  startedAt: number;
  finishedAt?: number | undefined;
  analytics: AnalyticsClient | null | undefined;
  identity: SpanIdentity;
  messageContext: MessageContext | undefined;
  /** Span content kinds kept (masked) when this span is sent. */
  captureContent: SpanCapture;
  recording?: boolean | undefined;
  finishing?: boolean | undefined;
  rawResponse?: boolean | undefined;
  error?: unknown;
  parentSpanId?: string | undefined;
  /** The currently known SDK message fields used before covering an OTel call. */
  spanName?: string;
  spanAttributes?: Record<string, unknown>;
  /** Admitted core when OTel suppression was committed; completion may shed optional fields. */
  deliveryCore?: SpanTrackMessage | undefined;
  otelCovered?: boolean | undefined;
}
const validTrace = (id: unknown): id is string =>
  typeof id === 'string' && /^[a-f0-9]{32}$/.test(id) && !/^0+$/.test(id);
const validSpan = (id: unknown): id is string =>
  typeof id === 'string' && /^[a-f0-9]{16}$/.test(id) && !/^0+$/.test(id);
export function randomId(bytes: number): string {
  let id: string;
  do {
    id = randomBytes(bytes).toString('hex');
  } while (/^0+$/.test(id));
  return id;
}
export const newTraceId = (): string => randomId(16);

function sdkParent(interaction: Interaction | undefined): SdkSpanContext | undefined {
  let active = state.spanStore.getStore();
  while (
    active &&
    (active.ended ||
      active.integrationSpan?.ctx.ended ||
      continuedInteraction(active.interaction) !== interaction)
  )
    active = active.parent;
  return active;
}

const optionalRequire = createRequire(import.meta.url);

// Optional API bridge: no import of the OTel SDK or mandatory dependency on its API.
function otelParent(): { traceId: string; spanId: string } | undefined {
  try {
    const api = optionalRequire('@opentelemetry/api') as typeof OtelApi;
    const ctx = api.trace.getSpanContext(api.context.active());
    if (validTrace(ctx?.traceId) && validSpan(ctx?.spanId)) return ctx;
  } catch {
    /* API absent: SDK spans still work. */
  }
  return undefined;
}
/** The most recently started of the active SDK spans (ambient, framework or `extra`). */
function innermost(interaction: Interaction, extra?: SdkSpanContext): SdkSpanContext | undefined {
  // Nested spans start later. Start time first, as a framework span can be resolved lazily;
  // start order breaks ties.
  const later = (a: SdkSpanContext, b: SdkSpanContext) =>
    (a.startedAt ?? 0) !== (b.startedAt ?? 0)
      ? (a.startedAt ?? 0) > (b.startedAt ?? 0)
      : (a.seq ?? 0) > (b.seq ?? 0);
  let newest: SdkSpanContext | undefined;
  for (const candidate of [sdkParent(interaction), integrationParent(interaction), extra])
    if (candidate && (!newest || later(candidate, newest))) newest = candidate;
  return newest;
}
/**
 * The active OTel model-call span a span processor saw start in this interaction, when it is
 * nested inside every active SDK span (or there is none).
 */
function otelCallContext(
  interaction: Interaction,
  active: SdkSpanContext | undefined,
  destination: WrapperSpan,
):
  | {
      traceId: string;
      spanId: string;
      parentSpanId: string | undefined;
      otelReplacement: OtelCallOwner | undefined;
      deliveryCore?: SpanTrackMessage | undefined;
    }
  | undefined {
  try {
    if (interaction.ended) return undefined;
    const api = optionalRequire('@opentelemetry/api') as typeof OtelApi;
    const otel = api.trace.getSpan(api.context.active());
    const seen = otel ? state.otelCallSpans.get(otel) : undefined;
    if (seen?.interactionId !== interaction.id || !otel?.isRecording()) return undefined;
    if ((innermost(interaction, active)?.seq ?? 0) > seen.seq) return undefined;
    const { traceId, spanId } = otel.spanContext();
    const parent = (otel as { parentSpanContext?: { spanId?: unknown } }).parentSpanContext;
    const parentSpanId = seen.replaced
      ? spanId
      : validSpan(parent?.spanId)
        ? parent.spanId
        : undefined;
    const candidate = {
      ...destination,
      traceId,
      spanId: seen.replaced ? destination.spanId : spanId,
      parentSpanId,
    };
    if (!canSendSpan(candidate)) return undefined;
    // Eligibility invokes capture/redaction hooks, which can end the span or interaction.
    // Never adopt IDs whose OTel representation may already have been delivered.
    if (interaction.ended || !otel.isRecording()) return undefined;
    if (seen.replaced)
      return { traceId, spanId: randomId(8), parentSpanId: spanId, otelReplacement: undefined };
    seen.replaced = true;
    // Fixes the interaction's SDK trace as a child span would, so a pause snapshot carries it.
    interaction.spanTraceId(traceId, true);
    return {
      traceId,
      spanId,
      parentSpanId,
      otelReplacement: seen,
      deliveryCore: candidate.deliveryCore,
    };
  } catch {
    return undefined;
  }
}
/** @internal joinInteraction's parent: new SDK spans nest under `spanId` in the interaction's trace. */
export function joinedParent(
  interaction: Interaction,
  spanId: unknown,
): SdkSpanContext | undefined {
  if (!validSpan(spanId)) return undefined;
  // Resolve framework spans active now first: one begun lazily must order before the join.
  integrationParent(interaction);
  return {
    interaction,
    interactionId: interaction.id,
    traceId: interaction.sdkTraceId,
    spanId,
    ended: false,
    startedAt: Date.now(),
    seq: ++state.spanSeq,
  };
}
/** @internal Whether a model-call span starting now belongs to a call an SDK span already owns. */
export function sdkOwnsCall(interaction: Interaction): WrapperSpan | undefined {
  let active = innermost(interaction);
  // A manual middleware span does not hide the enclosing call. Never cross interactions,
  // including framework parents retained from earlier work.
  while (active && continuedInteraction(active.interaction) === interaction) {
    if (!active.ended && !active.integrationSpan?.ctx.ended) {
      const call =
        active.integrationSpan?.operation === 'chat'
          ? active.integrationSpan.ctx
          : active.call
            ? (active as WrapperSpan)
            : undefined;
      if (call && canSendSpan(call) && !call.ended && !interaction.ended) {
        return call;
      }
    }
    active = active.parent;
  }
  return undefined;
}
function canSendSpan(ctx: WrapperSpan): boolean {
  if (!ctx.analytics) return false;
  if (ctx.deliveryCore) return true;
  ctx.deliveryCore = normalizedSpanDeliveryCore(
    sdkNormalizedSpan(
      ctx,
      ctx.spanName ?? 'chat',
      ctx.spanAttributes ?? {},
      ctx.interaction,
      ctx.error,
    ),
    sdkSpanOptions(ctx),
  );
  return ctx.deliveryCore !== undefined;
}
function captureContext(value: unknown): MessageContext | undefined {
  return captureValue(value, (resolved, _resolve, _size, failed) => {
    if (failed) throw new Error('span context getter failed');
    return resolved as MessageContext | undefined;
  });
}
function capturedDestination(interaction: Interaction | undefined) {
  const context = currentContext();
  const identity = interaction
    ? { userId: interaction.userId, anonymousId: interaction.anonymousId }
    : resolveIdentity({}, context);
  return {
    interaction,
    analytics: interaction ? interaction.analytics : (context?.analytics ?? state.config.analytics),
    identity: {
      userId: identity.userId,
      anonymousId: identity.anonymousId ?? (identity.userId ? undefined : SYSTEM_ANONYMOUS_ID),
    },
    messageContext: interaction
      ? interaction.captureCallback(() => captureContext(interaction.spanMessageContext))
      : captureContext(context?.context),
    captureContent:
      interaction?.capture.spans ?? resolveCapture([state.config.captureContent]).spans,
  };
}
function spanParent(interaction: Interaction | undefined, active: SdkSpanContext | undefined) {
  const candidate = active ?? otelParent();
  const traceId = interaction
    ? interaction.spanTraceId(candidate?.traceId)
    : (candidate?.traceId ?? newTraceId());
  return {
    traceId,
    parentSpanId: candidate?.traceId === traceId ? candidate.spanId : undefined,
  };
}
/** @internal Streaming completion retains the observer's partial usage and cancellation status. */
export function registerPendingWrapperSpan(ctx: WrapperSpan, finish: () => void): void {
  if (!ctx.ended) state.pendingWrapperSpans.set(ctx, finish);
}

export function beginWrapperSpan(
  interaction: Interaction,
  startedAt: number,
  call: LlmCall = {},
): WrapperSpan | undefined {
  return safe(() => {
    if (!state.config.emitSpans || state.untracked.getStore() || interaction.ended)
      return undefined;
    const active = innermost(interaction);
    // Integration model runs own the call. Wrappers enrich that span without ending it.
    if (active?.integrationSpan?.operation === 'chat') {
      return { ...active.integrationSpan.ctx, integrationSpan: active.integrationSpan };
    }
    // The first SDK call takes the enclosing model-call span’s IDs.
    const destination = capturedDestination(interaction);
    const ctx: WrapperSpan = {
      ...destination,
      ...spanParent(interaction, active),
      interactionId: interaction.id,
      spanId: randomId(8),
      startedAt,
      ended: false,
      parent: active,
      seq: ++state.spanSeq,
      call: true,
      spanName: wrapperSpanName(call),
      spanAttributes: wrapperSpanAttributes(call),
    };
    const owner = otelCallContext(interaction, active, ctx);
    if (owner) Object.assign(ctx, owner, { otelReplaced: owner.otelReplacement !== undefined });
    // Flush also finishes unread streams with adopted IDs.
    registerPendingWrapperSpan(ctx, () => {
      // A synchronous report can reenter flush from a credits or transport callback.
      // Its owning completion finishes before flush resumes after its first await.
      if (ctx.recording) return;
      finishWrapperSpan(ctx, interaction, {
        ...call,
        startedAt,
        errorType: 'cancelled',
        usageKnown: false,
      });
    });
    return ctx;
  }, 'span.begin');
}
function hrTime(ms: number): [number, number] {
  return [Math.floor(ms / 1000), Math.floor((ms % 1000) * 1_000_000)];
}
function sdkSpanOptions(ctx: WrapperSpan, contentMasked = false) {
  return {
    captureContent: ctx.captureContent,
    contentMasked,
    maskedContentKeys: ctx.maskedContentKeys,
    identity: ctx.identity,
    messageContext: ctx.messageContext,
    wrapperLibrary: ctx.messageContext?.wrapperLibrary as SpanTrackWrapper | undefined,
    traceIdentityFallback: false,
    deliveryCore: ctx.otelReplaced || ctx.otelCovered ? ctx.deliveryCore : undefined,
  };
}
function suppressed(ctx: WrapperSpan): boolean {
  return Boolean((ctx.otelCovered === true || ctx.otelReplaced === true) && ctx.deliveryCore);
}
function completionFields<T extends object>(value: T, keys: string[]): T {
  return Object.fromEntries(
    keys.flatMap((key) => {
      const field = readField(() => stripBinary((value as Record<string, unknown>)[key]));
      return field === undefined ? [] : [[key, field]];
    }),
  ) as T;
}
function completionAttributes(value: Record<string, unknown>): Record<string, unknown> {
  return completionFields(value, readField(() => Object.keys(value)) ?? []);
}
function admittedAttributes(core: SpanTrackMessage | undefined): Record<string, unknown> {
  if (!core) return {};
  const decode = (value: OtlpAnyValue): unknown => {
    if ('arrayValue' in value) return value.arrayValue.values.map(decode);
    if ('kvlistValue' in value)
      return Object.fromEntries(
        value.kvlistValue.values.map(({ key, value }) => [key, decode(value)]),
      );
    if ('intValue' in value) return BigInt(value.intValue);
    return Object.values(value)[0];
  };
  const span = (core.properties.otlp as OtlpTraceRequest).resourceSpans[0].scopeSpans[0].spans[0];
  return Object.fromEntries(span.attributes.map(({ key, value }) => [key, decode(value)]));
}
/** The admitted core contains no caller-owned objects or capture hooks. */
function completionCore(ctx: WrapperSpan, failed: boolean): SpanTrackMessage | undefined {
  const admitted = ctx.deliveryCore;
  if (!suppressed(ctx) || !admitted) return undefined;
  const core = structuredClone(admitted);
  const start = hrTime(ctx.startedAt);
  const end = hrTime(Math.max(ctx.startedAt, ctx.finishedAt ?? Date.now()));
  const timestamp = new Date(Number(hrTimeToNanos(end) / 1_000_000n));
  Object.assign(core.properties, {
    trace_id: ctx.traceId,
    span_id: ctx.spanId,
    parent_span_id: ctx.parentSpanId ?? null,
    start_time: new Date(Number(hrTimeToNanos(start) / 1_000_000n)).toISOString(),
    end_time: timestamp.toISOString(),
    duration_ms: Number((hrTimeToNanos(end) - hrTimeToNanos(start)) / 1000n) / 1000,
    status_code: failed ? 'error' : 'ok',
    truncated: true,
  });
  const span = (core.properties.otlp as OtlpTraceRequest).resourceSpans[0].scopeSpans[0].spans[0];
  span.traceId = ctx.traceId;
  span.spanId = ctx.spanId;
  if (ctx.parentSpanId) span.parentSpanId = ctx.parentSpanId;
  else delete span.parentSpanId;
  span.startTimeUnixNano = String(hrTimeToNanos(start));
  span.endTimeUnixNano = String(hrTimeToNanos(end));
  span.status = { code: failed ? 2 : 1 };
  core.messageId = `${ctx.traceId}-${ctx.spanId}`;
  core.timestamp = timestamp;
  return core;
}
function sdkNormalizedSpan(
  ctx: WrapperSpan,
  name: string,
  attributes: Record<string, unknown>,
  interaction: Interaction | undefined,
  error?: unknown,
  failed = error !== undefined,
): NormalizedSpan {
  const endedAt = ctx.finishedAt ?? Date.now();
  const errorMessage = suppressed(ctx)
    ? readField(() =>
        error instanceof Error ? error.message : typeof error === 'string' ? error : undefined,
      )
    : error instanceof Error
      ? error.message
      : typeof error === 'string'
        ? error
        : undefined;
  const errorType = () =>
    error !== null && (typeof error === 'object' || typeof error === 'function')
      ? (error.constructor?.name ?? typeof error)
      : typeof error;
  const { userId, anonymousId } = ctx.identity;
  const attrs = {
    ...(suppressed(ctx) ? admittedAttributes(ctx.deliveryCore) : {}),
    ...(suppressed(ctx) ? completionAttributes(attributes) : attributes),
    ...(interaction
      ? {
          'rudderstack.interaction_id': interaction.id,
          'gen_ai.conversation.id': interaction.conversationId,
        }
      : {}),
    ...(userId ? { 'user.id': userId } : {}),
    ...(anonymousId ? { 'rudderstack.anonymous_id': anonymousId } : {}),
  };
  return {
    name,
    kind: attributes['gen_ai.operation.name'] === 'chat' ? 2 : 0,
    spanContext: () => ({ traceId: ctx.traceId, spanId: ctx.spanId, traceFlags: 1 }),
    parentSpanContext: ctx.parentSpanId
      ? { traceId: ctx.traceId, spanId: ctx.parentSpanId, traceFlags: 1 }
      : undefined,
    startTime: hrTime(ctx.startedAt),
    endTime: hrTime(Math.max(ctx.startedAt, endedAt)),
    status: { code: failed ? 2 : 1, ...(errorMessage ? { message: errorMessage } : {}) },
    attributes: attrs,
    events: !failed
      ? []
      : [
          {
            name: 'exception',
            time: hrTime(endedAt),
            attributes: {
              'exception.type': suppressed(ctx) ? readField(errorType) : errorType(),
              ...(errorMessage ? { 'exception.message': errorMessage } : {}),
            },
          },
        ],
    links: [],
    resource: { attributes: {} },
    instrumentationScope: { name: LIBRARY_NAME, version: VERSION },
    droppedAttributesCount: 0,
    droppedEventsCount: 0,
    droppedLinksCount: 0,
  };
}
function send(
  ctx: WrapperSpan,
  name: string,
  attributes: Record<string, unknown>,
  interaction: Interaction | undefined,
  error?: unknown,
  contentMasked = false,
  failed = error !== undefined,
  coreOnly = false,
): void {
  safe(() => {
    const analytics = ctx.analytics;
    if (!analytics) return;
    let message: SpanTrackMessage | undefined;
    try {
      if (coreOnly) message = completionCore(ctx, failed);
      else {
        const normalized = sdkNormalizedSpan(ctx, name, attributes, interaction, error, failed);
        message = normalizedSpanToTrackMessage(normalized, sdkSpanOptions(ctx, contentMasked));
      }
    } catch (failure) {
      if (!suppressed(ctx)) throw failure;
      message = completionCore(ctx, failed);
    }
    message ??= completionCore(ctx, failed);
    if (!message) return;
    rememberClient(analytics);
    state.unflushed = true;
    ctx.sent = true;
    let result;
    const refused = queueFull(analytics);
    try {
      result = analytics.track(message);
    } catch (error) {
      ctx.sent = false;
      throw error;
    }
    if (refused) reportQueueFull();
    if (result && typeof (result as unknown as PromiseLike<unknown>).then === 'function')
      void Promise.resolve(result).catch((error: unknown) =>
        reportError('internal', 'span.track', error),
      );
  }, 'span');
}
/** @internal Runs provider work under its invocation span without changing the caller context. */
export function withWrapperSpan<T>(ctx: WrapperSpan | undefined, cb: () => T): T {
  return ctx ? state.spanStore.run(ctx, cb) : cb();
}
/** @internal Completion is independent of product-call admission and retention. */
export function finishWrapperSpan(
  ctx: WrapperSpan | undefined,
  interaction: Interaction,
  call: LlmCall,
  content?: CallContent,
  httpStatus?: number,
): string | undefined {
  if (
    !ctx ||
    ctx.ended ||
    ctx.finishing ||
    continuedInteraction(ctx.interaction) !== continuedInteraction(interaction)
  )
    return undefined;
  if (suppressed(ctx.integrationSpan?.ctx ?? ctx)) {
    call = completionFields(call, [
      'provider',
      'requestedModel',
      'model',
      'responseId',
      'usageKnown',
      'inputTokens',
      'outputTokens',
      'finishReason',
      'errorType',
    ]);
    if (content)
      content = completionFields(content, ['inputMessages', 'outputText', 'outputToolCalls']);
  }
  if (ctx.integrationSpan) {
    safe(
      () =>
        ctx.integrationSpan?.setAttributes(
          {
            'gen_ai.provider.name': call.provider,
            'gen_ai.request.model': call.requestedModel ?? call.model,
            'gen_ai.response.model': call.model,
            'gen_ai.response.id': call.responseId,
            'gen_ai.usage.input_tokens': call.usageKnown === false ? undefined : call.inputTokens,
            'gen_ai.usage.output_tokens': call.usageKnown === false ? undefined : call.outputTokens,
            'http.response.status_code': httpStatus,
            ...((ctx.captureContent.messages || ctx.captureContent.toolCalls) && content
              ? {
                  'gen_ai.input.messages': content.inputMessages,
                  'gen_ai.output.messages': [
                    {
                      role: 'assistant',
                      parts: [
                        { type: 'text', content: content.outputText },
                        ...(content.outputToolCalls ?? []).map((t) => ({
                          type: 'tool_call',
                          id: t.id,
                          name: t.name,
                          arguments: t.arguments,
                        })),
                      ],
                    },
                  ],
                }
              : {}),
          },
          true,
        ),
      'integration.wrapper',
    );
    ctx.ended = true;
    state.pendingWrapperSpans.delete(ctx);
    return ctx.spanId;
  }
  ctx.finishing = true;
  try {
    sendWrapperSpan(ctx, interaction, call, content, httpStatus);
  } finally {
    ctx.ended = true;
    ctx.finishing = false;
    state.pendingWrapperSpans.delete(ctx);
  }
  return ctx.spanId;
}
function sendWrapperSpan(
  ctx: WrapperSpan,
  interaction: Interaction,
  call: LlmCall,
  content: CallContent | undefined,
  httpStatus: number | undefined,
): void {
  safe(() => {
    const prepared = readField(() => {
      const attributes = wrapperSpanAttributes(call, httpStatus);
      if (!ctx.rawResponse && content?.inputMessages)
        attributes['gen_ai.input.messages'] = content.inputMessages;
      if (!ctx.rawResponse && (content?.outputText !== undefined || content?.outputToolCalls))
        attributes['gen_ai.output.messages'] = [
          {
            role: 'assistant',
            parts: [
              ...(content.outputText !== undefined
                ? [{ type: 'text', content: content.outputText }]
                : []),
              ...(content.outputToolCalls ?? []).map((t) => ({
                type: 'tool_call',
                id: t.id,
                name: t.name,
                arguments: t.arguments,
              })),
            ],
          },
        ];
      return { name: wrapperSpanName(call), attributes };
    });
    if (!prepared) {
      if (suppressed(ctx))
        send(
          ctx,
          ctx.spanName ?? 'chat',
          {},
          interaction,
          ctx.error,
          true,
          ctx.error !== undefined || readField(() => call.errorType) !== undefined,
          true,
        );
      return;
    }
    send(
      ctx,
      prepared.name,
      prepared.attributes,
      interaction,
      ctx.rawResponse ? call.errorType : (ctx.error ?? call.errorType),
      true,
      call.errorType !== undefined || (suppressed(ctx) && ctx.error !== undefined),
    );
  }, 'span.finish');
}
/** A manual span bag: copied when handed over, unless capture must call its own serializer. */
function held(bag: Record<string, unknown> | undefined): Record<string, unknown> {
  return bag && hasSerializer(bag) ? bag : { ...bag };
}
function wrapperSpanName(call: LlmCall): string {
  return `chat ${call.requestedModel ?? call.model ?? ''}`.trim();
}
function wrapperSpanAttributes(call: LlmCall, httpStatus?: number): Record<string, unknown> {
  return {
    'rudderstack.span_source': 'wrapper',
    'http.response.status_code': httpStatus,
    'gen_ai.operation.name': 'chat',
    'gen_ai.provider.name': call.provider,
    'gen_ai.request.model': call.requestedModel ?? call.model,
    'gen_ai.response.model': call.model,
    'gen_ai.response.id': call.responseId,
    'gen_ai.usage.input_tokens': call.usageKnown === false ? undefined : call.inputTokens,
    'gen_ai.usage.output_tokens': call.usageKnown === false ? undefined : call.outputTokens,
    'gen_ai.response.finish_reasons': call.finishReason ? [call.finishReason] : undefined,
  };
}
const noop: SpanHandle = Object.freeze({
  traceId: '',
  spanId: '',
  setAttributes: () => undefined,
  end: () => undefined,
});
/** Runs a manual operation span; synchronous callbacks remain synchronous. */
export function span<T>(options: SpanOptions, cb: (handle: SpanHandle) => T): T {
  if (!state.config.emitSpans || state.untracked.getStore()) return cb(noop);
  const prepared = safe(() => {
    const ambient = activeInteraction() ?? state.spanStore.getStore()?.interaction;
    const interaction = ambient?.ended ? undefined : ambient;
    const active = interaction ? innermost(interaction) : sdkParent(undefined);
    const ctx: WrapperSpan = {
      ...capturedDestination(interaction),
      ...spanParent(interaction, active),
      interactionId: interaction?.id,
      spanId: randomId(8),
      startedAt: Date.now(),
      ended: false,
      parent: active,
      seq: ++state.spanSeq,
    };
    return {
      interaction,
      ctx,
      bags: [held(options.attributes)],
      name: options.name,
      operation: options.operation,
    };
  }, 'span.begin');
  if (!prepared) return cb(noop);
  const { interaction, ctx, name, operation } = prepared;
  let { bags } = prepared;
  const end = (error?: unknown, failed = false): void => {
    if (ctx.ended) return;
    ctx.ended = true;
    // The operation ends here; serializing its attributes is not part of it.
    ctx.finishedAt = Date.now();
    safe(() => {
      const attributes: Record<string, unknown> = {};
      const capture = () => {
        // A bag serializer may fail or rewrite the bag; the span is still sent with its own fields.
        // A bag whose keys cannot be listed is skipped; the other bags and the span still go out.
        const keysOf = new Map<object, { source: Record<string, unknown>; keys: string[] }>();
        for (const bag of bags)
          if (!keysOf.has(bag))
            try {
              const source = hasSerializer(bag) ? (serializedBag(bag) ?? {}) : bag;
              keysOf.set(bag, { source, keys: Object.keys(source) });
            } catch {
              keysOf.set(bag, { source: {}, keys: [] });
            }
        // Values stay unread until keptAttributes admits their key; later bags win.
        const view: Record<string, unknown> = {};
        for (const bag of bags) {
          const { source, keys } = keysOf.get(bag) ?? { source: {}, keys: [] };
          for (const key of keys)
            Object.defineProperty(view, key, {
              enumerable: true,
              configurable: true,
              get: () => source[key],
            });
        }
        Object.assign(
          attributes,
          captureValue(
            undefined,
            (_unused, resolve) => keptAttributes(view, ctx.captureContent, operation, resolve),
            [],
            undefined,
            stripEach, // each attribute is its own captured value
          ),
        );
      };
      if (interaction) interaction.captureCallback(capture);
      else capture();
      bags = [];
      send(
        ctx,
        name,
        { ...attributes, 'gen_ai.operation.name': operation, 'rudderstack.span_source': 'manual' },
        interaction,
        error,
        false,
        failed,
      );
    }, 'span.end');
  };
  const handle: SpanHandle = Object.freeze({
    traceId: ctx.traceId,
    spanId: ctx.spanId,
    setAttributes: (more: Record<string, unknown>) => {
      safe(() => {
        if (ctx.ended) return;
        const last = bags.at(-1);
        if (last && !hasSerializer(last) && !hasSerializer(more)) Object.assign(last, more);
        else bags.push(held(more));
      }, 'span.attributes');
    },
    end: () => end(),
  });
  return state.spanStore.run(ctx, () => {
    try {
      const result = cb(handle);
      if (
        safe(
          () => result && typeof (result as unknown as PromiseLike<unknown>).then === 'function',
          'span.result',
        )
      )
        return Promise.resolve(result).then(
          (value) => {
            end();
            return value;
          },
          (error: unknown) => {
            end(error, true);
            throw error;
          },
        ) as T;
      end();
      return result;
    } catch (error) {
      end(error, true);
      throw error;
    }
  });
}

/**
 * The attributes this span's content policy keeps, resolved. Dropped ones are never read, so
 * disabled content runs no app serializer. Kind markers are metadata, resolved first.
 */
function keptAttributes(
  bag: Record<string, unknown>,
  kinds: SpanCapture,
  operation: string,
  resolve: (value: unknown) => unknown,
): Record<string, unknown> {
  const keys = Object.keys(bag);
  const kept = new Map<string, unknown>();
  const byKind: string[] = [];
  const take = (key: string): void => {
    try {
      kept.set(key, resolve(bag[key]));
    } catch {
      // A throwing getter drops only its own attribute.
    }
  };
  for (const key of keys) {
    const keep = keepsAttribute(key, kinds, false, LIBRARY_NAME);
    if (keep !== keepsAttribute(key, kinds, true, LIBRARY_NAME)) byKind.push(key);
    else if (keep) take(key);
  }
  const toolSpan = isToolSpan({ ...Object.fromEntries(kept), 'gen_ai.operation.name': operation });
  for (const key of byKind) if (keepsAttribute(key, kinds, toolSpan, LIBRARY_NAME)) take(key);
  return Object.fromEntries(
    keys.flatMap((key) => {
      const value = kept.get(key);
      return value === undefined ? [] : [[key, value]];
    }),
  );
}

const WRAPPER_CONTENT_KEYS = new Set(['gen_ai.input.messages', 'gen_ai.output.messages']);
/** @internal Framework-owned spans; callbacks remain synchronous. */
export interface IntegrationSpan {
  ctx: WrapperSpan;
  operation: 'invoke_agent' | 'execute_tool' | 'retrieval' | 'chat';
  /** `masked`: a provider wrapper's attributes, its messages already masked. */
  setAttributes(attributes: Record<string, unknown>, masked?: boolean): void;
  end(error?: unknown, endedAt?: number): void;
  detachFromInteraction(): void;
  /** Detach attributes with the framework report's current capture pass. @internal */
  captureAttributes(resolve: (value: unknown) => unknown): void;
}
/** @internal Resolve framework context lazily, including across bundled entry points. */
export function integrationParent(interaction: Interaction): SdkSpanContext | undefined {
  for (const resolve of state.integrationSpanResolvers) {
    const ctx = safe(resolve, 'integration.context');
    if (ctx && !ctx.ended && continuedInteraction(ctx.interaction) === interaction) return ctx;
  }
  return undefined;
}
export function beginIntegrationSpan(
  interaction: Interaction,
  name: string,
  operation: IntegrationSpan['operation'],
  // null is an explicit framework root, with no ambient SDK span fallback.
  parent?: { ctx: SdkSpanContext } | null,
  initial: Record<string, unknown> = {},
  startedAt = Date.now(),
  allowEndedInteraction = false,
): IntegrationSpan | undefined {
  if (
    !state.config.emitSpans ||
    state.untracked.getStore() ||
    (interaction.ended && !allowEndedInteraction)
  )
    return undefined;
  return safe(() => {
    const active =
      parent === null
        ? undefined // A framework root takes the ambient SDK parent; the framework's own current span may be a sibling.
        : (parent?.ctx ?? sdkParent(interaction) ?? integrationParent(interaction));
    // A model run inside an OTel model-call span joins that span, like a wrapper.
    const destination = capturedDestination(interaction);
    const ctx: WrapperSpan = {
      ...destination,
      // Background framework work can retain a parent from an earlier interaction.
      ...(parent
        ? { traceId: parent.ctx.traceId, parentSpanId: parent.ctx.spanId }
        : spanParent(interaction, active)),
      interactionId: interaction.id,
      spanId: randomId(8),
      startedAt,
      ended: false,
      parent: active,
      seq: ++state.spanSeq,
      spanName: name,
      spanAttributes: {
        ...initial,
        'gen_ai.operation.name': operation,
        'rudderstack.span_source': 'integration',
      },
    };
    const owner = operation === 'chat' ? otelCallContext(interaction, active, ctx) : undefined;
    if (owner) Object.assign(ctx, owner, { otelReplaced: owner.otelReplacement !== undefined });
    let attributes = initial;
    const result: IntegrationSpan = {
      ctx,
      operation,
      captureAttributes(resolve) {
        attributes = stripEach(keptAttributes(attributes, ctx.captureContent, operation, resolve));
        ctx.spanAttributes = {
          ...attributes,
          'gen_ai.operation.name': operation,
          'rudderstack.span_source': 'integration',
        };
      },
      detachFromInteraction() {
        detach();
      },
      setAttributes(more, masked = false) {
        safe(() => {
          if (!ctx.ended) {
            const set = Object.entries(suppressed(ctx) ? completionAttributes(more) : more).filter(
              ([, value]) => value !== undefined,
            );
            attributes = {
              ...(suppressed(ctx) ? completionAttributes(attributes) : attributes),
              ...Object.fromEntries(set),
            };
            for (const [key] of set)
              if (masked && WRAPPER_CONTENT_KEYS.has(key))
                (ctx.maskedContentKeys ??= new Set()).add(key);
              else ctx.maskedContentKeys?.delete(key);
          }
          ctx.spanAttributes = {
            ...attributes,
            'gen_ai.operation.name': operation,
            'rudderstack.span_source': 'integration',
          };
        }, 'integration.attributes');
      },
      end(error, endedAt) {
        safe(() => {
          if (ctx.ended) return;
          ctx.ended = true;
          if (endedAt !== undefined && Number.isFinite(endedAt))
            ctx.finishedAt = Math.max(ctx.startedAt, endedAt);
          interaction.captureCallback(() =>
            result.captureAttributes((value) => captureValue(value)),
          );
          const sendSpan = () =>
            send(
              ctx,
              name,
              {
                ...(suppressed(ctx) ? completionAttributes(attributes) : attributes),
                'gen_ai.operation.name': operation,
                'rudderstack.span_source': 'integration',
              },
              interaction,
              error,
            );
          try {
            sendSpan();
          } finally {
            attributes = {};
            detach();
          }
        }, 'integration.end');
      },
    };
    ctx.integrationSpan = result;
    const detach = interaction.beforeEnd(() => result.end(ctx.error ?? 'cancelled'));
    return result;
  }, 'integration.begin');
}
