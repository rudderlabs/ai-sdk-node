import { ChatAnthropic } from '@langchain/anthropic';
import { RunnableLambda } from '@langchain/core/runnables';
import { tool } from '@langchain/core/tools';
import { END, MessagesAnnotation, START, StateGraph } from '@langchain/langgraph';
import { ToolNode, toolsCondition } from '@langchain/langgraph/prebuilt';
import { ChatOpenAI } from '@langchain/openai';
import { startMockLlmServer, type MockLlmServer } from '@internal/testkit';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { z } from 'zod';
import { aiContext, aiInteraction } from '../src/index.ts';
import { markRecorded } from '../src/core/errors.ts';
import { RudderStackCallbackHandler } from '../src/langchain/index.ts';
import { checkedClient, setup } from './helpers.ts';

const PRICES = {
  'gpt-4o-mini': { inputPerMtok: 0.15, outputPerMtok: 0.6, cachedInputPerMtok: 0.075 },
};

let llm: MockLlmServer;
beforeAll(async () => {
  llm = await startMockLlmServer();
});
afterAll(() => llm.close());

const chatOpenAI = (model = 'gpt-4o-mini') =>
  new ChatOpenAI({
    model,
    apiKey: 'test',
    maxRetries: 0,
    configuration: { baseURL: llm.openaiBaseUrl },
  });
const chatAnthropic = (model = 'claude-sonnet-4-5-cache') =>
  new ChatAnthropic({
    model,
    apiKey: 'test',
    maxRetries: 0,
    anthropicApiUrl: llm.anthropicBaseUrl,
  });

const lookupOrder = tool(async ({ orderId }) => JSON.stringify({ orderId, status: 'shipped' }), {
  name: 'lookup_order',
  description: 'Look up an order',
  schema: z.object({ orderId: z.string() }),
});

function agentGraph(model: ChatOpenAI) {
  const bound = model.bindTools([lookupOrder]);
  return new StateGraph(MessagesAnnotation)
    .addNode('agent', async (state) => ({ messages: [await bound.invoke(state.messages)] }))
    .addNode('tools', new ToolNode([lookupOrder]))
    .addEdge(START, 'agent')
    .addConditionalEdges('agent', toolsCondition, ['tools', END])
    .addEdge('tools', 'agent')
    .compile();
}

