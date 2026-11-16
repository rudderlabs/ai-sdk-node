import { context, trace, type Span } from '@opentelemetry/api';
import { AsyncLocalStorageContextManager } from '@opentelemetry/context-async-hooks';
import {
  BasicTracerProvider,
  InMemorySpanExporter,
  SimpleSpanProcessor,
} from '@opentelemetry/sdk-trace-base';
import { afterAll, describe, expect, it } from 'vitest';
import { aiInteraction, span } from '../src/index.ts';
import { wrapOpenAI } from '../src/openai/index.ts';
import { createSpanProcessor } from '../src/tracing/setup.ts';
import { setup, type FakeAnalytics } from './helpers.ts';

// Apps register a context manager (NodeTracerProvider.register(), NodeSDK); nesting needs one.
const manager = new AsyncLocalStorageContextManager().enable();
context.setGlobalContextManager(manager);
afterAll(() => {
  context.disable();
});

const response = {
  id: 'r1',
  model: 'gpt-4o-mini',
  choices: [{ finish_reason: 'stop', message: { content: 'hi' } }],
  usage: { prompt_tokens: 10, completion_tokens: 5 },
};
const request = { model: 'gpt-4o-mini', messages: [{ role: 'user', content: 'hello' }] };
const model = { 'gen_ai.operation.name': 'chat', 'gen_ai.provider.name': 'openai' };

/** A provider with RudderStack's processor and another vendor's (the APM) beside it. */
function tracing(analytics: FakeAnalytics) {
  const apm = new InMemorySpanExporter();
  const provider = new BasicTracerProvider({
    spanProcessors: [
      createSpanProcessor({ analytics, processor: 'simple' }),
      new SimpleSpanProcessor(apm),
    ],
  });
  const tracer = provider.getTracer('app');
  /** Runs `fn` inside an active span, ended after it settles. */
  const active = async <T>(
    name: string,
    attributes: Record<string, string>,
    fn: (span: Span) => Promise<T>,
  ): Promise<T> =>
    tracer.startActiveSpan(name, { attributes }, async (s) => {
      try {
        return await fn(s);
      } finally {
        s.end();
      }
    });
  return { apm, provider, active };
}

/** A wrapped client whose create() is instrumented like OpenLLMetry or OpenInference. */
function instrumented(active: ReturnType<typeof tracing>['active']) {
  return wrapOpenAI({
    chat: {
      completions: {
        create: async (_request: unknown) =>
          active('openai.chat', { ...model, 'gen_ai.request.model': 'gpt-4o-mini' }, async () => {
            await Promise.resolve();
            return response;
          }),
      },
    },
  });
}
const plain = () =>
  wrapOpenAI({ chat: { completions: { create: async (_request: unknown) => response } } });

const spans = (a: FakeAnalytics) => a.named('ai_otel_span').map((e) => e.properties);
const source = (p: Record<string, unknown>) =>
  (
    p.otlp as { resourceSpans: { scopeSpans: { spans: { attributes: { key: string }[] }[] }[] }[] }
  ).resourceSpans[0]!.scopeSpans[0]!.spans[0]!.attributes.find(
    (a) => a.key === 'rudderstack.span_source',
  );

