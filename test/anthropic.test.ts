import Anthropic from '@anthropic-ai/sdk';
import { betaZodTool } from '@anthropic-ai/sdk/helpers/beta/zod';
import { startMockLlmServer, type MockLlmServer } from '@internal/testkit';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { z } from 'zod';
import { aiInteraction } from '../src/index.ts';
import { wrapAnthropic } from '../src/anthropic/index.ts';
import { Interaction } from '../src/core/interaction.ts';
import { checkedClient, setup } from './helpers.ts';
import { otlpSpan, setupTracing } from './tracing/helpers.ts';

const SONNET = {
  inputPerMtok: 3,
  outputPerMtok: 15,
  cachedInputPerMtok: 0.3,
  cacheWritePerMtok: 3.75,
};
// Exact model names: a registered name never prices another model of the family.
const PRICES = { 'claude-sonnet-4-5': SONNET, 'claude-sonnet-4-5-cache': SONNET };
const LOOKUP_TOOL = {
  name: 'lookup_order',
  description: 'Look up an order',
  input_schema: {
    type: 'object' as const,
    properties: { orderId: { type: 'string' } },
    required: ['orderId'],
  },
};
const ask = (content: string) => [{ role: 'user' as const, content }];

let llm: MockLlmServer;
beforeAll(async () => {
  llm = await startMockLlmServer();
});
afterAll(() => llm.close());

const raw = () => new Anthropic({ apiKey: 'test', baseURL: llm.anthropicBaseUrl, maxRetries: 0 });
const client = (options?: Parameters<typeof wrapAnthropic>[1]) => wrapAnthropic(raw(), options);