describe('RudderStackCallbackHandler', () => {
  it('records a chat model call inside aiInteraction: usage, cache, model, provider, cost', async () => {
    const analytics = setup({ prices: PRICES });
    const handler = new RudderStackCallbackHandler();
    const reply = await aiInteraction(
      { userId: 'u', conversationId: 'c', intent: 'greeting' },
      () => chatOpenAI('gpt-4o-mini-cache').invoke('hello', { callbacks: [handler] }),
    );
    expect(reply.content).toContain('How can I help');
    const p = analytics.response();
    expect(p).toMatchObject({
      primary_model: 'gpt-4o-mini-cache-mock-2026',
      primary_provider: 'openai',
      finish_reason: 'stop',
      intent: 'greeting',
      llm_call_count: 1,
    });
    expect(p.total_cached_input_tokens).toBeGreaterThan(0);
    expect(p.total_cost_usd).toBeGreaterThan(0);
    expect(analytics.integrations()).toEqual(['langchain', 'langchain']);
  });

  it('records every model call and tool run of a LangGraph agent loop in one interaction', async () => {
    const analytics = setup();
    const handler = new RudderStackCallbackHandler({ agentName: 'support_agent' });
    const out = await aiInteraction({ userId: 'u', conversationId: 'c' }, () =>
      agentGraph(chatOpenAI()).invoke(
        { messages: [{ role: 'user', content: 'Where is order 1234?' }] },
        { callbacks: [handler] },
      ),
    );
    expect(String(out.messages.at(-1)!.content)).toContain('shipped');
    const p = analytics.response();
    expect(p).toMatchObject({ llm_call_count: 2, tool_call_count: 1 });
    expect((p.usage_breakdown as Array<Record<string, unknown>>)[0]!.agent_name).toBe(
      'support_agent',
    );
  });

  it('makes a graph run outside aiInteraction one interaction (adapter client)', async () => {
    setup({ global: false });
    const analytics = checkedClient();
    const handler = new RudderStackCallbackHandler({ analytics });
    await aiContext({ userId: 'u', conversationId: 'c' }, () =>
      agentGraph(chatOpenAI()).invoke(
        { messages: [{ role: 'user', content: 'Where is order 1234?' }] },
        { callbacks: [handler] },
      ),
    );
    const event = analytics.one('ai_response_received');
    expect(event.properties).toMatchObject({
      llm_call_count: 2,
      trigger: 'user',
      conversation_id: 'c',
    });
  });

  it('makes a chain with two model calls outside aiInteraction one interaction', async () => {
    const analytics = setup();
    const handler = new RudderStackCallbackHandler();
    const model = chatOpenAI();
    const chain = RunnableLambda.from(async (input: string) => {
      const first = await model.invoke(input);
      return model.invoke(`Summarise: ${String(first.content)}`);
    });
    await chain.invoke('hello', { callbacks: [handler] });
    expect(analytics.response()).toMatchObject({ llm_call_count: 2, trigger: 'user' });
    expect(analytics.named('ai_user_prompt_created')).toHaveLength(1);
  });

  it('records first token and usage of a streamed call', async () => {
    const analytics = setup();
    const handler = new RudderStackCallbackHandler();
    let text = '';
    await aiInteraction({ userId: 'u' }, async () => {
      for await (const chunk of await chatOpenAI().stream('hello', { callbacks: [handler] }))
        text += String(chunk.content);
    });
    expect(text).toContain('How can I help');
    const p = analytics.response();
    expect(p.total_input_tokens).toBeGreaterThan(0);
    expect(p.total_output_tokens).toBeGreaterThan(0);
    expect(p.time_to_first_token_ms).toBeGreaterThanOrEqual(0);
  });

  it('normalises Anthropic cache tokens through LangChain', async () => {
    const analytics = setup();
    const handler = new RudderStackCallbackHandler();
    await aiInteraction({ userId: 'u' }, () =>
      chatAnthropic().invoke('hello', { callbacks: [handler] }),
    );
    const p = analytics.response();
    expect(p).toMatchObject({ primary_provider: 'anthropic', total_cached_input_tokens: 1000 });
    expect(p.total_input_tokens).toBeGreaterThanOrEqual(1200);
  });

  it('records a model error and rethrows it', async () => {
    const analytics = setup();
    const handler = new RudderStackCallbackHandler();
    await expect(
      aiInteraction({ userId: 'u' }, () =>
        chatOpenAI('gpt-rate-limit').invoke('x', { callbacks: [handler] }),
      ),
    ).rejects.toThrow();
    expect(analytics.response()).toMatchObject({
      response_status: 'error',
      error_type: 'rate_limit',
    });
  });

  it('records a failing chain outside aiInteraction as an error', async () => {
    const analytics = setup();
    const handler = new RudderStackCallbackHandler();
    const chain = RunnableLambda.from(async () => {
      throw Object.assign(new Error('boom'), { status: 500 });
    });
    await expect(chain.invoke('x', { callbacks: [handler] })).rejects.toThrow('boom');
    expect(analytics.response()).toMatchObject({
      response_status: 'error',
      error_type: 'api_error',
    });
  });

  it('opens a user-triggered interaction from run metadata outside aiInteraction', async () => {
    const analytics = setup();
    const handler = new RudderStackCallbackHandler();
    await chatOpenAI().invoke('hello', {
      callbacks: [handler],
      metadata: {
        user_id: 'user_1',
        conversation_id: 'conv_meta',
        intent: 'refund_request',
        feature: 'agent',
        trace_id: 't1',
      },
      tags: ['agent:triage'],
    });
    const prompt = analytics.one('ai_user_prompt_created');
    expect(prompt.userId).toBe('user_1');
    expect(prompt.properties).toMatchObject({
      conversation_id: 'conv_meta',
      intent: 'refund_request',
      feature: 'agent',
    });
    const p = analytics.response();
    expect(p).toMatchObject({
      trigger: 'user',
      conversation_id: 'conv_meta',
      intent: 'refund_request',
      trace_id: 't1',
    });
    expect((p.usage_breakdown as Array<Record<string, unknown>>)[0]!.agent_name).toBe('triage');
    expect(analytics.integrations()).toEqual(['langchain', 'langchain']);
  });

  it('honours emitPrompt: false and trigger: system, and agent_name metadata', async () => {
    const analytics = setup();
    const handler = new RudderStackCallbackHandler({
      emitPrompt: false,
      trigger: 'system',
      agentName: 'fallback',
    });
    await chatOpenAI().invoke('hello', {
      callbacks: [handler],
      metadata: { lc_agent_name: 'researcher' },
    });
    expect(analytics.names()).toEqual(['ai_response_received']);
    const p = analytics.response();
    expect(p.trigger).toBe('system');
    expect((p.usage_breakdown as Array<Record<string, unknown>>)[0]!.agent_name).toBe('researcher');
  });

  it('skips a failed call another adapter already recorded, and dedupes tool calls by ID', async () => {
    const analytics = setup();
    const handler = new RudderStackCallbackHandler();
    await aiInteraction({ userId: 'u' }, async (interaction) => {
      const err = Object.assign(new Error('slow down'), { status: 429 });
      interaction.recordCall({ provider: 'openai', model: 'm', errorType: 'rate_limit' });
      markRecorded(err);
      handler.handleChatModelStart({} as never, [], 'run-1', undefined, {}, [], {
        ls_provider: 'openai',
      });
      handler.handleLLMError(err, 'run-1');
      interaction.recordToolCall(1, ['call_1']);
      handler.handleToolStart(
        {} as never,
        '{}',
        'run-2',
        undefined,
        [],
        {},
        'lookup_order',
        'call_1',
      );
      handler.handleToolEnd('ok', 'run-2');
    });
    expect(analytics.response()).toMatchObject({ llm_call_count: 1, tool_call_count: 1 });
  });

  it('measures tool runs and their failures for tool_breakdown, deduped by tool-call ID', async () => {
    const analytics = setup({ toolBreakdown: true });
    const handler = new RudderStackCallbackHandler();
    const failing = tool(
      () => {
        throw new Error('backend down');
      },
      { name: 'refund', description: 'Refund', schema: z.object({}) },
    );
    const call = (id: string) => ({
      name: 'lookup_order',
      args: { orderId: '1' },
      id,
      type: 'tool_call' as const,
    });
    await aiInteraction({ userId: 'u' }, async (interaction) => {
      // a provider wrapper already counted call_1 by ID
      interaction.recordToolCall(1, [{ id: 'call_1', name: 'lookup_order' }]);
      await lookupOrder.invoke(call('call_1'), { callbacks: [handler] });
      await lookupOrder.invoke(call('call_2'), { callbacks: [handler] });
      // no tool-call ID: still measured, keyed by its run
      await lookupOrder.invoke({ orderId: '2' }, { callbacks: [handler] });
      await expect(
        failing.invoke(
          { name: 'refund', args: {}, id: 'call_3', type: 'tool_call' },
          {
            callbacks: [handler],
          },
        ),
      ).rejects.toThrow('backend down');
    });
    const p = analytics.response();
    expect(p.tool_call_count).toBe(4);
    const [lookup, refund] = p.tool_breakdown as Array<Record<string, unknown>>;
    expect(lookup).toMatchObject({ tool_name: 'lookup_order', call_count: 3, error_count: 0 });
    expect(lookup!.duration_ms).toEqual(expect.any(Number));
    expect(refund).toMatchObject({ tool_name: 'refund', call_count: 1, error_count: 1 });
    expect(refund!.duration_ms).toEqual(expect.any(Number));
  });

  it('is shared, not copied', () => {
    const handler = new RudderStackCallbackHandler();
    expect(handler.copy()).toBe(handler);
    expect(handler.awaitHandlers).toBe(true);
  });
});
