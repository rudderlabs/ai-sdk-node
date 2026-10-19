// Real AI SDK v7 + @ai-sdk/openai + @ai-sdk/otel against the local mock LLM server.
import { createAnthropic } from '@ai-sdk/anthropic';
import { createOpenAI } from '@ai-sdk/openai';
import { LegacyOpenTelemetry, OpenTelemetry } from '@ai-sdk/otel';
import { trace } from '@opentelemetry/api';
import { BasicTracerProvider, type ReadableSpan } from '@opentelemetry/sdk-trace-base';
import { assertSpanEventsConform, startMockLlmServer, type MockLlmServer } from '@internal/testkit';
import { embed, generateText, registerTelemetry, stepCountIs, streamText, tool } from 'ai';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { z } from 'zod';
import { aiInteraction } from '../../src/index.ts';
import type { SpanTrackMessage, TracingHandle } from '../../src/tracing/index.ts';
import {
  createVercelAISDKSpanProcessor,
  registerVercelAISDKTracing,
  RudderStackVercelAISDKExporter,
} from '../../src/tracing/vercel-ai-sdk/index.ts';
import { VERSION } from '../../src/version.ts';
import { setup } from '../helpers.ts';
import { genAi, otlpSpan } from './helpers.ts';

(globalThis as { AI_SDK_LOG_WARNINGS?: boolean }).AI_SDK_LOG_WARNINGS = false;

let llm: MockLlmServer;
let handle: TracingHandle | undefined;

beforeAll(async () => {
  llm = await startMockLlmServer();
});
afterAll(async () => {
  await llm.close();
});
afterEach(async () => {
  await handle?.shutdown();
  handle = undefined;
  trace.disable();
  (globalThis as { AI_SDK_TELEMETRY_INTEGRATIONS?: unknown[] }).AI_SDK_TELEMETRY_INTEGRATIONS = [];
});

function capture() {
  const messages: SpanTrackMessage[] = [];
  return {
    messages,
    client: {
      track: (m: SpanTrackMessage) => void messages.push(m),
      flush: (cb?: () => void) => cb?.(),
    },
  };
}

const lookupOrder = tool({
  description: 'Look up an order by id',
  inputSchema: z.object({ orderId: z.string() }),
  execute: async ({ orderId }) => ({ orderId, status: 'shipped' }),
});

const byName = (messages: SpanTrackMessage[]) =>
  Object.fromEntries(messages.map((m) => [m.properties.span_name as string, m]));
const otlpAttrKeys = (m: SpanTrackMessage) => otlpSpan(m).attributes.map((a) => a.key);

