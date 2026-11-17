import { context } from '@opentelemetry/api';
import { AsyncLocalStorageContextManager } from '@opentelemetry/context-async-hooks';
import { BasicTracerProvider } from '@opentelemetry/sdk-trace-base';
import { afterAll, expect, it } from 'vitest';
import { aiInteraction, currentInteraction } from '../src/index.ts';
import { wrapOpenAI } from '../src/openai/index.ts';
import { wrapAnthropic } from '../src/anthropic/index.ts';
import { wrapGoogleGenAI } from '../src/google-genai/index.ts';
import { wrapBedrock } from '../src/bedrock/index.ts';
import { ConverseCommand } from '@aws-sdk/client-bedrock-runtime';
import { ConverseStreamCommand } from '@aws-sdk/client-bedrock-runtime';
import { vi } from 'vitest';
import * as spanModule from '../src/core/span.ts';
import { ClaudeIntegrationSpans } from '../src/claude-agent-sdk/spans.ts';
import type { SDKMessage } from '@anthropic-ai/claude-agent-sdk';
import type { CallContent } from '../src/core/call-content.ts';
import {
  beginIntegrationSpan,
  beginWrapperSpan,
  integrationParent,
  type WrapperSpan,
  finishWrapperSpan,
  withWrapperSpan,
} from '../src/core/span.ts';
import { RudderStackCallbackHandler } from '../src/langchain/index.ts';
import { RudderStackAgentsTraceProcessor } from '../src/openai-agents/index.ts';
import { rudderstackMiddleware } from '../src/vercel-ai-sdk/index.ts';
import type { OtlpTraceRequest } from '../src/tracing/otlp.ts';
import { createSpanProcessor } from '../src/tracing/setup.ts';
import { setup } from './helpers.ts';
context.setGlobalContextManager(new AsyncLocalStorageContextManager().enable());
afterAll(() => context.disable());
const model = { 'gen_ai.operation.name': 'chat' };

function hostileError(field: string): Error {
  const error = new Error('original failure');
  if (field === 'proxy')
    return new Proxy(error, {
      get() {
        throw new Error('hostile error');
      },
    });
  if (field === 'constructor.name') {
    Object.defineProperty(error, 'constructor', {
      value: Object.defineProperty({}, 'name', {
        get() {
          throw new Error('constructor name failed');
        },
      }),
    });
    return error;
  }
  Object.defineProperty(error, field, {
    get() {
      throw new Error('getter failed');
    },
  });
  return error;
}

async function runDedup(inner: boolean, work: (cover: () => void) => Promise<void>) {
  const analytics = setup({ emitSpans: true });
  const provider = new BasicTracerProvider({
    spanProcessors: [createSpanProcessor({ analytics, processor: 'simple' })],
  });
  const tracer = provider.getTracer('completion-getters');
  try {
    await aiInteraction({ userId: 'u' }, async () => {
      const run = () =>
        work(() => {
          if (inner)
            withWrapperSpan(
              integrationParent(currentInteraction()!) as WrapperSpan | undefined,
              () => tracer.startSpan('inner', { attributes: model }).end(),
            );
        });
      if (inner) await run();
      else
        await tracer.startActiveSpan('outer', { attributes: model }, async (span) => {
          try {
            await run();
          } finally {
            span.end();
          }
        });
    });
    await provider.forceFlush();
    return analytics.one('ai_otel_span');
  } finally {
    await provider.shutdown();
  }
}

it.each(
  ['openai', 'anthropic', 'google-genai', 'bedrock'].flatMap((wrapper) =>
    [false, true].flatMap((inner) =>
      ['message', 'name', 'constructor', 'constructor.name', 'proxy'].flatMap((field) =>
        [false, true].map((sync) => ({ wrapper, inner, field, sync })),
      ),
    ),
  ),
)(
  '$wrapper preserves the original error with throwing $field, inner=$inner sync=$sync',
  async ({ wrapper, inner, field, sync }) => {
    const error = hostileError(field);
    const message = await runDedup(inner, async (cover) => {
      const fail = (_: unknown): Promise<never> => {
        cover();
        if (sync) throw error;
        return Promise.reject(error);
      };
      let caught: unknown;
      try {
        if (wrapper === 'openai')
          await wrapOpenAI({ chat: { completions: { create: fail } } }).chat.completions.create({
            model: 'm',
            messages: [],
          });
        else if (wrapper === 'anthropic')
          await wrapAnthropic({ messages: { create: fail } }).messages.create({
            model: 'm',
            messages: [],
          });
        else if (wrapper === 'google-genai')
          await wrapGoogleGenAI({ models: { generateContent: fail } }).models.generateContent({
            model: 'm',
            contents: [],
          });
        else
          await wrapBedrock({ send: fail }).send(
            new ConverseCommand({ modelId: 'm', messages: [] }),
          );
      } catch (value) {
        caught = value;
      }
      expect(caught).toBe(error);
    });
    expect(message.properties.status_code).toBe('error');
  },
);

