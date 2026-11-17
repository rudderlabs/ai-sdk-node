import { context } from '@opentelemetry/api';
import { AsyncLocalStorageContextManager } from '@opentelemetry/context-async-hooks';
import { BasicTracerProvider } from '@opentelemetry/sdk-trace-base';
import { afterAll, expect, it } from 'vitest';
import { aiInteraction } from '../src/index.ts';
import { createSpanProcessor } from '../src/tracing/setup.ts';
import { RudderStackAgentsTraceProcessor } from '../src/openai-agents/index.ts';
import {
  setTraceProcessors,
  setTracingDisabled,
  withTrace,
  withGenerationSpan,
  withResponseSpan,
} from '@openai/agents';
import { setup } from './helpers.ts';

context.setGlobalContextManager(new AsyncLocalStorageContextManager().enable());
afterAll(() => context.disable());
const attrs = { 'gen_ai.operation.name': 'chat', 'gen_ai.provider.name': 'openai' };
const tick = () => new Promise<void>((resolve) => setImmediate(resolve));
it.each(
  ['generation', 'response'].flatMap((type) => ['simple', 'batch'].map((mode) => ({ type, mode }))),
)('real Agents admission $type $mode reentrant end', async ({ type, mode }) => {
  let endOuter: (() => void) | undefined;
  let hookEnds = 0;
  const analytics = setup({
    emitSpans: true,
    captureContent: { spans: true },
    redact: (text) => {
      if (endOuter) {
        const end = endOuter;
        endOuter = undefined;
        hookEnds++;
        end();
      }
      return text;
    },
  });
  const provider = new BasicTracerProvider({
    spanProcessors: [createSpanProcessor({ analytics, processor: mode as 'simple' | 'batch' })],
  });
  const processor = new RudderStackAgentsTraceProcessor();
  setTraceProcessors([processor]);
  setTracingDisabled(false);
  try {
    await aiInteraction({ userId: 'u' }, () =>
      provider
        .getTracer('deep-agents')
        .startActiveSpan('outer', { attributes: attrs }, async (outer) => {
          endOuter = () => outer.end();
          await withTrace('run', async () => {
            if (type === 'generation')
              await withGenerationSpan(
                async () => {
                  await tick();
                },
                { data: { model: 'm', input: [{ role: 'user', content: 'hello' }] } },
              );
            else
              await withResponseSpan(async () => {
                await tick();
              }, {});
          });
          await tick();
          if (endOuter) {
            endOuter();
            endOuter = undefined;
          }
        }),
    );
    await provider.forceFlush();
    const messages = analytics.named('ai_otel_span');

    // Upstream createResponseSpan resets options; only generation receives input at start.
    expect(hookEnds).toBe(type === 'generation' ? 1 : 0);
    expect(
      new Set(
        messages.map((m) => `${String(m.properties.trace_id)}:${String(m.properties.span_id)}`),
      ).size,
    ).toBe(messages.length);
  } finally {
    setTracingDisabled(true);
    await processor.shutdown();
    await provider.shutdown();
  }
});
