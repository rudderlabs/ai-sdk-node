import { startMockLlmServer, type MockLlmServer } from '@internal/testkit';
import OpenAI from 'openai';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { aiInteraction, errorTypeForError, startInteraction } from '../src/index.ts';
import { markRecorded } from '../src/core/errors.ts';
import { wrapOpenAI } from '../src/openai/index.ts';
import { checkedClient, setup } from './helpers.ts';

const PRICES = {
  'gpt-4o-mini': { inputPerMtok: 0.15, outputPerMtok: 0.6, cachedInputPerMtok: 0.075 },
  'gpt-4o-mini-cache': { inputPerMtok: 0.15, outputPerMtok: 0.6, cachedInputPerMtok: 0.075 },
  'gpt-4.1': { inputPerMtok: 2, outputPerMtok: 8, cachedInputPerMtok: 0.5 },
};

const LOOKUP_TOOL = {
  type: 'function' as const,
  function: {
    name: 'lookup_order',
    description: 'Look up an order',
    parameters: {
      type: 'object',
      properties: { orderId: { type: 'string' } },
      required: ['orderId'],
    },
  },
};
const ask = (content: string) => [{ role: 'user' as const, content }];

let llm: MockLlmServer;
beforeAll(async () => {
  llm = await startMockLlmServer();
});
afterAll(() => llm.close());

const raw = () => new OpenAI({ apiKey: 'test', baseURL: llm.openaiBaseUrl, maxRetries: 0 });
const client = (options?: Parameters<typeof wrapOpenAI>[1]) => wrapOpenAI(raw(), options);
const lastBody = () => llm.requests.at(-1)!.body!;

