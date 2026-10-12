// Proves `properties.otlp` is forwardable verbatim: each payload is POSTed to a real OpenTelemetry
// Collector (testkit/otel-collector/start.sh) and read back from its file exporter.
import { SpanKind, SpanStatusCode, context, trace } from '@opentelemetry/api';
import { hasCollector, postToCollector, waitForCollectorSpan } from '@internal/testkit';
import { describe, expect, it } from 'vitest';
import { setupTracing } from './helpers.ts';

describe.skipIf(!hasCollector)('OTLP payload against a real OpenTelemetry Collector', () => {
  it('is accepted by /v1/traces and round-trips ids, names and typed attributes', async () => {
    const { tracer, messages } = setupTracing({ captureContent: true });
    const root = tracer.startSpan('invoke_agent gpt-5', {
      attributes: { 'gen_ai.operation.name': 'invoke_agent', 'session.id': 's-1' },
    });
    const child = tracer.startSpan(
      'chat gpt-5',
      {
        kind: SpanKind.CLIENT,
        attributes: {
          'gen_ai.operation.name': 'chat',
          'gen_ai.usage.input_tokens': 12,
          'gen_ai.request.temperature': 0.2,
          'gen_ai.request.stream': false,
          'gen_ai.response.finish_reasons': ['stop'],
        },
      },
      trace.setSpan(context.active(), root),
    );
    child.addEvent('gen_ai.user.message', { content: 'hi' });
    child.setStatus({ code: SpanStatusCode.ERROR, message: 'boom' });
    child.end();
    root.end();
    expect(messages).toHaveLength(2);

    for (const message of messages) {
      const response = await postToCollector(message.properties.otlp);
      expect(response.status, response.body).toBe(200);
    }
    const exported = await waitForCollectorSpan(child.spanContext().spanId);
    expect(exported).toMatchObject({ traceId: child.spanContext().traceId, name: 'chat gpt-5' });
    const attrs = Object.fromEntries((exported.attributes ?? []).map((a) => [a.key, a.value]));
    expect(attrs['gen_ai.usage.input_tokens']).toEqual({ intValue: '12' });
    expect(attrs['gen_ai.request.temperature']).toEqual({ doubleValue: 0.2 });
    expect(attrs['gen_ai.request.stream']).toEqual({ boolValue: false });
    expect(attrs['gen_ai.response.finish_reasons']).toEqual({
      arrayValue: { values: [{ stringValue: 'stop' }] },
    });
  });

  it('rejects a malformed payload (sanity check that the collector validates)', async () => {
    const response = await postToCollector({
      resourceSpans: [{ scopeSpans: [{ spans: [{ traceId: 'zz' }] }] }],
    });
    expect(response.status).toBe(400);
  });
});
