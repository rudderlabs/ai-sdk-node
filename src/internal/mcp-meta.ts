import { createRequire } from 'node:module';
import type { Interaction } from '../core/interaction.js';

/** `_meta` key an MCP server reads into `interaction_id`. */
export const INTERACTION_ID_META = 'com.rudderstack/interaction_id';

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
 * `_meta` for an outbound MCP `tools/call` made inside `interaction`: the interaction ID, and the
 * W3C `traceparent` only when a trace context exists. Keys the caller already set win.
 */
export function mcpMeta(
  interaction: Pick<Interaction, 'id'> | undefined,
  existing?: Record<string, unknown> | null,
): Record<string, unknown> | undefined {
  if (!interaction) return existing ?? undefined;
  const meta: Record<string, unknown> = { [INTERACTION_ID_META]: interaction.id };
  const traceparent = activeTraceparent();
  if (traceparent) meta.traceparent = traceparent;
  return { ...meta, ...(existing ?? {}) };
}