describe('chat.completions.create', () => {
  it('records usage, cache, tool calls and cost inside an interaction', async () => {
    const analytics = setup({ prices: PRICES });
    const openai = client();
    const result = await aiInteraction({ userId: 'user_42', conversationId: 'conv_1' }, () =>
      openai.chat.completions.create({
        model: 'gpt-4o-mini-cache',
        messages: ask('Where is order 1234?'),
        tools: [LOOKUP_TOOL],
      }),
    );
    expect(result.choices[0]!.message.tool_calls).toHaveLength(1);
    const p = analytics.response();
    const usage = result.usage!;
    const cached = usage.prompt_tokens_details!.cached_tokens!;
    expect(cached).toBeGreaterThan(0);
    expect(p).toMatchObject({
      primary_model: 'gpt-4o-mini-cache-2026-01-01',
      primary_provider: 'openai',
      total_input_tokens: usage.prompt_tokens,
      total_output_tokens: usage.completion_tokens,
      total_cached_input_tokens: cached,
      tool_call_count: 1,
      finish_reason: 'tool_calls',
      llm_call_count: 1,
    });
    expect(analytics.integrations()).toEqual(['openai', 'openai']);
    const expected =
      ((usage.prompt_tokens - cached) * 0.15 + cached * 0.075 + usage.completion_tokens * 0.6) /
      1e6;
    expect(p.total_cost_usd).toBeCloseTo(expected, 10);
  });

  it('uses OpenRouter usage cost and records requested versus served models', async () => {
    const analytics = setup({
      prices: { 'gpt-4o': { inputPerMtok: 99, outputPerMtok: 99 } },
      emitLlmCalls: true,
    });
    llm.script('openai.chat', {
      json: {
        id: 'or-1',
        model: 'openai/gpt-4o',
        choices: [
          { index: 0, finish_reason: 'stop', message: { role: 'assistant', content: 'ok' } },
        ],
        usage: { prompt_tokens: 100, completion_tokens: 10, cost: 0.0042 },
      },
    });
    await client({ provider: 'openrouter' }).chat.completions.create({
      model: 'openai/auto',
      messages: ask('hi'),
    });
    expect(analytics.response()).toMatchObject({
      primary_provider: 'openai',
      primary_model: 'openai/gpt-4o',
      total_cost_usd: 0.0042,
    });
    expect(
      (analytics.response().usage_breakdown as Array<Record<string, unknown>>)[0]!.requested_model,
    ).toBe('openai/auto');
    expect(analytics.one('ai_llm_response_received').properties).toMatchObject({
      provider: 'openai',
      model: 'openai/gpt-4o',
      requested_model: 'openai/auto',
      cost_usd: 0.0042,
    });
  });

  it('uses LiteLLM response-header cost once and falls back to registered pricing when invalid or blank', async () => {
    const reply = {
      id: 'litellm-1',
      model: 'openai/gpt-4o',
      choices: [{ index: 0, finish_reason: 'stop', message: { role: 'assistant', content: 'ok' } }],
      usage: { prompt_tokens: 100, completion_tokens: 10 },
    };
    const analytics = setup({
      prices: { 'gpt-4o': { inputPerMtok: 1, outputPerMtok: 2, provider: 'openai' } },
    });
    llm.script('openai.chat', {
      headers: { 'x-litellm-response-cost': '0.0123' },
      json: reply,
    });
    const pending = client({ provider: 'litellm' }).chat.completions.create({
      model: 'fallback-chain',
      messages: ask('hi'),
    });
    const { data, response } = await pending.withResponse();
    expect(response.headers.get('x-litellm-response-cost')).toBe('0.0123');
    expect((await pending).id).toBe(data.id);
    expect(analytics.response()).toMatchObject({
      llm_call_count: 1,
      primary_model: 'openai/gpt-4o',
      total_cost_usd: 0.0123,
    });
    expect(
      (analytics.response().usage_breakdown as Array<Record<string, unknown>>)[0]!.requested_model,
    ).toBe('fallback-chain');

    const fallback = setup({
      prices: { 'gpt-4o': { inputPerMtok: 1, outputPerMtok: 2, provider: 'openai' } },
    });
    llm.script('openai.chat', {
      headers: { 'x-litellm-response-cost': '-1' },
      json: { ...reply, id: 'litellm-2' },
    });
    await client({ provider: 'litellm' }).chat.completions.create({
      model: 'fallback-chain',
      messages: ask('hi'),
    });
    expect(fallback.response().total_cost_usd).toBe(0.00012);

    const blank = setup({
      prices: { 'gpt-4o': { inputPerMtok: 1, outputPerMtok: 2, provider: 'openai' } },
    });
    llm.script('openai.chat', {
      headers: { 'x-litellm-response-cost': '   ' },
      json: { ...reply, id: 'litellm-3' },
    });
    await client({ provider: 'litellm' }).chat.completions.create({
      model: 'fallback-chain',
      messages: ask('hi'),
    });
    expect(blank.response().total_cost_usd).toBe(0.00012);
  });

  it('falls back to registered pricing when OpenRouter usage cost is blank', async () => {
    const analytics = setup({
      prices: { 'gpt-4o': { inputPerMtok: 1, outputPerMtok: 2, provider: 'openai' } },
    });
    llm.script('openai.chat', {
      json: {
        id: 'or-blank-cost',
        model: 'openai/gpt-4o',
        choices: [
          { index: 0, finish_reason: 'stop', message: { role: 'assistant', content: 'ok' } },
        ],
        usage: { prompt_tokens: 100, completion_tokens: 10, cost: '' },
      },
    });
    await client({ provider: 'openrouter' }).chat.completions.create({
      model: 'openai/auto',
      messages: ask('hi'),
    });
    expect(analytics.response().total_cost_usd).toBe(0.00012);
  });

  it('injects include_usage with streamUsage: true, hides the usage chunk and leaves caller params intact', async () => {
    const analytics = setup();
    const openai = client({ streamUsage: true });
    const params = { model: 'gpt-4o-mini', messages: ask('hello'), stream: true as const };
    let text = '';
    const chunks: OpenAI.ChatCompletionChunk[] = [];
    await aiInteraction({ userId: 'u' }, async () => {
      const stream = await openai.chat.completions.create(params);
      for await (const c of stream) {
        chunks.push(c);
        text += c.choices[0]?.delta?.content ?? '';
      }
    });
    expect(text).toContain('How can I help');
    expect(chunks.every((c) => c.choices.length > 0)).toBe(true);
    expect(lastBody().stream_options).toEqual({ include_usage: true });
    expect(params).not.toHaveProperty('stream_options');
    const p = analytics.response();
    expect(p.total_input_tokens).toBeGreaterThan(0);
    expect(p.total_output_tokens).toBeGreaterThan(0);
    expect(p.finish_reason).toBe('stop');
    expect(p.time_to_first_token_ms).toBeGreaterThanOrEqual(0);
  });

  it('injects include_usage on every host by default', async () => {
    setup();
    const drain = async (o: ReturnType<typeof client>) => {
      const stream = await o.chat.completions.create({
        model: 'gpt-4o-mini',
        messages: ask('hello'),
        stream: true,
      });
      for await (const _ of stream);
      return lastBody().stream_options;
    };
    expect(await drain(client())).toEqual({ include_usage: true });
    expect(await drain(client({ streamUsage: true }))).toEqual({ include_usage: true });
    expect(await drain(client({ streamUsage: false }))).toBeUndefined();
  });

  const REJECTED = {
    status: 400,
    json: { error: { message: 'Unrecognized request argument supplied: stream_options' } },
  };

  it('resends a stream a host rejects without stream_options, then stops adding it', async () => {
    const analytics = setup();
    const openai = client();
    llm.reset();
    llm.script('openai.chat', REJECTED);
    const sent = llm.requests.length;
    await aiInteraction({ userId: 'u' }, async () => {
      const { data, response } = await openai.chat.completions
        .create({ model: 'gpt-4o-mini', messages: ask('hello'), stream: true })
        .withResponse();
      expect(response.status).toBe(200);
      for await (const _ of data);
    });
    const bodies = llm.requests.slice(sent).map((r) => r.body!);
    expect(bodies.map((b) => b.stream_options)).toEqual([{ include_usage: true }, undefined]);
    expect(analytics.response()).toMatchObject({ llm_call_count: 1, response_status: 'success' });
    // The same client no longer asks.
    const stream = await openai.chat.completions.create({
      model: 'gpt-4o-mini',
      messages: ask('hello'),
      stream: true,
    });
    for await (const _ of stream);
    expect(lastBody()).not.toHaveProperty('stream_options');
  });

  it('records a stream rejected for another reason once, with the error the caller gets', async () => {
    const analytics = setup();
    llm.reset();
    llm.script('openai.chat', REJECTED, REJECTED);
    const openai = client();
    await expect(
      aiInteraction({ userId: 'u' }, async () => {
        const stream = await openai.chat.completions.create({
          model: 'gpt-4o-mini',
          messages: ask('hello'),
          stream: true,
        });
        for await (const _ of stream);
      }),
    ).rejects.toMatchObject({ status: 400 });
    expect(analytics.response()).toMatchObject({
      llm_call_count: 1,
      response_status: 'error',
      error_type: 'invalid_request',
    });
  });

  const drainStream = async (openai: ReturnType<typeof client>) => {
    const stream = await openai.chat.completions.create({
      model: 'gpt-4o-mini',
      messages: ask('hello'),
      stream: true,
    });
    for await (const _ of stream);
  };

  it('never resends a coded rejection (a content filter, a prompt too long)', async () => {
    const analytics = setup();
    llm.reset();
    llm.script('openai.chat', {
      status: 400,
      json: { error: { message: 'Filtered', code: 'content_filter' } },
    });
    const sent = llm.requests.length;
    await expect(aiInteraction({ userId: 'u' }, () => drainStream(client()))).rejects.toMatchObject(
      { status: 400 },
    );
    expect(llm.requests.length - sent).toBe(1);
    expect(analytics.response()).toMatchObject({ llm_call_count: 1, response_status: 'error' });
  });

  it('resends a rejection naming no parameter, but keeps asking for usage', async () => {
    setup();
    llm.reset();
    // e.g. an upstream glitch behind a router: must not disable usage for the client
    llm.script('openai.chat', { status: 400, json: { error: { message: 'Provider error' } } });
    const sent = llm.requests.length;
    const openai = client();
    await drainStream(openai);
    await drainStream(openai);
    const options = llm.requests.slice(sent).map((r) => r.body!.stream_options);
    expect(options).toEqual([{ include_usage: true }, undefined, { include_usage: true }]);
  });

  it('shares a rejected host with withOptions() copies', async () => {
    setup();
    llm.reset();
    llm.script('openai.chat', REJECTED);
    const sent = llm.requests.length;
    const openai = client();
    await drainStream(openai.withOptions({ timeout: 5000 }));
    await drainStream(openai.withOptions({ timeout: 5000 }));
    const options = llm.requests.slice(sent).map((r) => r.body!.stream_options);
    expect(options).toEqual([{ include_usage: true }, undefined, undefined]);
  });

  it('never resends with streamUsage: true', async () => {
    setup();
    llm.reset();
    llm.script('openai.chat', REJECTED);
    const sent = llm.requests.length;
    const openai = client({ streamUsage: true });
    await expect(
      openai.chat.completions.create({
        model: 'gpt-4o-mini',
        messages: ask('hello'),
        stream: true,
      }),
    ).rejects.toMatchObject({ status: 400 });
    expect(llm.requests.length - sent).toBe(1);
  });

  it('never injects with streamUsage: false; usage stays unknown and unpriced', async () => {
    const analytics = setup({ prices: PRICES });
    const openai = client({ streamUsage: false });
    await aiInteraction({ userId: 'u' }, async () => {
      const stream = await openai.chat.completions.create({
        model: 'gpt-4o-mini',
        messages: ask('hello'),
        stream: true,
      });
      for await (const _ of stream);
    });
    expect(lastBody()).not.toHaveProperty('stream_options');
    expect(analytics.response()).toMatchObject({ llm_call_count: 1, response_status: 'success' });
    expect(analytics.response()).not.toHaveProperty('total_cost_usd');
  });

  it('passes the usage chunk through when the caller asked for it', async () => {
    setup();
    const openai = client();
    const chunks: OpenAI.ChatCompletionChunk[] = [];
    await aiInteraction({ userId: 'u' }, async () => {
      const stream = await openai.chat.completions.create({
        model: 'gpt-4o-mini',
        messages: ask('hello'),
        stream: true,
        stream_options: { include_usage: true },
      });
      for await (const c of stream) chunks.push(c);
    });
    expect(chunks.at(-1)!.usage).toBeTruthy();
  });

  it('ignores the empty model and id of Azure OpenAI content-filter chunks', async () => {
    const analytics = setup();
    const chunk = (extra: Record<string, unknown>) => ({
      id: 'chatcmpl-1',
      object: 'chat.completion.chunk',
      created: 1,
      model: 'gpt-4o-mini-2024-07-18',
      ...extra,
    });
    const filter = {
      choices: [],
      created: 0,
      id: '',
      model: '',
      object: '',
      prompt_filter_results: [],
    };
    llm.script('openai.chat', {
      sse: [
        { data: filter },
        { data: chunk({ choices: [{ index: 0, delta: { content: 'Hi' }, finish_reason: null }] }) },
        { data: chunk({ choices: [{ index: 0, delta: {}, finish_reason: 'stop' }] }) },
        {
          data: chunk({
            choices: [],
            usage: { prompt_tokens: 5, completion_tokens: 1, total_tokens: 6 },
          }),
        },
        { data: { ...filter, choices: [] } },
        { data: '[DONE]' },
      ],
    });
    await aiInteraction({ userId: 'u' }, async () => {
      for await (const _ of await client({ provider: 'azure.ai.openai' }).chat.completions.create({
        model: 'support-chat',
        messages: ask('hi'),
        stream: true,
      }));
    });
    expect(analytics.response()).toMatchObject({
      primary_provider: 'azure.ai.openai',
      primary_model: 'gpt-4o-mini-2024-07-18',
      total_input_tokens: 5,
    });
  });

  it('counts streamed tool calls', async () => {
    const analytics = setup();
    const openai = client();
    await aiInteraction({ userId: 'u' }, async () => {
      const stream = await openai.chat.completions.create({
        model: 'gpt-4o-mini',
        messages: ask('order 5555'),
        tools: [LOOKUP_TOOL],
        stream: true,
      });
      for await (const _ of stream);
    });
    expect(analytics.response()).toMatchObject({ tool_call_count: 1, finish_reason: 'tool_calls' });
  });

  it('marks a stream abandoned early as cancelled and leaves it unpriced', async () => {
    const analytics = setup({ prices: PRICES });
    const openai = client();
    const stream = await openai.chat.completions.create({
      model: 'gpt-4o-mini',
      messages: ask('hello'),
      stream: true,
    });
    for await (const _ of stream) break;
    const p = analytics.response();
    expect(p.response_status).toBe('cancelled');
    expect(p.trigger).toBe('system');
    expect(p.total_cost_usd).toBeUndefined();
  });

  it('records a stream aborted by the caller as cancelled', async () => {
    const analytics = setup();
    const openai = client();
    const controller = new AbortController();
    await aiInteraction({ userId: 'u' }, async () => {
      const stream = await openai.chat.completions.create(
        { model: 'gpt-hang', messages: ask('hi'), stream: true },
        { signal: controller.signal },
      );
      for await (const _ of stream) controller.abort();
    });
    expect(analytics.response()).toMatchObject({ response_status: 'cancelled', llm_call_count: 1 });
    expect(analytics.response().total_cost_usd).toBeUndefined();
  });

  it('keeps the answer open for a stream the handler returns, and never closes it', async () => {
    const analytics = setup();
    const openai = client({ streamUsage: true });
    const stream = await aiInteraction({ userId: 'u' }, () =>
      openai.chat.completions.create({ model: 'gpt-4o-mini', messages: ask('hi'), stream: true }),
    );
    expect(analytics.named('ai_response_received')).toEqual([]);
    expect(stream.controller.signal.aborted).toBe(false);
    let chunks = 0;
    for await (const _ of stream) chunks++;
    expect(chunks).toBeGreaterThan(0);
    expect(analytics.response()).toMatchObject({ llm_call_count: 1, response_status: 'success' });
    expect(analytics.response().total_input_tokens).toBeGreaterThan(0);
  });

  it('counts a stream still open when the answer ends otherwise as cancelled, without closing it', async () => {
    const analytics = setup();
    const openai = client();
    let stream!: Awaited<ReturnType<typeof openai.chat.completions.create>> & {
      controller: AbortController;
    };
    await aiInteraction({ userId: 'u' }, async () => {
      stream = await openai.chat.completions.create({
        model: 'gpt-hang',
        messages: ask('hi'),
        stream: true,
      });
      return 'done';
    });
    expect(analytics.response()).toMatchObject({ llm_call_count: 1, response_status: 'cancelled' });
    expect(stream.controller.signal.aborted).toBe(false);
    stream.controller.abort();
  });

  it('records a rate limit and rethrows the original error', async () => {
    const analytics = setup();
    const openai = client();
    await expect(
      aiInteraction({ userId: 'u' }, () =>
        openai.chat.completions.create({ model: 'gpt-rate-limit', messages: ask('hi') }),
      ),
    ).rejects.toBeInstanceOf(OpenAI.RateLimitError);
    expect(analytics.response()).toMatchObject({
      response_status: 'error',
      error_type: 'rate_limit',
    });
    expect(analytics.response()).not.toHaveProperty('total_cost_usd');
  });

  it('records an orphan failed call as its own error event', async () => {
    const analytics = setup();
    await expect(
      client().chat.completions.create({ model: 'gpt-server-error', messages: ask('hi') }),
    ).rejects.toThrow();
    expect(analytics.response()).toMatchObject({
      response_status: 'error',
      error_type: 'api_error',
      trigger: 'system',
    });
  });

  it('keeps .withResponse() working and records once', async () => {
    const analytics = setup();
    const openai = client();
    await aiInteraction({ userId: 'u' }, async () => {
      const pending = openai.chat.completions.create({ model: 'gpt-4o-mini', messages: ask('hi') });
      const { data, response } = await pending.withResponse();
      expect(data.id).toMatch(/^chatcmpl-/);
      expect(response.status).toBe(200);
      expect((await pending).id).toBe(data.id);
    });
    expect(analytics.response().llm_call_count).toBe(1);
  });

  it('keeps .asResponse() working and records once', async () => {
    const analytics = setup();
    const openai = client();
    await aiInteraction({ userId: 'u' }, async () => {
      const pending = openai.chat.completions.create({ model: 'gpt-4o-mini', messages: ask('hi') });
      const response = await pending.asResponse();
      expect(response.status).toBe(200);
      expect((await pending).id).toMatch(/^chatcmpl-/);
    });
    expect(analytics.response().llm_call_count).toBe(1);
  });

  it('counts tool calls once when an APIPromise is consumed twice', async () => {
    const analytics = setup();
    const openai = client();
    await aiInteraction({ userId: 'u' }, async () => {
      const pending = openai.chat.completions.create({
        model: 'gpt-4o-mini',
        messages: ask('order 1234'),
        tools: [LOOKUP_TOOL],
      });
      await pending.withResponse();
      await pending;
    });
    expect(analytics.response()).toMatchObject({ llm_call_count: 1, tool_call_count: 1 });
  });

  it('wraps toReadableStream() so the call is still tracked', async () => {
    const analytics = setup();
    const openai = client();
    const stream = await openai.chat.completions.create({
      model: 'gpt-4o-mini',
      messages: ask('hi'),
      stream: true,
    });
    const text = await new Response(stream.toReadableStream()).text();
    expect(text.trim().split('\n').length).toBeGreaterThan(1);
    expect(analytics.response()).toMatchObject({ response_status: 'success', llm_call_count: 1 });
  });
});