describe('messages.create', () => {
  it.each([false, true])('merged_wrapper_records_tools (stream: %s)', async (stream) => {
    const analytics = setup({
      toolBreakdown: true,
      eventRules: { tools: { lookup_order: 'order_looked_up' } },
    });
    const message = {
      id: 'msg_merge_tools',
      type: 'message',
      role: 'assistant',
      model: 'claude-haiku-4-5',
      content: [{ type: 'tool_use', id: 'tool_merge', name: 'lookup_order', input: {} }],
      stop_reason: 'tool_use',
      stop_sequence: null,
      usage: { input_tokens: 20, output_tokens: 12 },
    };
    const reply = stream
      ? {
          sse: [
            {
              event: 'message_start',
              data: { type: 'message_start', message: { ...message, content: [] } },
            },
            {
              event: 'content_block_start',
              data: { type: 'content_block_start', index: 0, content_block: message.content[0] },
            },
            {
              event: 'content_block_stop',
              data: { type: 'content_block_stop', index: 0 },
            },
            {
              event: 'message_delta',
              data: {
                type: 'message_delta',
                delta: { stop_reason: 'tool_use' },
                usage: message.usage,
              },
            },
            { event: 'message_stop', data: { type: 'message_stop' } },
          ],
        }
      : { json: message };
    llm.script('anthropic.messages', reply, reply);
    await aiInteraction({ userId: 'u' }, async (i) => {
      i.recordCall({
        integration: 'tracing',
        provider: 'anthropic',
        model: message.model,
        responseId: message.id,
        inputTokens: 20,
        outputTokens: 12,
      });
      const anthropic = client();
      for (let n = 0; n < 2; n++) {
        const result = await anthropic.messages.create({
          model: message.model,
          max_tokens: 20,
          messages: ask('hi'),
          stream,
        });
        if (stream) {
          for await (const _ of result as AsyncIterable<unknown>) {
            // Consume the stream through its terminal event.
          }
        }
      }
    });
    expect(analytics.response()).toMatchObject({
      llm_call_count: 1,
      tool_call_count: 1,
      tool_breakdown: [{ tool_name: 'lookup_order', call_count: 1 }],
    });
    expect(analytics.named('order_looked_up')).toHaveLength(1);
  });

  it('normalises cache tokens into input tokens and prices cache reads and writes', async () => {
    const analytics = setup({ prices: PRICES });
    const anthropic = client();
    const message = await aiInteraction({ userId: 'u' }, () =>
      anthropic.messages.create({
        model: 'claude-sonnet-4-5-cache',
        max_tokens: 100,
        messages: ask('Where is order 1234?'),
        tools: [LOOKUP_TOOL],
      }),
    );
    const u = message.usage;
    const p = analytics.response();
    expect(p).toMatchObject({
      total_input_tokens: u.input_tokens + 1000 + 200,
      total_cached_input_tokens: 1000,
      total_output_tokens: u.output_tokens,
      tool_call_count: 1,
      finish_reason: 'tool_use',
      primary_provider: 'anthropic',
      primary_model: 'claude-sonnet-4-5-cache',
    });
    expect(analytics.integrations()).toEqual(['anthropic', 'anthropic']);
    expect(p.total_cost_usd).toBeCloseTo(
      (u.input_tokens * 3 + 1000 * 0.3 + 200 * 3.75 + u.output_tokens * 15) / 1e6,
      10,
    );
  });

  it('reports an answer cut off at max_tokens as incomplete with error_type length', async () => {
    const analytics = setup();
    llm.script('anthropic.messages', {
      json: {
        id: 'msg_cap',
        type: 'message',
        role: 'assistant',
        model: 'claude-haiku-4-5',
        content: [{ type: 'text', text: 'Once upon' }],
        stop_reason: 'max_tokens',
        stop_sequence: null,
        usage: { input_tokens: 5, output_tokens: 2 },
      },
    });
    await aiInteraction({ userId: 'u' }, () =>
      client().messages.create({ model: 'claude-haiku-4-5', max_tokens: 2, messages: ask('hi') }),
    );
    expect(analytics.response()).toMatchObject({
      response_status: 'incomplete',
      error_type: 'length',
      finish_reason: 'max_tokens',
    });
  });

  it('sends requested_model only when another model served the request', async () => {
    const analytics = setup();
    const message = (model: string) => ({
      json: {
        id: `msg_${model}`,
        type: 'message',
        role: 'assistant',
        model,
        content: [{ type: 'text', text: 'Hi' }],
        stop_reason: 'end_turn',
        stop_sequence: null,
        usage: { input_tokens: 5, output_tokens: 1 },
      },
    });
    llm.script('anthropic.messages', message('claude-haiku-4-5-20251001'), message('claude-x'));
    await aiInteraction({ userId: 'u' }, async () => {
      for (let i = 0; i < 2; i++)
        await client().messages.create({
          model: 'claude-haiku-4-5',
          max_tokens: 2,
          messages: ask('hi'),
        });
    });
    const entries = analytics.response().usage_breakdown as Array<Record<string, unknown>>;
    expect(entries.map((u) => u.requested_model)).toEqual([undefined, 'claude-haiku-4-5']);
  });

  it('sends requested_model on a streamed call only when another model served it', async () => {
    const analytics = setup({ emitLlmCalls: true });
    const stream = (model: string) => ({
      sse: [
        {
          event: 'message_start',
          data: {
            type: 'message_start',
            message: {
              id: `msg_${model}`,
              type: 'message',
              role: 'assistant',
              model,
              content: [],
              stop_reason: null,
              stop_sequence: null,
              usage: { input_tokens: 5, output_tokens: 1 },
            },
          },
        },
        {
          event: 'message_delta',
          data: {
            type: 'message_delta',
            delta: { stop_reason: 'end_turn', stop_sequence: null },
            usage: { output_tokens: 1 },
          },
        },
        { event: 'message_stop', data: { type: 'message_stop' } },
      ],
    });
    llm.script('anthropic.messages', stream('claude-haiku-4-5-20251001'), stream('claude-x'));
    await aiInteraction({ userId: 'u' }, async () => {
      for (let i = 0; i < 2; i++) {
        const s = await client().messages.create({
          model: 'claude-haiku-4-5',
          max_tokens: 2,
          messages: ask('hi'),
          stream: true,
        });
        for await (const _ of s);
      }
    });
    expect(
      analytics.named('ai_llm_response_received').map((e) => e.properties.requested_model),
    ).toEqual([undefined, 'claude-haiku-4-5']);
    const entries = analytics.response().usage_breakdown as Array<Record<string, unknown>>;
    expect(entries.map((u) => u.requested_model)).toEqual([undefined, 'claude-haiku-4-5']);
  });

  it('returns the raw stream, untracked, when wrapping it fails', async () => {
    setup();
    const spy = vi.spyOn(Interaction.prototype, 'beforeEnd').mockImplementation(() => {
      throw new Error('tracking bug');
    });
    try {
      const kinds: string[] = [];
      await aiInteraction({ userId: 'u' }, async () => {
        const stream = await client().messages.create({
          model: 'claude-haiku-4-5',
          max_tokens: 10,
          messages: ask('hi'),
          stream: true,
        });
        for await (const e of stream) kinds.push(e.type);
      });
      expect(kinds.at(-1)).toBe('message_stop');
    } finally {
      spy.mockRestore();
    }
  });

  it('records a streamed message', async () => {
    const analytics = setup({ prices: PRICES });
    const anthropic = client();
    const kinds: string[] = [];
    await aiInteraction({ userId: 'u' }, async () => {
      const stream = await anthropic.messages.create({
        model: 'claude-sonnet-4-5-cache',
        max_tokens: 100,
        messages: ask('hi'),
        stream: true,
      });
      for await (const e of stream) kinds.push(e.type);
    });
    expect(kinds.at(-1)).toBe('message_stop');
    const p = analytics.response();
    expect(p.total_cached_input_tokens).toBe(1000);
    expect(p.total_output_tokens).toBeGreaterThan(1);
    expect(p.finish_reason).toBe('end_turn');
    expect(p.total_cost_usd).toBeGreaterThan(0);
    expect(p.time_to_first_token_ms).toBeGreaterThanOrEqual(0);
  });

  it('keeps a stream abandoned early unpriced', async () => {
    const analytics = setup({ prices: PRICES });
    const anthropic = client();
    const stream = await anthropic.messages.create({
      model: 'claude-sonnet-4-5',
      max_tokens: 100,
      messages: ask('hi'),
      stream: true,
    });
    for await (const _ of stream) break;
    const p = analytics.response();
    expect(p.response_status).toBe('cancelled');
    expect(p.total_cost_usd).toBeUndefined();
    expect(p.total_input_tokens).toBeGreaterThan(0);
  });

  it('records an API error and rethrows it unchanged', async () => {
    const analytics = setup();
    const anthropic = client();
    await expect(
      aiInteraction({ userId: 'u' }, () =>
        anthropic.messages.create({
          model: 'claude-overloaded',
          max_tokens: 1,
          messages: ask('hi'),
        }),
      ),
    ).rejects.toMatchObject({ status: 529 });
    expect(analytics.response()).toMatchObject({
      response_status: 'error',
      error_type: 'api_error',
    });
  });

  it('counts tool uses once when an APIPromise is consumed twice', async () => {
    const analytics = setup();
    const anthropic = client();
    await aiInteraction({ userId: 'u' }, async () => {
      const pending = anthropic.messages.create({
        model: 'claude-sonnet-4-5',
        max_tokens: 10,
        messages: ask('order 1234'),
        tools: [LOOKUP_TOOL],
      });
      await pending.withResponse();
      await pending;
    });
    expect(analytics.response()).toMatchObject({ llm_call_count: 1, tool_call_count: 1 });
  });

  it('counts a repeated response once', async () => {
    const analytics = setup();
    const anthropic = client();
    const message = await anthropic.unwrapped.messages.create({
      model: 'claude-sonnet-4-5',
      max_tokens: 1,
      messages: ask('hi'),
    });
    await aiInteraction({ userId: 'u' }, (i) => {
      i.recordCall({
        provider: 'anthropic',
        model: message.model,
        responseId: message.id,
        inputTokens: 1,
        outputTokens: 1,
      });
      i.recordCall({
        provider: 'anthropic',
        model: message.model,
        responseId: message.id,
        inputTokens: 1,
        outputTokens: 1,
      });
    });
    expect(analytics.response().llm_call_count).toBe(1);
  });
});

