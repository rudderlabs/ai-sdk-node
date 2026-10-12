// Client for the real OpenTelemetry Collector started by testkit/otel-collector/start.sh.
// Tests that need it are skipped unless OTEL_COLLECTOR_URL and OTEL_COLLECTOR_OUTPUT are set
// (CI always sets them).

import { existsSync, readFileSync } from 'node:fs';

export const collectorUrl = process.env.OTEL_COLLECTOR_URL;
export const collectorOutput = process.env.OTEL_COLLECTOR_OUTPUT;
export const hasCollector = Boolean(collectorUrl && collectorOutput);

/** POSTs an OTLP/JSON payload to the collector's /v1/traces; returns the HTTP status and body. */
export async function postToCollector(payload: unknown): Promise<{ status: number; body: string }> {
  const res = await fetch(`${collectorUrl}/v1/traces`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(payload),
  });
  return { status: res.status, body: await res.text() };
}

interface ExportedSpan {
  traceId: string;
  spanId: string;
  name: string;
  attributes?: { key: string; value: Record<string, unknown> }[];
}

/** Spans the collector's file exporter has written so far. */
export function collectorSpans(): ExportedSpan[] {
  if (!collectorOutput || !existsSync(collectorOutput)) return [];
  const spans: ExportedSpan[] = [];
  for (const line of readFileSync(collectorOutput, 'utf8').split('\n')) {
    if (!line.trim()) continue;
    const request = JSON.parse(line) as {
      resourceSpans?: { scopeSpans?: { spans?: ExportedSpan[] }[] }[];
    };
    for (const rs of request.resourceSpans ?? []) {
      for (const ss of rs.scopeSpans ?? []) spans.push(...(ss.spans ?? []));
    }
  }
  return spans;
}

/** Waits until the collector has written a span with `spanId`. */
export async function waitForCollectorSpan(
  spanId: string,
  timeoutMs = 10_000,
): Promise<ExportedSpan> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const span = collectorSpans().find((s) => s.spanId === spanId);
    if (span) return span;
    await new Promise((r) => setTimeout(r, 100));
  }
  throw new Error(`collector never wrote span ${spanId}`);
}
