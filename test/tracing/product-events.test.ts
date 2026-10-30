// productEvents (explicit mode): real AI SDK v7 / OpenAI SDK runs against the mock LLM server, plus
// the double-reporting rule. Language-neutral cases live in product-events-conformance.test.ts.
import { createAnthropic } from '@ai-sdk/anthropic';
import { createOpenAI } from '@ai-sdk/openai';
import { LegacyOpenTelemetry, OpenTelemetry } from '@ai-sdk/otel';
import { SpanStatusCode, type Attributes } from '@opentelemetry/api';
import { BasicTracerProvider, type ReadableSpan } from '@opentelemetry/sdk-trace-base';
import { startMockLlmServer, type MockLlmServer } from '@internal/testkit';
import { generateText, stepCountIs, streamText, tool, wrapLanguageModel } from 'ai';
import OpenAI from 'openai';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { z } from 'zod';
import { aiInteraction, aiTask, Interaction } from '../../src/index.ts';
import { wrapOpenAI } from '../../src/openai/index.ts';
import { createSpanProcessor } from '../../src/tracing/setup.ts';
import { spanErrorType, spanRole } from '../../src/tracing/product-events.ts';
import { createVercelAISDKSpanProcessor } from '../../src/tracing/vercel-ai-sdk/index.ts';
import { VERCEL_AI_SDK_PRESET } from '../../src/tracing/vercel-ai-sdk/preset.ts';
import { OTEL_PRESET } from '../../src/tracing/mapper.ts';
import { rudderstackMiddleware } from '../../src/vercel-ai-sdk/index.ts';
import { setup, type FakeAnalytics } from '../helpers.ts';
import { fixtureToSpan, type FixtureSpan } from './helpers.ts';

(globalThis as { AI_SDK_LOG_WARNINGS?: boolean }).AI_SDK_LOG_WARNINGS = false;

let llm: MockLlmServer;
beforeAll(async () => {
  llm = await startMockLlmServer({ chunkDelayMs: 5 });
});
afterAll(async () => {
  await llm.close();
});

const lookupOrder = tool({
  description: 'Look up an order by id',
  inputSchema: z.object({ orderId: z.string() }),
  execute: async ({ orderId }) => ({ orderId, status: 'shipped' }),
});

/** Product events only: span events go to the same configure() client. */
const product = (analytics: FakeAnalytics) =>
  analytics.events.filter((e) => e.event !== 'ai_otel_span');
const productIntegrations = (analytics: FakeAnalytics) =>
  product(analytics).map(
    (e) => (e.context.wrapperLibrary as { integration?: unknown }).integration,
  );

/** A provider whose spans go through RudderStack's processor (Vercel preset) with productEvents. */
function vercelProvider(productEvents = true) {
  const spanNames: string[] = [];
  const traceIds = new Set<string>();
  const provider = new BasicTracerProvider({
    spanProcessors: [
      createVercelAISDKSpanProcessor({ processor: 'simple', productEvents, linkTraceId: true }),
      {
        onStart() {},
        onEnd(span: ReadableSpan) {
          spanNames.push(span.name);
          traceIds.add(span.spanContext().traceId);
        },
        forceFlush: async () => {},
        shutdown: async () => {},
      },
    ],
  });
  return { provider, spanNames, traceIds };
}

const integrations = {
  OpenTelemetry: (p: BasicTracerProvider) => new OpenTelemetry({ tracer: p.getTracer('ai') }),
  LegacyOpenTelemetry: (p: BasicTracerProvider) =>
    new LegacyOpenTelemetry({ tracer: p.getTracer('ai') }),
};

