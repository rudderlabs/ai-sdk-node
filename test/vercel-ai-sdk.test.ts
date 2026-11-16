import { createAnthropic } from '@ai-sdk/anthropic';
import { createOpenAI } from '@ai-sdk/openai';
import { APICallError } from '@ai-sdk/provider';
import { startMockLlmServer, type MockLlmServer } from '@internal/testkit';
import {
  createTextStreamResponse,
  createUIMessageStreamResponse,
  generateText,
  jsonSchema,
  stepCountIs,
  streamText,
  toTextStream,
  toUIMessageStream,
  tool,
  wrapLanguageModel,
  type LanguageModel,
} from 'ai';
import { convertArrayToReadableStream, MockLanguageModelV4 } from 'ai/test';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { aiContext, aiInteraction, Interaction, startInteraction } from '../src/index.ts';
import { normaliseUsage, rudderstackMiddleware } from '../src/vercel-ai-sdk/index.ts';
import { captureWarnings, checkedClient, setup } from './helpers.ts';

const PRICES = {
  'gpt-4o-mini': { inputPerMtok: 0.15, outputPerMtok: 0.6 },
  'mock-model': { inputPerMtok: 1, outputPerMtok: 2 },
};

let llm: MockLlmServer;
beforeAll(async () => {
  llm = await startMockLlmServer();
});
afterAll(() => llm.close());

const lookupOrder = tool({
  description: 'Look up an order',
  inputSchema: jsonSchema<{ orderId: string }>({
    type: 'object',
    properties: { orderId: { type: 'string' } },
    required: ['orderId'],
  }),
  execute: async ({ orderId }) => ({ orderId, status: 'shipped', refundable: true }),
});

const openai = () => createOpenAI({ apiKey: 'test', baseURL: llm.openaiBaseUrl });
const anthropic = () => createAnthropic({ apiKey: 'test', baseURL: `${llm.anthropicBaseUrl}/v1` });
const tracked = (model: LanguageModel, options?: Parameters<typeof rudderstackMiddleware>[0]) =>
  wrapLanguageModel({ model: model as never, middleware: rudderstackMiddleware(options) });

const usage = (input: number, output: number, cacheRead = 0) => ({
  inputTokens: { total: input, noCache: input - cacheRead, cacheRead, cacheWrite: 0 },
  outputTokens: { total: output, text: output, reasoning: 0 },
});
const stop = { unified: 'stop' as const, raw: 'stop' };

describe('with real providers against the mock server', () => {
  it('reports every step of a generateText tool loop in one event (OpenAI Responses)', async () => {
    const analytics = setup({ prices: PRICES });
    const model = tracked(openai()('gpt-4o-mini'));
    const result = await aiInteraction(
      { userId: 'user_42', conversationId: 'conv_1', feature: 'support_bot' },
      () =>
        generateText({
          model,
          prompt: 'Where is order 1234?',
          tools: { lookupOrder },
          stopWhen: stepCountIs(3),
        }),
    );
    expect(result.text).toContain('shipped');
    const p = analytics.response();
    expect(p).toMatchObject({
      llm_call_count: 2,
      tool_call_count: 1,
      primary_provider: 'openai',
      primary_model: 'gpt-4o-mini-2026-01-01',
      finish_reason: 'stop',
    });
    expect(p.total_cost_usd).toBeGreaterThan(0);
    expect(analytics.integrations()).toEqual(['vercel-ai-sdk', 'vercel-ai-sdk']);
  });

  it('keeps a streamed UI response open until it is read (OpenAI chat)', async () => {
    const analytics = setup();
    const model = tracked(openai().chat('gpt-4o-mini'));
    const response = await aiInteraction(
      { userId: 'u', conversationId: 'chat_1', intent: 'order_status' },
      (interaction) => {
        const result = streamText({
          model,
          prompt: 'Where is order 1234?',
          tools: { lookupOrder },
          stopWhen: stepCountIs(3),
        });
        return createUIMessageStreamResponse({
          headers: { 'x-interaction-id': interaction.id },
          stream: toUIMessageStream({ stream: result.stream }),
        });
      },
    );
    expect(analytics.named('ai_response_received')).toHaveLength(0);
    await response.text();
    const p = analytics.response();
    expect(p).toMatchObject({
      interaction_id: response.headers.get('x-interaction-id'),
      llm_call_count: 2,
      tool_call_count: 1,
      intent: 'order_status',
    });
    expect(p.time_to_first_token_ms).toBeGreaterThanOrEqual(0);
  });

  it('records cache tokens from Anthropic and an extra classifier call with its agent name', async () => {
    const analytics = setup();
    const classifier = tracked(anthropic()('claude-haiku-4-5'), { agentName: 'planner' });
    const writer = tracked(anthropic()('claude-sonnet-4-5-cache'), { agentName: 'writer' });
    await aiInteraction({ userId: 'u' }, async () => {
      await generateText({
        model: classifier,
        prompt: 'Classify into one of: refund_request, other. Message: refund please',
      });
      const result = streamText({ model: writer, prompt: 'hi' });
      await result.consumeStream();
    });
    const p = analytics.response();
    const breakdown = p.usage_breakdown as Array<Record<string, unknown>>;
    expect(breakdown.map((e) => e.agent_name)).toEqual(['planner', 'writer']);
    expect(p.total_cached_input_tokens).toBe(1000);
    expect(p.primary_provider).toBe('anthropic');
  });

  it('records a provider rate limit and rethrows', async () => {
    const analytics = setup();
    const model = tracked(openai().chat('gpt-rate-limit'));
    await expect(
      aiInteraction({ userId: 'u' }, () => generateText({ model, prompt: 'x', maxRetries: 0 })),
    ).rejects.toThrow();
    expect(analytics.response()).toMatchObject({
      response_status: 'error',
      error_type: 'rate_limit',
    });
  });

  it('emits a system event for a call outside any interaction, to the adapter client', async () => {
    setup({ global: false });
    const analytics = checkedClient();
    await generateText({
      model: tracked(openai().chat('gpt-4o-mini'), { analytics }),
      prompt: 'hi',
    });
    expect(analytics.response().trigger).toBe('system');
  });
});

