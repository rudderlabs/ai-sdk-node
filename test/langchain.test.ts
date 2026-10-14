import { ChatAnthropic } from '@langchain/anthropic';
import Anthropic from '@anthropic-ai/sdk';
import { AIMessage } from '@langchain/core/messages';
import { RunnableLambda } from '@langchain/core/runnables';
import { BaseChatModel } from '@langchain/core/language_models/chat_models';
import type { BaseMessage } from '@langchain/core/messages';
import type { ChatResult } from '@langchain/core/outputs';
import { FakeListChatModel } from '@langchain/core/utils/testing';
import { tool } from '@langchain/core/tools';
import {
  Command,
  END,
  interrupt,
  MemorySaver,
  MessagesAnnotation,
  START,
  StateGraph,
} from '@langchain/langgraph';
import { ToolNode, toolsCondition } from '@langchain/langgraph/prebuilt';
import { ChatOpenAI } from '@langchain/openai';
import { startMockLlmServer, type MockLlmServer } from '@internal/testkit';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { z } from 'zod';
import { aiContext, aiInteraction, flush } from '../src/index.ts';
import { wrapAnthropic } from '../src/anthropic/index.ts';
import { markRecorded } from '../src/core/errors.ts';
import { RudderStackCallbackHandler } from '../src/langchain/index.ts';
import { captureWarnings, checkedClient, setup } from './helpers.ts';