describe('helpers built on create()', () => {
  it('tracks messages.stream()', async () => {
    const analytics = setup({ prices: PRICES });
    const anthropic = client();
    const text = await aiInteraction({ userId: 'u' }, async () => {
      const stream = anthropic.messages.stream({
        model: 'claude-sonnet-4-5',
        max_tokens: 100,
        messages: ask('hi'),
      });
      let out = '';
      stream.on('text', (t) => (out += t));
      await stream.finalMessage();
      return out;
    });
    expect(text).toContain('How can I help');
    expect(analytics.integrations()).toEqual(['anthropic', 'anthropic']);
    const p = analytics.response();
    expect(p.llm_call_count).toBe(1);
    expect(p.finish_reason).toBe('end_turn');
    expect(p.total_cost_usd).toBeGreaterThan(0);
  });

  it('tracks messages.stream() iterated outside an interaction as an orphan event', async () => {
    const analytics = setup();
    const types: string[] = [];
    for await (const e of client().messages.stream({
      model: 'claude-sonnet-4-5',
      max_tokens: 100,
      messages: ask('hi'),
    }))
      types.push(e.type);
    expect(types.at(-1)).toBe('message_stop');
    expect(analytics.response()).toMatchObject({ trigger: 'system', response_status: 'success' });
  });

  it('keeps messages.stream() abandoned early unpriced, with tokens', async () => {
    const analytics = setup({ prices: PRICES });
    const anthropic = client();
    await aiInteraction({ userId: 'u' }, async () => {
      for await (const _ of anthropic.messages.stream({
        model: 'claude-sonnet-4-5',
        max_tokens: 100,
        messages: ask('hi'),
      }))
        break;
    });
    const p = analytics.response();
    expect(p.llm_call_count).toBe(1);
    expect(p.total_cost_usd).toBeUndefined();
    expect(p.total_input_tokens).toBeGreaterThan(0);
  });

  it('records the real error of a failing messages.stream()', async () => {
    const analytics = setup();
    const anthropic = client();
    await expect(
      aiInteraction({ userId: 'u' }, () =>
        anthropic.messages
          .stream({ model: 'claude-rate-limit', max_tokens: 1, messages: ask('hi') })
          .finalMessage(),
      ),
    ).rejects.toBeInstanceOf(Anthropic.RateLimitError);
    expect(analytics.response()).toMatchObject({
      response_status: 'error',
      error_type: 'rate_limit',
    });
  });

  it('tracks messages.parse() and beta.messages.create()', async () => {
    const analytics = setup();
    const anthropic = client();
    await aiInteraction({ userId: 'u' }, async () => {
      await anthropic.messages.parse({
        model: 'claude-sonnet-4-5',
        max_tokens: 10,
        messages: ask('hi'),
      });
      await anthropic.beta.messages.create({
        model: 'claude-sonnet-4-5',
        max_tokens: 10,
        messages: ask('hi'),
      });
    });
    expect(analytics.response().llm_call_count).toBe(2);
  });

  function toolRunnerReply(id: string, content: unknown[], stopReason: string) {
    return {
      json: {
        id,
        type: 'message',
        role: 'assistant',
        model: 'claude-haiku-4-5',
        content,
        stop_reason: stopReason,
        stop_sequence: null,
        usage: { input_tokens: 20, output_tokens: 12 },
      },
    };
  }

  it('tracks the beta tool runner', async () => {
    const analytics = setup();
    const lookupOrder = betaZodTool({
      name: 'lookup_order',
      description: 'Look up an order.',
      inputSchema: z.object({ order_id: z.string() }),
      run: () => 'shipped',
    });
    llm.script(
      'anthropic.messages',
      toolRunnerReply(
        'msg_r1',
        [{ type: 'tool_use', id: 'toolu_r', name: 'lookup_order', input: { order_id: '7' } }],
        'tool_use',
      ),
      toolRunnerReply('msg_r2', [{ type: 'text', text: 'It shipped.' }], 'end_turn'),
    );
    const final = await aiInteraction({ userId: 'u' }, () =>
      client()
        .beta.messages.toolRunner({
          model: 'claude-haiku-4-5',
          max_tokens: 100,
          tools: [lookupOrder],
          messages: ask('7?'),
        })
        .runUntilDone(),
    );
    expect(final.content[0]).toMatchObject({ type: 'text', text: 'It shipped.' });
    expect(analytics.response()).toMatchObject({ llm_call_count: 2, tool_call_count: 1 });
  });

  it.skipIf(!('openTelemetry' in Anthropic.prototype)).each([
    { mode: 'off', captureContent: false, keepResults: false },
    { mode: 'messages only', captureContent: { spans: { messages: true } }, keepResults: false },
    { mode: 'tools only', captureContent: { spans: { toolCalls: true } }, keepResults: true },
    { mode: 'all', captureContent: true, keepResults: true },
  ])('gates native Anthropic tool results in exported spans: $mode', async (policy) => {
    setup({ global: false });
    const { provider, messages } = setupTracing({ captureContent: policy.captureContent });
    const anthropic = raw().withOptions({
      openTelemetry: {
        tracerProvider: provider,
        traces: { enabled: true, contentMode: 'content' },
      },
    });
    const lookupOrder = betaZodTool({
      name: 'lookup_order',
      description: 'Look up an order.',
      inputSchema: z.object({ order_id: z.string() }),
      run: ({ order_id }) => {
        if (order_id === 'error') throw new Error('Missing order for error@example.com');
        if (order_id === 'empty') return [];
        return 'Order shipped to customer@example.com';
      },
    });
    const outcomes = [
      { id: 'success', status: 1, content: [{ type: 'text', text: 'Order shipped to [email]' }] },
      {
        id: 'error',
        status: 2,
        content: [{ type: 'text', text: 'Error: Missing order for [email]' }],
      },
      { id: 'empty', status: 1, content: [] },
    ];
    llm.script(
      'anthropic.messages',
      toolRunnerReply(
        'msg_tool_calls',
        outcomes.map(({ id }) => ({
          type: 'tool_use',
          id: `toolu_${id}`,
          name: lookupOrder.name,
          input: { order_id: id },
        })),
        'tool_use',
      ),
      toolRunnerReply('msg_tool_done', [{ type: 'text', text: 'Done.' }], 'end_turn'),
    );
    try {
      await anthropic.beta.messages
        .toolRunner({
          model: 'claude-haiku-4-5',
          max_tokens: 100,
          tools: [lookupOrder],
          messages: ask('Look up orders.'),
        })
        .runUntilDone();
      await provider.forceFlush();
    } finally {
      await provider.shutdown();
    }

    const toolSpans = messages
      .map(otlpSpan)
      .filter(({ attributes }) =>
        attributes.some(
          ({ key, value }) =>
            key === 'gen_ai.operation.name' &&
            'stringValue' in value &&
            value.stringValue === 'execute_tool',
        ),
      );
    expect(toolSpans).toHaveLength(outcomes.length);
    for (const { id, status, content } of outcomes) {
      const toolSpan = toolSpans.find(({ attributes }) =>
        attributes.some(
          ({ key, value }) =>
            key === 'gen_ai.tool.call.id' &&
            'stringValue' in value &&
            value.stringValue === `toolu_${id}`,
        ),
      );
      expect(toolSpan?.status.code).toBe(status);
      const result = toolSpan?.attributes.find(
        ({ key }) => key === 'anthropic.tool_result.content',
      );
      expect(result?.value).toEqual(
        policy.keepResults ? { stringValue: JSON.stringify(content) } : undefined,
      );
    }
  });
});

