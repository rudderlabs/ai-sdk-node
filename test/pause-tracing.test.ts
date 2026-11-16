import { BasicTracerProvider } from '@opentelemetry/sdk-trace-base';
import { afterEach, expect, it, vi } from 'vitest';
import { startInteraction } from '../src/index.ts';
import { createSpanProcessor } from '../src/tracing/setup.ts';
import { setup } from './helpers.ts';

const attributes = { 'gen_ai.request.model': 'm', 'gen_ai.provider.name': 'openai' };
afterEach(() => vi.useRealTimers());

it('retains a role-set span owner after pause and excludes paused time from segment latency', async () => {
  const a = setup();
  const provider = new BasicTracerProvider({
    spanProcessors: [createSpanProcessor({ processor: 'simple', productEvents: true })],
  });
  const i = startInteraction({ userId: 'u' });
  const span = i.run(() => provider.getTracer('app').startSpan('llm', { attributes }));
  span.setAttribute('gen_ai.operation.name', 'chat');
  i.pause();
  const now = Date.now();
  vi.useFakeTimers();
  vi.setSystemTime(now + 5000);
  span.end();
  i.end();
  const p = a.named('ai_response_received').at(-1)!.properties;
  expect(p.llm_call_count).toBe(1);
  expect(p.latency_ms).toBeLessThan(100);
  expect(p.total_paused_ms).toBeGreaterThanOrEqual(5000);
  await provider.shutdown();
});

it('does not set a product-span first-token marker after pause cleared it', async () => {
  const a = setup();
  const provider = new BasicTracerProvider({
    spanProcessors: [createSpanProcessor({ processor: 'simple', productEvents: true })],
  });
  const i = startInteraction({ userId: 'u' });
  const track = a.track.bind(a);
  a.track = (message) => {
    track(message);
    if (message.properties?.response_status !== 'paused') return;
    i.run(() => {
      const startedAt = Date.now() + 50;
      const span = provider.getTracer('app').startSpan('llm', {
        startTime: startedAt,
        attributes: {
          ...attributes,
          'gen_ai.operation.name': 'chat',
          'gen_ai.response.time_to_first_chunk': 0.005,
        },
      });
      span.end(startedAt + 10);
    });
  };
  i.pause();
  i.resume();
  i.end();
  const p = a.named('ai_response_received').at(-1)!.properties;
  expect(p.llm_call_count).toBe(1);
  expect(p).not.toHaveProperty('time_to_first_token_ms');
  await provider.shutdown();
});

it('clears a span first-token mark when its delayed per-call event is delivered at pause', async () => {
  const a = setup({ emitLlmCalls: true });
  const provider = new BasicTracerProvider({
    spanProcessors: [createSpanProcessor({ processor: 'simple', productEvents: true })],
  });
  const i = startInteraction({ userId: 'u' });
  const track = a.track.bind(a);
  a.track = (message) => {
    track(message);
    if (message.event === 'ai_llm_response_received') i.pause();
  };
  i.run(() => {
    const startedAt = Date.now() + 50;
    const span = provider.getTracer('app').startSpan('llm', {
      startTime: startedAt,
      attributes: {
        ...attributes,
        'gen_ai.operation.name': 'chat',
        'gen_ai.response.time_to_first_chunk': 0.005,
      },
    });
    span.end(startedAt + 10);
  });
  expect(a.named('ai_llm_response_received')).toHaveLength(0);
  i.pause();
  expect(a.named('ai_llm_response_received')).toHaveLength(1);
  expect(i.paused).toBe(true);
  i.resume();
  i.end();
  expect(a.named('ai_response_received').at(-1)!.properties).not.toHaveProperty(
    'time_to_first_token_ms',
  );
  await provider.shutdown();
});

it.each([false, true])('filters pending calls across resume (JSON restore=%s)', async (restore) => {
  const a = setup({ emitLlmCalls: true });
  const provider = new BasicTracerProvider({
    spanProcessors: [createSpanProcessor({ processor: 'simple', productEvents: true })],
  });
  const i = startInteraction({ userId: 'u', emitPrompt: false });
  const track = a.track.bind(a);
  let parentId = '';
  a.track = (message) => {
    track(message);
    if (message.properties?.response_status !== 'paused') return;
    i.run(() => {
      const tracer = provider.getTracer('app');
      const parent = tracer.startSpan('parent', {
        attributes: { ...attributes, 'gen_ai.operation.name': 'chat' },
      });
      parentId = parent.spanContext().spanId;
      const bridgeId = '000000000000abcd';
      i.recordSpanAncestry(parent.spanContext().traceId, bridgeId, parentId);
      // The bridge is not a model call, and must survive only as an ancestor in the snapshot.
      parent.end();
      i.recordCall({
        integration: 'tracing',
        model: 'm',
        provider: 'openai',
        responseId: 'child-response',
        inputTokens: 7,
        startedAt: Date.now(),
        endedAt: Date.now(),
        spanSource: {
          traceId: parent.spanContext().traceId,
          spanId: '000000000000dcba',
          parentSpanId: bridgeId,
          responseId: 'child-response',
          responseModel: 'm',
          start: Date.now(),
          end: Date.now(),
          usage: true,
          output: false,
          error: false,
          llm: false,
          ancestors: [],
        },
      });
    });
  };
  const snapshot = JSON.parse(JSON.stringify(i.pause()));
  expect(snapshot.pending_calls).toHaveLength(2);
  expect(snapshot.pending_calls[1].span_source.ancestors).toContain(parentId);
  const resumed = restore ? startInteraction({ resume: snapshot }) : i;
  resumed.resume();
  resumed.end();
  expect(a.named('ai_response_received').map((e) => e.properties.llm_call_count)).toEqual([0, 1]);
  expect(a.one('ai_llm_response_received').properties).toMatchObject({
    input_tokens: 7,
    call_index: 1,
  });
  expect(a.events.every((e) => !('span_source' in e.properties))).toBe(true);
  await provider.shutdown();
});

it('filters a pause segment before emitting its call events and clears its evidence', async () => {
  const a = setup({ emitLlmCalls: true });
  const provider = new BasicTracerProvider({
    spanProcessors: [createSpanProcessor({ processor: 'simple', productEvents: true })],
  });
  const i = startInteraction({ userId: 'u' });
  i.run(() => {
    const tracer = provider.getTracer('app');
    const prep = tracer.startSpan('prep', {
      attributes: { ...attributes, 'openinference.span.kind': 'LLM' },
    });
    prep.end();
    // An independent root in the same trace provides prep evidence.
    i.recordCall({
      integration: 'tracing',
      model: 'm',
      inputTokens: 7,
      startedAt: Date.now(),
      endedAt: Date.now(),
      spanSource: {
        traceId: prep.spanContext().traceId,
        spanId: '000000000000cdef',
        responseModel: 'm',
        start: Date.now(),
        end: Date.now(),
        usage: true,
        output: false,
        error: false,
        llm: false,
        ancestors: [],
      },
    });
  });
  const snapshot = i.pause();
  expect(a.one('ai_response_received').properties.llm_call_count).toBe(1);
  expect(a.one('ai_llm_response_received').properties.call_index).toBe(1);
  expect(snapshot?.pending_calls).toBeUndefined();
  i.resume();
  i.end();
  expect(a.named('ai_response_received').at(-1)!.properties.llm_call_count).toBe(0);
  await provider.shutdown();
});
