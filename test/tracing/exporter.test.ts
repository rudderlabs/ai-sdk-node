import { describe, expect, it, vi } from 'vitest';
import { RudderStackSpanExporter } from '../../src/tracing/exporter.ts';
import { createCapture, fixtureToSpan, setupTracing, type FixtureSpan } from './helpers.ts';

const span = (attributes: NonNullable<FixtureSpan['attributes']>, name = 'op') =>
  fixtureToSpan({
    traceId: '1'.repeat(32),
    spanId: '2'.repeat(16),
    name,
    kind: 'internal',
    startTimeUnixNano: '1000000000',
    endTimeUnixNano: '2000000000',
    attributes,
  });

function exportSpans(exporter: RudderStackSpanExporter, spans: ReturnType<typeof span>[]) {
  return new Promise<{ code: number; error?: Error }>((resolve) => exporter.export(spans, resolve));
}

describe('RudderStackSpanExporter', () => {
  it('requires a RudderStack client', () => {
    expect(() => new RudderStackSpanExporter({})).toThrow(/analytics/);
  });

  it('rejects a client without a callable track()', () => {
    for (const analytics of [{}, { track: 'nope' }]) {
      expect(() => new RudderStackSpanExporter({ analytics: analytics as never })).toThrow(
        TypeError,
      );
    }
  });

  it('keeps exporting the rest of a batch when track() throws for one span', async () => {
    const sent: string[] = [];
    const exporter = new RudderStackSpanExporter({
      analytics: {
        track: (m: { properties: { span_name: string } }) => {
          if (m.properties.span_name === 'bad') throw new Error('invalid message');
          sent.push(m.properties.span_name);
        },
      },
      exportAllSpans: true,
    });
    const result = await exportSpans(exporter, [span({}, 'bad'), span({}, 'good')]);
    expect(sent).toEqual(['good']);
    expect(result.code).toBe(1);
    expect(result.error?.message).toBe('RudderStack track call failed (Error)');
  });

  it('reports FAILED after async track rejection settles without exposing the rejection', async () => {
    const diag = await import('@opentelemetry/api');
    const diagnostic = vi.spyOn(diag.diag, 'error').mockImplementation(() => undefined);
    const secret = 'WRITE_KEY_SENTINEL';
    const exporter = new RudderStackSpanExporter({
      analytics: {
        track: () =>
          Promise.reject(
            Object.assign(new Error(`Basic ${secret}`), {
              config: { headers: { Authorization: `Basic ${secret}` } },
            }),
          ),
      },
      exportAllSpans: true,
    });

    try {
      const result = await exportSpans(exporter, [span({})]);
      expect(result.code).toBe(1);
      expect(result.error?.message).toBe('RudderStack track call failed (Error)');
      const output = diagnostic.mock.calls.flat().map(String).join(' ');
      expect(output).toContain('RudderStack track call failed (Error)');
      expect(output).not.toContain(secret);
      expect(output).not.toContain('Authorization');
      expect(output).not.toContain('Basic');
    } finally {
      diagnostic.mockRestore();
    }
  });

  it('exports only AI spans by default', async () => {
    const { client, messages } = createCapture();
    const exporter = new RudderStackSpanExporter({ analytics: client });
    const result = await exportSpans(exporter, [
      span({ 'gen_ai.operation.name': 'chat' }, 'genai'),
      span({ 'openinference.span.kind': 'LLM' }, 'openinference'),
      span({ 'ai.operationId': 'ai.generateText' }, 'vercel-legacy'),
      span({ 'http.method': 'GET' }, 'http'),
    ]);
    expect(result.code).toBe(0);
    expect(messages.map((m) => m.properties.span_name)).toEqual([
      'genai',
      'openinference',
      'vercel-legacy',
    ]);
  });

  it('exports every span with exportAllSpans and lets a custom filter win', async () => {
    const all = createCapture();
    await exportSpans(
      new RudderStackSpanExporter({ analytics: all.client, exportAllSpans: true }),
      [span({ 'http.method': 'GET' })],
    );
    expect(all.messages).toHaveLength(1);

    const custom = createCapture();
    await exportSpans(
      new RudderStackSpanExporter({
        analytics: custom.client,
        exportAllSpans: true,
        filter: (s) => s.name === 'keep',
      }),
      [span({}, 'keep'), span({ 'gen_ai.operation.name': 'chat' }, 'drop')],
    );
    expect(custom.messages.map((m) => m.properties.span_name)).toEqual(['keep']);
  });

  it('skips spans whose filter or mapping throws and still succeeds', async () => {
    const { client, messages } = createCapture();
    const exporter = new RudderStackSpanExporter({
      analytics: client,
      filter: (s) => {
        if (s.name === 'bad') throw new Error('filter bug');
        return true;
      },
    });
    const result = await exportSpans(exporter, [span({}, 'bad'), span({}, 'good')]);
    expect(result.code).toBe(0);
    expect(messages).toHaveLength(1);
  });

  it('reports FAILED when the RudderStack client throws', async () => {
    const exporter = new RudderStackSpanExporter({
      analytics: {
        track: () => {
          throw new Error('queue full');
        },
        flush: (cb) => cb?.(),
      },
      exportAllSpans: true,
    });
    const result = await exportSpans(exporter, [span({})]);
    expect(result.code).toBe(1);
    expect(result.error?.message).toBe('RudderStack track call failed (Error)');
  });

  it('flushes the client on forceFlush and shutdown, then rejects exports', async () => {
    const capture = createCapture();
    const exporter = new RudderStackSpanExporter({
      analytics: capture.client,
      exportAllSpans: true,
    });
    await exporter.forceFlush();
    await exporter.shutdown();
    await exporter.shutdown();
    expect(capture.flushes()).toBe(2);
    const result = await exportSpans(exporter, [span({})]);
    expect(result.code).toBe(1);
    expect(capture.messages).toHaveLength(0);
  });

  it('settles flush when the client calls back with an error, throws, or only resolves', async () => {
    const diag = await import('@opentelemetry/api');
    const diagnostic = vi.spyOn(diag.diag, 'error').mockImplementation(() => undefined);
    const secret = 'WRITE_KEY_SENTINEL';
    const errorClient = {
      track: vi.fn(),
      flush: (cb?: (e?: unknown) => void) => cb?.(new Error(`Basic ${secret}`)),
    };
    await expect(
      new RudderStackSpanExporter({ analytics: errorClient }).forceFlush(),
    ).resolves.toBeUndefined();
    const throwing = {
      track: vi.fn(),
      flush: () => {
        throw new Error('y');
      },
    };
    await expect(
      new RudderStackSpanExporter({ analytics: throwing }).forceFlush(),
    ).resolves.toBeUndefined();
    const promiseOnly = { track: vi.fn(), flush: () => Promise.resolve() };
    await expect(
      new RudderStackSpanExporter({ analytics: promiseOnly }).forceFlush(),
    ).resolves.toBeUndefined();
    const synchronous = { track: vi.fn(), flush: () => undefined };
    await expect(
      new RudderStackSpanExporter({ analytics: synchronous }).forceFlush(),
    ).resolves.toBeUndefined();
    const output = diagnostic.mock.calls.flat().map(String).join(' ');
    expect(output).toContain('RudderStack flush failed (Error)');
    expect(output).not.toContain(secret);
    expect(output).not.toContain('Basic');
    diagnostic.mockRestore();
  });

  it('works inside a real tracer provider', () => {
    const { tracer, messages } = setupTracing();
    tracer.startSpan('plain').end();
    tracer.startSpan('llm', { attributes: { 'gen_ai.operation.name': 'chat' } }).end();
    expect(messages.map((m) => m.properties.span_name)).toEqual(['llm']);
  });
});
