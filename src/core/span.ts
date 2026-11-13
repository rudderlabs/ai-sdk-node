import type * as OtelApi from '@opentelemetry/api';
import { randomBytes } from 'node:crypto';
import { createRequire } from 'node:module';
import type { NormalizedSpan } from '../tracing/normalized-types.js';
import { normalizedSpanToTrackMessage } from '../tracing/normalized.js';
import { LIBRARY_NAME } from './constants.js';
import { rememberClient } from './emit.js';
import { reportError, safe } from './debug.js';
import type { CallContent } from './call-content.js';
import type { Interaction, LlmCall } from './interaction.js';
import { state } from './state.js';
import { VERSION } from '../version.js';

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
  traceId: string;
  spanId: string;
  ended: boolean;
  parent?: SdkSpanContext | undefined;
}
export interface WrapperSpan extends SdkSpanContext {
  startedAt: number;
  parentSpanId?: string | undefined;
}
const validTrace = (id: unknown): id is string =>
  typeof id === 'string' && /^[a-f0-9]{32}$/.test(id) && !/^0+$/.test(id);
const validSpan = (id: unknown): id is string =>
  typeof id === 'string' && /^[a-f0-9]{16}$/.test(id) && !/^0+$/.test(id);
function randomId(bytes: number): string {
  let id: string;
  do {
    id = randomBytes(bytes).toString('hex');
  } while (/^0+$/.test(id));
  return id;
}
export const newTraceId = (): string => randomId(16);

function sdkParent(interaction: Interaction | undefined): SdkSpanContext | undefined {
  let active = state.spanStore.getStore();
  while (active && (active.ended || active.interactionId !== interaction?.id))
    active = active.parent;
  return active;
}

// Optional API bridge: no import of the OTel SDK or mandatory dependency on its API.
function otelParent(): { traceId: string; spanId: string } | undefined {
  try {
    const api = createRequire(import.meta.url)('@opentelemetry/api') as typeof OtelApi;
    const ctx = api.trace.getSpanContext(api.context.active());
    if (validTrace(ctx?.traceId) && validSpan(ctx?.spanId)) return ctx;
  } catch {
    /* API absent: SDK spans still work. */
  }
  return undefined;
}
export function beginWrapperSpan(
  interaction: Interaction,
  startedAt: number,
): WrapperSpan | undefined {
  if (!state.config.emitSpans || state.untracked.getStore() || interaction.ended) return undefined;
  const active = sdkParent(interaction);
  const parent = active ?? otelParent();
  return {
    interactionId: interaction.id,
    traceId: parent?.traceId ?? interaction.sdkTraceId,
    spanId: randomId(8),
    startedAt,
    parentSpanId: parent?.spanId,
    ended: false,
    parent: active,
  };
}
function hrTime(ms: number): [number, number] {
  return [Math.floor(ms / 1000), Math.floor((ms % 1000) * 1_000_000)];
}
function send(
  ctx: WrapperSpan,
  name: string,
  attributes: Record<string, unknown>,
  interaction: Interaction | undefined,
  error?: unknown,
  contentMasked = false,
  failed = error !== undefined,
): void {
  safe(() => {
    const analytics =
      interaction?.analytics ?? state.contextStore.getStore()?.analytics ?? state.config.analytics;
    if (!analytics) return;
    const endedAt = Date.now();
    const errorMessage =
      error instanceof Error ? error.message : typeof error === 'string' ? error : undefined;
    const userId = interaction?.userId;
    const anonymousId = interaction?.anonymousId;
    const attrs = {
      ...attributes,
      ...(interaction
        ? {
            'rudderstack.interaction_id': interaction.id,
            'gen_ai.conversation.id': interaction.conversationId,
          }
        : {}),
      ...(userId ? { 'user.id': userId } : {}),
      ...(anonymousId ? { 'rudderstack.anonymous_id': anonymousId } : {}),
    };
    const normalized: NormalizedSpan = {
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
                'exception.type':
                  error !== null && (typeof error === 'object' || typeof error === 'function')
                    ? (error.constructor?.name ?? typeof error)
                    : typeof error,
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
    const message = normalizedSpanToTrackMessage(normalized, {
      captureContent: interaction?.captureContent ?? state.config.captureContent,
      contentMasked,
    });
    if (!message) return;
    rememberClient(analytics);
    state.unflushed = true;
    const result = analytics.track(message);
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
  if (!ctx || ctx.ended) return undefined;
  ctx.ended = true;
  const attributes: Record<string, unknown> = {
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
  if (content?.inputMessages) attributes['gen_ai.input.messages'] = content.inputMessages;
  if (content?.outputText !== undefined || content?.outputToolCalls)
    attributes['gen_ai.output.messages'] = [
      {
        role: 'assistant',
        parts: [
          ...(content.outputText !== undefined
            ? [{ type: 'text', content: content.outputText }]
            : []),
          ...(content.outputToolCalls ?? []).map((t) => ({
            type: 'tool_call',
            name: t.name,
            arguments: t.arguments,
          })),
        ],
      },
    ];
  send(
    ctx,
    `chat ${call.requestedModel ?? call.model ?? ''}`.trim(),
    attributes,
    interaction,
    call.errorType,
    true,
  );
  return ctx.spanId;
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
  const interaction = state.interactionStore.getStore();
  const active = sdkParent(interaction);
  const parent = active ?? otelParent();
  const ctx: WrapperSpan = {
    interactionId: interaction?.id,
    traceId: parent?.traceId ?? interaction?.sdkTraceId ?? newTraceId(),
    spanId: randomId(8),
    startedAt: Date.now(),
    ended: false,
    parent: active,
    parentSpanId: parent?.spanId,
  };
  let attributes = {
    ...options.attributes,
    'gen_ai.operation.name': options.operation,
    'rudderstack.span_source': 'manual',
  };
  const end = (error?: unknown, failed = false): void => {
    if (ctx.ended) return;
    ctx.ended = true;
    send(ctx, options.name, attributes, interaction, error, false, failed);
  };
  const handle: SpanHandle = Object.freeze({
    traceId: ctx.traceId,
    spanId: ctx.spanId,
    setAttributes: (more: Record<string, unknown>) => {
      if (!ctx.ended)
        attributes = {
          ...attributes,
          ...more,
          'gen_ai.operation.name': options.operation,
          'rudderstack.span_source': 'manual',
        };
    },
    end: () => end(),
  });
  return state.spanStore.run(ctx, () => {
    try {
      const result = cb(handle);
      if (result && typeof (result as unknown as PromiseLike<unknown>).then === 'function')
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