describe('helpers built on create()', () => {
  it('ends a parse() cut off at the token limit as incomplete (length), keeping the billed call', async () => {
    const analytics = setup({ prices: PRICES });
    llm.reset();
    llm.script('openai.chat', {
      json: {
        id: 'chatcmpl-len',
        object: 'chat.completion',
        created: 1,
        model: 'gpt-4o-mini',
        choices: [
          { index: 0, message: { role: 'assistant', content: '{"a": "' }, finish_reason: 'length' },
        ],
        usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 },
      },
    });
    const openai = client();
    // Outside an interaction too: the helper throws after the call was recorded.
    await expect(
      openai.chat.completions.parse({
        model: 'gpt-4o-mini',
        messages: ask('hi'),
        response_format: {
          type: 'json_schema',
          json_schema: { name: 'a', schema: { type: 'object' } },
        },
      }),
    ).rejects.toThrow(/length/);
    expect(analytics.response()).toMatchObject({
      response_status: 'incomplete',
      error_type: 'length',
      finish_reason: 'length',
      total_input_tokens: 10,
      total_output_tokens: 5,
    });
    expect(analytics.response().total_cost_usd).toBeGreaterThan(0);
  });

  it('ends a parse() marked by the X-Stainless-Helper-Method header, as early openai 7.x sends it', async () => {
    const analytics = setup();
    llm.reset();
    llm.script('openai.chat', {
      json: {
        id: 'chatcmpl-hdr',
        object: 'chat.completion',
        created: 1,
        model: 'gpt-4o-mini',
        choices: [
          { index: 0, message: { role: 'assistant', content: '{"a": "' }, finish_reason: 'length' },
        ],
        usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 },
      },
    });
    // What the lowest supported openai's parse() sends to create(): a header, no __metadata.
    await client().chat.completions.create(
      { model: 'gpt-4o-mini', messages: ask('hi') },
      { headers: { 'X-Stainless-Helper-Method': 'chat.completions.parse' } },
    );
    expect(analytics.response()).toMatchObject({
      response_status: 'incomplete',
      error_type: 'length',
      finish_reason: 'length',
    });
  });

  it('fails a filtered answer from parse() and from create()', async () => {
    const analytics = setup();
    const filtered = {
      json: {
        id: 'chatcmpl-cf',
        object: 'chat.completion',
        created: 1,
        model: 'gpt-4o-mini',
        choices: [
          {
            index: 0,
            message: { role: 'assistant', content: '' },
            finish_reason: 'content_filter',
          },
        ],
        usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 },
      },
    };
    llm.reset();
    llm.script('openai.chat', filtered, { json: { ...filtered.json, id: 'chatcmpl-cf2' } });
    const openai = client();
    const format = {
      type: 'json_schema' as const,
      json_schema: { name: 'a', schema: { type: 'object' } },
    };
    await expect(
      openai.chat.completions.parse({
        model: 'gpt-4o-mini',
        messages: ask('hi'),
        response_format: format,
      }),
    ).rejects.toThrow(/content filter/i);
    await openai.chat.completions.create({
      model: 'gpt-4o-mini',
      messages: ask('hi'),
      response_format: format,
    });
    const [parsed, created] = analytics.named('ai_response_received').map((e) => e.properties);
    expect(parsed).toMatchObject({
      response_status: 'error',
      error_type: 'content_filter',
      finish_reason: 'content_filter',
    });
    // A filtered answer fails from create() too: the core derives it from the finish reason.
    expect(created).toMatchObject({
      response_status: 'error',
      error_type: 'content_filter',
      finish_reason: 'content_filter',
    });
  });

  it('tracks chat.completions.parse()', async () => {
    const analytics = setup();
    const openai = client();
    await aiInteraction({ userId: 'u' }, () =>
      openai.chat.completions.parse({ model: 'gpt-4o-mini', messages: ask('hi') }),
    );
    expect(analytics.response()).toMatchObject({ llm_call_count: 1 });
    expect(analytics.integrations()).toEqual(['openai', 'openai']);
  });

  it('keeps the request ID on the new object chat.completions.parse() returns', async () => {
    setup();
    llm.script('openai.chat', {
      headers: { 'x-request-id': 'req_parse' },
      json: {
        id: 'c-1',
        model: 'gpt-4o-mini',
        choices: [
          { index: 0, finish_reason: 'stop', message: { role: 'assistant', content: 'ok' } },
        ],
        usage: { prompt_tokens: 1, completion_tokens: 1 },
      },
    });
    const parsed = await client().chat.completions.parse({
      model: 'gpt-4o-mini',
      messages: ask('hi'),
    });
    expect(parsed._request_id).toBe('req_parse');
  });

  it('tracks chat.completions.stream()', async () => {
    const analytics = setup();
    const openai = client({ streamUsage: true });
    const completion = await aiInteraction({ userId: 'u' }, async () => {
      const runner = openai.chat.completions.stream({ model: 'gpt-4o-mini', messages: ask('hi') });
      return runner.finalChatCompletion();
    });
    expect(completion.choices[0]!.message.content).toContain('How can I help');
    const p = analytics.response();
    expect(p.llm_call_count).toBe(1);
    expect(p.total_output_tokens).toBeGreaterThan(0);
    expect(p.time_to_first_token_ms).toBeGreaterThanOrEqual(0);
  });

  it('tracks every call of a runTools() loop in one interaction', async () => {
    const analytics = setup();
    const openai = client();
    const content = await aiInteraction({ userId: 'u' }, async () => {
      const runner = openai.chat.completions.runTools({
        model: 'gpt-4o-mini',
        messages: ask('Where is order 1234?'),
        tools: [
          {
            type: 'function',
            function: {
              name: 'lookup_order',
              description: 'Look up an order',
              parameters: LOOKUP_TOOL.function.parameters,
              parse: JSON.parse,
              function: ({ orderId }: { orderId: string }) => ({ orderId, status: 'shipped' }),
            },
          },
        ],
      });
      return runner.finalContent();
    });
    expect(content).toContain('shipped');
    expect(analytics.response()).toMatchObject({ llm_call_count: 2, tool_call_count: 1 });
  });

  it('tracks responses.parse() and responses.stream()', async () => {
    const analytics = setup();
    const openai = client();
    await aiInteraction({ userId: 'u' }, async () => {
      await openai.responses.parse({ model: 'gpt-4.1', input: 'hi' });
      const stream = openai.responses.stream({ model: 'gpt-4.1', input: 'hi' });
      await stream.finalResponse();
    });
    expect(analytics.response()).toMatchObject({ llm_call_count: 2 });
  });
});

