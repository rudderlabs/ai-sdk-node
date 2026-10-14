import { readFileSync } from 'node:fs';
import Anthropic from '@anthropic-ai/sdk';
import { AIMessage } from '@langchain/core/messages';
import { startMockLlmServer, type MockLlmServer } from '@internal/testkit';
import OpenAI from 'openai';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { aiInteraction, clearPrices, registerPrice } from '../src/index.ts';
import { lookupPrice } from '../src/core/pricing.ts';
import { RudderStackCallbackHandler } from '../src/langchain/index.ts';
import { wrapAnthropic } from '../src/anthropic/index.ts';
import { wrapOpenAI } from '../src/openai/index.ts';
import { setup } from './helpers.ts';

interface FollowupVectors {
  gemini_provider_pricing: Array<{
    emitted_provider: string;
    registered_provider: string;
    price_applies: boolean;
  }>;
  gemini_thinking: {
    usage: { input: number; output: number; reasoning: number; total: number };
  };
  late_callbacks: { expected_new_interactions: number };
  truncated_streams: Array<{
    provider: 'anthropic' | 'openai';
    status: string;
    error_type: string;
    usage: {
      input: number;
      output: number;
      cached: number;
      cache_write?: number;
      reasoning?: number;
    };
    priced: boolean;
  }>;
}

const vectors = JSON.parse(
  readFileSync(new URL('../spec/fixtures/sdk-followups-v0.1.json', import.meta.url), 'utf8'),
) as FollowupVectors;

let llm: MockLlmServer;
beforeAll(async () => {
  llm = await startMockLlmServer();
});
afterAll(() => llm.close());
afterEach(clearPrices);

describe('SDK-5591 shared follow-up vectors', () => {
  it('preserves Gemini provider labels while matching Google prices', () => {
    for (const vector of vectors.gemini_provider_pricing) {
      clearPrices();
      registerPrice('gemini-2.5-flash', {
        inputPerMtok: 1,
        outputPerMtok: 2,
        provider: vector.registered_provider,
      });
      expect(lookupPrice(vector.emitted_provider, 'gemini-2.5-flash') !== undefined).toBe(
        vector.price_applies,
      );
    }
  });

  it('executes LangChain Gemini thinking token accounting', async () => {
    const analytics = setup();
    const handler = new RudderStackCallbackHandler();
    const usage = vectors.gemini_thinking.usage;
    const visibleOutput = usage.output - usage.reasoning;
    const reply = new AIMessage({
      content: 'ok',
      response_metadata: { model_name: 'gemini-2.5-flash' },
      usage_metadata: {
        input_tokens: usage.input,
        output_tokens: visibleOutput,
        total_tokens: usage.input + visibleOutput,
        output_token_details: { reasoning: usage.reasoning },
      },
    } as never);
    await aiInteraction({ userId: 'u' }, async () => {
      handler.handleChatModelStart({} as never, [[]], 'gemini-thinking', undefined, {}, [], {
        ls_provider: 'google_genai',
        ls_model_name: 'gemini-2.5-flash',
      });
      handler.handleLLMEnd(
        { generations: [[{ text: 'ok', message: reply } as never]] },
        'gemini-thinking',
      );
    });
    expect(analytics.response()).toMatchObject({
      total_input_tokens: usage.input,
      total_output_tokens: usage.output,
      total_reasoning_tokens: usage.reasoning,
      total_tokens: usage.total,
    });
  });

  it('executes late LangChain callback suppression', () => {
    const analytics = setup();
    const handler = new RudderStackCallbackHandler();
    handler.handleChainStart({} as never, {}, 'parent', undefined, [], { user_id: 'u' });
    handler.handleChainEnd({}, 'parent');
    const before = analytics.named('ai_response_received').length;
    handler.handleChatModelStart({} as never, [[]], 'late-model-child', 'parent', {}, [], {
      ls_provider: 'openai',
    });
    handler.handleLLMEnd({ generations: [] }, 'late-model-child');
    handler.handleChainStart({} as never, {}, 'late-chain-child', 'parent');
    handler.handleChainEnd({}, 'late-chain-child');
    expect(analytics.named('ai_response_received')).toHaveLength(
      before + vectors.late_callbacks.expected_new_interactions,
    );
  });

  it.each(vectors.truncated_streams)(
    'executes truncated stream partial usage for $provider',
    async (vector) => {
      const analytics = setup({
        prices: {
          'claude-sonnet-4-5': { inputPerMtok: 3, outputPerMtok: 15, cacheWritePerMtok: 3.75 },
          'gpt-4.1': { inputPerMtok: 2, outputPerMtok: 8 },
        },
      });
      if (vector.provider === 'anthropic') {
        llm.script('anthropic.messages', {
          sse: [
            {
              event: 'message_start',
              data: {
                type: 'message_start',
                message: {
                  id: 'msg-truncated',
                  type: 'message',
                  role: 'assistant',
                  model: 'claude-sonnet-4-5',
                  content: [],
                  stop_reason: null,
                  stop_sequence: null,
                  usage: {
                    input_tokens: vector.usage.input - (vector.usage.cache_write ?? 0),
                    cache_creation_input_tokens: vector.usage.cache_write ?? 0,
                    cache_read_input_tokens: vector.usage.cached,
                    output_tokens: 1,
                  },
                },
              },
            },
            {
              event: 'message_delta',
              data: {
                type: 'message_delta',
                delta: { stop_reason: 'end_turn', stop_sequence: null },
                usage: { output_tokens: vector.usage.output },
              },
            },
          ],
        });
        const stream = await wrapAnthropic(
          new Anthropic({ apiKey: 'sk-ant-test', baseURL: llm.anthropicBaseUrl, maxRetries: 0 }),
        ).messages.create({
          model: 'claude-sonnet-4-5',
          max_tokens: 10,
          messages: [{ role: 'user', content: 'hi' }],
          stream: true,
        });
        for await (const _ of stream);
      } else {
        llm.script('openai.responses', {
          sse: [
            {
              event: 'response.created',
              data: {
                type: 'response.created',
                response: {
                  id: 'resp-truncated',
                  object: 'response',
                  created_at: 1,
                  model: 'gpt-4.1',
                  status: 'in_progress',
                  output: [],
                  usage: {
                    input_tokens: vector.usage.input,
                    output_tokens: vector.usage.output,
                    total_tokens: vector.usage.input + vector.usage.output,
                    input_tokens_details: { cached_tokens: vector.usage.cached },
                    output_tokens_details: { reasoning_tokens: vector.usage.reasoning ?? 0 },
                  },
                },
              },
            },
          ],
        });
        const stream = await wrapOpenAI(
          new OpenAI({ apiKey: 'sk-test', baseURL: llm.openaiBaseUrl, maxRetries: 0 }),
        ).responses.create({ model: 'gpt-4.1', input: 'hi', stream: true });
        for await (const _ of stream);
      }
      const response = analytics.response();
      expect(response).toMatchObject({
        response_status: vector.status,
        error_type: vector.error_type,
        total_input_tokens: vector.usage.input,
        total_output_tokens: vector.usage.output,
        total_cached_input_tokens: vector.usage.cached,
      });
      if (vector.usage.cache_write !== undefined)
        expect(response.total_cache_write_tokens ?? 0).toBe(vector.usage.cache_write);
      if (vector.usage.reasoning !== undefined)
        expect(response.total_reasoning_tokens ?? 0).toBe(vector.usage.reasoning);
      if (!vector.priced) expect(response).not.toHaveProperty('total_cost_usd');
    },
  );
});