describe.each(Object.entries(integrations))('Vercel AI SDK spans (%s)', (_, create) => {
  it('builds ai_response_received from spans without a wrapper', async () => {
    const analytics = setup({
      prices: { 'gpt-mock': { inputPerMtok: 1, outputPerMtok: 2 } },
      toolBreakdown: true,
    });
    const { provider, spanNames, traceIds } = vercelProvider();
    const openai = createOpenAI({ baseURL: llm.openaiBaseUrl, apiKey: 'test-key' });
    await aiInteraction({ userId: 'user_1', conversationId: 'conv_1' }, () =>
      generateText({
        model: openai.chat('gpt-mock'),
        prompt: 'Where is order 12345?',
        tools: { lookup_order: lookupOrder },
        stopWhen: stepCountIs(3),
        telemetry: { integrations: [create(provider)] },
      }),
    );
    await provider.shutdown();
    expect(spanNames.length).toBeGreaterThan(3);
    const response = analytics.response();
    expect(response).toMatchObject({
      response_status: 'success',
      llm_call_count: 2,
      tool_call_count: 1,
      primary_provider: 'openai',
      finish_reason: 'stop',
      trace_id: [...traceIds][0],
    });
    expect(response.primary_model).toMatch(/^gpt-mock/);
    expect(response.total_input_tokens).toBeGreaterThan(0);
    expect(response.total_output_tokens).toBeGreaterThan(0);
    expect(response.total_cost_usd).toBeGreaterThan(0);
    expect(productIntegrations(analytics)).toEqual([
      'tracing/vercel-ai-sdk',
      'tracing/vercel-ai-sdk',
    ]);
    // the tool span is one measured execution with a known outcome
    expect(response.tool_breakdown).toEqual([
      {
        tool_name: 'lookup_order',
        call_count: 1,
        error_count: 0,
        duration_ms: expect.any(Number),
        measured_count: 1,
        max_duration_ms: expect.any(Number),
      },
    ]);
  });

  it('reports spans inside aiTask into the task, with its background fields', async () => {
    const analytics = setup();
    const { provider } = vercelProvider();
    const openai = createOpenAI({ baseURL: llm.openaiBaseUrl, apiKey: 'test-key' });
    await aiTask('alert-triage', { accountId: 'acct_1', onBehalfOf: 'user_1' }, () =>
      generateText({
        model: openai.chat('gpt-mock'),
        prompt: 'Triage this alert',
        telemetry: { integrations: [create(provider)] },
      }),
    );
    await provider.shutdown();
    const event = analytics.one('ai_response_received');
    expect(event.userId).toBeUndefined();
    expect(event.properties).toMatchObject({
      trigger: 'system',
      task_name: 'alert-triage',
      account_id: 'acct_1',
      on_behalf_of: 'user_1',
      llm_call_count: 1,
    });
    expect(productIntegrations(analytics)).toEqual(['tracing/vercel-ai-sdk']);
  });

  it('counts a call the middleware also reported once', async () => {
    const analytics = setup({ emitLlmCalls: true, toolBreakdown: true });
    const { provider } = vercelProvider();
    const openai = createOpenAI({ baseURL: llm.openaiBaseUrl, apiKey: 'test-key' });
    await aiInteraction({ userId: 'user_1' }, () =>
      generateText({
        model: wrapLanguageModel({
          model: openai.chat('gpt-mock'),
          middleware: rudderstackMiddleware(),
        }),
        prompt: 'Where is order 12345?',
        tools: { lookup_order: lookupOrder },
        stopWhen: stepCountIs(3),
        telemetry: { integrations: [create(provider)] },
      }),
    );
    await provider.shutdown();
    expect(analytics.response()).toMatchObject({ llm_call_count: 2, tool_call_count: 1 });
    // middleware and tool span report the same tool-call ID: one call, timed by the span
    expect(analytics.response().tool_breakdown).toEqual([
      {
        tool_name: 'lookup_order',
        call_count: 1,
        error_count: 0,
        duration_ms: expect.any(Number),
        measured_count: 1,
        max_duration_ms: expect.any(Number),
      },
    ]);
    expect(analytics.named('ai_llm_response_received')).toHaveLength(2);
    // The middleware reports each call before its span ends, so it tags the answer.
    expect(new Set(productIntegrations(analytics))).toEqual(new Set(['vercel-ai-sdk']));
  });

  it('reports time to first token and the answer text of a stream', async () => {
    const analytics = setup({ captureContent: true });
    const { provider } = vercelProvider();
    const anthropic = createAnthropic({ baseURL: `${llm.anthropicBaseUrl}/v1`, apiKey: 'k' });
    await aiInteraction({ userId: 'user_1' }, async () => {
      const result = streamText({
        model: anthropic('claude-mock'),
        prompt: 'Say hello',
        telemetry: { integrations: [create(provider)] },
      });
      return result.text;
    });
    await provider.shutdown();
    const response = analytics.response();
    expect(response).toMatchObject({ llm_call_count: 1, primary_provider: 'anthropic' });
    expect(response.time_to_first_token_ms).toEqual(expect.any(Number));
    expect(response.response_text).toEqual(expect.any(String));
    expect((response.response_text as string).length).toBeGreaterThan(0);
  });
});