describe('with mock language models', () => {
  it('uses Vercel AI Gateway cost and records requested versus served models', async () => {
    const analytics = setup({
      prices: { 'gpt-4o': { inputPerMtok: 99, outputPerMtok: 99 } },
    });
    const mock = new MockLanguageModelV4({
      provider: 'gateway',
      modelId: 'openai/auto',
      doGenerate: async () => ({
        content: [{ type: 'text' as const, text: 'ok' }],
        finishReason: stop,
        usage: usage(100, 10),
        warnings: [],
        response: { id: 'gateway-1', timestamp: new Date(), modelId: 'openai/gpt-4o' },
        providerMetadata: { gateway: { cost: '0.0075' } },
      }),
    });
    await aiInteraction({ userId: 'u' }, () =>
      generateText({ model: tracked(mock), prompt: 'hi' }),
    );
    expect(analytics.response()).toMatchObject({
      primary_provider: 'openai',
      primary_model: 'openai/gpt-4o',
      total_cost_usd: 0.0075,
    });
    expect(
      (analytics.response().usage_breakdown as Array<Record<string, unknown>>)[0]!.requested_model,
    ).toBe('openai/auto');
  });

  it('falls back to registered pricing when Vercel AI Gateway cost is blank', async () => {
    const analytics = setup({
      prices: { 'gpt-4o': { inputPerMtok: 1, outputPerMtok: 2, provider: 'openai' } },
    });
    const mock = new MockLanguageModelV4({
      provider: 'gateway',
      modelId: 'openai/auto',
      doGenerate: async () => ({
        content: [{ type: 'text' as const, text: 'ok' }],
        finishReason: stop,
        usage: usage(100, 10),
        warnings: [],
        response: { id: 'gateway-blank-cost', timestamp: new Date(), modelId: 'openai/gpt-4o' },
        providerMetadata: { gateway: { cost: '   ' } },
      }),
    });
    await aiInteraction({ userId: 'u' }, () =>
      generateText({ model: tracked(mock), prompt: 'hi' }),
    );
    expect(analytics.response().total_cost_usd).toBe(0.00012);
  });

  it('reports the Vercel AI Gateway routing.finalProvider and a streamed gateway cost', async () => {
    const analytics = setup({ emitLlmCalls: true });
    const mock = new MockLanguageModelV4({
      provider: 'gateway',
      modelId: 'anthropic/claude-sonnet-4-5',
      doStream: async () => ({
        stream: convertArrayToReadableStream([
          { type: 'stream-start', warnings: [] },
          { type: 'response-metadata', id: 'gw-stream', modelId: 'anthropic/claude-sonnet-4-5' },
          { type: 'text-start', id: 't1' },
          { type: 'text-delta', id: 't1', delta: 'Hello' },
          { type: 'text-end', id: 't1' },
          {
            type: 'finish',
            finishReason: stop,
            usage: usage(25, 2),
            providerMetadata: {
              gateway: {
                cost: '0.000105',
                routing: {
                  originalModelId: 'anthropic/claude-sonnet-4-5',
                  finalProvider: 'bedrock',
                },
              },
            },
          },
        ]),
      }),
    });
    await aiInteraction({ userId: 'u' }, async () => {
      const result = streamText({ model: tracked(mock), prompt: 'hi' });
      await result.consumeStream();
    });
    expect(analytics.one('ai_llm_response_received').properties).toMatchObject({
      provider: 'aws.bedrock',
      model: 'claude-sonnet-4-5',
      cost_usd: 0.000105,
    });
    expect(analytics.one('ai_llm_response_received').properties.requested_model).toBeUndefined();
  });

  it('closes in onFinish when the interaction is managed by hand', async () => {
    const analytics = setup();
    const mock = new MockLanguageModelV4({
      doStream: async () => ({
        stream: convertArrayToReadableStream([
          { type: 'stream-start', warnings: [] },
          { type: 'response-metadata', id: 'rs1', modelId: 'mock-model-2026' },
          { type: 'text-start', id: 't1' },
          { type: 'text-delta', id: 't1', delta: 'Hello' },
          { type: 'text-end', id: 't1' },
          { type: 'finish', finishReason: stop, usage: usage(25, 2) },
        ]),
      }),
    });
    const interaction = startInteraction({ userId: 'u', conversationId: 'c' });
    let finished!: () => void;
    const done = new Promise<void>((r) => (finished = r));
    const result = interaction.run(() =>
      streamText({
        model: tracked(mock, { agentName: 'chat' }),
        prompt: 'hi',
        onEnd: () => {
          interaction.end();
          finished();
        },
      }),
    );
    for await (const _ of result.textStream);
    await done;
    const p = analytics.response();
    expect(p.total_input_tokens).toBe(25);
    expect((p.usage_breakdown as Array<Record<string, unknown>>)[0]!.agent_name).toBe('chat');
  });

  it('takes tool outcomes from the next step: tool-error parts count as failures', async () => {
    const analytics = setup({ toolBreakdown: true });
    const refund = tool({
      description: 'Refund',
      inputSchema: jsonSchema<{ orderId?: string }>({ type: 'object', properties: {} }),
      execute: (): Promise<string> => Promise.reject(new Error('backend down')),
    });
    const toolCall = (toolCallId: string, toolName: string) => ({
      type: 'tool-call' as const,
      toolCallId,
      toolName,
      input: toolName === 'lookupOrder' ? '{"orderId":"1"}' : '{}',
    });
    let step = 0;
    const mock = new MockLanguageModelV4({
      doGenerate: async () => {
        step += 1;
        const tools = step === 1 ? [toolCall('c1', 'lookupOrder'), toolCall('c2', 'refund')] : [];
        const last = step === 2 ? [toolCall('c3', 'lookupOrder')] : [];
        return {
          content: step === 3 ? [{ type: 'text' as const, text: 'done' }] : [...tools, ...last],
          finishReason: step === 3 ? stop : { unified: 'tool-calls' as const, raw: 'tool_calls' },
          usage: usage(10, 2),
          warnings: [],
        };
      },
    });
    await aiInteraction({ userId: 'u' }, () =>
      generateText({
        model: tracked(mock),
        prompt: 'x',
        tools: { lookupOrder, refund },
        stopWhen: stepCountIs(3),
      }),
    );
    const p = analytics.response();
    expect(p.tool_call_count).toBe(3);
    // names and outcomes only: the middleware never sees tool execution time
    expect(p.tool_breakdown).toEqual([
      { tool_name: 'lookupOrder', call_count: 2, error_count: 0 },
      {
        tool_name: 'refund',
        call_count: 1,
        error_count: 1,
        error_types: { api_error: 1 },
      },
    ]);
  });

  it('leaves a provider without usage unpriced instead of $0', async () => {
    const analytics = setup({ prices: PRICES });
    const none = {
      inputTokens: {
        total: undefined,
        noCache: undefined,
        cacheRead: undefined,
        cacheWrite: undefined,
      },
      outputTokens: { total: undefined, text: undefined, reasoning: undefined },
    };
    const mock = new MockLanguageModelV4({
      modelId: 'mock-model',
      doGenerate: {
        content: [{ type: 'text', text: 'ok' }],
        finishReason: stop,
        usage: none,
        warnings: [],
      },
    });
    await aiInteraction({ userId: 'u' }, () => generateText({ model: tracked(mock), prompt: 'x' }));
    expect(analytics.response().total_cost_usd).toBeUndefined();
  });

  it('records a stream that fails to start', async () => {
    const analytics = setup();
    const mock = new MockLanguageModelV4({
      doStream: async () => {
        throw new APICallError({
          message: 'slow down',
          url: 'x',
          requestBodyValues: {},
          statusCode: 429,
          isRetryable: false,
        });
      },
    });
    await aiInteraction({ userId: 'u' }, async (interaction) => {
      const result = streamText({
        model: tracked(mock),
        prompt: 'x',
        maxRetries: 0,
        onError: () => {},
      });
      for await (const _ of interaction.bind(result.textStream));
    });
    expect(analytics.response()).toMatchObject({
      response_status: 'error',
      error_type: 'rate_limit',
    });
  });

  it('records an error part in the stream', async () => {
    const analytics = setup();
    const mock = new MockLanguageModelV4({
      doStream: async () => ({
        stream: convertArrayToReadableStream([
          { type: 'stream-start', warnings: [] },
          {
            type: 'error',
            error: new APICallError({
              message: 'bad',
              url: 'x',
              requestBodyValues: {},
              statusCode: 500,
            }),
          },
        ]),
      }),
    });
    const result = streamText({
      model: tracked(mock),
      prompt: 'x',
      maxRetries: 0,
      onError: () => {},
    });
    await result.consumeStream();
    expect(analytics.response()).toMatchObject({
      response_status: 'error',
      error_type: 'api_error',
      trigger: 'system',
    });
  });

  it("gives the answer the failed call's error_type when doGenerate throws inside aiInteraction", async () => {
    const analytics = setup({ emitLlmCalls: true });
    const mock = new MockLanguageModelV4({
      doGenerate: async () => {
        throw new Error('provider went away');
      },
    });
    await aiInteraction({ userId: 'u' }, () =>
      generateText({ model: tracked(mock), prompt: 'x', maxRetries: 0 }),
    ).catch(() => {});
    expect(analytics.one('ai_llm_response_received').properties.error_type).toBe('api_error');
    expect(analytics.response()).toMatchObject({
      response_status: 'error',
      error_type: 'api_error',
    });
  });

  it('records a provider stream that throws mid-answer as the failed call, not a cancelled one', async () => {
    const analytics = setup({ emitLlmCalls: true });
    const error = new APICallError({
      message: 'slow down',
      url: 'x',
      requestBodyValues: {},
      statusCode: 429,
    });
    const mock = new MockLanguageModelV4({
      doStream: async () => ({
        stream: new ReadableStream({
          start(controller) {
            controller.enqueue({ type: 'stream-start', warnings: [] });
            controller.enqueue({ type: 'text-start', id: 't' });
            controller.enqueue({ type: 'text-delta', id: 't', delta: 'Hel' });
            controller.error(error);
          },
        }),
      }),
    });
    const result = streamText({
      model: tracked(mock),
      prompt: 'x',
      maxRetries: 0,
      onError: () => {},
    });
    await result.consumeStream();
    expect(analytics.one('ai_llm_response_received').properties).toMatchObject({
      error_type: 'rate_limit',
    });
    expect(analytics.response()).toMatchObject({
      response_status: 'error',
      error_type: 'rate_limit',
      llm_call_count: 1,
    });
  });

  it.each([false, true])('counts provider tool vendor failures (stream: %s)', async (stream) => {
    const analytics = setup({
      toolBreakdown: true,
      eventRules: { tools: { lookup: 'lookup_done' } },
    });
    const content = [
      {
        type: 'tool-call' as const,
        toolCallId: 'vendor-1',
        toolName: 'lookup',
        input: '{}',
        providerExecuted: true,
      },
      {
        type: 'tool-result' as const,
        toolCallId: 'vendor-1',
        toolName: 'lookup',
        result: { successful: false },
        providerExecuted: true,
      },
    ];
    const mock = new MockLanguageModelV4({
      doGenerate: async () => ({ content, finishReason: stop, usage: usage(10, 2), warnings: [] }),
      doStream: async () => ({
        stream: convertArrayToReadableStream([
          { type: 'stream-start', warnings: [] },
          ...content,
          { type: 'finish', finishReason: stop, usage: usage(10, 2) },
        ]),
      }),
    });
    if (stream) await streamText({ model: tracked(mock), prompt: 'x' }).consumeStream();
    else await generateText({ model: tracked(mock), prompt: 'x' });
    expect(analytics.one('lookup_done').properties).toMatchObject({
      tool_status: 'error',
      error_type: 'api_error',
    });
    expect(analytics.response().tool_breakdown).toEqual([
      { tool_name: 'lookup', call_count: 1, error_count: 1, error_types: { api_error: 1 } },
    ]);
  });

  it('counts execution-denied tool results as denied failures', async () => {
    const analytics = setup({ toolBreakdown: true });
    const mock = new MockLanguageModelV4({
      doStream: async () => ({
        stream: convertArrayToReadableStream([
          { type: 'stream-start', warnings: [] },
          { type: 'tool-call', toolCallId: 'deny_1', toolName: 'refund', input: '{}' },
          {
            type: 'tool-result',
            toolCallId: 'deny_1',
            toolName: 'refund',
            result: 'should not be captured',
            output: { type: 'execution-denied' as const, value: 'should not be captured' },
          },
          { type: 'finish', finishReason: stop, usage: usage(10, 2) },
        ]),
      }),
    });
    const result = streamText({ model: tracked(mock), prompt: 'x' });
    await result.consumeStream();
    expect(analytics.response().tool_breakdown).toEqual([
      {
        tool_name: 'refund',
        call_count: 1,
        error_count: 1,
        error_types: { denied: 1 },
      },
    ]);
  });

  it('counts the in-flight call, unpriced, when the client disconnects mid-answer', async () => {
    const analytics = setup({ prices: PRICES });
    const mock = new MockLanguageModelV4({
      modelId: 'mock-model',
      doStream: async () => ({
        stream: new ReadableStream({
          start(c) {
            c.enqueue({ type: 'stream-start', warnings: [] });
            c.enqueue({ type: 'response-metadata', id: 'slow', modelId: 'mock-model-2026' });
            c.enqueue({ type: 'text-start', id: 't' });
            c.enqueue({ type: 'text-delta', id: 't', delta: 'Partial' });
            // never finishes: the reader goes away first
          },
        }),
      }),
    });
    const response = await aiContext({ userId: 'u' }, () =>
      aiInteraction({}, () =>
        createTextStreamResponse({
          stream: toTextStream({
            stream: streamText({ model: tracked(mock), prompt: 'x' }).stream,
          }),
        }),
      ),
    );
    const reader = response.body!.getReader();
    await reader.read();
    await reader.cancel();
    const p = analytics.response();
    expect(p).toMatchObject({ response_status: 'cancelled', llm_call_count: 1 });
    expect(p.total_cost_usd).toBeUndefined();
  });

  // A provider-executed tool (an OpenAI MCP tool) the provider holds until the user approves it.
  const approvalContent = [
    {
      type: 'tool-call' as const,
      toolCallId: 'mcp_1',
      toolName: 'refund',
      input: '{}',
      providerExecuted: true,
      dynamic: true,
    },
    { type: 'tool-approval-request' as const, approvalId: 'ap_1', toolCallId: 'mcp_1' },
  ];

  it('pauses for approval when the provider asks to approve a tool call (generateText)', async () => {
    const analytics = setup();
    const mock = new MockLanguageModelV4({
      doGenerate: async () => ({
        content: approvalContent,
        finishReason: stop,
        usage: usage(10, 2),
        warnings: [],
      }),
    });
    await generateText({ model: tracked(mock), prompt: 'refund' });
    expect(analytics.response()).toMatchObject({
      response_status: 'paused',
      pause_reason: 'approval',
      llm_call_count: 1,
    });
  });

  it('pauses for approval on a streamed approval request inside aiInteraction', async () => {
    const analytics = setup();
    const mock = new MockLanguageModelV4({
      doStream: async () => ({
        stream: convertArrayToReadableStream([
          { type: 'stream-start', warnings: [] },
          ...approvalContent,
          { type: 'finish', finishReason: stop, usage: usage(10, 2) },
        ]),
      }),
    });
    await aiInteraction({ userId: 'u' }, async () => {
      await streamText({ model: tracked(mock), prompt: 'refund' }).consumeStream();
    });
    expect(analytics.response()).toMatchObject({
      response_status: 'paused',
      pause_reason: 'approval',
    });
  });

  it('lets a later call in the same interaction answer after an approval request', async () => {
    const analytics = setup();
    let step = 0;
    const mock = new MockLanguageModelV4({
      doGenerate: async () => ({
        content: ++step === 1 ? approvalContent : [{ type: 'text' as const, text: 'done' }],
        finishReason: stop,
        usage: usage(10, 2),
        warnings: [],
      }),
    });
    await aiInteraction({ userId: 'u' }, async () => {
      await generateText({ model: tracked(mock), prompt: 'refund' });
      await generateText({ model: tracked(mock), prompt: 'refund' });
    });
    const p = analytics.response();
    expect(p).toMatchObject({ response_status: 'success', llm_call_count: 2 });
    expect(p).not.toHaveProperty('pause_reason');
  });

  it('passes the provider-reported service tier', async () => {
    const analytics = setup();
    const mock = new MockLanguageModelV4({
      provider: 'openai.responses',
      modelId: 'gpt-4o-mini',
      doGenerate: async () => ({
        content: [{ type: 'text' as const, text: 'ok' }],
        finishReason: stop,
        usage: usage(10, 2),
        warnings: [],
        providerMetadata: { openai: { serviceTier: 'flex' } },
      }),
    });
    await aiInteraction({ userId: 'u' }, () =>
      generateText({ model: tracked(mock), prompt: 'hi' }),
    );
    expect(
      (analytics.response().usage_breakdown as Array<Record<string, unknown>>)[0]!.service_tier,
    ).toBe('flex');
  });
});

