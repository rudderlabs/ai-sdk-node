import { SpanKind, SpanStatusCode, type Attributes, type HrTime } from '@opentelemetry/api';
import { resourceFromAttributes } from '@opentelemetry/resources';
import {
  BasicTracerProvider,
  SimpleSpanProcessor,
  type ReadableSpan,
} from '@opentelemetry/sdk-trace-base';
import { RudderStackSpanExporter } from '../../src/tracing/exporter.ts';
import type { OtlpSpan, OtlpTraceRequest } from '../../src/tracing/otlp.ts';
import type {
  GenAiSummary,
  IntegrationPreset,
  RudderStackTracingOptions,
  SpanTrackMessage,
} from '../../src/tracing/types.ts';

/** In-memory RudderStack client that records track calls. */
export function createCapture() {
  const messages: SpanTrackMessage[] = [];
  let flushes = 0;
  const client = {
    track(message: SpanTrackMessage) {
      messages.push(message);
    },
    flush(callback?: (error?: unknown) => void) {
      flushes++;
      callback?.();
      return Promise.resolve();
    },
  };
  return { client, messages, flushes: () => flushes };
}

/** A real OTel SDK provider whose spans go through RudderStackSpanExporter synchronously. */
export function setupTracing(
  options: Partial<RudderStackTracingOptions> = {},
  { resource = {}, preset }: { resource?: Attributes; preset?: IntegrationPreset } = {},
) {
  const capture = createCapture();
  const exporter = new RudderStackSpanExporter({ analytics: capture.client, ...options }, preset);
  const provider = new BasicTracerProvider({
    resource: resourceFromAttributes({ 'service.name': 'test-service', ...resource }),
    spanProcessors: [new SimpleSpanProcessor(exporter)],
  });
  const tracer = provider.getTracer('test-scope', '1.2.3');
  return { ...capture, exporter, provider, tracer };
}

/** JSON description of a span, shared with the Python SDK's conformance fixture. */
export interface FixtureSpan {
  traceId: string;
  spanId: string;
  parentSpanId?: string;
  name: string;
  kind: 'internal' | 'server' | 'client' | 'producer' | 'consumer';
  startTimeUnixNano: string;
  endTimeUnixNano: string;
  attributes?: Record<string, unknown>;
  events?: { name: string; timeUnixNano: string; attributes?: Record<string, unknown> }[];
  status?: { code: 'unset' | 'ok' | 'error'; message?: string };
  resource?: Record<string, unknown>;
  scope?: { name: string; version?: string; attributes?: Record<string, unknown> };
  links?: { traceId: string; spanId: string; attributes?: Record<string, unknown> }[];
}

const KINDS = {
  internal: SpanKind.INTERNAL,
  server: SpanKind.SERVER,
  client: SpanKind.CLIENT,
  producer: SpanKind.PRODUCER,
  consumer: SpanKind.CONSUMER,
};
const STATUS = { unset: SpanStatusCode.UNSET, ok: SpanStatusCode.OK, error: SpanStatusCode.ERROR };

function hr(nanos: string): HrTime {
  const n = BigInt(nanos);
  return [Number(n / 1_000_000_000n), Number(n % 1_000_000_000n)];
}

/** Builds a `ReadableSpan` from a fixture description (deterministic ids and times). */
export function fixtureToSpan(f: FixtureSpan): ReadableSpan {
  const start = hr(f.startTimeUnixNano);
  const end = hr(f.endTimeUnixNano);
  return {
    name: f.name,
    kind: KINDS[f.kind],
    spanContext: () => ({ traceId: f.traceId, spanId: f.spanId, traceFlags: 1 }),
    ...(f.parentSpanId
      ? { parentSpanContext: { traceId: f.traceId, spanId: f.parentSpanId, traceFlags: 1 } }
      : {}),
    startTime: start,
    endTime: end,
    duration: [end[0] - start[0], end[1] - start[1]],
    status: {
      code: STATUS[f.status?.code ?? 'unset'],
      ...(f.status?.message ? { message: f.status.message } : {}),
    },
    attributes: (f.attributes ?? {}) as Attributes,
    links: (f.links ?? []).map((link) => ({
      context: { traceId: link.traceId, spanId: link.spanId, traceFlags: 1 },
      attributes: (link.attributes ?? {}) as Attributes,
    })),
    events: (f.events ?? []).map((e) => ({
      name: e.name,
      time: hr(e.timeUnixNano),
      attributes: (e.attributes ?? {}) as Attributes,
    })),
    ended: true,
    resource: resourceFromAttributes((f.resource ?? {}) as Attributes),
    instrumentationScope: f.scope ?? { name: 'fixture' },
    droppedAttributesCount: 0,
    droppedEventsCount: 0,
    droppedLinksCount: 0,
  };
}

/** The single OTLP span inside an event's `properties.otlp`. */
export function otlpSpan(message: SpanTrackMessage): OtlpSpan {
  return (message.properties.otlp as OtlpTraceRequest).resourceSpans[0].scopeSpans[0].spans[0];
}

/** An event's `properties.gen_ai` summary. */
export function genAi(message: SpanTrackMessage): GenAiSummary {
  return message.properties.gen_ai as GenAiSummary;
}