describe('productEvents off or outside an interaction', () => {
  it('records nothing from spans when productEvents is off (the default)', async () => {
    const analytics = setup();
    const { provider } = vercelProvider(false);
    const openai = createOpenAI({ baseURL: llm.openaiBaseUrl, apiKey: 'test-key' });
    await aiInteraction({ userId: 'user_1' }, () =>
      generateText({
        model: openai.chat('gpt-mock'),
        prompt: 'hi',
        telemetry: { integrations: [integrations.OpenTelemetry(provider)] },
      }),
    );
    await provider.shutdown();
    expect(analytics.response()).toMatchObject({ llm_call_count: 0 });
  });

  it('emits no product events for spans outside an interaction', async () => {
    const analytics = setup();
    const { provider, spanNames } = vercelProvider();
    const openai = createOpenAI({ baseURL: llm.openaiBaseUrl, apiKey: 'test-key' });
    await generateText({
      model: openai.chat('gpt-mock'),
      prompt: 'hi',
      telemetry: { integrations: [integrations.OpenTelemetry(provider)] },
    });
    await provider.shutdown();
    expect(spanNames.length).toBeGreaterThan(0);
    expect(product(analytics)).toEqual([]);
  });
});

describe('a wrapper outside an OpenTelemetry instrumentation', () => {
  // Like OpenLLMetry / OpenInference: patch the client so each create() runs in a chat span
  // without a response id, which ends before the wrapper (outside it) records the call.
  function instrumented(provider: BasicTracerProvider): OpenAI {
    const client = new OpenAI({ apiKey: 'sk-test', baseURL: llm.openaiBaseUrl, maxRetries: 0 });
    const tracer = provider.getTracer('fake-instrumentation');
    const completions = client.chat.completions;
    const create = completions.create.bind(completions);
    completions.create = ((params: { model: string }, options: unknown) =>
      tracer.startActiveSpan(`chat ${params.model}`, (span) => {
        span.setAttributes({
          'gen_ai.operation.name': 'chat',
          'gen_ai.provider.name': 'openai',
          'gen_ai.request.model': params.model,
        });
        const pending = create(params as never, options as never);
        (pending as unknown as { responsePromise: Promise<unknown> }).responsePromise.then(
          undefined,
          () => {
            span.setStatus({ code: SpanStatusCode.ERROR });
            span.end();
          },
        );
        // As OpenLLMetry does: transform the APIPromise so the body is parsed once.
        return pending._thenUnwrap((r) => {
          span.setAttributes({
            'gen_ai.usage.input_tokens': r.usage?.prompt_tokens ?? 0,
            'gen_ai.usage.output_tokens': r.usage?.completion_tokens ?? 0,
          });
          span.end();
          return r;
        });
      })) as unknown as typeof completions.create;
    return client;
  }

  it('counts each call once even though the span ends first', async () => {
    const analytics = setup();
    const provider = new BasicTracerProvider({
      spanProcessors: [createSpanProcessor({ processor: 'simple', productEvents: true })],
    });
    const openai = wrapOpenAI(instrumented(provider));
    await aiInteraction({ userId: 'user_1' }, async () => {
      await openai.chat.completions.create({
        model: 'gpt-mock',
        messages: [{ role: 'user', content: 'a' }],
      });
      await openai.chat.completions.create({
        model: 'gpt-mock',
        messages: [{ role: 'user', content: 'b' }],
      });
    });
    await provider.shutdown();
    // Two sequential calls, each reported by the span and by the wrapper: two calls, not four or one.
    expect(analytics.response()).toMatchObject({ llm_call_count: 2 });
    // The wrapper's call starts first, so it tags the interaction.
    expect(productIntegrations(analytics)).toEqual(['openai', 'openai']);
  });

  it('counts parallel calls once each', async () => {
    const analytics = setup();
    const provider = new BasicTracerProvider({
      spanProcessors: [createSpanProcessor({ processor: 'simple', productEvents: true })],
    });
    const openai = wrapOpenAI(instrumented(provider));
    await aiInteraction({ userId: 'user_1' }, () =>
      Promise.all(
        ['a', 'b', 'c'].map((content) =>
          openai.chat.completions.create({
            model: 'gpt-mock',
            messages: [{ role: 'user', content }],
          }),
        ),
      ),
    );
    await provider.shutdown();
    expect(analytics.response()).toMatchObject({ llm_call_count: 3 });
  });
});