describe('parity rules', () => {
  const blocks = [
    { type: 'server_tool_use', id: 'srvtoolu_1', name: 'web_search', input: { query: 'x' } },
    { type: 'mcp_tool_use', id: 'mcptoolu_1', name: 'lookup', server_name: 's', input: {} },
    { type: 'tool_use', id: 'toolu_1', name: 'lookup_order', input: {} },
  ];
  const message = {
    id: 'msg_tools',
    type: 'message',
    role: 'assistant',
    model: 'claude-haiku-4-5',
    content: blocks,
    stop_reason: 'tool_use',
    stop_sequence: null,
    usage: {
      input_tokens: 20,
      output_tokens: 12,
      cache_read_input_tokens: 0,
      cache_creation_input_tokens: 0,
    },
  };

  const named = [
    { tool_name: 'lookup_order', call_count: 1 },
    { tool_name: 'web_search', call_count: 1 },
    { tool_name: 'lookup', mcp_server: 's', call_count: 1 },
  ];
  const streamed = [
    { tool_name: 'lookup_order', call_count: 1 },
    { tool_name: 'web_search', call_count: 1 },
    { tool_name: 'lookup', mcp_server: 's', call_count: 1 },
  ];

  it('counts client, server and MCP tool uses', async () => {
    const analytics = setup({ toolBreakdown: true });
    llm.script('anthropic.messages', { json: message });
    await aiInteraction({ userId: 'u' }, () =>
      client().messages.create({ model: 'claude-haiku-4-5', max_tokens: 10, messages: ask('hi') }),
    );
    expect(analytics.response().tool_call_count).toBe(3);
    expect(analytics.response().tool_breakdown).toEqual(named);
  });

  it('takes tool outcomes from the tool_result blocks the next request sends back', async () => {
    const analytics = setup({ toolBreakdown: true });
    const toolUse = (id: string) => ({ type: 'tool_use', id, name: 'lookup_order', input: {} });
    llm.script(
      'anthropic.messages',
      { json: { ...message, id: 'msg_a', content: [toolUse('toolu_a'), toolUse('toolu_b')] } },
      { json: { ...message, id: 'msg_b', content: [toolUse('toolu_c')] } },
      { json: { ...message, id: 'msg_c', content: [{ type: 'text', text: 'done' }] } },
    );
    const result = (id: string, isError?: boolean) => ({
      type: 'tool_result' as const,
      tool_use_id: id,
      content: 'x',
      ...(isError === undefined ? {} : { is_error: isError }),
    });
    await aiInteraction({ userId: 'u' }, async () => {
      const anthropic = client();
      const create = (content: ReturnType<typeof result>[]) =>
        anthropic.messages.create({
          model: 'claude-haiku-4-5',
          max_tokens: 10,
          messages: [...ask('hi'), { role: 'user', content }],
        });
      // toolu_old is from an earlier turn: not this answer's call
      await create([result('toolu_old', true)]);
      await create([result('toolu_a', true), result('toolu_b')]);
      await create([result('toolu_a', true), result('toolu_b'), result('toolu_c', false)]);
    });
    expect(analytics.response()).toMatchObject({
      tool_call_count: 3,
      tool_breakdown: [{ tool_name: 'lookup_order', call_count: 3, error_count: 1 }],
    });
  });

  it('counts streamed client, server and MCP tool uses', async () => {
    const analytics = setup({ toolBreakdown: true });
    llm.script('anthropic.messages', {
      sse: [
        {
          event: 'message_start',
          data: { type: 'message_start', message: { ...message, content: [], stop_reason: null } },
        },
        ...blocks.flatMap((block, index) => [
          {
            event: 'content_block_start',
            data: { type: 'content_block_start', index, content_block: block },
          },
          { event: 'content_block_stop', data: { type: 'content_block_stop', index } },
        ]),
        {
          event: 'message_delta',
          data: {
            type: 'message_delta',
            delta: { stop_reason: 'tool_use', stop_sequence: null },
            usage: { output_tokens: 12 },
          },
        },
        { event: 'message_stop', data: { type: 'message_stop' } },
      ],
    });
    await aiInteraction({ userId: 'u' }, async () => {
      const stream = await client().messages.create({
        model: 'claude-haiku-4-5',
        max_tokens: 10,
        messages: ask('hi'),
        stream: true,
      });
      for await (const _ of stream);
    });
    expect(analytics.response()).toMatchObject({ tool_call_count: 3, response_status: 'success' });
    expect(analytics.response().tool_breakdown).toEqual(streamed);
  });

  it('reports a stream that ends without message_stop as api_error, keeping its tokens unpriced', async () => {
    const analytics = setup({ prices: { 'claude-haiku-4-5': SONNET } });
    llm.script('anthropic.messages', {
      sse: [
        {
          event: 'message_start',
          data: { type: 'message_start', message: { ...message, content: [], stop_reason: null } },
        },
        {
          event: 'content_block_start',
          data: { type: 'content_block_start', index: 0, content_block: blocks[2] },
        },
      ],
    });
    await aiInteraction({ userId: 'u' }, async () => {
      const stream = await client().messages.create({
        model: 'claude-haiku-4-5',
        max_tokens: 10,
        messages: ask('hi'),
        stream: true,
      });
      for await (const _ of stream);
    });
    const response = analytics.response();
    expect(response).toMatchObject({
      response_status: 'error',
      error_type: 'api_error',
      tool_call_count: 1,
      total_input_tokens: 20,
      total_output_tokens: 12,
    });
    expect(response).not.toHaveProperty('total_cost_usd');
  });

  it('keeps message_start and message_delta usage when the stream then fails', async () => {
    const analytics = setup({ prices: { 'claude-haiku-4-5': SONNET }, emitLlmCalls: true });
    llm.script('anthropic.messages', {
      sse: [
        {
          event: 'message_start',
          data: {
            type: 'message_start',
            message: {
              ...message,
              content: [],
              stop_reason: null,
              usage: {
                input_tokens: 20,
                output_tokens: 1,
                cache_read_input_tokens: 5,
                cache_creation_input_tokens: 3,
              },
            },
          },
        },
        {
          event: 'message_delta',
          data: {
            type: 'message_delta',
            delta: { stop_reason: null, stop_sequence: null },
            usage: { output_tokens: 12 },
          },
        },
        {
          event: 'error',
          data: { type: 'error', error: { type: 'overloaded_error', message: 'Overloaded' } },
        },
      ],
    });
    await aiInteraction({ userId: 'u' }, async () => {
      const stream = await client().messages.create({
        model: 'claude-haiku-4-5',
        max_tokens: 10,
        messages: ask('hi'),
        stream: true,
      });
      await expect(async () => {
        for await (const _ of stream);
      }).rejects.toThrow();
    });
    expect(analytics.one('ai_llm_response_received').properties).toMatchObject({
      error_type: 'api_error',
      input_tokens: 28,
      output_tokens: 12,
      cached_input_tokens: 5,
      cache_write_tokens: 3,
    });
    expect(analytics.response()).toMatchObject({
      response_status: 'error',
      llm_call_count: 1,
      total_input_tokens: 28,
      total_output_tokens: 12,
    });
  });

  it('counts a messages.stream() the app breaks out of as a cancelled call', async () => {
    const analytics = setup();
    await aiInteraction({ userId: 'u' }, async () => {
      for await (const _ of client().messages.stream({
        model: 'claude-haiku-4-5',
        max_tokens: 10,
        messages: ask('hi'),
      }))
        break;
    });
    expect(analytics.response()).toMatchObject({ response_status: 'cancelled', llm_call_count: 1 });
  });
});

