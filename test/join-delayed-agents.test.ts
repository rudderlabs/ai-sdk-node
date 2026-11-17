import { context } from '@opentelemetry/api';
import { AsyncLocalStorageContextManager } from '@opentelemetry/context-async-hooks';
import { BasicTracerProvider } from '@opentelemetry/sdk-trace-base';
import { afterAll, expect, it } from 'vitest';
import {
  setTraceProcessors,
  setTracingDisabled,
  withTrace,
  withFunctionSpan,
  withGenerationSpan,
  withResponseSpan,
} from '@openai/agents';
import * as sdk from '../src/index.ts';
import { integrationParent } from '../src/core/span.ts';
import { RudderStackAgentsTraceProcessor } from '../src/openai-agents/index.ts';
import { createSpanProcessor } from '../src/tracing/setup.ts';
import { setup } from './helpers.ts';
import type { GenAiSummary, SpanTrackMessage } from '../src/tracing/types.ts';
context.setGlobalContextManager(new AsyncLocalStorageContextManager().enable());
afterAll(() => context.disable());
const tick = () => new Promise<void>((r) => setImmediate(r));
const cases = (['generation', 'response'] as const).flatMap((type) =>
  [false, true].flatMap((fallback) =>
    (['simple', 'batch'] as const).flatMap((mode) =>
      [false, true].map((failed) => ({ type, fallback, mode, failed })),
    ),
  ),
);
it.each(cases)(
  'joined delayed Agents parent preserves adopted IDs type=$type fallback=$fallback mode=$mode failed=$failed',
  async ({ type, fallback, mode, failed }) => {
    const a = setup({ emitSpans: true });
    const target = sdk.startInteraction({ userId: 'target' });
    const processor = new RudderStackAgentsTraceProcessor();
    let release!: () => void;
    const held = new Promise<void>((r) => (release = r));
    setTracingDisabled(false);
    setTraceProcessors([
      {
        async onTraceStart() {},
        async onTraceEnd() {},
        async onSpanStart(s) {
          if (s.spanData.type === 'function') await held;
        },
        async onSpanEnd() {},
        async shutdown() {},
        async forceFlush() {},
      },
      processor,
    ]);
    const provider = new BasicTracerProvider({
      spanProcessors: [createSpanProcessor({ analytics: a, processor: mode })],
    });
    let expectedTrace = '';
    let expectedSpan = '';
    let childId = '';
    try {
      await sdk.aiInteraction({ userId: 'original' }, () => {
        return withTrace('delayed-join', () =>
          withFunctionSpan(
            async () => {
              const work = () =>
                provider.getTracer('joined-adoption').startActiveSpan(
                  'otel-model',
                  {
                    attributes: {
                      'gen_ai.operation.name': 'chat',
                      'gen_ai.provider.name': 'openai',
                    },
                  },
                  async (outer) => {
                    expectedTrace = outer.spanContext().traceId;
                    expectedSpan = outer.spanContext().spanId;
                    const body = async () => {
                      await tick();
                      const ctx = integrationParent(target);
                      expect(ctx?.otelReplaced).toBe(true);
                      const child = provider.getTracer('joined-adoption').startSpan('model tool', {
                        attributes: { 'gen_ai.operation.name': 'execute_tool' },
                      });
                      childId = child.spanContext().spanId;
                      child.end();
                      provider
                        .getTracer('joined-adoption')
                        .startSpan('otel-tool', {
                          attributes: {
                            'gen_ai.operation.name': 'execute_tool',
                            'gen_ai.tool.name': 'lookup',
                          },
                        })
                        .end();
                      if (fallback)
                        ctx!.integrationSpan!.setAttributes({
                          'gen_ai.provider.name': 'provider'.repeat(10_000),
                        });
                    };
                    if (type === 'generation')
                      await withGenerationSpan(
                        async (s) => {
                          await body();
                          if (failed) s.setError({ message: 'model failed' });
                        },
                        { data: { model: 'm' } },
                      );
                    else
                      await withResponseSpan(async (s) => {
                        await body();
                        if (failed) s.setError({ message: 'model failed' });
                      }, {});
                    await tick();
                    outer.end();
                  },
                );
              await sdk.joinInteraction({ interactionId: target.id }, work);
              release();
              await tick();
            },
            { data: { name: 'late-parent' } },
          ),
        );
      });
      await tick();
      target.end();
      await provider.forceFlush();
      const chat = a
        .named('ai_otel_span')
        .filter(
          (e) => (e.properties.gen_ai as GenAiSummary | undefined)?.operation_name === 'chat',
        );
      expect(chat).toHaveLength(1);
      const message = chat[0]! as unknown as SpanTrackMessage;
      const tool = a.named('ai_otel_span').find((e) => e.properties.span_name === 'otel-tool')!;
      expect(tool.properties.parent_span_id).toBe(message.properties.span_id);
      expect(tool.properties.trace_id).toBe(message.properties.trace_id);
      expect(message.properties.status_code).toBe(failed ? 'error' : 'ok');
      expect(message.properties.trace_id).toBe(expectedTrace);
      expect(message.properties.span_id).toBe(expectedSpan);
      expect(message.messageId).toBe(`${expectedTrace}-${expectedSpan}`);
      const child = a.named('ai_otel_span').find((event) => event.properties.span_id === childId)!;
      expect(child.properties).toMatchObject({
        trace_id: expectedTrace,
        parent_span_id: expectedSpan,
      });
    } finally {
      release();
      setTracingDisabled(true);
      setTraceProcessors([]);
      target.end();
      await processor.shutdown();
      await provider.shutdown();
    }
  },
);
