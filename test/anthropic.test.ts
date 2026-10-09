import Anthropic from '@anthropic-ai/sdk';
import { startMockLlmServer, type MockLlmServer } from '@internal/testkit';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { aiInteraction } from '../src/index.ts';
import { wrapAnthropic } from '../src/anthropic/index.ts';
import { checkedClient, setup } from './helpers.ts';

const PRICES = {
  'claude-sonnet-4-5': {
    inputPerMtok: 3,
    outputPerMtok: 15,
    cachedInputPerMtok: 0.3,
    cacheWritePerMtok: 3.75,
  },
};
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
});

describe('setup', () => {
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
});