describe("the tracing setup's client", () => {
  it('sends span-built product events through the client given only to the processor', async () => {
    const analytics = setup({ global: false });
    const provider = new BasicTracerProvider({
      spanProcessors: [
        createSpanProcessor({ analytics, processor: 'simple', productEvents: true }),
      ],
    });
    await aiInteraction({ userId: 'user_1' }, () => {
      provider
        .getTracer('app')
        .startSpan('chat gpt-5', {
          attributes: {
            'gen_ai.operation.name': 'chat',
            'gen_ai.provider.name': 'openai',
            'gen_ai.request.model': 'gpt-5',
            'gen_ai.usage.input_tokens': 10,
            'gen_ai.usage.output_tokens': 2,
          },
        })
        .end();
    });
    await provider.shutdown();
    expect(product(analytics).map((e) => e.event)).toEqual([
      'ai_user_prompt_created',
      'ai_response_received',
    ]);
    expect(analytics.response()).toMatchObject({ llm_call_count: 1, total_input_tokens: 10 });
  });
});

describe('tool span metadata', () => {
  it('propagates agent, MCP server, parent tool, and normalized error category', () => {
    const analytics = setup({ toolBreakdown: true });
    const interaction = new Interaction({ userId: 'user_1' });
    const processor = createSpanProcessor({ processor: 'simple', productEvents: true });
    processor.onEnd(
      fixtureToSpan({
        traceId: '4bf92f3577b34da6a3ce929d0e0e4736',
        spanId: '00f067aa0ba902b7',
        name: 'mcp tool',
        kind: 'client',
        startTimeUnixNano: '1760000000000000000',
        endTimeUnixNano: '1760000000010000000',
        status: { code: 'error' },
        attributes: {
          'rudderstack.interaction_id': interaction.id,
          'gen_ai.operation.name': 'execute_tool',
          'gen_ai.tool.name': 'search',
          'gen_ai.agent.name': 'researcher',
          'gen_ai.tool.mcp.server': 'github',
          'gen_ai.tool.parent.name': 'task',
          'error.type': 'TimeoutError',
        },
      }),
    );
    interaction.end();
    expect(analytics.response().tool_breakdown).toEqual([
      {
        tool_name: 'search',
        agent_name: 'researcher',
        mcp_server: 'github',
        parent_tool: 'task',
        call_count: 1,
        error_count: 1,
        error_types: { timeout: 1 },
        duration_ms: 10,
        measured_count: 1,
        max_duration_ms: 10,
      },
    ]);
  });
});

describe('span times', () => {
  it('reads a whole-millisecond span start exactly, so a same-millisecond wrapper call is its twin', () => {
    const analytics = setup();
    const processor = createSpanProcessor({ processor: 'simple', productEvents: true });
    const interaction = new Interaction({ userId: 'user_1' });
    // A start that a BigInt nanosecond count turns into X.0002 ms.
    const x = 1791901621958;
    interaction.recordCall({
      integration: 'openai',
      provider: 'openai',
      model: 'm',
      responseId: 'r-1',
      startedAt: x,
      endedAt: x,
    });
    processor.onEnd(
      fixtureToSpan({
        traceId: '4bf92f3577b34da6a3ce929d0e0e4736',
        spanId: '00f067aa0ba902b7',
        name: 'chat m',
        kind: 'client',
        startTimeUnixNano: `${x}000000`,
        endTimeUnixNano: `${x}300000`,
        attributes: {
          'rudderstack.interaction_id': interaction.id,
          'gen_ai.operation.name': 'chat',
          'gen_ai.provider.name': 'openai',
          'gen_ai.request.model': 'm',
        },
      }),
    );
    interaction.end();
    expect(analytics.response()).toMatchObject({ llm_call_count: 1 });
  });
});