describe('retries and streams that outlive the handler', () => {
  const overloaded = () =>
    new APICallError({
      message: 'overloaded',
      url: 'x',
      requestBodyValues: {},
      statusCode: 529,
      isRetryable: true,
    });
  const ok = {
    content: [{ type: 'text' as const, text: 'ok' }],
    finishReason: stop,
    usage: usage(10, 2),
    warnings: [],
  };

  it('counts a call retried to success once, as the provider wrappers do', async () => {
    const analytics = setup({ prices: PRICES });
    let attempts = 0;
    const mock = new MockLanguageModelV4({
      modelId: 'mock-model',
      doGenerate: async () => {
        if (++attempts < 2) throw overloaded();
        return ok;
      },
    });
    await aiInteraction({ userId: 'u' }, () =>
      generateText({ model: tracked(mock), prompt: 'x', maxRetries: 1 }),
    );
    expect(attempts).toBe(2);
    expect(analytics.response()).toMatchObject({
      response_status: 'success',
      llm_call_count: 1,
      total_input_tokens: 10,
    });
    expect(analytics.response().usage_breakdown).toHaveLength(1);
  });

  it('records a call that fails on every attempt once', async () => {
    const analytics = setup();
    const mock = new MockLanguageModelV4({
      doGenerate: async () => {
        throw overloaded();
      },
    });
    await expect(
      aiInteraction({ userId: 'u' }, () =>
        generateText({ model: tracked(mock), prompt: 'x', maxRetries: 1 }),
      ),
    ).rejects.toThrow();
    expect(analytics.response()).toMatchObject({ response_status: 'error', llm_call_count: 1 });
  });

  it('ends with a returned textStream (auto-bound): one answer with tokens', async () => {
    const analytics = setup();
    const model = tracked(openai().chat('gpt-4o-mini'));
    const textStream = await aiInteraction(
      { userId: 'u' },
      () => streamText({ model, prompt: 'hi' }).textStream,
    );
    let text = '';
    for await (const t of textStream) text += t;
    expect(text).toContain('How can I help');
    expect(analytics.named('ai_response_received')).toHaveLength(1);
    expect(analytics.response()).toMatchObject({ response_status: 'success', llm_call_count: 1 });
    expect(analytics.response().total_input_tokens).toBeGreaterThan(0);
  });

  it('links a model call that runs after its interaction ended, with one warning', async () => {
    const analytics = setup();
    const model = tracked(openai().chat('gpt-4o-mini'));
    let piped!: Promise<void>;
    const warnings = await captureWarnings(async () => {
      await aiInteraction({ userId: 'u' }, () => {
        // Express style: the handler starts piping and returns nothing.
        const result = streamText({ model, prompt: 'hi' });
        piped = (async () => {
          await new Promise((r) => setTimeout(r, 5));
          await result.consumeStream();
        })();
      });
      await piped;
    });
    const answers = analytics.named('ai_response_received');
    expect(answers).toHaveLength(2);
    const [first, second] = answers;
    expect(second!.properties).toMatchObject({
      parent_interaction_id: first!.properties.interaction_id,
      llm_call_count: 1,
    });
    expect(warnings.filter((w) => w.includes('after its aiInteraction ended'))).toHaveLength(1);
  });
});