describe('responses.create', () => {
  it('records a response with cost and tool calls', async () => {
    const analytics = setup({ prices: PRICES });
    const openai = client();
    const response = await aiInteraction({ userId: 'u' }, () =>
      openai.responses.create({
        model: 'gpt-4.1',
        input: 'Where is order 4321?',
        tools: [
          {
            type: 'function',
            name: 'lookup_order',
            parameters: LOOKUP_TOOL.function.parameters,
            strict: false,
          },
        ],
      }),
    );
    const p = analytics.response();
    expect(p).toMatchObject({
      primary_model: 'gpt-4.1-2026-01-01',
      tool_call_count: 1,
      // only a function call: the model handed over to the app
      finish_reason: 'tool_calls',
    });
    expect(p.total_cost_usd).toBeCloseTo(
      (response.usage!.input_tokens * 2 + response.usage!.output_tokens * 8) / 1e6,
      10,
    );
  });

  it('records a streamed response', async () => {
    const analytics = setup({ prices: PRICES });
    const openai = client();
    const types: string[] = [];
    await aiInteraction({ userId: 'u' }, async () => {
      for await (const e of await openai.responses.create({
        model: 'gpt-4.1',
        input: 'hi',
        stream: true,
      }))
        types.push(e.type);
    });
    expect(types.at(-1)).toBe('response.completed');
    const p = analytics.response();
    expect(p.total_input_tokens).toBeGreaterThan(0);
    expect(p.time_to_first_token_ms).toBeGreaterThanOrEqual(0);
    expect(p.total_cost_usd).toBeGreaterThan(0);
  });

  it('uses LiteLLM response-header cost for a terminal Responses stream', async () => {
    const analytics = setup({ prices: { 'gpt-4.1': { inputPerMtok: 99, outputPerMtok: 99 } } });
    llm.script('openai.responses', {
      headers: { 'x-litellm-response-cost': '0.0456' },
      sse: [
        {
          event: 'response.completed',
          data: {
            type: 'response.completed',
            response: {
              id: 'resp-litellm-stream',
              object: 'response',
              created_at: 1,
              model: 'openai/gpt-4.1',
              status: 'completed',
              output: [],
              usage: { input_tokens: 10, output_tokens: 2, total_tokens: 12 },
            },
          },
        },
      ],
    });
    const stream = await client({ provider: 'litellm' }).responses.create({
      model: 'fallback-chain',
      input: 'hi',
      stream: true,
    });
    for await (const _ of stream) {
      // consume the terminal event
    }
    expect(analytics.response()).toMatchObject({
      llm_call_count: 1,
      primary_provider: 'openai',
      primary_model: 'openai/gpt-4.1',
      total_cost_usd: 0.0456,
    });
    expect(
      (analytics.response().usage_breakdown as Array<Record<string, unknown>>)[0]!.requested_model,
    ).toBe('fallback-chain');
  });

  it('takes the LiteLLM proxy served model from x-litellm-model-name', async () => {
    const analytics = setup({ emitLlmCalls: true });
    llm.script('openai.responses', {
      headers: { 'x-litellm-model-name': 'gemini/gemini-2.5-flash' },
      json: {
        id: 'resp-litellm-alias',
        object: 'response',
        created_at: 1,
        model: 'fast',
        status: 'completed',
        output: [],
        usage: { input_tokens: 10, output_tokens: 2, total_tokens: 12 },
      },
    });
    await client({ provider: 'litellm' }).responses.create({ model: 'fast', input: 'hi' });
    expect(analytics.one('ai_llm_response_received').properties).toMatchObject({
      provider: 'gcp.gemini',
      model: 'gemini/gemini-2.5-flash',
      requested_model: 'fast',
    });
  });

  it('reports an incomplete response (max_output_tokens) as length, with its tool calls', async () => {
    const analytics = setup();
    llm.script('openai.responses', {
      json: {
        id: 'resp_inc',
        object: 'response',
        created_at: 1,
        model: 'gpt-4.1-2025-04-14',
        status: 'incomplete',
        incomplete_details: { reason: 'max_output_tokens' },
        output: [{ type: 'function_call', id: 'fc_1', call_id: 'c1', name: 'f', arguments: '{}' }],
        usage: {
          input_tokens: 300,
          output_tokens: 20,
          total_tokens: 320,
          input_tokens_details: { cached_tokens: 0 },
          output_tokens_details: { reasoning_tokens: 0 },
        },
        parallel_tool_calls: true,
        tool_choice: 'auto',
        tools: [],
      },
    });
    await aiInteraction({ userId: 'u' }, () =>
      client().responses.create({ model: 'gpt-4.1', input: 'hi' }),
    );
    // Chat Completions' term, as for a chat completion cut off at max_tokens.
    expect(analytics.response()).toMatchObject({ finish_reason: 'length', tool_call_count: 1 });
  });

  it('keeps a streamed response cut short unpriced', async () => {
    const analytics = setup({ prices: PRICES });
    const openai = client();
    const stream = await openai.responses.create({ model: 'gpt-4.1', input: 'hi', stream: true });
    for await (const _ of stream) break;
    expect(analytics.response()).toMatchObject({ response_status: 'cancelled' });
    expect(analytics.response().total_cost_usd).toBeUndefined();
  });
});