describe('double reporting rule (Interaction.recordCall)', () => {
  it('matches each call of the other source at most once', () => {
    const analytics = setup();
    const interaction = new Interaction({ userId: 'user_1' });
    const wrapper = { integration: 'openai' as const, provider: 'openai', model: 'm' };
    const span = { integration: 'tracing' as const, provider: 'openai', model: 'm' };
    expect(
      interaction.recordCall({ ...wrapper, startedAt: 0, endedAt: 100, responseId: 'a' }),
    ).toBe(true);
    expect(interaction.recordCall({ ...span, startedAt: 10, endedAt: 90 })).toBe(false);
    // A second span overlapping the same (already matched) wrapper call is another call.
    expect(interaction.recordCall({ ...span, startedAt: 20, endedAt: 95 })).toBe(true);
    // Another provider never matches; spans never match spans.
    expect(
      interaction.recordCall({ ...span, provider: 'anthropic', startedAt: 10, endedAt: 90 }),
    ).toBe(true);
    // A later wrapper call with an id matches that unmatched span.
    expect(
      interaction.recordCall({ ...wrapper, startedAt: 0, endedAt: 100, responseId: 'b' }),
    ).toBe(false);
    // Both sides carrying (different) response ids are different calls.
    expect(interaction.recordCall({ ...span, startedAt: 0, endedAt: 100, responseId: 'c' })).toBe(
      true,
    );
    interaction.end();
    expect(analytics.response()).toMatchObject({ llm_call_count: 4 });
  });

  it('matches a sub-millisecond call, never one after a gap of more than 1 ms', () => {
    setup();
    const interaction = new Interaction({ userId: 'user_1' });
    const wrapper = { integration: 'anthropic' as const, provider: 'anthropic' };
    const span = { integration: 'tracing' as const, provider: 'anthropic' };
    interaction.recordCall({ ...wrapper, startedAt: 1000, endedAt: 1000 });
    expect(interaction.recordCall({ ...span, startedAt: 1000, endedAt: 1000.4 })).toBe(false);
    interaction.recordCall({ ...wrapper, startedAt: 2000, endedAt: 2100 });
    expect(interaction.recordCall({ ...span, startedAt: 2102, endedAt: 2200 })).toBe(true);
    interaction.end();
  });
});

const fixtureSpan = (attributes: Attributes, extra: Partial<FixtureSpan> = {}) =>
  fixtureToSpan({
    traceId: '4bf92f3577b34da6a3ce929d0e0e4736',
    spanId: '00f067aa0ba902b7',
    name: 's',
    kind: 'client',
    startTimeUnixNano: '1760000000000000000',
    endTimeUnixNano: '1760000001000000000',
    attributes,
    ...extra,
  });

