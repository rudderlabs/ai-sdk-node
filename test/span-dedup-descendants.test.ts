import { context, trace } from '@opentelemetry/api';
import { AsyncLocalStorageContextManager } from '@opentelemetry/context-async-hooks';
import {
  BasicTracerProvider,
  InMemorySpanExporter,
  SimpleSpanProcessor,
} from '@opentelemetry/sdk-trace-base';
import { afterAll, expect, it } from 'vitest';
import { aiInteraction } from '../src/index.ts';
import { wrapOpenAI } from '../src/openai/index.ts';
import { beginIntegrationSpan, withWrapperSpan } from '../src/core/span.ts';
import { createSpanProcessor } from '../src/tracing/setup.ts';
import { setup } from './helpers.ts';

context.setGlobalContextManager(new AsyncLocalStorageContextManager().enable());
afterAll(() => context.disable());

const cases = (['wrapper', 'integration'] as const).flatMap((kind) =>
  (['execute_tool', 'retrieval', 'invoke_agent'] as const).flatMap((operation) =>
    (['before-model-end', 'after-model-end', 'after-sdk-end'] as const).flatMap((order) =>
      (['simple', 'batch'] as const).map((processor) => ({ kind, operation, order, processor })),
    ),
  ),
);
it.each(cases)(
  '$kind $operation $order $processor keeps the covered subtree under the SDK call',
  async ({ kind, operation, order, processor }) => {
    const a = setup({ emitSpans: true });
    const apm = new InMemorySpanExporter();
    const callbacks: object[] = [];
    const provider = new BasicTracerProvider({
      spanProcessors: [
        createSpanProcessor({
          analytics: a,
          processor,
          filter: (s) => {
            callbacks.push(s);
            return true;
          },
          resolveIdentity: (s) => {
            callbacks.push(s);
            return { userId: 'u' };
          },
          extraProperties: (s) => {
            callbacks.push(s);
            return {};
          },
        }),
        new SimpleSpanProcessor(apm),
      ],
    });
    const tracer = provider.getTracer('app');
    try {
      await aiInteraction({ userId: 'u' }, async (i) => {
        const sdk =
          kind === 'integration' ? beginIntegrationSpan(i, 'SDK model', 'chat')! : undefined;
        let finishChildren: (() => void) | undefined;
        const work = () =>
          tracer.startActiveSpan(
            'OTel model',
            { attributes: { 'gen_ai.operation.name': 'chat' } },
            (parent) => {
              const child = tracer.startSpan('child', {
                attributes: { 'gen_ai.operation.name': operation },
              });
              const grandchild = context.with(trace.setSpan(context.active(), child), () =>
                tracer.startActiveSpan(
                  'grandchild',
                  { attributes: { 'gen_ai.operation.name': operation } },
                  (s) => s,
                ),
              );
              if (order !== 'before-model-end') parent.end();
              finishChildren = () => {
                grandchild.end();
                child.end();
              };
              if (order !== 'after-sdk-end') finishChildren();
              parent.end();
            },
          );
        if (sdk) {
          withWrapperSpan(sdk.ctx, work);
          sdk.end();
        } else {
          await wrapOpenAI({
            chat: {
              completions: {
                create: async (_request: unknown) => {
                  work();
                  return {
                    id: 'r',
                    model: 'm',
                    choices: [{ finish_reason: 'stop', message: { content: 'ok' } }],
                    usage: { prompt_tokens: 1, completion_tokens: 1 },
                  };
                },
              },
            },
          }).chat.completions.create({ model: 'm', messages: [] });
        }
        finishChildren?.();
      });
      await provider.forceFlush();
      const spans = a.named('ai_otel_span').map((e) => e.properties);
      const sdk = spans.find(
        (s) => s.span_name === (kind === 'integration' ? 'SDK model' : 'chat m'),
      )!;
      expect(spans).toHaveLength(3);
      expect(spans.some((s) => s.span_name === 'OTel model')).toBe(false);
      for (const child of spans.filter((s) => s !== sdk)) {
        const parentId =
          child.span_name === 'grandchild'
            ? spans.find((s) => s.span_name === 'child')!.span_id
            : sdk.span_id;
        expect(child.parent_span_id).toBe(parentId);
        expect(child.trace_id).toBe(sdk.trace_id);
        const otlp = child.otlp as {
          resourceSpans: { scopeSpans: { spans: { traceId: string; parentSpanId: string }[] }[] }[];
        };
        expect(otlp.resourceSpans[0]!.scopeSpans[0]!.spans[0]).toMatchObject({
          traceId: sdk.trace_id,
          parentSpanId: parentId,
        });
      }
      const app = apm.getFinishedSpans();
      const original = app.find((s) => s.name === 'OTel model')!;
      expect(app).toHaveLength(3);
      for (const child of app.filter((s) => s !== original)) {
        expect(child.parentSpanContext?.spanId).toBe(
          (child.name === 'grandchild'
            ? app.find((s) => s.name === 'child')!
            : original
          ).spanContext().spanId,
        );
        expect(child.spanContext().traceId).toBe(original.spanContext().traceId);
        expect(callbacks.filter((s) => s === child)).toHaveLength(3);
      }
    } finally {
      await provider.shutdown();
    }
  },
);