describe('parity rules', () => {
  it('counts a stream the app breaks out of inside an interaction as a cancelled call', async () => {
    const analytics = setup({ prices: PRICES });
    const openai = client();
    await aiInteraction({ userId: 'u' }, async () => {
      const stream = await openai.chat.completions.create({
        model: 'gpt-4o-mini',
        messages: ask('hi'),
        stream: true,
      });
      for await (const _ of stream) break;
    });
    const p = analytics.response();
    expect(p).toMatchObject({
      response_status: 'cancelled',
      error_type: 'cancelled',
      llm_call_count: 1,
    });
    expect(p.total_cost_usd).toBeUndefined();
  });

  it('keeps the usage of a failed Responses API response and reports it per call', async () => {
    const analytics = setup({ emitLlmCalls: true });
    llm.script('openai.responses', {
      json: {
        id: 'resp_failed',
        object: 'response',
        created_at: 1,
        model: 'gpt-4.1-mini',
        status: 'failed',
        error: { code: 'server_error', message: 'boom' },
        output: [
          {
            type: 'function_call',
            id: 'fc_1',
            call_id: 'call_1',
            name: 'lookup_order',
            arguments: '{}',
            status: 'completed',
          },
        ],
        usage: {
          input_tokens: 30,
          output_tokens: 7,
          total_tokens: 37,
          input_tokens_details: { cached_tokens: 0 },
        },
      },
    });
    await aiInteraction({ userId: 'u' }, () =>
      client().responses.create({ model: 'gpt-4.1-mini', input: 'hi' }),
    );
    const call = analytics.one('ai_llm_response_received').properties;
    expect(call).toMatchObject({
      finish_reason: 'failed',
      error_type: 'api_error',
      input_tokens: 30,
      output_tokens: 7,
    });
    expect(call).not.toHaveProperty('cost_usd');
    expect(analytics.response()).toMatchObject({
      response_status: 'error',
      error_type: 'api_error',
      total_input_tokens: 30,
      tool_call_count: 1,
    });
  });

  it('counts tool calls across every choice (n > 1), streamed or not', async () => {
    const analytics = setup({ toolBreakdown: true });
    const call = (id: string) => ({
      id,
      type: 'function',
      function: { name: 'lookup_order', arguments: '{}' },
    });
    const choice = (index: number, ids: string[]) => ({
      index,
      finish_reason: 'tool_calls',
      message: { role: 'assistant', content: null, tool_calls: ids.map(call) },
    });
    const base = { object: 'chat.completion.chunk', created: 1, model: 'gpt-4o-mini' };
    const delta = (index: number, toolIndex: number, id: string) => ({
      data: {
        ...base,
        id: 'chatcmpl-multi-stream',
        choices: [
          {
            index,
            delta: { tool_calls: [{ index: toolIndex, ...call(id) }] },
            finish_reason: null,
          },
        ],
      },
    });
    llm.script(
      'openai.chat',
      {
        json: {
          id: 'chatcmpl-multi',
          object: 'chat.completion',
          created: 1,
          model: 'gpt-4o-mini',
          choices: [choice(0, ['a', 'b']), choice(1, ['c'])],
          usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 },
        },
      },
      {
        sse: [
          delta(0, 0, 'd'),
          delta(1, 0, 'e'),
          {
            data: {
              ...base,
              id: 'chatcmpl-multi-stream',
              choices: [],
              usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 },
            },
          },
          { data: '[DONE]' },
        ],
      },
    );
    await aiInteraction({ userId: 'u' }, async () => {
      await client().chat.completions.create({ model: 'gpt-4o-mini', messages: ask('hi'), n: 2 });
      const stream = await client().chat.completions.create({
        model: 'gpt-4o-mini',
        messages: ask('hi'),
        n: 2,
        stream: true,
      });
      for await (const _ of stream);
    });
    expect(analytics.response().tool_call_count).toBe(5);
    // names only: chat completions carry no tool outcome or timing
    expect(analytics.response().tool_breakdown).toEqual([
      { tool_name: 'lookup_order', call_count: 5 },
    ]);
  });

  it('does not report a background (queued) response as a finished answer', async () => {
    const analytics = setup();
    llm.script('openai.responses', {
      json: {
        id: 'resp_bg',
        object: 'response',
        created_at: 1,
        model: 'gpt-4.1-mini',
        status: 'queued',
        output: [],
        usage: null,
      },
    });
    await client().responses.create({ model: 'gpt-4.1-mini', input: 'hi', background: true });
    expect(analytics.events).toEqual([]);
  });

  it('reports a Responses stream that ends without a terminal event as api_error, keeping its tool items', async () => {
    const analytics = setup({ toolBreakdown: true });
    const item = {
      type: 'mcp_call',
      id: 'mcp_1',
      name: 'lookup',
      server_label: 'orders',
      arguments: '{}',
      status: 'completed',
    };
    llm.script('openai.responses', {
      sse: [
        {
          event: 'response.created',
          data: {
            type: 'response.created',
            sequence_number: 0,
            response: {
              id: 'resp_cut',
              object: 'response',
              created_at: 1,
              model: 'gpt-4.1-mini',
              status: 'in_progress',
              output: [],
              usage: null,
            },
          },
        },
        {
          event: 'response.output_item.added',
          data: { type: 'response.output_item.added', sequence_number: 1, output_index: 0, item },
        },
      ],
    });
    await aiInteraction({ userId: 'u' }, async () => {
      for await (const _ of await client().responses.create({
        model: 'gpt-4.1-mini',
        input: 'hi',
        stream: true,
      }));
    });
    expect(analytics.response()).toMatchObject({
      response_status: 'error',
      error_type: 'api_error',
      tool_call_count: 1,
      tool_breakdown: [{ tool_name: 'lookup', mcp_server: 'orders', call_count: 1 }],
    });
  });

  it('reports a cancelled Responses API response as cancelled and unpriced', async () => {
    const analytics = setup({ prices: PRICES });
    llm.script('openai.responses', {
      json: {
        id: 'resp_c',
        object: 'response',
        created_at: 1,
        model: 'gpt-4.1',
        status: 'cancelled',
        output: [],
        usage: { input_tokens: 10, output_tokens: 1, total_tokens: 11 },
      },
    });
    await aiInteraction({ userId: 'u' }, () =>
      client().responses.create({ model: 'gpt-4.1', input: 'hi' }),
    );
    expect(analytics.response()).toMatchObject({
      response_status: 'cancelled',
      error_type: 'cancelled',
    });
    expect(analytics.response().total_cost_usd).toBeUndefined();
  });

  it('keeps tool calls seen before a chat stream fails, and takes finish_reason from choice 0', async () => {
    const analytics = setup();
    const base = {
      id: 'chatcmpl-x',
      object: 'chat.completion.chunk',
      created: 1,
      model: 'gpt-4o-mini',
    };
    llm.script(
      'openai.chat',
      {
        sse: [
          {
            data: {
              ...base,
              choices: [
                {
                  index: 0,
                  delta: {
                    tool_calls: [
                      {
                        index: 0,
                        id: 'call_a',
                        type: 'function',
                        function: { name: 'lookup_order', arguments: '{}' },
                      },
                    ],
                  },
                  finish_reason: null,
                },
              ],
            },
          },
          { data: { error: { message: 'stream broke', type: 'server_error' } } },
        ],
      },
      {
        sse: [
          {
            data: {
              ...base,
              id: 'chatcmpl-y',
              choices: [{ index: 0, delta: { content: 'a' }, finish_reason: 'stop' }],
            },
          },
          {
            data: {
              ...base,
              id: 'chatcmpl-y',
              choices: [{ index: 1, delta: { content: 'b' }, finish_reason: 'length' }],
            },
          },
          {
            data: {
              ...base,
              id: 'chatcmpl-y',
              choices: [],
              usage: { prompt_tokens: 3, completion_tokens: 2, total_tokens: 5 },
            },
          },
          { data: '[DONE]' },
        ],
      },
    );
    const failing = setup();
    await aiInteraction({ userId: 'u' }, async () => {
      await expect(async () => {
        for await (const _ of await client().chat.completions.create({
          model: 'gpt-4o-mini',
          messages: ask('hi'),
          stream: true,
        }));
      }).rejects.toThrow();
    });
    expect(failing.response()).toMatchObject({ response_status: 'error', tool_call_count: 1 });
    const second = setup();
    await aiInteraction({ userId: 'u' }, async () => {
      for await (const _ of await client().chat.completions.create({
        model: 'gpt-4o-mini',
        messages: ask('hi'),
        stream: true,
        n: 2,
      }));
    });
    expect(second.response().finish_reason).toBe('stop');
    expect(analytics.events).toEqual([]);
  });

  it('counts built-in Responses API tool calls', async () => {
    const analytics = setup({ toolBreakdown: true });
    const output = [
      {
        type: 'web_search_call',
        id: 'ws_1',
        status: 'completed',
        action: { type: 'search', query: 'x' },
      },
      { type: 'file_search_call', id: 'fs_1', status: 'completed', queries: ['x'], results: null },
      {
        type: 'mcp_call',
        id: 'mcp_1',
        name: 'lookup',
        server_label: 's',
        arguments: '{}',
        output: 'ok',
      },
      {
        type: 'function_call',
        id: 'fc_1',
        call_id: 'call_1',
        name: 'lookup_order',
        arguments: '{}',
        status: 'completed',
      },
      {
        type: 'message',
        id: 'msg_1',
        role: 'assistant',
        status: 'completed',
        content: [{ type: 'output_text', text: 'ok', annotations: [] }],
      },
    ];
    llm.script('openai.responses', {
      json: {
        id: 'resp_tools',
        object: 'response',
        created_at: 1,
        model: 'gpt-4.1-mini',
        status: 'completed',
        output,
        usage: { input_tokens: 10, output_tokens: 5, total_tokens: 15 },
      },
    });
    await aiInteraction({ userId: 'u' }, () =>
      client().responses.create({ model: 'gpt-4.1-mini', input: 'hi' }),
    );
    expect(analytics.response().tool_call_count).toBe(4);
    // built-in tools are named after their item type
    expect(analytics.response().tool_breakdown).toEqual([
      { tool_name: 'file_search', call_count: 1 },
      { tool_name: 'lookup_order', call_count: 1 },
      { tool_name: 'web_search', call_count: 1 },
      { tool_name: 'lookup', mcp_server: 's', call_count: 1 },
    ]);
  });
});