it.each([false, true])(
  'does not retry a client failure after handing over the completion, inner=%s',
  async (inner) => {
    let attempts = 0;
    await runDedup(inner, async (cover) => {
      const span = beginIntegrationSpan(currentInteraction()!, 'SDK model', 'chat')!;
      withWrapperSpan(span.ctx, cover);
      const analytics = span.ctx.analytics!;
      const original = analytics.track.bind(analytics);
      analytics.track = (message) => {
        if (message.event !== 'ai_otel_span') return original(message);
        attempts++;
        original(message);
        throw new Error('client failed after enqueue');
      };
      span.end(new Error('application failure'));
    });
    expect(attempts).toBe(1);
  },
);

it.each(
  [false, true].flatMap((inner) =>
    ['string', 'number', 'boolean', 'array', 'object', 'bigint', 'bytes'].flatMap((type) =>
      [false, true].map((update) => ({ inner, type, update })),
    ),
  ),
)(
  'drops only the throwing $type attribute, inner=$inner update=$update',
  async ({ inner, type, update }) => {
    const values: Record<string, unknown> = {
      string: 'value',
      number: 1,
      boolean: true,
      array: [1],
      object: { value: 1 },
      bigint: 1n,
      bytes: new Uint8Array([1]),
    };
    const attributes = { 'gen_ai.request.model': 'm', retained: 'yes', bad: values[type] };
    const message = await runDedup(inner, async (cover) => {
      const span = beginIntegrationSpan(
        currentInteraction()!,
        'SDK model',
        'chat',
        undefined,
        update ? {} : attributes,
      )!;
      withWrapperSpan(span.ctx, cover);
      Object.defineProperty(attributes, 'bad', {
        get() {
          throw new Error('getter failed');
        },
      });
      if (update) span.setAttributes(attributes);
      span.end();
    });
    const span = (message.properties.otlp as OtlpTraceRequest).resourceSpans[0].scopeSpans[0]
      .spans[0];
    expect(span.attributes.find((a) => a.key === 'retained')?.value).toEqual({
      stringValue: 'yes',
    });
    expect(span.attributes.some((a) => a.key === 'bad')).toBe(false);
  },
);

it.each(
  [false, true].flatMap((inner) =>
    [
      'provider',
      'model',
      'requestedModel',
      'responseId',
      'inputTokens',
      'outputTokens',
      'finishReason',
      'usageKnown',
    ].map((field) => ({ inner, field })),
  ),
)('reads wrapper call $field separately, inner=$inner', async ({ inner, field }) => {
  const message = await runDedup(inner, async (cover) => {
    const interaction = currentInteraction()!;
    const span = beginWrapperSpan(interaction, 1000, { model: 'm' })!;
    withWrapperSpan(span, cover);
    const call = { model: 'm', responseId: 'response', inputTokens: 2, errorType: 'api_error' };
    Object.defineProperty(call, field, {
      get() {
        throw new Error('getter failed');
      },
    });
    finishWrapperSpan(span, interaction, call);
  });
  expect(message.properties.status_code).toBe('error');
  const attributes = (message.properties.otlp as OtlpTraceRequest).resourceSpans[0].scopeSpans[0]
    .spans[0].attributes;
  if (field !== 'responseId')
    expect(attributes.some((a) => a.key === 'gen_ai.response.id')).toBe(true);
});

