import { diag } from '@opentelemetry/api';
import type { ReadableSpan, SpanExporter } from '@opentelemetry/sdk-trace-base';
import { errorKind, reportError } from '../core/debug.js';
import { queueFull, rememberClient, reportQueueFull } from '../core/emit.js';
import { state } from '../core/state.js';
import { captureContentOf, resolveCapture } from '../core/capture.js';
import { flushClient } from '../core/task.js';
import { isAiSpan } from './filter.js';
import { OTEL_PRESET, spanToTrackMessage } from './mapper.js';
import type { IntegrationPreset, RudderStackClient, RudderStackTracingOptions } from './types.js';

type ExportResultCallback = Parameters<SpanExporter['export']>[1];
type ExportResultCode = Parameters<ExportResultCallback>[0]['code'];
// Mirrors @opentelemetry/core's ExportResultCode without depending on it.
/* eslint-disable @typescript-eslint/no-unsafe-enum-assignment -- same values as the enum */
const SUCCESS = 0 as ExportResultCode;
const FAILED = 1 as ExportResultCode;
/* eslint-enable @typescript-eslint/no-unsafe-enum-assignment */

// The client's own flush() error, unchanged: the app's later flush() finds an empty queue.
const reportFlushError = (error: unknown): void => {
  reportError('flush_failed', 'tracing.flush', error);
};

/**
 * OpenTelemetry `SpanExporter` that sends each finished AI span to RudderStack as one
 * `ai_otel_span` track event through your existing RudderStack client.
 *
 * Never throws into the application: mapping errors are logged through `diag`, and a failing
 * RudderStack client yields a FAILED export result.
 *
 * @example
 * ```ts
 * const exporter = new RudderStackSpanExporter({ analytics: new Analytics(writeKey, { dataPlaneUrl }) });
 * const provider = new NodeTracerProvider({ spanProcessors: [new BatchSpanProcessor(exporter)] });
 * ```
 */
export class RudderStackSpanExporter implements SpanExporter {
  private readonly options: RudderStackTracingOptions;
  private readonly analytics: RudderStackClient;
  private readonly preset: IntegrationPreset;
  private isShutdown = false;
  private readonly deliverySpans = new WeakMap<ReadableSpan, () => ReadableSpan>();

  /**
   * @param options Exporter options; `analytics` defaults to the client passed to `configure()`.
   * @param preset Deprecated: internal (framework integrations), removed in 1.0.
   */
  constructor(options: RudderStackTracingOptions = {}, preset: IntegrationPreset = OTEL_PRESET) {
    captureContentOf(options.captureContent);
    const analytics = options.analytics ?? state.config.analytics;
    if (!analytics) {
      throw new TypeError(
        '[rudderstack-ai] tracing needs a RudderStack client: pass `analytics` or call `configure({ analytics })` first',
      );
    }
    if (typeof (analytics as { track?: unknown }).track !== 'function') {
      throw new TypeError(
        '[rudderstack-ai] the RudderStack client passed to tracing has no track()',
      );
    }
    // The SDK's flush() reaches this client too.
    rememberClient(analytics);
    this.options = options;
    this.analytics = analytics;
    this.preset = preset;
  }

  /** @internal Processor-only delivery projection; user callbacks still receive the app span. */
  setDeliverySpan(span: ReadableSpan, delivery: () => ReadableSpan): void {
    this.deliverySpans.set(span, delivery);
  }

  /** True when the span passes `filter`, `exportAllSpans` or the default AI-span filter. */
  shouldExport(span: ReadableSpan): boolean {
    if (this.options.filter) return this.options.filter(span);
    if (this.options.exportAllSpans) return true;
    return (this.preset.isAiSpan ?? isAiSpan)(span);
  }

  export(spans: ReadableSpan[], resultCallback: ExportResultCallback): void {
    if (this.isShutdown) {
      resultCallback({ code: FAILED, error: new Error('RudderStackSpanExporter is shut down') });
      return;
    }
    // An explicit option wins; otherwise follow configure(), read now so a later configure() applies.
    const options = {
      ...this.options,
      captureContent: {
        spans: resolveCapture([state.config.captureContent, this.options.captureContent]).spans,
      },
    };
    // One failing track() must not cost the rest of the batch.
    let failure: Error | undefined;
    const failed = (error: unknown): void => {
      const kind = errorKind(error);
      diag.error(`[rudderstack-ai] RudderStack track call failed (${kind})`);
      failure ??= new Error(`RudderStack track call failed (${kind})`);
    };
    const pending: Promise<void>[] = [];
    for (const span of spans) {
      try {
        if (!this.shouldExport(span)) continue;
      } catch (error) {
        reportError('user_callback', 'tracing.filter', error);
        continue;
      }
      let message;
      try {
        message = spanToTrackMessage(span, options, this.preset, this.deliverySpans.get(span));
      } catch (error) {
        diag.error(`[rudderstack-ai] failed to map span "${span.name}"; skipped`, errorKind(error));
        continue;
      }
      if (!message) continue;
      try {
        const original = span.spanContext();
        if (
          message.properties.trace_id === original.traceId &&
          message.properties.parent_span_id === (span.parentSpanContext?.spanId ?? null)
        ) {
          state.rawOtelSpansSent.add(span);
          const parent = state.otelSpanParents.get(span);
          if (parent) state.publishedOtelParents.add(parent);
        }
        const refused = queueFull(this.analytics);
        const result = this.analytics.track(message);
        if (refused) reportQueueFull();
        if (result && typeof (result as PromiseLike<unknown>).then === 'function') {
          pending.push(Promise.resolve(result).then(() => undefined, failed));
        }
      } catch (error) {
        failed(error);
      }
    }
    const done = (): void => {
      resultCallback(failure ? { code: FAILED, error: failure } : { code: SUCCESS });
    };
    if (pending.length) void Promise.all(pending).then(done);
    else done();
  }

  /** Flushes the RudderStack client's queue. */
  forceFlush(): Promise<void> {
    return this.flush();
  }

  /** Flushes the RudderStack client and rejects further exports. Does not close the client. */
  async shutdown(): Promise<void> {
    if (this.isShutdown) return;
    this.isShutdown = true;
    await this.flush();
  }

  private flush(): Promise<void> {
    // Drains the queue, bounded: a hung data plane cannot hang forceFlush() or shutdown().
    return flushClient(this.analytics, reportFlushError).then(() => undefined);
  }
}
