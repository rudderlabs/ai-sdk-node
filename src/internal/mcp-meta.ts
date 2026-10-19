import { createRequire } from 'node:module';
import type { Interaction } from '../core/interaction.js';
import { state } from '../core/state.js';

/** `_meta` key an MCP server reads into `interaction_id`. */
export const INTERACTION_ID_META = 'com.rudderstack/interaction_id';
/** `_meta` key an MCP server reads into `trace_id` when no `traceparent` is sent. */
export const TRACE_ID_META = 'com.rudderstack/trace_id';

interface OtelTrace {
  trace: {
    getActiveSpan():
      { spanContext(): { traceId: string; spanId: string; traceFlags: number } } | undefined;
  };
}
let otel: OtelTrace | null | undefined;

/** The active OpenTelemetry span as a W3C `traceparent`, when the API is installed and a span is active. */
export function activeTraceparent(): string | undefined {
  if (otel === undefined) {
    try {
      otel = createRequire(import.meta.url)('@opentelemetry/api') as OtelTrace;
    } catch {
      otel = null;
    }
  }
  const ctx = otel?.trace.getActiveSpan()?.spanContext();
  if (!ctx || /^0+$/.test(ctx.traceId) || /^0+$/.test(ctx.spanId)) return undefined;
  return `00-${ctx.traceId}-${ctx.spanId}-${(ctx.traceFlags & 0xff).toString(16).padStart(2, '0')}`;
}

/**
 * `_meta` for an outbound MCP `tools/call` made inside `interaction`: the interaction ID, its
 * `trace_id` when it has one (set by the app or linked from spans), and the W3C `traceparent` only
 * when a `linkTraceId` span processor linked the interaction and the active span is in that trace,
 * so the tool call never reports another trace than the answer. Keys the caller already set win.
 */
export function mcpMeta(
  interaction: Pick<Interaction, 'id' | 'traceId'> | undefined,
  existing?: Record<string, unknown> | null,
): Record<string, unknown> | undefined {
  if (!interaction) return existing ?? undefined;
  const meta: Record<string, unknown> = { [INTERACTION_ID_META]: interaction.id };
  const { traceId } = interaction;
  if (traceId) {
    meta[TRACE_ID_META] = traceId;
    const traceparent = state.traceLinked.has(interaction) ? activeTraceparent() : undefined;
    if (traceparent?.slice(3, 35) === traceId) meta.traceparent = traceparent;
  }
  return { ...meta, ...(existing ?? {}) };
}