describe('span classification', () => {
  it.each([
    [{ 'gen_ai.operation.name': 'chat' }, 'llm'],
    [{ 'gen_ai.operation.name': 'text_completion' }, 'llm'],
    [{ 'gen_ai.operation.name': 'generate_content' }, 'llm'],
    [{ 'gen_ai.operation.name': 'execute_tool' }, 'tool'],
    [{ 'gen_ai.operation.name': 'invoke_agent' }, undefined],
    [{ 'gen_ai.operation.name': 'embeddings' }, undefined],
    [{ 'openinference.span.kind': 'LLM' }, 'llm'],
    [{ 'openinference.span.kind': 'TOOL' }, 'tool'],
    [{ 'openinference.span.kind': 'AGENT' }, undefined],
    [{ 'llm.request.type': 'chat' }, 'llm'],
    [{ 'llm.request.type': 'completion' }, 'llm'],
    [{ 'llm.request.type': 'embedding' }, undefined],
    [{ 'ai.operationId': 'ai.streamText.doStream' }, undefined],
  ])('%j -> %s (generic)', (attributes, role) => {
    expect(spanRole(fixtureSpan(attributes), OTEL_PRESET)).toBe(role);
  });

  it.each([
    ['ai.generateText.doGenerate', 'llm'],
    ['ai.streamText.doStream', 'llm'],
    ['ai.generateObject.doGenerate', 'llm'],
    ['ai.streamObject.doStream', 'llm'],
    ['ai.toolCall', 'tool'],
    ['ai.generateText', undefined],
    ['ai.streamText', undefined],
    ['ai.embed.doEmbed', undefined],
  ])('Vercel legacy %s -> %s', (operationId, role) => {
    const span = fixtureSpan({ 'ai.operationId': operationId }, { name: operationId });
    expect(spanRole(span, VERCEL_AI_SDK_PRESET)).toBe(role);
  });
});

describe('span error type', () => {
  it.each([
    [{ 'http.response.status_code': 429 }, [], 'rate_limit'],
    [{ 'http.response.status_code': 408 }, [], 'timeout'],
    [{ 'http.response.status_code': 504 }, [], 'timeout'],
    [{ 'http.response.status_code': 401 }, [], 'auth_error'],
    [{ 'error.type': '429' }, [], 'rate_limit'],
    [{ 'error.type': 'RateLimitError' }, [], 'rate_limit'],
    [{}, ['AbortError'], 'cancelled'],
    [{}, ['APIUserAbortError'], 'cancelled'],
    [{}, ['APIConnectionError'], 'connection_error'],
    [{}, ['Error'], 'api_error'],
  ])('%j %j -> %s', (attributes, exceptions, expected) => {
    const span = fixtureSpan(attributes, {
      events: exceptions.map((type) => ({
        name: 'exception',
        timeUnixNano: '1760000000500000000',
        attributes: { 'exception.type': type },
      })),
    });
    expect(spanErrorType(span)).toBe(expected);
  });
});

it.each(['chat', 'execute_tool'])(
  'resumes a paused interaction at tracing %s start',
  async (operation) => {
    const a = setup({ toolBreakdown: true });
    const provider = new BasicTracerProvider({
      spanProcessors: [createSpanProcessor({ processor: 'simple', productEvents: true })],
    });
    await aiInteraction({ userId: 'u' }, (i) => {
      i.pause();
      const span = provider.getTracer('review').startSpan('review', {
        attributes: {
          'gen_ai.operation.name': operation,
          'gen_ai.provider.name': 'openai',
          'gen_ai.response.model': 'gpt-mock',
          'gen_ai.usage.input_tokens': 1,
          'gen_ai.usage.output_tokens': 1,
          'gen_ai.tool.name': 'lookup',
        },
      });
      expect(i.paused).toBe(false);
      span.end();
    });
    expect(a.named('ai_response_received')).toHaveLength(2);
    const response = a.named('ai_response_received').at(-1)!.properties;
    expect(response[operation === 'chat' ? 'llm_call_count' : 'tool_call_count']).toBe(1);
    await provider.shutdown();
  },
);

it('records a chat span that ends after pause() into the resumed run', async () => {
  const a = setup();
  const provider = new BasicTracerProvider({
    spanProcessors: [createSpanProcessor({ processor: 'simple', productEvents: true })],
  });
  await aiInteraction({ userId: 'u' }, (i) => {
    const span = provider.getTracer('review').startSpan('chat', {
      attributes: {
        'gen_ai.operation.name': 'chat',
        'gen_ai.provider.name': 'openai',
        'gen_ai.response.model': 'gpt-mock',
        'gen_ai.usage.input_tokens': 1,
        'gen_ai.usage.output_tokens': 1,
      },
    });
    i.pause();
    span.end();
  });
  const responses = a.named('ai_response_received').map((e) => e.properties);
  expect(responses).toHaveLength(2);
  expect(responses.at(-1)).toMatchObject({ llm_call_count: 1 });
  await provider.shutdown();
});
