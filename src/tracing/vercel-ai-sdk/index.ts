import { OpenTelemetry, type OpenTelemetryOptions } from '@ai-sdk/otel';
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
import { VERCEL_AI_SDK_PRESET } from './preset.js';

export { VERCEL_AI_SDK_PRESET, summarizeVercelAISDK, vercelAISDKIdentity } from './preset.js';

/** `RudderStackSpanExporter` preset for Vercel AI SDK spans (`integration: "tracing/vercel-ai-sdk"`). */
export class RudderStackVercelAISDKExporter extends RudderStackSpanExporter {
  constructor(options: RudderStackTracingOptions = {}) {
    super(options, VERCEL_AI_SDK_PRESET);
  }
}

/**
 * Span processor for Vercel AI SDK spans. Add it to your own tracer provider's `spanProcessors`
 * and register the AI SDK's OpenTelemetry integration yourself:
 *
 * @example
 * ```ts
 * const provider = new NodeTracerProvider({
 *   spanProcessors: [createVercelAISDKSpanProcessor({ analytics })],
 * });
 * provider.register();
 * registerTelemetry(new OpenTelemetry({ runtimeContext: true }));
 * ```
 */
export function createVercelAISDKSpanProcessor(options: SpanProcessorOptions = {}): SpanProcessor {
  return createSpanProcessor(options, VERCEL_AI_SDK_PRESET);
}

/** Options for {@link registerVercelAISDKTracing}. */
export interface RegisterVercelAISDKTracingOptions extends RegisterTracingOptions {
  /**
   * Also call `registerTelemetry(new OpenTelemetry(...))` from `ai` / `@ai-sdk/otel` so AI SDK
   * calls emit spans. Default `true`. Set `false` if you register the integration yourself.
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
 * One-call setup for Vercel AI SDK v7: creates and registers a `NodeTracerProvider` with
 * RudderStack's span processor, then registers the AI SDK's OpenTelemetry integration
 * (`@ai-sdk/otel`) so every `generateText` / `streamText` / `embed` / tool call is traced.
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
  const { registerAISDKTelemetry = true, aiSDKTelemetry, ...tracingOptions } = options;
  const handle = registerTracing(tracingOptions, VERCEL_AI_SDK_PRESET);
  if (registerAISDKTelemetry) {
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