describe('setup', () => {
  it('uses the adapter client when there is no global client, also for orphan calls', async () => {
    setup({ global: false });
    const analytics = checkedClient();
    const openai = client({ analytics });
    await aiInteraction({ userId: 'u' }, () =>
      openai.chat.completions.create({ model: 'gpt-4o-mini', messages: ask('hi') }),
    );
    await openai.chat.completions.create({ model: 'gpt-4o-mini', messages: ask('hi') });
    expect(analytics.names()).toEqual([
      'ai_user_prompt_created',
      'ai_response_received',
      'ai_response_received',
    ]);
  });

  it('labels OpenAI-compatible providers', async () => {
    const analytics = setup();
    const openai = client({ provider: 'openrouter' });
    await openai.chat.completions.create({ model: 'gpt-4o-mini', messages: ask('hi') });
    expect(analytics.response().primary_provider).toBe('openrouter');
  });

  it('leaves the original client untouched and reachable', () => {
    const original = raw();
    const wrapped = wrapOpenAI(original);
    expect(wrapped.unwrapped).toBe(original);
    expect(wrapped.chat).toBe(wrapped.chat);
    expect(wrapped.chat.completions.create).toBe(wrapped.chat.completions.create);
    expect(wrapped.baseURL).toBe(original.baseURL);
    expect(original.chat.completions.create).not.toBe(wrapped.chat.completions.create);
  });

  it('supports a manually managed interaction', async () => {
    const analytics = setup();
    const openai = client();
    const interaction = startInteraction({ userId: 'u' });
    await interaction.run(() =>
      openai.chat.completions.create({ model: 'gpt-4o-mini', messages: ask('hi') }),
    );
    expect(analytics.named('ai_response_received')).toHaveLength(0);
    interaction.end();
    expect(analytics.response().llm_call_count).toBe(1);
  });

  it('tracks clients made with withOptions()', async () => {
    const analytics = setup();
    const openai = client().withOptions({ timeout: 5000 });
    await aiInteraction({ userId: 'u' }, () =>
      openai.chat.completions.create({ model: 'gpt-4o-mini', messages: ask('hi') }),
    );
    expect(analytics.response().llm_call_count).toBe(1);
  });

  it('keeps the usage a chat stream reported before it failed, on the call and the answer', async () => {
    const analytics = setup({ prices: PRICES, emitLlmCalls: true });
    const base = {
      id: 'chatcmpl-u',
      object: 'chat.completion.chunk',
      created: 1,
      model: 'gpt-4o-mini',
    };
    llm.script('openai.chat', {
      sse: [
        {
          data: {
            ...base,
            choices: [{ index: 0, delta: { content: 'hi' }, finish_reason: 'stop' }],
          },
        },
        {
          data: {
            ...base,
            choices: [],
            usage: {
              prompt_tokens: 40,
              completion_tokens: 9,
              total_tokens: 49,
              prompt_tokens_details: { cached_tokens: 8 },
              completion_tokens_details: { reasoning_tokens: 3 },
            },
          },
        },
        {
          data: {
            error: { message: 'Rate limit', type: 'rate_limit_error', code: 'rate_limit_exceeded' },
          },
        },
      ],
    });
    await aiInteraction({ userId: 'u' }, async () => {
      await expect(async () => {
        for await (const _ of await client().chat.completions.create({
          model: 'gpt-4o-mini',
          messages: ask('hi'),
          stream: true,
        }));
      }).rejects.toThrow();
    });
    expect(analytics.one('ai_llm_response_received').properties).toMatchObject({
      error_type: 'rate_limit',
      input_tokens: 40,
      output_tokens: 9,
      reasoning_tokens: 3,
      cached_input_tokens: 8,
    });
    expect(analytics.response()).toMatchObject({
      response_status: 'error',
      error_type: 'rate_limit',
      llm_call_count: 1,
      total_input_tokens: 40,
      total_output_tokens: 9,
      total_cached_input_tokens: 8,
    });
  });

  it('counts a Responses stream that fails before reporting usage, with no tokens', async () => {
    const analytics = setup({ emitLlmCalls: true });
    llm.script('openai.responses', {
      sse: [
        {
          event: 'response.created',
          data: {
            type: 'response.created',
            response: { id: 'resp_e', status: 'in_progress', model: 'gpt-4.1-mini' },
          },
        },
        { event: 'error', data: { type: 'error', code: 'server_error', message: 'boom' } },
      ],
    });
    await aiInteraction({ userId: 'u' }, async () => {
      const stream = await client().responses.create({
        model: 'gpt-4.1-mini',
        input: 'hi',
        stream: true,
      });
      // Newer openai versions throw on the error event; 7.0.0 yields it and the stream ends without a
      // terminal event. Either way the call is a failed one.
      try {
        for await (const _ of stream);
      } catch {
        // the app handles it
      }
    });
    expect(analytics.one('ai_llm_response_received').properties).toMatchObject({
      error_type: 'api_error',
      input_tokens: 0,
      output_tokens: 0,
    });
    expect(analytics.response()).toMatchObject({
      response_status: 'error',
      error_type: 'api_error',
      llm_call_count: 1,
      total_input_tokens: 0,
    });
  });

  // `beta.responses` ships from openai 6.46.0.
  const betaResponses = 'responses' in new OpenAI({ apiKey: 'test' }).beta;
  it.skipIf(!betaResponses)('tracks beta.responses.create', async () => {
    const analytics = setup();
    await aiInteraction({ userId: 'u' }, () =>
      client().beta.responses.create({ model: 'gpt-4.1-mini', input: 'hi' } as never),
    );
    expect(analytics.response()).toMatchObject({ llm_call_count: 1, response_status: 'success' });
  });

  it('maps a quota error without an HTTP status (a streamed error event) to rate_limit', async () => {
    const analytics = setup();
    llm.script('openai.responses', {
      sse: [
        {
          event: 'response.created',
          data: {
            type: 'response.created',
            response: { id: 'resp_q', status: 'in_progress', model: 'gpt-4.1-mini' },
          },
        },
        {
          event: 'error',
          // Older openai versions read the code from `error`, newer ones from the event itself.
          data: {
            type: 'error',
            code: 'insufficient_quota',
            message: 'quota',
            error: { code: 'insufficient_quota', message: 'quota' },
          },
        },
      ],
    });
    await aiInteraction({ userId: 'u' }, async () => {
      try {
        const stream = await client().responses.create({
          model: 'gpt-4.1-mini',
          input: 'hi',
          stream: true,
        });
        for await (const _ of stream);
      } catch {
        // the app handles it
      }
    });
    expect(analytics.response()).toMatchObject({
      response_status: 'error',
      error_type: 'rate_limit',
    });
  });

  it('maps a failed response with a rate-limit code to rate_limit', async () => {
    const analytics = setup();
    llm.script('openai.responses', {
      json: {
        id: 'resp_rl',
        object: 'response',
        created_at: 1,
        model: 'gpt-4.1-mini',
        status: 'failed',
        error: { code: 'rate_limit_exceeded', message: 'slow down' },
        output: [],
        usage: null,
      },
    });
    await aiInteraction({ userId: 'u' }, () =>
      client().responses.create({ model: 'gpt-4.1-mini', input: 'hi' }),
    );
    expect(analytics.response()).toMatchObject({
      response_status: 'error',
      error_type: 'rate_limit',
    });
  });

  it('keeps parallel interactions over one client apart', async () => {
    const analytics = setup();
    const openai = client();
    await Promise.all(
      [1, 2, 3, 4].map((n) =>
        aiInteraction({ userId: `u${n}`, conversationId: `c${n}` }, async () => {
          for (let i = 0; i < n; i++)
            await openai.chat.completions.create({ model: 'gpt-4o-mini', messages: ask(`q${i}`) });
        }),
      ),
    );
    const answers = analytics.named('ai_response_received');
    expect(answers).toHaveLength(4);
    for (const a of answers) {
      const n = Number(a.userId!.slice(1));
      expect(a.properties).toMatchObject({ conversation_id: `c${n}`, llm_call_count: n });
    }
  });
});