describe('provider names', () => {
  it.each([
    ['google.generative-ai', 'gcp.gemini'],
    ['google.vertex.chat', 'gcp.vertex_ai'],
    ['amazon-bedrock', 'aws.bedrock'],
    ['azure.chat', 'azure.ai.openai'],
    ['anthropic.messages', 'anthropic'],
    ['mistral.chat', 'mistral'],
  ])('maps %s to %s', async (provider, expected) => {
    const analytics = setup();
    const mock = new MockLanguageModelV4({
      provider,
      doGenerate: {
        content: [{ type: 'text', text: 'ok' }],
        finishReason: stop,
        usage: usage(1, 1),
        warnings: [],
      },
    });
    await generateText({ model: tracked(mock), prompt: 'x' });
    expect(analytics.response().primary_provider).toBe(expected);
  });
});

/* eslint-disable @typescript-eslint/no-deprecated -- tests the deprecated export */
describe('normaliseUsage', () => {
  it('accepts the v7 nested shape; all-undefined usage is unknown', () => {
    // A reported reasoning count, 0 included, is kept; it is part of outputTokens.
    expect(normaliseUsage(usage(100, 10, 40))).toEqual({
      inputTokens: 100,
      outputTokens: 10,
      reasoningTokens: 0,
      cachedInputTokens: 40,
      cacheWriteTokens: 0,
    });
    // AI SDK v5 provider usage (flat); reasoning already inside outputTokens
    expect(
      normaliseUsage({
        inputTokens: 100,
        outputTokens: 10,
        totalTokens: 110,
        reasoningTokens: 4,
        cachedInputTokens: 40,
      }),
    ).toEqual({
      inputTokens: 100,
      outputTokens: 10,
      reasoningTokens: 4,
      cachedInputTokens: 40,
      cacheWriteTokens: 0,
    });
    // generateText's result usage (v6 and v7): inputTokenDetails / outputTokenDetails
    expect(
      normaliseUsage({
        inputTokens: 100,
        inputTokenDetails: { noCacheTokens: 50, cacheReadTokens: 40, cacheWriteTokens: 10 },
        outputTokens: 10,
        outputTokenDetails: { textTokens: 6, reasoningTokens: 4 },
        totalTokens: 110,
      }),
    ).toEqual({
      inputTokens: 100,
      outputTokens: 10,
      reasoningTokens: 4,
      cachedInputTokens: 40,
      cacheWriteTokens: 10,
    });
    expect(
      normaliseUsage({
        inputTokens: undefined,
        inputTokenDetails: { noCacheTokens: 50, cacheReadTokens: 40, cacheWriteTokens: 10 },
        outputTokens: undefined,
        outputTokenDetails: { textTokens: 6, reasoningTokens: 4 },
      }),
    ).toEqual({
      inputTokens: 100,
      outputTokens: 10,
      reasoningTokens: 4,
      cachedInputTokens: 40,
      cacheWriteTokens: 10,
    });
    expect(
      normaliseUsage({ inputTokens: undefined, outputTokens: undefined, totalTokens: undefined }),
    ).toBeUndefined();
    expect(
      normaliseUsage({
        inputTokens: { noCache: 200, cacheRead: 300, cacheWrite: 500 },
        outputTokens: { total: 1 },
      }),
    ).toEqual({
      inputTokens: 1000,
      outputTokens: 1,
      cachedInputTokens: 300,
      cacheWriteTokens: 500,
    });
    expect(
      normaliseUsage({ inputTokens: { total: undefined }, outputTokens: { total: undefined } }),
    ).toBeUndefined();
    expect(normaliseUsage({})).toBeUndefined();
    expect(normaliseUsage(undefined)).toBeUndefined();
  });
});
/* eslint-enable @typescript-eslint/no-deprecated */