describe('setup', () => {
  it.each([
    ['aws.bedrock', 'global.anthropic.claude-sonnet-4-5-20250929-v1:0'],
    ['gcp.vertex_ai', 'claude-sonnet-4-5@20250929'],
  ])('prices Anthropic cloud clients with provider %s', async (provider, model) => {
    const analytics = setup({ prices: PRICES });
    llm.script('anthropic.messages', {
      json: {
        id: `msg_${provider}`,
        type: 'message',
        role: 'assistant',
        model,
        content: [{ type: 'text', text: 'done' }],
        stop_reason: 'end_turn',
        usage: { input_tokens: 100, output_tokens: 10 },
      },
    });
    await client({ provider }).messages.create({ model, max_tokens: 10, messages: ask('hi') });
    expect(analytics.response()).toMatchObject({
      primary_provider: provider,
      primary_model: 'claude-sonnet-4-5',
    });
    expect(analytics.response().total_cost_usd).toBeGreaterThan(0);
  });

  it('uses the adapter client and provider label', async () => {
    setup({ global: false });
    const analytics = checkedClient();
    const anthropic = client({ analytics, provider: 'aws.bedrock' });
    await anthropic.messages.create({
      model: 'claude-sonnet-4-5',
      max_tokens: 1,
      messages: ask('hi'),
    });
    expect(analytics.response().primary_provider).toBe('aws.bedrock');
  });

  it('leaves the original client untouched and reachable', () => {
    const original = raw();
    const wrapped = wrapAnthropic(original);
    expect(wrapped.unwrapped).toBe(original);
    expect(wrapped.messages).toBe(wrapped.messages);
    expect(wrapped.apiKey).toBe('test');
  });

  it('tracks clients made with withOptions()', async () => {
    const analytics = setup();
    const anthropic = client().withOptions({ timeout: 5000 });
    await aiInteraction({ userId: 'u' }, () =>
      anthropic.messages.create({
        model: 'claude-sonnet-4-5',
        max_tokens: 10,
        messages: ask('hi'),
      }),
    );
    expect(analytics.response().llm_call_count).toBe(1);
  });
});