describe('the answer error_type of an exception that ends an interaction', () => {
  const ended = async (fail: () => unknown) => {
    const analytics = setup();
    await aiInteraction({ userId: 'u' }, async () => {
      await client().chat.completions.create({ model: 'gpt-4o-mini', messages: ask('hi') });
      await fail();
    }).catch(() => {});
    return analytics.response();
  };

  it('reports an error from app code after a successful call as app_error', async () => {
    expect(
      await ended(() => {
        throw new Error('context review failed');
      }),
    ).toMatchObject({ response_status: 'error', error_type: 'app_error', llm_call_count: 1 });
    expect(
      await ended(() => {
        throw new TypeError('x is undefined', { cause: new Error('deeper') });
      }),
    ).toMatchObject({ error_type: 'app_error' });
  });

  it('keeps timeout and cancelled', async () => {
    const timeout = Object.assign(new Error('took too long'), { name: 'TimeoutError' });
    expect(
      await ended(() => {
        throw timeout;
      }),
    ).toMatchObject({ response_status: 'timeout', error_type: 'timeout' });
    expect(
      await ended(() => {
        throw new DOMException('aborted', 'AbortError');
      }),
    ).toMatchObject({ response_status: 'cancelled', error_type: 'cancelled' });
  });

  it('keeps api_error for an unwrapped provider error or one in the cause chain', async () => {
    const provider = OpenAI.APIError.generate(500, { message: 'boom' }, 'boom', new Headers());
    expect(
      await ended(() => {
        throw provider;
      }),
    ).toMatchObject({ error_type: 'api_error' });
    // a provider error class without a status, and a status on a wrapped cause
    expect(
      await ended(() => {
        throw new OpenAI.APIError(undefined, undefined, 'stream broke', undefined);
      }),
    ).toMatchObject({ error_type: 'api_error' });
    expect(
      await ended(() => {
        throw new Error('wrapped', {
          cause: Object.assign(new Error('upstream'), { status: 502 }),
        });
      }),
    ).toMatchObject({ error_type: 'api_error' });
    expect(
      await ended(() => {
        throw Object.assign(new Error('gateway'), { body: { error: { code: 'server_error' } } });
      }),
    ).toMatchObject({ error_type: 'api_error' });
    for (const response of [{ status: 503 }, { statusCode: 502 }])
      expect(
        await ended(() => {
          throw Object.assign(new Error('upstream'), { response });
        }),
      ).toMatchObject({ error_type: 'api_error' });
  });

  it("keeps a wrapped call's recorded error_type when its error propagates", async () => {
    const analytics = setup();
    await aiInteraction({ userId: 'u' }, () =>
      client().chat.completions.create({ model: 'gpt-rate-limit', messages: ask('hi') }),
    ).catch(() => {});
    expect(analytics.response()).toMatchObject({
      response_status: 'error',
      error_type: 'rate_limit',
      llm_call_count: 1,
    });
  });

  it('walks the cause chain for a recorded call error', async () => {
    const recorded = new Error('call failed');
    markRecorded(recorded, 'api_error');
    expect(
      await ended(() => {
        throw new Error('context review failed', { cause: recorded });
      }),
    ).toMatchObject({ error_type: 'api_error' });
    const timedOut = new Error('call timed out');
    markRecorded(timedOut, 'timeout');
    expect(
      await ended(() => {
        throw new Error('retry gave up', { cause: new Error('wrapper', { cause: timedOut }) });
      }),
    ).toMatchObject({ error_type: 'timeout' });
  });

  it('walks AggregateError and SuppressedError members for a recorded call or a provider signal', async () => {
    const recorded = new Error('call failed');
    markRecorded(recorded, 'rate_limit');
    expect(
      await ended(() => {
        throw new AggregateError([new Error('other branch'), recorded], 'parallel steps failed');
      }),
    ).toMatchObject({ error_type: 'rate_limit' });
    expect(
      await ended(() => {
        throw new AggregateError(
          [Object.assign(new Error('upstream'), { status: 502 })],
          'all failed',
        );
      }),
    ).toMatchObject({ error_type: 'api_error' });
    expect(
      await ended(() => {
        throw new SuppressedError(new Error('dispose failed'), recorded, 'cleanup');
      }),
    ).toMatchObject({ error_type: 'rate_limit' });
    expect(
      await ended(() => {
        throw new AggregateError([new Error('a'), new Error('b')], 'app steps failed');
      }),
    ).toMatchObject({ error_type: 'app_error' });
  });

  it('uses an explicit error_type as given', async () => {
    const analytics = setup();
    const interaction = startInteraction({ userId: 'u' });
    interaction.end({ status: 'error', errorType: 'my_failure' });
    expect(analytics.response()).toMatchObject({ error_type: 'my_failure' });
  });
});

describe('errorTypeForError', () => {
  it('maps quota codes without a status, and follows a wrapper error to its cause', () => {
    expect(errorTypeForError({ code: 'insufficient_quota' })).toBe('rate_limit');
    expect(errorTypeForError({ error: { code: 'rate_limit_exceeded' } })).toBe('rate_limit');
    expect(errorTypeForError({ body: { error: { code: 'insufficient_quota' } } })).toBe(
      'rate_limit',
    );
    // LangChain's ContextOverflowError wraps the provider's 400.
    const overflow = Object.assign(new Error('prompt is too long'), {
      name: 'ContextOverflowError',
      cause: { status: 400 },
    });
    expect(errorTypeForError(overflow)).toBe('invalid_request');
    expect(errorTypeForError({ cause: { name: 'Something' } })).toBe('api_error');
  });
});