it.each(
  ['openai', 'anthropic', 'google-genai', 'bedrock'].flatMap((wrapper) =>
    [false, true].flatMap((inner) =>
      ['message', 'name', 'constructor', 'constructor.name', 'proxy'].map((field) => ({
        wrapper,
        inner,
        field,
      })),
    ),
  ),
)(
  '$wrapper stream preserves the original error with throwing $field, inner=$inner',
  async ({ wrapper, inner, field }) => {
    const error = hostileError(field);
    const message = await runDedup(inner, async (cover) => {
      const stream = () => {
        cover();
        return (async function* () {
          yield* [];
          throw error;
        })();
      };
      let caught: unknown;
      try {
        if (wrapper === 'bedrock') {
          const response = await wrapBedrock({
            send: async (_: unknown) => ({ stream: stream() }),
          }).send(new ConverseStreamCommand({ modelId: 'm', messages: [] }));
          for await (const _ of response.stream) {
            // Consume until the provider's original error.
          }
        } else {
          const response =
            wrapper === 'openai'
              ? await wrapOpenAI({
                  chat: { completions: { create: async (_: unknown) => stream() } },
                }).chat.completions.create({ model: 'm', messages: [], stream: true })
              : wrapper === 'anthropic'
                ? await wrapAnthropic({
                    messages: { create: async (_: unknown) => stream() },
                  }).messages.create({ model: 'm', messages: [], stream: true })
                : await wrapGoogleGenAI({
                    models: { generateContentStream: async (_: unknown) => stream() },
                  }).models.generateContentStream({ model: 'm', contents: [] });
          for await (const _ of response) {
            // Consume until the provider's original error.
          }
        }
      } catch (value) {
        caught = value;
      }
      expect(caught).toBe(error);
    });
    expect(message.properties.status_code).toBe('error');
  },
);

it.each(
  [false, true].flatMap((inner) =>
    ['message', 'name', 'constructor'].map((field) => ({ inner, field })),
  ),
)('Claude completion survives throwing $field, inner=$inner', async ({ inner, field }) => {
  const spy = vi.spyOn(spanModule, 'beginIntegrationSpan');
  try {
    const observer = new ClaudeIntegrationSpans();
    const error = hostileError(field);
    // The CLI owns provider execution, so its observed model context is not ambient.
    // Capture the real span returned by the helper to exercise nested instrumentation.
    const analytics = setup({ emitSpans: true });
    const provider = new BasicTracerProvider({
      spanProcessors: [createSpanProcessor({ analytics, processor: 'simple' })],
    });
    const tracer = provider.getTracer('claude-getters');
    try {
      await aiInteraction({ userId: 'u' }, async (interaction) => {
        observer.start(interaction);
        const work = () => {
          observer.observe(interaction, {
            type: 'assistant',
            message: { id: 'model', model: 'm', content: [] },
          } as unknown as SDKMessage);
          const sdk = spy.mock.results
            .map((result) => result.value as ReturnType<typeof beginIntegrationSpan>)
            .find((span) => span?.ctx.spanName === 'chat m')!;
          if (inner)
            withWrapperSpan(sdk.ctx, () => tracer.startSpan('inner', { attributes: model }).end());
          observer.finish(interaction, error);
        };
        if (inner) work();
        else
          tracer.startActiveSpan('outer', { attributes: model }, (span) => {
            try {
              work();
            } finally {
              span.end();
            }
          });
      });
      await provider.forceFlush();
      const calls = analytics
        .named('ai_otel_span')
        .filter((message) => message.properties.span_name === 'chat m');
      expect(calls).toHaveLength(1);
      expect(calls[0]!.properties.status_code).toBe('error');
      // The query root did not suppress OTel; its existing completion behavior is preserved.
      expect(analytics.named('ai_otel_span')).toHaveLength(field === 'name' ? 2 : 1);
    } finally {
      await provider.shutdown();
    }
  } finally {
    spy.mockRestore();
  }
});

it.each([false, true])(
  'falls back when preparing wrapper content fails, inner=%s',
  async (inner) => {
    const message = await runDedup(inner, async (cover) => {
      const interaction = currentInteraction()!;
      const span = beginWrapperSpan(interaction, 1000, { model: 'm' })!;
      withWrapperSpan(span, cover);
      span.error = new Error('original');
      span.finishedAt = 2000;
      finishWrapperSpan(span, interaction, { model: 'm', errorType: 'api_error' }, {
        outputToolCalls: { bad: 'shape' },
      } as unknown as CallContent);
    });
    expect(message.properties).toMatchObject({
      truncated: true,
      status_code: 'error',
      duration_ms: 1000,
      gen_ai: { request_model: 'm' },
    });
  },
);