const PRICES = {
  'gpt-4o-mini': { inputPerMtok: 0.15, outputPerMtok: 0.6, cachedInputPerMtok: 0.075 },
  'gpt-4o-mini-cache': { inputPerMtok: 0.15, outputPerMtok: 0.6, cachedInputPerMtok: 0.075 },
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

/** A chat model that answers with a fixed message, through BaseChatModel's own callbacks. */
class FixedChatModel extends BaseChatModel {
  constructor(private readonly reply: AIMessage) {
    super({});
  }
  _llmType(): string {
    return 'fixed';
  }
  async _generate(_messages: BaseMessage[]): Promise<ChatResult> {
    return { generations: [{ text: String(this.reply.content), message: this.reply }] };
  }
}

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
      primary_model: 'gpt-4o-mini-cache-2026-01-01',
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

  it('uses the top-level run name as an agent fallback', async () => {
    const analytics = setup();
    const handler = new RudderStackCallbackHandler();
    handler.handleChainStart({} as never, {}, 'root', undefined, [], {}, 'chain', 'Deep Agents');
    handler.handleChatModelStart({} as never, [], 'model', 'root', {}, [], {
      ls_provider: 'openai',
    });
    handler.handleLLMEnd(
      {
        generations: [[{ text: 'ok', message: new AIMessage('ok') } as never]],
        llmOutput: { tokenUsage: { promptTokens: 1, completionTokens: 1 } },
      },
      'model',
    );
    handler.handleChainEnd({}, 'root');
    expect(
      (analytics.response().usage_breakdown as Array<Record<string, unknown>>)[0],
    ).toMatchObject({
      agent_name: 'Deep Agents',
    });
  });

  it('keeps a configured agent name ahead of a generic root run name', async () => {
    const analytics = setup();
    const handler = new RudderStackCallbackHandler({ agentName: 'support_agent' });
    handler.handleChainStart({} as never, {}, 'root', undefined, [], {}, 'chain', 'LangGraph');
    handler.handleChatModelStart({} as never, [], 'model', 'root', {}, [], {
      ls_provider: 'openai',
    });
    handler.handleLLMEnd(
      {
        generations: [[{ text: 'ok', message: new AIMessage('ok') } as never]],
        llmOutput: { tokenUsage: { promptTokens: 1, completionTokens: 1 } },
      },
      'model',
    );
    handler.handleChainEnd({}, 'root');
    expect(
      (analytics.response().usage_breakdown as Array<Record<string, unknown>>)[0],
    ).toMatchObject({
      agent_name: 'support_agent',
    });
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

  it('records a stream the consumer breaks out of inside aiInteraction as a cancelled call', async () => {
    const analytics = setup();
    const handler = new RudderStackCallbackHandler();
    await aiInteraction({ userId: 'u' }, async () => {
      let chunks = 0;
      // LangChain reports a chunk's token after yielding it: the second chunk has seen message_start.
      for await (const _ of await chatAnthropic().stream('hi', { callbacks: [handler] }))
        if (++chunks === 2) break;
    });
    expect(analytics.response()).toMatchObject({
      response_status: 'cancelled',
      error_type: 'cancelled',
      llm_call_count: 1,
      // message_start already carried the input tokens (incl. cache)
      total_input_tokens: 1208,
    });
    expect(analytics.response()).not.toHaveProperty('total_cost_usd');
  });

  it('ends an owned interaction whose stream was broken off or aborted, instead of leaking it', async () => {
    const analytics = setup();
    const handler = new RudderStackCallbackHandler();
    const errors: unknown[] = [];
    const onError = handler.handleLLMError.bind(handler);
    handler.handleLLMError = (err, runId) => {
      errors.push({
        name: err.name,
        type: err.constructor.name,
        message: err.message,
        cause: String(err.cause),
      });
      onError(err, runId);
    };
    const meta = { metadata: { user_id: 'u' }, callbacks: [handler] };
    for await (const _ of await chatOpenAI().stream('hi', meta)) break;
    const controller = new AbortController();
    await expect(async () => {
      for await (const _ of await chatOpenAI().stream('hi', { ...meta, signal: controller.signal }))
        controller.abort();
    }).rejects.toThrow();
    // LangChain reports a break to no callback; an abort reaches handleLLMError only when it
    // interrupts a pending read, which depends on timing. Either way nothing is left open.
    const now = Date.now();
    const clock = vi.spyOn(Date, 'now').mockReturnValue(now + 11 * 60_000);
    try {
      await chatOpenAI().invoke('again', meta);
    } finally {
      clock.mockRestore();
    }
    const answers = analytics.named('ai_response_received').map((e) => e.properties);
    expect(
      answers.map((p) => p.response_status),
      `errors LangChain reported: ${JSON.stringify(errors)}`,
    ).toEqual(['cancelled', 'cancelled', 'success']);
    expect(answers[0]).toMatchObject({ llm_call_count: 1, error_type: 'cancelled' });
  });

  it('sums usage over the prompts of a run; candidates of a prompt repeat it', async () => {
    const analytics = setup();
    const handler = new RudderStackCallbackHandler();
    const prompt = (input: number, output: number) => {
      const message = new AIMessage({
        content: 'ok',
        usage_metadata: {
          input_tokens: input,
          output_tokens: output,
          total_tokens: input + output,
        },
      } as never);
      return [
        { text: 'ok', message },
        { text: 'ok', message },
      ];
    };
    await aiInteraction({ userId: 'u' }, async () => {
      handler.handleChatModelStart({ lc: 1, type: 'not_implemented', id: [] }, [[], []], 'run-b');
      handler.handleLLMEnd({ generations: [prompt(10, 2), prompt(20, 3)] }, 'run-b');
    });
    expect(analytics.response()).toMatchObject({
      llm_call_count: 1,
      total_input_tokens: 30,
      total_output_tokens: 5,
    });
  });

  it('keeps the usage a stream broke off with, summed over chunks', async () => {
    const analytics = setup();
    const handler = new RudderStackCallbackHandler();
    const chunk = (input: number, output: number) => ({
      chunk: {
        message: {
          usage_metadata: {
            input_tokens: input,
            output_tokens: output,
            total_tokens: input + output,
          },
        },
      },
    });
    await aiInteraction({ userId: 'u' }, async () => {
      handler.handleChatModelStart({ lc: 1, type: 'not_implemented', id: [] }, [[]], 'run-s');
      // As @langchain/anthropic sends them: input on message_start, output on message_delta.
      handler.handleLLMNewToken('', undefined, 'run-s', undefined, undefined, chunk(25, 0));
      handler.handleLLMNewToken('', undefined, 'run-s', undefined, undefined, chunk(0, 12));
      // the consumer stops here: LangChain reports nothing more
    });
    expect(analytics.response()).toMatchObject({
      response_status: 'cancelled',
      total_input_tokens: 25,
      total_output_tokens: 12,
    });
  });

  it('reports a run LangChain rejects as aborted as cancelled', async () => {
    const analytics = setup();
    const handler = new RudderStackCallbackHandler();
    for (const message of ['Aborted', 'AbortError']) {
      await aiInteraction({ userId: 'u' }, async () => {
        handler.handleChatModelStart({ lc: 1, type: 'not_implemented', id: [] }, [[]], message);
        handler.handleLLMError(new Error(message), message);
      });
    }
    for (const e of analytics.named('ai_response_received'))
      expect(e.properties).toMatchObject({ response_status: 'cancelled', error_type: 'cancelled' });
  });

  it('warns once when the handler only sits on the model constructor', async () => {
    setup();
    const handler = new RudderStackCallbackHandler();
    const model = new ChatOpenAI({
      model: 'gpt-4o-mini',
      apiKey: 'test',
      maxRetries: 0,
      configuration: { baseURL: llm.openaiBaseUrl },
      callbacks: [handler],
    });
    const input = { messages: [{ role: 'user', content: 'Where is order 1234?' }] };
    const warnings = await captureWarnings(async () => {
      await agentGraph(model).invoke(input, { metadata: { user_id: 'u' } });
      await agentGraph(model).invoke(input, { metadata: { user_id: 'u' } });
    });
    expect(warnings).toEqual([
      '[rudderstack-ai] RudderStackCallbackHandler saw a model run whose parent run it never saw; pass the handler in the invoke/stream config, not the model constructor',
    ]);
  });

  it('takes model and stop reason of a streamed Anthropic call from the message', async () => {
    const analytics = setup();
    const handler = new RudderStackCallbackHandler();
    await aiInteraction({ userId: 'u' }, async () => {
      for await (const _ of await chatAnthropic().stream('hi', { callbacks: [handler] }));
    });
    expect(analytics.response()).toMatchObject({
      primary_model: 'claude-sonnet-4-5-cache',
      finish_reason: 'end_turn',
    });
  });

  it('never sends a LangChain run id as response_id, and reads ephemeral cache writes', async () => {
    const analytics = setup({
      emitLlmCalls: true,
      prices: {
        fake: { inputPerMtok: 1, outputPerMtok: 1, cacheWritePerMtok: 2, cacheWrite1hPerMtok: 4 },
      },
    });
    const handler = new RudderStackCallbackHandler();
    const reply = new AIMessage({
      content: 'ok',
      response_metadata: { model_name: 'fake' },
      usage_metadata: {
        input_tokens: 100,
        output_tokens: 0,
        total_tokens: 100,
        input_token_details: {
          cache_creation: 0,
          ephemeral_5m_input_tokens: 10,
          ephemeral_1h_input_tokens: 20,
        },
      },
    } as never);
    await aiInteraction({ userId: 'u' }, async () => {
      await new FixedChatModel(reply).invoke('hi', {
        callbacks: [handler],
      });
      for await (const _ of await new FakeListChatModel({ responses: ['ok'] }).stream('hi', {
        callbacks: [handler],
      }));
    });
    const calls = analytics.named('ai_llm_response_received').map((e) => e.properties);
    expect(calls.map((c) => c.response_id)).toEqual([undefined, undefined]);
    // 70 uncached at 1, 10 five-minute writes at 2, 20 one-hour writes at 4
    expect(calls[0]!.cost_usd).toBeCloseTo((70 + 20 + 80) / 1e6, 12);
  });

  it("counts a failed call once when LangChain rethrows the wrapped client's error", async () => {
    const analytics = setup();
    llm.script('anthropic.messages', {
      status: 400,
      json: {
        type: 'error',
        error: { type: 'invalid_request_error', message: 'prompt is too long: 300000 tokens' },
      },
    });
    const model = new ChatAnthropic({
      model: 'claude-sonnet-4-5',
      apiKey: 'test',
      maxRetries: 0,
      anthropicApiUrl: llm.anthropicBaseUrl,
      // LangChain bundles its own @anthropic-ai/sdk types; the client is the same at runtime.
      createClient: (options) => wrapAnthropic(new Anthropic(options as never)) as never,
    });
    await expect(
      aiInteraction({ userId: 'u' }, () =>
        model.invoke('hi', { callbacks: [new RudderStackCallbackHandler()] }),
      ),
    ).rejects.toThrow(/too long/);
    // Counted once: the handler sees ContextOverflowError, whose cause the wrapper recorded.
    expect(analytics.response()).toMatchObject({ llm_call_count: 1, response_status: 'error' });
  });

  it('sends no prompt event when a LangGraph run resumes after interrupt()', async () => {
    const analytics = setup();
    const handler = new RudderStackCallbackHandler();
    const model = chatOpenAI();
    const graph = new StateGraph(MessagesAnnotation)
      .addNode('ask', async (state) => {
        const approved = interrupt('approve?');
        return {
          messages: [
            await model.invoke(`${String(approved)} ${String(state.messages.at(-1)!.content)}`),
          ],
        };
      })
      .addEdge(START, 'ask')
      .addEdge('ask', END)
      .compile({ checkpointer: new MemorySaver() });
    const config = {
      callbacks: [handler],
      configurable: { thread_id: 't1' },
      metadata: { user_id: 'u' },
    };
    await graph.invoke({ messages: [{ role: 'user', content: 'refund' }] }, config);
    await graph.invoke(new Command({ resume: 'yes' }), config);
    expect(analytics.names()).toEqual([
      'ai_user_prompt_created',
      'ai_response_received',
      'ai_response_received',
    ]);
    // the thread is the conversation
    expect(
      analytics.named('ai_response_received').map((e) => e.properties.conversation_id),
    ).toEqual(['t1', 't1']);
  });

  it('never classifies an interaction the handler opens itself', async () => {
    const analytics = setup({
      classifier: { classify: () => ({ intent: 'x', outcome: 'resolved' }) },
    });
    await chatOpenAI().invoke('hi', {
      callbacks: [new RudderStackCallbackHandler()],
      metadata: { user_id: 'u' },
    });
    await flush();
    expect(analytics.names()).toEqual(['ai_user_prompt_created', 'ai_response_received']);
  });
});