describe('containment: SDK failures never reach the caller', () => {
  afterEach(() => vi.restoreAllMocks());

  type Middleware = ReturnType<typeof rudderstackMiddleware>;
  type GenerateArgs = Parameters<NonNullable<Middleware['wrapGenerate']>>[0];
  type StreamArgs = Parameters<NonNullable<Middleware['wrapStream']>>[0];
  const model = { provider: 'openai', modelId: 'gpt-4o-mini' };
  const params = { prompt: [{ role: 'user', content: [{ type: 'text', text: 'hi' }] }] };
  const generate = async (doGenerate: () => Promise<unknown>): Promise<unknown> =>
    rudderstackMiddleware().wrapGenerate!({ doGenerate, model, params } as unknown as GenerateArgs);
  const stream = async (doStream: () => Promise<unknown>): Promise<unknown> =>
    rudderstackMiddleware().wrapStream!({ doStream, model, params } as unknown as StreamArgs);
  const fault = () => {
    throw new Error('sdk bug');
  };

  it('returns the provider result when interaction setup or keepMessages throws', async () => {
    setup();
    const result = { content: [{ type: 'text', text: 'ok' }], finishReason: stop };
    vi.spyOn(Interaction.prototype, 'callStarted').mockImplementation(fault);
    await expect(aiInteraction({ userId: 'u' }, () => generate(async () => result))).resolves.toBe(
      result,
    );
    vi.restoreAllMocks();
    vi.spyOn(Interaction.prototype, 'keepMessages').mockImplementation(fault);
    await expect(aiInteraction({ userId: 'u' }, () => generate(async () => result))).resolves.toBe(
      result,
    );
    const streamed = { stream: convertArrayToReadableStream([{ type: 'text-delta', delta: 'x' }]) };
    const out = (await aiInteraction({ userId: 'u' }, () => stream(async () => streamed))) as {
      stream: ReadableStream;
    };
    const parts: unknown[] = [];
    for await (const part of out.stream as unknown as AsyncIterable<unknown>) parts.push(part);
    expect(parts).toEqual([{ type: 'text-delta', delta: 'x' }]);
  });

  it('rethrows the provider error as is when recording the failure throws', async () => {
    setup();
    vi.spyOn(Interaction.prototype, 'beforeEnd').mockImplementation(fault);
    const err = new Error('provider down');
    await expect(
      aiInteraction({ userId: 'u' }, () =>
        generate(async () => {
          throw err;
        }),
      ),
    ).rejects.toBe(err);
    await expect(
      aiInteraction({ userId: 'u' }, () =>
        stream(async () => {
          throw err;
        }),
      ),
    ).rejects.toBe(err);
  });

  it('returns the provider stream untouched when stream tracking cannot be set up', async () => {
    setup();
    vi.spyOn(Interaction.prototype, 'beforeEnd').mockImplementation(fault);
    const streamed = { stream: convertArrayToReadableStream([{ type: 'text-delta', delta: 'x' }]) };
    const out = await aiInteraction({ userId: 'u' }, () => stream(async () => streamed));
    expect(out).toBe(streamed);
  });
});