it.each(
  [false, true].flatMap((inner) =>
    [
      'provider',
      'model',
      'requestedModel',
      'responseId',
      'inputTokens',
      'outputTokens',
      'finishReason',
      'usageKnown',
    ].map((field) => ({ inner, field })),
  ),
)('integration-owned wrapper reads $field separately, inner=$inner', async ({ inner, field }) => {
  const message = await runDedup(inner, async (cover) => {
    const interaction = currentInteraction()!;
    const sdk = beginIntegrationSpan(interaction, 'SDK model', 'chat', undefined, {
      'gen_ai.request.model': 'm',
    })!;
    withWrapperSpan(sdk.ctx, () => {
      const wrapper = beginWrapperSpan(interaction, Date.now(), { model: 'm' })!;
      // Inner instrumentation commits suppression after the wrapper copied its owner context.
      cover();
      const call = { model: 'm', responseId: 'response', inputTokens: 2, errorType: 'api_error' };
      Object.defineProperty(call, field, {
        get() {
          throw new Error('getter failed');
        },
      });
      finishWrapperSpan(wrapper, interaction, call);
    });
    sdk.end(new Error('original'));
  });
  expect(message.properties.status_code).toBe('error');
  expect(message.properties.gen_ai).toMatchObject({ request_model: 'm' });
  const attributes = (message.properties.otlp as OtlpTraceRequest).resourceSpans[0].scopeSpans[0]
    .spans[0].attributes;
  if (field !== 'responseId')
    expect(attributes.some((a) => a.key === 'gen_ai.response.id')).toBe(true);
});

it.each([false, true])(
  'falls back to admitted core with final IDs, status and timing, inner=%s',
  async (inner) => {
    const message = await runDedup(inner, async (cover) => {
      const span = beginIntegrationSpan(
        currentInteraction()!,
        'SDK model',
        'chat',
        undefined,
        { 'gen_ai.request.model': 'm' },
        1000,
      )!;
      withWrapperSpan(span.ctx, cover);
      span.ctx.spanId = '1234567890abcdef';
      span.ctx.parentSpanId = 'abcdef1234567890';
      span.ctx.messageContext = {};
      Object.defineProperty(span.ctx.messageContext, 'wrapperLibrary', {
        get() {
          throw new Error('message construction failed');
        },
      });
      span.end(new Error('failure'), 2000);
    });
    expect(message.properties).toMatchObject({
      span_id: '1234567890abcdef',
      parent_span_id: 'abcdef1234567890',
      truncated: true,
      status_code: 'error',
      start_time: '1970-01-01T00:00:01.000Z',
      end_time: '1970-01-01T00:00:02.000Z',
      duration_ms: 1000,
    });
    expect((message as unknown as { messageId: string }).messageId).toBe(
      `${String(message.properties.trace_id)}-1234567890abcdef`,
    );
    expect(message.timestamp).toEqual(new Date(2000));
    const span = (message.properties.otlp as OtlpTraceRequest).resourceSpans[0].scopeSpans[0]
      .spans[0];
    expect(span).toMatchObject({
      spanId: '1234567890abcdef',
      parentSpanId: 'abcdef1234567890',
      startTimeUnixNano: '1000000000',
      endTimeUnixNano: '2000000000',
      status: { code: 2 },
    });
  },
);