describe('registerVercelAISDKTracing (GenAI semconv spans from @ai-sdk/otel)', () => {
  it('traces a tool-calling generateText run with identity from runtimeContext', async () => {
    const { client, messages } = capture();
    handle = registerVercelAISDKTracing({ analytics: client, processor: 'simple' });
    const openai = createOpenAI({ baseURL: llm.openaiBaseUrl, apiKey: 'test-key' });

    const result = await generateText({
      model: openai('gpt-mock'),
      prompt: 'Where is order 12345?',
      tools: { lookup_order: lookupOrder },
      stopWhen: stepCountIs(3),
      runtimeContext: { userId: 'user_123', sessionId: 'chat_9', secret: 'nope' },
      telemetry: {
        functionId: 'support-chat',
        includeRuntimeContext: { userId: true, sessionId: true },
      },
    });
    await handle.forceFlush();
    expect(result.text).toContain('shipped');

    const spans = byName(messages);
    expect(Object.keys(spans)).toEqual(
      expect.arrayContaining([
        'invoke_agent gpt-mock',
        'chat gpt-mock',
        'execute_tool lookup_order',
        'step 1',
        'step 2',
      ]),
    );
    const root = spans['invoke_agent gpt-mock']!;
    expect(root).toMatchObject({
      userId: 'user_123',
      anonymousId: 'chat_9',
      context: {
        wrapperLibrary: {
          name: '@rudderstack/ai',
          version: VERSION,
          integration: 'tracing/vercel-ai-sdk',
        },
      },
      properties: {
        parent_span_id: null,
        session_id: 'chat_9',
        gen_ai: {
          provider_name: 'openai',
          operation_name: 'invoke_agent',
          request_model: 'gpt-mock',
        },
      },
    });
    expect(genAi(root).input_tokens).toBeGreaterThan(0);
    const chat = messages.find((m) => m.properties.span_name === 'chat gpt-mock')!;
    expect(chat.properties).toMatchObject({
      span_kind: 'client',
      // Early @ai-sdk/otel 1.0 releases omit response_model on chat spans (lowest-peer CI job).
      gen_ai: { operation_name: 'chat' },
    });
    // Identity propagates from the operation span to chat and tool spans, so the whole run lands
    // on one user and one session.
    expect(new Set(messages.map((m) => m.properties.trace_id)).size).toBe(1);
    expect(new Set(messages.map((m) => `${m.userId}/${m.anonymousId}`))).toEqual(
      new Set(['user_123/chat_9']),
    );
    // Content stays out by default; runtime context not listed in includeRuntimeContext never appears.
    for (const m of messages) {
      expect(otlpAttrKeys(m)).not.toContain('gen_ai.input.messages');
      expect(otlpAttrKeys(m)).not.toContain('gen_ai.tool.call.arguments');
      expect(otlpAttrKeys(m)).not.toContain('ai.settings.context.secret');
    }
    assertSpanEventsConform(messages);
  });

  it('keeps prompts and completions with captureContent, for streamText with Anthropic', async () => {
    const { client, messages } = capture();
    handle = registerVercelAISDKTracing({
      analytics: client,
      processor: 'simple',
      captureContent: true,
    });
    const anthropic = createAnthropic({
      baseURL: `${llm.anthropicBaseUrl}/v1`,
      apiKey: 'test-key',
    });

    const result = streamText({ model: anthropic('claude-mock'), prompt: 'Say hello' });
    await result.consumeStream();
    await handle.forceFlush();

    const root = messages.find((m) => m.properties.span_name === 'invoke_agent claude-mock')!;
    expect(root.properties.gen_ai).toMatchObject({
      provider_name: 'anthropic',
      finish_reasons: ['stop'],
    });
    expect(otlpAttrKeys(root)).toEqual(
      expect.arrayContaining(['gen_ai.input.messages', 'gen_ai.output.messages']),
    );
    assertSpanEventsConform(messages);
  });

  it('does not register the AI SDK integration when asked not to', async () => {
    const { client, messages } = capture();
    handle = registerVercelAISDKTracing({
      analytics: client,
      processor: 'simple',
      registerAISDKTelemetry: false,
    });
    const openai = createOpenAI({ baseURL: llm.openaiBaseUrl, apiKey: 'test-key' });
    await generateText({ model: openai('gpt-mock'), prompt: 'hi' });
    await handle.forceFlush();
    expect(messages).toHaveLength(0);
  });
});

