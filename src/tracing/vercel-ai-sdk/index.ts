import { LegacyOpenTelemetry, OpenTelemetry, type OpenTelemetryOptions } from '@ai-sdk/otel';
import type { SpanProcessor } from '@opentelemetry/sdk-trace-base';
import { registerTelemetry } from 'ai';
import { RudderStackSpanExporter } from '../exporter.js';
import {
  createSpanProcessor,
  registerTracing,
  type RegisterTracingOptions,
  type SpanProcessorOptions,
  type TracingHandle,
} from '../setup.js';
import type { RudderStackTracingOptions } from '../types.js';

import {
  summarizeVercelAISDK as summarize,
  vercelAISDKIdentity as identity,
  VERCEL_AI_SDK_PRESET as PRESET,
} from './preset.js';

/** @deprecated Internal, removed in 1.0. */
export const VERCEL_AI_SDK_PRESET: typeof PRESET = PRESET;
/** @deprecated Internal, removed in 1.0. */
export const summarizeVercelAISDK: typeof summarize = summarize;
/** @deprecated Internal, removed in 1.0. */
export const vercelAISDKIdentity: typeof identity = identity;

/**
 * `RudderStackSpanExporter` preset for Vercel AI SDK spans (`integration: "tracing/vercel-ai-sdk"`).
 * Exports raw spans only: without {@link createVercelAISDKSpanProcessor}, spans carry no
 * `aiContext` / `aiInteraction` identity or `interaction_id`, and interactions get no `trace_id`.
 */
export class RudderStackVercelAISDKExporter extends RudderStackSpanExporter {
  constructor(options: RudderStackTracingOptions = {}) {
    super(options, PRESET);
  }
}

/**
 * Span processor for Vercel AI SDK spans, for apps that already run OpenTelemetry: add it next to
 * your existing span processors and keep your AI SDK integration (`OpenTelemetry` or
 * `LegacyOpenTelemetry` from `@ai-sdk/otel`). Its `onStart` tags spans with the active
 * `aiContext` / `aiInteraction`, which joins them to product events.
 *
 * @example
 * ```ts
 * // Next.js instrumentation.ts with @vercel/otel ('auto' keeps its default processors)
 * registerOTel({ serviceName: 'chat', spanProcessors: ['auto', createVercelAISDKSpanProcessor({ analytics })] });
 * registerTelemetry(new LegacyOpenTelemetry());
 *
 * // NodeSDK beside another vendor's processor
 * new NodeSDK({ spanProcessors: [createVercelAISDKSpanProcessor({ analytics }), vendorProcessor] }).start();
 * registerTelemetry(new LegacyOpenTelemetry());
 * ```
 */
export function createVercelAISDKSpanProcessor(options: SpanProcessorOptions = {}): SpanProcessor {
  return createSpanProcessor(options, PRESET);
}

/** True when `registerTelemetry` already holds an `@ai-sdk/otel` integration. */
function hasAISDKOtelIntegration(): boolean {
  return (globalThis.AI_SDK_TELEMETRY_INTEGRATIONS ?? []).some(
    (integration) =>
      integration instanceof OpenTelemetry || integration instanceof LegacyOpenTelemetry,
  );
}

/** Options for {@link registerVercelAISDKTracing}. */
export interface RegisterVercelAISDKTracingOptions extends RegisterTracingOptions {
  /**
   * Call `registerTelemetry(new OpenTelemetry(...))` from `ai` / `@ai-sdk/otel` so AI SDK calls
   * emit spans. By default it is skipped when an `OpenTelemetry` or `LegacyOpenTelemetry`
   * integration is already registered (two integrations trace every call twice); that one must
   * use the global tracer (no `tracer` option) for its spans to reach RudderStack. `true` always
   * registers, `false` never does. Nothing is registered when the tracer provider setup throws.
   */
  registerAISDKTelemetry?: boolean;
  /**
   * Options for the `@ai-sdk/otel` `OpenTelemetry` integration. Defaults to
   * `{ runtimeContext: true }` so `runtimeContext.userId` / `sessionId` (listed in
   * `telemetry.includeRuntimeContext`) reach the identity resolver. `tracer` defaults to one from
   * the new provider.
   */
  aiSDKTelemetry?: OpenTelemetryOptions;
}

/**
 * One-call setup for Vercel AI SDK v7 apps with no OpenTelemetry yet: creates and registers a
 * `NodeTracerProvider` with RudderStack's span processor, then registers the AI SDK's
 * OpenTelemetry integration (`@ai-sdk/otel`) so every `generateText` / `streamText` / `embed` /
 * tool call is traced. Apps that already run OpenTelemetry use
 * {@link createVercelAISDKSpanProcessor} instead.
 *
 * @example
 * ```ts
 * const tracing = registerVercelAISDKTracing({ analytics });
 * await generateText({
 *   model: openai('gpt-5'),
 *   prompt,
 *   runtimeContext: { userId: 'user_123', sessionId: 'chat_9' },
 *   telemetry: { functionId: 'support-chat', includeRuntimeContext: { userId: true, sessionId: true } },
 * });
 * await tracing.shutdown();
 * ```
 */
export function registerVercelAISDKTracing(
  options: RegisterVercelAISDKTracingOptions = {},
): TracingHandle {
  const { registerAISDKTelemetry, aiSDKTelemetry, ...tracingOptions } = options;
  const handle = registerTracing(tracingOptions, PRESET);
  if (registerAISDKTelemetry ?? !hasAISDKOtelIntegration()) {
    registerTelemetry(
      new OpenTelemetry({
        runtimeContext: true,
        tracer: handle.tracerProvider.getTracer('ai'),
        ...aiSDKTelemetry,
      }),
    );
  }
  return handle;
}