describe('cache writes and partial usage', () => {
  // 1-hour cache writes cost 2x input, 5-minute ones 1.25x.
  const PRICE_1H = { ...SONNET, cacheWrite1hPerMtok: 6 };

  it.each([false, true])(
    'prices 1-hour cache writes at their own rate (stream: %s)',
    async (stream) => {
      const analytics = setup({ prices: { 'claude-sonnet-4-5-cache-1h': PRICE_1H } });
      const anthropic = client();
      let input = 0;
      let output = 0;
      await aiInteraction({ userId: 'u' }, async () => {
        if (!stream) {
          const m = await anthropic.messages.create({
            model: 'claude-sonnet-4-5-cache-1h',
            max_tokens: 10,
            messages: ask('hi'),
          });
          input = m.usage.input_tokens;
          output = m.usage.output_tokens;
          return;
        }
        const s = await anthropic.messages.create({
          model: 'claude-sonnet-4-5-cache-1h',
          max_tokens: 10,
          messages: ask('hi'),
          stream: true,
        });
        for await (const e of s) {
          if (e.type === 'message_start') input = e.message.usage.input_tokens;
          if (e.type === 'message_delta') output = e.usage.output_tokens;
        }
      });
      expect(analytics.response().total_cost_usd).toBeCloseTo(
        (input * 3 + 1000 * 0.3 + 200 * 6 + output * 15) / 1e6,
        10,
      );
    },
  );

  it('keeps cache counts when message_delta carries input_tokens without them', async () => {
    const analytics = setup({ prices: PRICES });
    llm.script('anthropic.messages', {
      sse: [
        {
          event: 'message_start',
          data: {
            type: 'message_start',
            message: {
              id: 'msg_partial',
              type: 'message',
              role: 'assistant',
              model: 'claude-sonnet-4-5',
              content: [],
              stop_reason: null,
              stop_sequence: null,
              usage: { input_tokens: 10, cache_read_input_tokens: 1000, output_tokens: 1 },
            },
          },
        },
        {
          event: 'message_delta',
          data: {
            type: 'message_delta',
            delta: { stop_reason: 'end_turn', stop_sequence: null },
            usage: { input_tokens: 10, output_tokens: 5 },
          },
        },
        { event: 'message_stop', data: { type: 'message_stop' } },
      ],
    });
    await aiInteraction({ userId: 'u' }, async () => {
      const s = await client().messages.create({
        model: 'claude-sonnet-4-5',
        max_tokens: 10,
        messages: ask('hi'),
        stream: true,
      });
      for await (const _ of s);
    });
    expect(analytics.response()).toMatchObject({
      total_input_tokens: 1010,
      total_cached_input_tokens: 1000,
      total_output_tokens: 5,
    });
  });
});