describe('one span per call with emitSpans and the span processor', () => {
  it('drops an instrumentation span inside a wrapper call; other processors still get it', async () => {
    const a = setup({ emitSpans: true, emitLlmCalls: true });
    const { apm, provider, active } = tracing(a);
    await aiInteraction({ userId: 'u' }, () =>
      instrumented(active).chat.completions.create(request),
    );
    await provider.forceFlush();
    const [only, ...rest] = spans(a);
    expect(rest).toHaveLength(0);
    expect(source(only!)).toBeDefined();
    expect(only!.span_name).toBe('chat gpt-4o-mini');
    expect(a.one('ai_llm_response_received').properties.span_id).toBe(only!.span_id);
    expect(apm.getFinishedSpans().map((s) => s.name)).toEqual(['openai.chat']);
    // Span-built product events are unchanged: one call.
    expect(a.one('ai_response_received').properties.llm_call_count).toBe(1);
    await provider.shutdown();
  });

  it('joins an enclosing OTel model-call span: its ID, no SDK span, the app span untouched', async () => {
    const a = setup({ emitSpans: true, emitLlmCalls: true, captureContent: true });
    const { apm, provider, active } = tracing(a);
    await aiInteraction({ userId: 'u' }, () =>
      active('chat gpt-4o-mini', model, () => plain().chat.completions.create(request)),
    );
    await provider.forceFlush();
    const [only, ...rest] = spans(a);
    expect(rest).toHaveLength(0);
    expect(source(only!)).toBeUndefined();
    expect(only!.span_name).toBe('chat gpt-4o-mini');
    expect(a.one('ai_llm_response_received').properties.span_id).toBe(only!.span_id);
    const [app] = apm.getFinishedSpans();
    expect(Object.keys(app!.attributes).filter((k) => k.startsWith('gen_ai.input'))).toEqual([]);
    expect(app!.attributes).not.toHaveProperty('gen_ai.usage.input_tokens');
    await provider.shutdown();
  });

  it('keeps the outer OTel span when an instrumentation span is nested in the joined call', async () => {
    const a = setup({ emitSpans: true });
    const { provider, active } = tracing(a);
    await aiInteraction({ userId: 'u' }, () =>
      active('generate_content', model, () =>
        instrumented(active).chat.completions.create(request),
      ),
    );
    await provider.forceFlush();
    expect(spans(a).map((p) => p.span_name)).toEqual(['generate_content']);
    await provider.shutdown();
  });

  it('keeps the wrapper span under a manual span started inside the OTel span', async () => {
    const a = setup({ emitSpans: true });
    const { provider, active } = tracing(a);
    await aiInteraction({ userId: 'u' }, () =>
      active('chat outer', model, () =>
        span({ name: 'tool', operation: 'execute_tool' }, () =>
          plain().chat.completions.create(request),
        ),
      ),
    );
    await provider.forceFlush();
    const byName = Object.fromEntries(spans(a).map((p) => [p.span_name, p]));
    expect(Object.keys(byName).sort()).toEqual(['chat gpt-4o-mini', 'chat outer', 'tool']);
    expect(byName['chat gpt-4o-mini']!.parent_span_id).toBe(byName.tool!.span_id);
    await provider.shutdown();
  });

  it('never joins a non-model span, an ended span or another interaction', async () => {
    const a = setup({ emitSpans: true });
    const { provider, active } = tracing(a);
    await aiInteraction({ userId: 'u' }, async () => {
      await active('agent', { 'gen_ai.operation.name': 'invoke_agent' }, () =>
        plain().chat.completions.create(request),
      );
      await active('chat other', model, () =>
        aiInteraction({ userId: 'v' }, () => plain().chat.completions.create(request)),
      );
      let ended: Span | undefined;
      await active('chat ended', model, async (s) => {
        ended = s;
      });
      await context.with(trace.setSpan(context.active(), ended!), () =>
        plain().chat.completions.create(request),
      );
    });
    await provider.forceFlush();
    const names = spans(a).map((p) => p.span_name);
    expect(names.filter((n) => n === 'chat gpt-4o-mini')).toHaveLength(3);
    expect(names).toEqual(expect.arrayContaining(['agent', 'chat other', 'chat ended']));
    await provider.shutdown();
  });

  it('with emitSpans off, exports the instrumentation span as before', async () => {
    const a = setup({ emitLlmCalls: true });
    const { provider, active } = tracing(a);
    await aiInteraction({ userId: 'u' }, () =>
      instrumented(active).chat.completions.create(request),
    );
    await provider.forceFlush();
    expect(spans(a).map((p) => p.span_name)).toEqual(['openai.chat']);
    expect(a.one('ai_llm_response_received').properties).not.toHaveProperty('span_id');
    await provider.shutdown();
  });

  it('a Vercel model step inside the AI SDK telemetry span joins it', async () => {
    const { generateText, wrapLanguageModel } = await import('ai');
    const { MockLanguageModelV4 } = await import('ai/test');
    const { OpenTelemetry } = await import('@ai-sdk/otel');
    const { rudderstackMiddleware } = await import('../src/vercel-ai-sdk/index.ts');
    const { createVercelAISDKSpanProcessor } =
      await import('../src/tracing/vercel-ai-sdk/index.ts');
    const a = setup({ emitSpans: true, emitLlmCalls: true });
    const provider = new BasicTracerProvider({
      spanProcessors: [createVercelAISDKSpanProcessor({ analytics: a, processor: 'simple' })],
    });
    const mock = new MockLanguageModelV4({
      provider: 'openai',
      modelId: 'gpt-4o-mini',
      doGenerate: async () => ({
        content: [{ type: 'text', text: 'hi' }],
        usage: {
          inputTokens: { total: 2, noCache: 2, cacheRead: 0, cacheWrite: 0 },
          outputTokens: { total: 1, text: 1, reasoning: 0 },
        },
        finishReason: { unified: 'stop', raw: 'stop' },
        warnings: [],
      }),
    });
    await aiInteraction({ userId: 'u' }, () =>
      generateText({
        model: wrapLanguageModel({ model: mock, middleware: rudderstackMiddleware() }),
        prompt: 'hello',
        telemetry: { integrations: [new OpenTelemetry({ tracer: provider.getTracer('ai') })] },
      }),
    );
    await provider.forceFlush();
    const chat = spans(a).filter(
      (p) => (p.gen_ai as { operation_name?: string } | undefined)?.operation_name === 'chat',
    );
    // The AI SDK's own doGenerate span; the middleware's step span joined it.
    expect(chat).toHaveLength(1);
    expect(source(chat[0]!)).toBeUndefined();
    expect(a.named('ai_llm_response_received')).toHaveLength(1);
    await provider.shutdown();
  });
});