describe('per-call stream timing regressions', () => {
  afterEach(() => vi.restoreAllMocks());
  it.each(['text-delta', 'reasoning-delta', 'tool-input-start'] as const)(
    'records TTFT for %s on each call',
    async (type) => {
      const analytics = setup({ emitLlmCalls: true });
      let now = Date.now();
      vi.spyOn(Date, 'now').mockImplementation(() => now);
      const middleware = rudderstackMiddleware();
      type Args = Parameters<NonNullable<typeof middleware.wrapStream>>[0];
      await aiInteraction({ userId: 'u' }, async () => {
        for (const offset of [10, 30]) {
          const start = now;
          const makeStream = () =>
            new ReadableStream({
              start(controller) {
                now = start + offset;
                controller.enqueue({ type, id: 't', delta: 'x' });
                controller.enqueue({ type: 'finish', finishReason: stop, usage: usage(1, 1) });
                controller.close();
              },
            });
          const result = await middleware.wrapStream!({
            model: { provider: 'openai', modelId: 'm' },
            params: { prompt: [] },
            doStream: async () => ({ stream: makeStream() }),
          } as unknown as Args);
          for await (const _ of result.stream as unknown as AsyncIterable<unknown>);
          now += 100;
        }
      });
      expect(
        analytics.named('ai_llm_response_received').map((e) => e.properties.time_to_first_token_ms),
      ).toEqual([10, 30]);
    },
  );

  it('ends deferred failed-call latency when the provider rejects', async () => {
    const analytics = setup({ emitLlmCalls: true });
    let now = Date.now();
    vi.spyOn(Date, 'now').mockImplementation(() => now);
    const middleware = rudderstackMiddleware();
    type Args = Parameters<NonNullable<typeof middleware.wrapGenerate>>[0];
    await aiInteraction({ userId: 'u' }, async () => {
      try {
        await middleware.wrapGenerate!({
          model: { provider: 'openai', modelId: 'm' },
          params: { prompt: [] },
          doGenerate: async () => {
            now += 10;
            throw new Error('provider failed');
          },
        } as unknown as Args);
      } catch {
        /* the app handles the provider error */
      }
      now += 100;
    });
    expect(analytics.one('ai_llm_response_received').properties.latency_ms).toBe(10);
  });
});

