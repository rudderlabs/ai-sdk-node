import {
  SpanKind,
  SpanStatusCode,
  TraceFlags,
  context,
  createTraceState,
  trace,
} from '@opentelemetry/api';
import { otlpErrors } from '@internal/testkit';
import { describe, expect, it } from 'vitest';
import { spanToOtlp, toKeyValues } from '../../src/tracing/otlp.ts';
import { setupTracing } from './helpers.ts';

describe('toKeyValues', () => {
  it('encodes every attribute type with the OTLP/JSON mapping', () => {
    expect(
      toKeyValues({
        s: 'text',
        b: true,
        i: 42,
        neg: -3,
        big: 12n,
        d: 1.5,
        nan: Number.NaN,
        inf: Number.POSITIVE_INFINITY,
        ninf: Number.NEGATIVE_INFINITY,
        bytes: new Uint8Array([1, 2, 3]),
        arr: ['a', null, 2],
        obj: { nested: 'x' },
        skipped: undefined,
      }),
    ).toEqual([
      { key: 's', value: { stringValue: 'text' } },
      { key: 'b', value: { boolValue: true } },
      { key: 'i', value: { intValue: '42' } },
      { key: 'neg', value: { intValue: '-3' } },
      { key: 'big', value: { intValue: '12' } },
      { key: 'd', value: { doubleValue: 1.5 } },
      { key: 'nan', value: { doubleValue: 'NaN' } },
      { key: 'inf', value: { doubleValue: 'Infinity' } },
      { key: 'ninf', value: { doubleValue: '-Infinity' } },
      {
        key: 'arr',
        value: { arrayValue: { values: [{ stringValue: 'a' }, {}, { intValue: '2' }] } },
      },
      {
        key: 'obj',
        value: { kvlistValue: { values: [{ key: 'nested', value: { stringValue: 'x' } }] } },
      },
    ]);
  });
});

describe('spanToOtlp', () => {
  it('produces a valid single-span ExportTraceServiceRequest from a real SDK span', () => {
    const { tracer } = setupTracing({ exportAllSpans: true });
    const linked = {
      traceId: 'a'.repeat(32),
      spanId: 'b'.repeat(16),
      traceFlags: TraceFlags.SAMPLED,
      traceState: createTraceState('k=v'),
    };
    const parent = tracer.startSpan('parent');
    const span = tracer.startSpan(
      'op',
      {
        kind: SpanKind.PRODUCER,
        attributes: { a: 1 },
        links: [{ context: linked, attributes: { why: 'retry' } }],
      },
      trace.setSpan(context.active(), parent),
    );
    span.addEvent('evt', { e: 'x' });
    span.setStatus({ code: SpanStatusCode.ERROR, message: 'bad' });
    span.end();
    parent.end();

    // Rebuild from the exported ReadableSpan via the exporter capture.
    const readable = span as unknown as Parameters<typeof spanToOtlp>[0];
    const otlp = spanToOtlp(readable, { attributes: readable.attributes, events: readable.events });
    expect(otlpErrors(otlp)).toEqual([]);
    const rs = otlp.resourceSpans[0];
    expect(rs.resource.attributes).toContainEqual({
      key: 'service.name',
      value: { stringValue: 'test-service' },
    });
    expect(rs.scopeSpans[0].scope).toEqual({ name: 'test-scope', version: '1.2.3' });
    const s = rs.scopeSpans[0].spans[0];
    expect(s).toMatchObject({
      traceId: span.spanContext().traceId,
      spanId: span.spanContext().spanId,
      parentSpanId: parent.spanContext().spanId,
      name: 'op',
      kind: 4,
      attributes: [{ key: 'a', value: { intValue: '1' } }],
      status: { code: 2, message: 'bad' },
      links: [
        {
          traceId: linked.traceId,
          spanId: linked.spanId,
          traceState: 'k=v',
          attributes: [{ key: 'why', value: { stringValue: 'retry' } }],
        },
      ],
    });
    expect(s.events[0]).toMatchObject({
      name: 'evt',
      attributes: [{ key: 'e', value: { stringValue: 'x' } }],
    });
    expect(BigInt(s.endTimeUnixNano)).toBeGreaterThanOrEqual(BigInt(s.startTimeUnixNano));
    expect(s).not.toHaveProperty('droppedAttributesCount');
  });

  it('reports dropped counts and omits empty optional fields', () => {
    const { tracer } = setupTracing({ exportAllSpans: true });
    const span = tracer.startSpan('root');
    span.end();
    const readable = span as unknown as Parameters<typeof spanToOtlp>[0];
    const fake = {
      ...readable,
      spanContext: () => readable.spanContext(),
      droppedAttributesCount: 2,
      droppedEventsCount: 1,
      droppedLinksCount: 3,
    };
    const s = spanToOtlp(fake, { attributes: {}, events: [] }).resourceSpans[0].scopeSpans[0]
      .spans[0];
    expect(s).not.toHaveProperty('parentSpanId');
    expect(s).not.toHaveProperty('traceState');
    expect(s.status).toEqual({ code: 0 });
    expect(s).toMatchObject({
      droppedAttributesCount: 2,
      droppedEventsCount: 1,
      droppedLinksCount: 3,
    });
  });
});

it('normalises cycles, Maps, Sets and bytes before OTLP encoding', () => {
  const value: Record<string, unknown> = {
    map: new Map([[1, 'keep']]),
    bytes: new Uint8Array([1]),
    set: new Set(['keep']),
  };
  value.self = value;
  const encoded = toKeyValues({ value });
  expect(encoded).toEqual([
    {
      key: 'value',
      value: {
        kvlistValue: {
          values: [
            {
              key: 'map',
              value: { kvlistValue: { values: [{ key: '1', value: { stringValue: 'keep' } }] } },
            },
            { key: 'set', value: { arrayValue: { values: [{ stringValue: 'keep' }] } } },
          ],
        },
      },
    },
  ]);
});