describe('LegacyOpenTelemetry (ai.* spans)', () => {
  it('maps ai.* usage, model and runtime context into the summary and identity', async () => {
    const { client, messages } = capture();
    const provider = new BasicTracerProvider({
      spanProcessors: [createVercelAISDKSpanProcessor({ analytics: client, processor: 'simple' })],
    });
    const legacy = new LegacyOpenTelemetry({ tracer: provider.getTracer('ai') });
    const openai = createOpenAI({ baseURL: llm.openaiBaseUrl, apiKey: 'test-key' });

    await generateText({
      model: openai.chat('gpt-mock'),
      prompt: 'hi',
      runtimeContext: { userId: 'legacy-user', sessionId: 'legacy-session' },
      telemetry: {
        integrations: [legacy],
        includeRuntimeContext: { userId: true, sessionId: true },
      },
    });
    await embed({
      model: openai.embedding('text-embedding-mock'),
      value: 'sunny day',
      telemetry: { integrations: [legacy] },
    });
    await provider.forceFlush();

    const spans = byName(messages);
    expect(spans['ai.generateText']).toMatchObject({
      userId: 'legacy-user',
      anonymousId: 'legacy-session',
      properties: {
        session_id: 'legacy-session',
        gen_ai: {
          operation_name: 'ai.generateText',
          request_model: 'gpt-mock',
          finish_reasons: ['stop'],
        },
      },
    });
    expect(genAi(spans['ai.generateText']!).provider_name).toMatch(/^openai/);
    expect(genAi(spans['ai.generateText']!).input_tokens).toBeGreaterThan(0);
    expect(spans['ai.generateText.doGenerate']!.properties.gen_ai).toMatchObject({
      response_model: 'gpt-mock-2026-01-01',
    });
    expect(genAi(spans['ai.embed.doEmbed']!).input_tokens).toBeGreaterThan(0);
    for (const m of messages) {
      expect(otlpAttrKeys(m).some((k) => k.startsWith('ai.prompt') || k === 'ai.values')).toBe(
        false,
      );
    }
    assertSpanEventsConform(messages);
    await provider.shutdown();
  });
});

const roots = (messages: SpanTrackMessage[]) =>
  messages.filter((m) => m.properties.parent_span_id === null);

// The global proxy tracer, as `new LegacyOpenTelemetry()` takes it; passed explicitly because the
// lowest-peer job nests a second @opentelemetry/api under @ai-sdk/otel whose proxy never delegates.
const globalTracer = () => trace.getTracer('ai');

describe('an AI SDK integration the app already registered', () => {
  it.each([
    ['LegacyOpenTelemetry', () => new LegacyOpenTelemetry({ tracer: globalTracer() })],
    ['OpenTelemetry', () => new OpenTelemetry({ tracer: globalTracer() })],
  ])('is reused instead of duplicated after registerTelemetry(new %s())', async (_, create) => {
    registerTelemetry(create());
    const { client, messages } = capture();
    handle = registerVercelAISDKTracing({ analytics: client, processor: 'simple' });
    const openai = createOpenAI({ baseURL: llm.openaiBaseUrl, apiKey: 'test-key' });
    await generateText({ model: openai('gpt-mock'), prompt: 'hi' });
    await handle.forceFlush();
    expect(globalThis.AI_SDK_TELEMETRY_INTEGRATIONS).toHaveLength(1);
    expect(roots(messages)).toHaveLength(1);
    assertSpanEventsConform(messages);
  });

  it('registers no integration when another global tracer provider makes setup throw', async () => {
    const other = new BasicTracerProvider();
    trace.setGlobalTracerProvider(other);
    const { client } = capture();
    expect(() =>
      registerVercelAISDKTracing({ analytics: client, registerAISDKTelemetry: true }),
    ).toThrow(/createSpanProcessor/);
    expect(globalThis.AI_SDK_TELEMETRY_INTEGRATIONS ?? []).toHaveLength(0);
    await other.shutdown();
  });

  it('is duplicated when registerAISDKTelemetry: true forces a second one', async () => {
    registerTelemetry(new LegacyOpenTelemetry({ tracer: globalTracer() }));
    const { client, messages } = capture();
    handle = registerVercelAISDKTracing({
      analytics: client,
      processor: 'simple',
      registerAISDKTelemetry: true,
    });
    const openai = createOpenAI({ baseURL: llm.openaiBaseUrl, apiKey: 'test-key' });
    await generateText({ model: openai('gpt-mock'), prompt: 'hi' });
    await handle.forceFlush();
    expect(roots(messages).map((m) => m.properties.span_name)).toEqual(
      expect.arrayContaining(['ai.generateText', 'invoke_agent gpt-mock']),
    );
  });
});