describe('service tier and server tools', () => {
  const usage = (extra: Record<string, unknown>) => ({
    input_tokens: 10,
    output_tokens: 5,
    cache_read_input_tokens: 0,
    cache_creation_input_tokens: 0,
    ...extra,
  });
  const reply = (u: Record<string, unknown>) => ({
    id: 'msg_tier',
    type: 'message',
    role: 'assistant',
    model: 'claude-sonnet-4-5',
    content: [{ type: 'text', text: 'ok' }],
    stop_reason: 'end_turn',
    stop_sequence: null,
    usage: u,
  });
  const run = async (stream: boolean, u: Record<string, unknown>) => {
    const analytics = setup();
    if (stream) {
      llm.script('anthropic.messages', {
        sse: [
          {
            event: 'message_start',
            data: {
              type: 'message_start',
              message: { ...reply(usage({ service_tier: u.service_tier })), content: [] },
            },
          },
          {
            event: 'message_delta',
            data: {
              type: 'message_delta',
              delta: { stop_reason: 'end_turn', stop_sequence: null },
              usage: usage(u),
            },
          },
          { event: 'message_stop', data: { type: 'message_stop' } },
        ],
      });
    } else llm.script('anthropic.messages', { json: reply(usage(u)) });
    await aiInteraction({ userId: 'u' }, async () => {
      const r = await client().messages.create({
        model: 'claude-sonnet-4-5',
        max_tokens: 10,
        messages: ask('hi'),
        ...(stream ? { stream: true as const } : {}),
      });
      if (stream) for await (const _ of r as AsyncIterable<unknown>);
    });
    return (analytics.response().usage_breakdown as Array<Record<string, unknown>>)[0];
  };

  it.each([false, true])(
    'reports the service tier and server tool calls by kind (stream: %s)',
    async (stream) => {
      const entry = await run(stream, {
        service_tier: 'batch',
        server_tool_use: {
          web_search_requests: 2,
          web_fetch_requests: 1,
          code_execution_requests: 1,
        },
      });
      expect(entry).toMatchObject({ service_tier: 'batch', server_tool_call_count: 4 });
    },
  );

  it.each([false, true])('reports fast mode as the fast tier (stream: %s)', async (stream) => {
    const entry = await run(stream, { service_tier: 'standard', speed: 'fast' });
    expect(entry).toMatchObject({ service_tier: 'fast' });
  });
});