it.each(
  ['langchain', 'openai-agents', 'vercel-ai-sdk'].flatMap((integration) =>
    [false, true].flatMap((inner) =>
      ['message', 'name', 'constructor'].map((field) => ({ integration, inner, field })),
    ),
  ),
)(
  '$integration completion survives throwing $field, inner=$inner',
  async ({ integration, inner, field }) => {
    const error = hostileError(field);
    const message = await runDedup(inner, async (cover) => {
      if (integration === 'langchain') {
        const handler = new RudderStackCallbackHandler();
        handler._createRunForLLMStart({ lc: 1, type: 'not_implemented', id: [] }, [], 'run');
        cover();
        handler.handleLLMError(error, 'run');
      } else if (integration === 'openai-agents') {
        const { withGenerationSpan, withTrace, setTracingDisabled } =
          await import('@openai/agents');
        setTracingDisabled(false);
        const processor = new RudderStackAgentsTraceProcessor();
        processor.enableSpanContext();
        await withTrace('getters', () =>
          withGenerationSpan(
            async (sdkSpan) => {
              await processor.onSpanStart(sdkSpan);
              cover();
              sdkSpan.setError(error);
              sdkSpan.end();
              await processor.onSpanEnd(sdkSpan);
            },
            { data: { model: 'm' } },
          ),
        );
        await processor.shutdown();
      } else {
        const middleware = rudderstackMiddleware();
        let caught: unknown;
        try {
          await middleware.wrapGenerate!({
            model: { modelId: 'm', provider: 'openai' },
            params: { prompt: [] },
            doGenerate: async () => {
              cover();
              throw error;
            },
          } as unknown as Parameters<NonNullable<typeof middleware.wrapGenerate>>[0]);
        } catch (value) {
          caught = value;
        }
        expect(caught).toBe(error);
      }
    });
    expect(message.properties.status_code).toBe('error');
  },
);
it.each([false, true])('throwing error message getter inner=%s', async (inner) => {
  const a = setup({ emitSpans: true });
  const p = new BasicTracerProvider({
    spanProcessors: [createSpanProcessor({ analytics: a, processor: 'simple' })],
  });
  const tracer = p.getTracer('review');
  const err = new Error('application failure');
  Object.defineProperty(err, 'message', {
    get() {
      throw new Error('message getter failed');
    },
  });
  const work = async () => {
    const s = beginIntegrationSpan(currentInteraction()!, 'SDK model', 'chat')!;
    withWrapperSpan(s.ctx, () => {
      if (inner) tracer.startSpan('inner', { attributes: model }).end();
    });
    s.end(err);
  };
  try {
    await aiInteraction({ userId: 'u' }, async () => {
      if (inner) await work();
      else
        await tracer.startActiveSpan('outer', { attributes: model }, async (span) => {
          await work();
          span.end();
        });
    });
    await p.forceFlush();
    expect(a.named('ai_otel_span')).toHaveLength(1);
  } finally {
    await p.shutdown();
  }
});
it.each([false, true])('metadata mutation after admission inner=%s', async (inner) => {
  const a = setup({ emitSpans: true });
  const p = new BasicTracerProvider({
    spanProcessors: [createSpanProcessor({ analytics: a, processor: 'simple' })],
  });
  const tracer = p.getTracer('review');
  const attrs: Record<string, unknown> = { 'gen_ai.request.model': 'm' };
  const work = async () => {
    const s = beginIntegrationSpan(currentInteraction()!, 'SDK model', 'chat', undefined, attrs)!;
    withWrapperSpan(s.ctx, () => {
      if (inner) tracer.startSpan('inner', { attributes: model }).end();
    });
    Object.defineProperty(attrs, 'gen_ai.request.model', {
      get() {
        throw new Error('getter failed');
      },
    });
    s.end();
  };
  try {
    await aiInteraction({ userId: 'u' }, async () => {
      if (inner) await work();
      else
        await tracer.startActiveSpan('outer', { attributes: model }, async (span) => {
          await work();
          span.end();
        });
    });
    await p.forceFlush();
    expect(a.named('ai_otel_span')).toHaveLength(1);
  } finally {
    await p.shutdown();
  }
});
it.each([false, true])(
  'wrapper throws original error with hostile getter inner=%s',
  async (inner) => {
    const a = setup({ emitSpans: true });
    const p = new BasicTracerProvider({
      spanProcessors: [createSpanProcessor({ analytics: a, processor: 'simple' })],
    });
    const tracer = p.getTracer('review');
    const err = new Error('application failure');
    Object.defineProperty(err, 'message', {
      get() {
        throw new Error('message getter failed');
      },
    });
    const client = wrapOpenAI({
      chat: {
        completions: {
          create: async (_: unknown) => {
            if (inner) tracer.startSpan('inner', { attributes: model }).end();
            throw err;
          },
        },
      },
    });
    let caught: unknown;
    const work = async () => {
      try {
        await client.chat.completions.create({ model: 'm', messages: [] });
      } catch (e) {
        caught = e;
      }
    };
    try {
      await aiInteraction({ userId: 'u' }, async () => {
        if (inner) await work();
        else
          await tracer.startActiveSpan('outer', { attributes: model }, async (s) => {
            await work();
            s.end();
          });
      });
      await p.forceFlush();
      expect(caught).toBe(err);
      console.log(
        'WRAPPER_HOSTILE_ERROR',
        inner,
        a.named('ai_otel_span').map((e) => e.properties.span_name),
      );
      expect(a.named('ai_otel_span')).toHaveLength(1);
    } finally {
      await p.shutdown();
    }
  },
);