it.each(['error', 'cancelled', 'empty'] as const)(
  'keeps per-call TTFT for %s streams only after output',
  async (outcome) => {
    const analytics = setup({ emitLlmCalls: true });
    const middleware = rudderstackMiddleware();
    type Args = Parameters<NonNullable<typeof middleware.wrapStream>>[0];
    await aiInteraction({ userId: 'u' }, async () => {
      const stream = new ReadableStream({
        start(c) {
          if (outcome !== 'empty') c.enqueue({ type: 'text-delta', id: 't', delta: 'x' });
          if (outcome === 'error')
            c.enqueue({ type: 'error', error: new Error('provider failed') });
          if (outcome !== 'cancelled') c.close();
        },
      });
      const result = await middleware.wrapStream!({
        model: { provider: 'openai', modelId: 'm' },
        params: { prompt: [] },
        doStream: async () => ({ stream }),
      } as unknown as Args);
      const reader = result.stream.getReader();
      if (outcome === 'cancelled') {
        await reader.read();
        await reader.cancel();
      } else {
        while (!(await reader.read()).done);
      }
    });
    const props = analytics.one('ai_llm_response_received').properties;
    if (outcome === 'empty') expect(props).not.toHaveProperty('time_to_first_token_ms');
    else expect(props.time_to_first_token_ms).toBeGreaterThanOrEqual(0);
  },
);