describe.each([
  [
    'OpenTelemetry',
    (provider: BasicTracerProvider) =>
      new OpenTelemetry({ tracer: provider.getTracer('ai'), runtimeContext: true }),
  ],
  [
    'LegacyOpenTelemetry',
    (provider: BasicTracerProvider) =>
      new LegacyOpenTelemetry({ tracer: provider.getTracer('ai') }),
  ],
])('identity from runtime context (%s)', (_, create) => {
  const run = async (client?: ReturnType<typeof capture>['client'], inInteraction = false) => {
    const provider = new BasicTracerProvider({
      spanProcessors: [
        createVercelAISDKSpanProcessor({
          ...(client ? { analytics: client } : {}),
          processor: 'simple',
          linkTraceId: true,
        }),
      ],
    });
    const openai = createOpenAI({ baseURL: llm.openaiBaseUrl, apiKey: 'test-key' });
    const call = () =>
      generateText({
        model: openai.chat('gpt-mock'),
        prompt: 'Where is order 12345?',
        tools: { lookup_order: lookupOrder },
        stopWhen: stepCountIs(3),
        runtimeContext: {
          userId: 'rc-user',
          anonymousId: 'rc-anon',
          sessionId: 'rc-session',
          conversationId: 'rc-conversation',
        },
        telemetry: {
          integrations: [create(provider)],
          includeRuntimeContext: {
            userId: true,
            anonymousId: true,
            sessionId: true,
            conversationId: true,
          },
        },
      });
    await (inInteraction
      ? aiInteraction({ userId: 'int-user', conversationId: 'int-conversation' }, call)
      : call());
    await provider.forceFlush();
    await provider.shutdown();
  };

  it('maps userId, anonymousId (before sessionId), sessionId and conversationId', async () => {
    const { client, messages } = capture();
    await run(client);
    expect(messages.length).toBeGreaterThan(2);
    for (const m of messages) {
      expect(m).toMatchObject({
        userId: 'rc-user',
        anonymousId: 'rc-anon',
        properties: { session_id: 'rc-session', conversation_id: 'rc-conversation' },
      });
    }
    assertSpanEventsConform(messages);
  });

  it('lets the active interaction win and joins its trace_id', async () => {
    const analytics = setup();
    await run(undefined, true);
    const spans = analytics.named('ai_otel_span');
    const response = analytics.response();
    expect(spans.length).toBeGreaterThan(2);
    for (const span of spans) {
      expect(span).toMatchObject({
        userId: 'int-user',
        properties: {
          trace_id: response.trace_id,
          interaction_id: response.interaction_id,
          conversation_id: 'int-conversation',
        },
      });
    }
  });
});

describe('RudderStackVercelAISDKExporter', () => {
  it('tags spans with the vercel-ai-sdk integration', async () => {
    const { client, messages } = capture();
    const exporter = new RudderStackVercelAISDKExporter({
      analytics: client,
      exportAllSpans: true,
    });
    const provider = new BasicTracerProvider({ spanProcessors: [] });
    const span = provider.getTracer('x').startSpan('plain', {
      attributes: {
        'ai.telemetry.metadata.userId': 'v6-user',
        'ai.telemetry.metadata.anonymousId': 'v6-anon',
        'ai.telemetry.metadata.sessionId': 'v6-session',
        'ai.telemetry.metadata.conversationId': 'v6-conversation',
      },
    });
    span.end();
    await new Promise((resolve) => exporter.export([span as unknown as ReadableSpan], resolve));
    expect(messages[0]).toMatchObject({
      userId: 'v6-user',
      anonymousId: 'v6-anon',
      properties: { session_id: 'v6-session', conversation_id: 'v6-conversation' },
      context: { wrapperLibrary: { integration: 'tracing/vercel-ai-sdk' } },
    });
    expect(messages[0]!.properties).not.toHaveProperty('gen_ai');
  });
});