describe('a stream the handler returns', () => {
  it('keeps messages.stream() working and the answer open until it is read', async () => {
    const analytics = setup({ prices: PRICES });
    const anthropic = client();
    const stream = await aiInteraction({ userId: 'u' }, () =>
      anthropic.messages.stream({
        model: 'claude-sonnet-4-5',
        max_tokens: 100,
        messages: ask('hi'),
      }),
    );
    const message = await stream.finalMessage();
    expect(message.content.length).toBeGreaterThan(0);
    expect(analytics.named('ai_response_received')).toHaveLength(1);
    expect(analytics.response()).toMatchObject({ response_status: 'success', llm_call_count: 1 });
    expect(analytics.response().total_cost_usd).toBeGreaterThan(0);
  });

  it('keeps a returned create({ stream: true }) working', async () => {
    const analytics = setup({ prices: PRICES });
    const anthropic = client();
    const stream = await aiInteraction({ userId: 'u' }, () =>
      anthropic.messages.create({
        model: 'claude-sonnet-4-5',
        max_tokens: 100,
        messages: ask('hi'),
        stream: true,
      }),
    );
    expect(analytics.named('ai_response_received')).toEqual([]);
    let events = 0;
    for await (const _ of stream) events++;
    expect(events).toBeGreaterThan(2);
    expect(analytics.response()).toMatchObject({ response_status: 'success', llm_call_count: 1 });
  });
});

describe('audit Anthropic provider failures', () => {
  it.each([
    [504, 'timeout', 'timeout'],
    [429, 'error', 'rate_limit'],
    [500, 'error', 'api_error'],
  ] as const)(
    'keeps provider classification for %s after app_error',
    async (code, status, errorType) => {
      const analytics = setup();
      llm.script('anthropic.messages', {
        status: code,
        json: {
          type: 'error',
          error: {
            type: code === 429 ? 'rate_limit_error' : 'api_error',
            message: 'provider failed',
          },
        },
      });
      await aiInteraction({ userId: 'u' }, async (interaction) => {
        await expect(
          client().messages.create({ model: 'claude-opus-5', max_tokens: 2, messages: ask('hi') }),
        ).rejects.toThrow();
        // eslint-disable-next-line @typescript-eslint/no-deprecated -- supported legacy app marker
        interaction.noteOutcome('error', 'app_error');
      });
      expect(analytics.response()).toMatchObject({
        response_status: status,
        error_type: errorType,
      });
    },
  );

  it.each([
    ['anthropic.claude-haiku-4-5-20251001-v1:0', 'aws.bedrock'],
    ['us.anthropic.claude-opus-5', 'aws.bedrock'],
    ['claude-haiku-4-5@20251001', 'gcp.vertex_ai'],
  ])(
    'canonicalizes deployed model %s without changing returned messages',
    async (model, provider) => {
      const canonical = model.includes('opus') ? 'claude-opus-5' : 'claude-haiku-4-5';
      const analytics = setup({
        emitLlmCalls: true,
        prices: { [canonical]: { ...SONNET, provider } },
      });
      llm.script('anthropic.messages', {
        json: {
          id: 'msg_cloud',
          type: 'message',
          role: 'assistant',
          model,
          content: [{ type: 'text', text: 'Hi' }],
          stop_reason: 'end_turn',
          stop_sequence: null,
          usage: { input_tokens: 5, output_tokens: 1 },
        },
      });
      const response = await aiInteraction({ userId: 'u' }, () =>
        client({ provider }).messages.create({ model: model, max_tokens: 2, messages: ask('hi') }),
      );
      expect(response.model).toBe(model);
      expect(analytics.response()).toMatchObject({
        primary_model: canonical,
        primary_provider: provider,
        usage_breakdown: [expect.objectContaining({ model: canonical })],
      });
      expect(analytics.response().total_cost_usd).toBeCloseTo(0.00003, 8);
      expect(analytics.one('ai_llm_response_received').properties.model).toBe(canonical);
    },
  );
});