describe('spec v0.4 call fields and outcomes', () => {
  const chatJson = (id: string, choice: Record<string, unknown>, extra: object = {}) => ({
    json: {
      id,
      object: 'chat.completion',
      created: 1,
      model: 'gpt-4o-mini',
      choices: [{ index: 0, message: { role: 'assistant', content: 'a' }, ...choice }],
      usage: { prompt_tokens: 3, completion_tokens: 2, total_tokens: 5 },
      ...extra,
    },
  });
  const chatSse = (id: string, finishReason: string, extra: object = {}) => {
    const base = {
      id,
      object: 'chat.completion.chunk',
      created: 1,
      model: 'gpt-4o-mini',
      ...extra,
    };
    return {
      sse: [
        {
          data: { ...base, choices: [{ index: 0, delta: { content: 'a' }, finish_reason: null }] },
        },
        { data: { ...base, choices: [{ index: 0, delta: {}, finish_reason: finishReason }] } },
        {
          data: {
            ...base,
            choices: [],
            usage: { prompt_tokens: 3, completion_tokens: 2, total_tokens: 5 },
          },
        },
        { data: '[DONE]' },
      ],
    };
  };
  const response = (id: string, fields: Record<string, unknown>) => ({
    id,
    object: 'response',
    created_at: 1,
    model: 'gpt-4.1',
    status: 'completed',
    output: [],
    usage: { input_tokens: 10, output_tokens: 2, total_tokens: 12 },
    ...fields,
  });
  const terminal = (type: string, body: Record<string, unknown>) => ({
    sse: [{ event: type, data: { type, response: body } }],
  });
  const chat = async (stream: boolean) => {
    const openai = client({ streamUsage: true });
    if (!stream)
      return openai.chat.completions.create({ model: 'gpt-4o-mini', messages: ask('hi') });
    for await (const _ of await openai.chat.completions.create({
      model: 'gpt-4o-mini',
      messages: ask('hi'),
      stream: true,
    }));
  };
  const responses = async (stream: boolean) => {
    const openai = client();
    if (!stream) return openai.responses.create({ model: 'gpt-4.1', input: 'hi' });
    for await (const _ of await openai.responses.create({
      model: 'gpt-4.1',
      input: 'hi',
      stream: true,
    }));
  };

  it('reports the Chat Completions service tier, streamed or not', async () => {
    const analytics = setup({ emitLlmCalls: true });
    llm.script(
      'openai.chat',
      chatJson('chatcmpl-tier', { finish_reason: 'stop' }, { service_tier: 'priority' }),
      chatSse('chatcmpl-tier-s', 'stop', { service_tier: 'flex' }),
    );
    await chat(false);
    await chat(true);
    expect(
      analytics.named('ai_llm_response_received').map((e) => e.properties.service_tier),
    ).toEqual(['fast', 'flex']);
  });

  it('reports the Responses service tier and per-call billed server tools, streamed or not', async () => {
    const analytics = setup({ emitLlmCalls: true });
    const output = [
      { type: 'web_search_call', id: 'ws_1', status: 'completed' },
      { type: 'web_search_call', id: 'ws_2', status: 'completed' },
      { type: 'file_search_call', id: 'fs_1', status: 'completed', queries: [] },
      { type: 'code_interpreter_call', id: 'ci_1', status: 'completed' },
      { type: 'image_generation_call', id: 'ig_1', status: 'completed' },
      // not billed per call
      { type: 'function_call', id: 'fc_1', call_id: 'c1', name: 'f', arguments: '{}' },
      { type: 'mcp_call', id: 'mcp_1', name: 'm', server_label: 's', arguments: '{}' },
    ];
    const body = response('resp_tier', { service_tier: 'default', output });
    llm.script(
      'openai.responses',
      { json: body },
      terminal('response.completed', { ...body, id: 'resp_tier_s', service_tier: 'flex' }),
    );
    await responses(false);
    await responses(true);
    const calls = analytics.named('ai_llm_response_received').map((e) => e.properties);
    expect(calls).toMatchObject([
      { service_tier: 'standard', server_tool_call_count: 5 },
      { service_tier: 'flex', server_tool_call_count: 5 },
    ]);
  });

  it('ends a chat answer cut off at the token limit as incomplete and a filtered one as error', async () => {
    const analytics = setup();
    llm.script(
      'openai.chat',
      chatJson('chatcmpl-l', { finish_reason: 'length' }),
      chatSse('chatcmpl-ls', 'length'),
      chatJson('chatcmpl-f', { finish_reason: 'content_filter' }),
      chatSse('chatcmpl-fs', 'content_filter'),
    );
    for (const stream of [false, true, false, true]) await chat(stream);
    expect(
      analytics
        .named('ai_response_received')
        .map((e) => [e.properties.response_status, e.properties.error_type]),
    ).toEqual([
      ['incomplete', 'length'],
      ['incomplete', 'length'],
      ['error', 'content_filter'],
      ['error', 'content_filter'],
    ]);
  });

  it('ends an incomplete Responses answer as incomplete (token limit) or error (content filter)', async () => {
    const analytics = setup();
    const cut = response('resp_l', {
      status: 'incomplete',
      incomplete_details: { reason: 'max_output_tokens' },
    });
    const filtered = response('resp_f', {
      status: 'incomplete',
      incomplete_details: { reason: 'content_filter' },
    });
    llm.script(
      'openai.responses',
      { json: cut },
      terminal('response.incomplete', { ...cut, id: 'resp_ls' }),
      { json: filtered },
      terminal('response.incomplete', { ...filtered, id: 'resp_fs' }),
    );
    for (const stream of [false, true, false, true]) await responses(stream);
    expect(
      analytics
        .named('ai_response_received')
        .map((e) => [
          e.properties.response_status,
          e.properties.error_type,
          e.properties.finish_reason,
        ]),
    ).toEqual([
      ['incomplete', 'length', 'length'],
      ['incomplete', 'length', 'length'],
      ['error', 'content_filter', 'content_filter'],
      ['error', 'content_filter', 'content_filter'],
    ]);
  });
});

it('applies outer nested-wrapper metadata before emitting the per-call event', async () => {
  const analytics = setup({
    emitLlmCalls: true,
    credits: (c) => (c.callPurpose === 'answer' ? 3 : undefined),
  });
  const wrapped = wrapOpenAI(wrapOpenAI(raw()), {
    callPurpose: 'answer',
    byok: true,
    fallbackUsed: true,
  });
  await aiInteraction({ userId: 'u' }, () =>
    wrapped.chat.completions.create({ model: 'gpt-4o-mini', messages: ask('hi') }),
  );
  expect(analytics.one('ai_llm_response_received').properties).toMatchObject({
    call_purpose: 'answer',
    byok: true,
    fallback_used: true,
    credits: 3,
  });
});

it('keeps an HTTP 500 gateway body carrying a context rejection as api_error', async () => {
  const analytics = setup();
  llm.script('openai.chat', {
    status: 500,
    json: {
      error: { message: 'upstream rejected request: prompt is too long', type: 'server_error' },
    },
  });
  await expect(
    aiInteraction({ userId: 'u' }, () =>
      client().chat.completions.create({ model: 'gpt-4o-mini', messages: ask('hi') }),
    ),
  ).rejects.toThrow();
  expect(analytics.response().error_type).toBe('api_error');
});

it('keeps outer nested-wrapper metadata on a stream resent without stream_options', async () => {
  const analytics = setup({
    emitLlmCalls: true,
    credits: (c) => (c.callPurpose === 'answer' ? 3 : undefined),
  });
  const wrapped = wrapOpenAI(wrapOpenAI(raw()), { callPurpose: 'answer', byok: true });
  llm.reset();
  llm.script('openai.chat', {
    status: 400,
    json: { error: { message: 'Unrecognized request argument supplied: stream_options' } },
  });
  await aiInteraction({ userId: 'u' }, async () => {
    const stream = await wrapped.chat.completions.create({
      model: 'gpt-4o-mini',
      messages: ask('hello'),
      stream: true,
    });
    for await (const _ of stream);
  });
  expect(analytics.named('ai_llm_response_received').at(-1)!.properties).toMatchObject({
    call_purpose: 'answer',
    byok: true,
    credits: 3,
  });
});
