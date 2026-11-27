import Anthropic from '@anthropic-ai/sdk';
import { startMockLlmServer, type MockLlmServer } from '@internal/testkit';
import { ChatAnthropic } from '@langchain/anthropic';
import { Document } from '@langchain/core/documents';
import { BaseChatModel } from '@langchain/core/language_models/chat_models';
import type { BaseMessage } from '@langchain/core/messages';
import { AIMessage } from '@langchain/core/messages';
import type { ChatResult } from '@langchain/core/outputs';
import { BaseRetriever } from '@langchain/core/retrievers';
import { RunnableLambda, RunnableSequence, type RunnableConfig } from '@langchain/core/runnables';
import { tool } from '@langchain/core/tools';
import { FakeListChatModel } from '@langchain/core/utils/testing';
import {
  Annotation,
  Command,
  END,
  interrupt,
  MemorySaver,
  MessagesAnnotation,
  Send,
  START,
  StateGraph,
} from '@langchain/langgraph';
import { ToolNode, toolsCondition } from '@langchain/langgraph/prebuilt';
import { ChatOpenAI } from '@langchain/openai';
import { createRequire } from 'node:module';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { z } from 'zod';
import { wrapAnthropic } from '../src/anthropic/index.ts';
import { markRecorded } from '../src/core/errors.ts';
import {
  aiContext,
  aiInteraction,
  configure,
  flush,
  joinInteraction,
  startInteraction,
  type ErrorInfo,
} from '../src/index.ts';
import { wrapOpenAI } from '../src/openai/index.ts';
import { RudderStackCallbackHandler } from '../src/langchain/index.ts';
import { captureWarnings, checkedClient, setup } from './helpers.ts';
import { langchainUsageChunk } from './stream-helpers.ts';

// The lowest-peers job installs older LangChain packages than the dev dependencies.
const require = createRequire(import.meta.url);
const versionOf = (name: string) =>
  (require(`${name}/package.json`) as { version: string }).version;
const atLeast = (name: string, min: string) =>
  versionOf(name).localeCompare(min, undefined, { numeric: true }) >= 0;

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

/** Replies with queued messages in order; binds tools (as agents need) without changing them. */
class ScriptedChatModel extends BaseChatModel {
  constructor(private readonly replies: AIMessage[]) {
    super({});
  }
  _llmType(): string {
    return 'scripted';
  }
  override bindTools(): this {
    return this;
  }
  async _generate(_messages: BaseMessage[]): Promise<ChatResult> {
    const message = this.replies.shift()!;
    return { generations: [{ text: String(message.content), message }] };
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

  it('keeps nested and root retriever runs in one owned interaction each', async () => {
    const analytics = setup();
    const handler = new RudderStackCallbackHandler();
    const retriever = new (class extends BaseRetriever {
      lc_namespace = ['test', 'retriever'];
      override async _getRelevantDocuments(query: string) {
        return [new Document({ pageContent: `context for ${query}` })];
      }
    })();
    const chain = RunnableSequence.from([
      retriever,
      (documents: Document[]) => documents[0]!.pageContent,
      chatOpenAI(),
    ]);

    await chain.invoke('order 1234', { callbacks: [handler] });
    await retriever.invoke('order 5678', { callbacks: [handler] });

    expect(analytics.named('ai_response_received').map((event) => event.properties)).toEqual([
      expect.objectContaining({ llm_call_count: 1, response_status: 'success' }),
      expect.objectContaining({ llm_call_count: 0, response_status: 'success' }),
    ]);
  });

  it('ends a root retriever error as one failed interaction', async () => {
    const analytics = setup();
    const handler = new RudderStackCallbackHandler();
    const retriever = new (class extends BaseRetriever {
      lc_namespace = ['test', 'failing-retriever'];
      override async _getRelevantDocuments(): Promise<Document[]> {
        throw Object.assign(new Error('retrieval failed'), { status: 500 });
      }
    })();

    await expect(retriever.invoke('order', { callbacks: [handler] })).rejects.toThrow(
      'retrieval failed',
    );
    expect(analytics.response()).toMatchObject({
      llm_call_count: 0,
      response_status: 'error',
      error_type: 'api_error',
    });
  });

  it('attributes Deep Agents subagent usage to the subagent', async (ctx) => {
    // deepagents pulls in langchain, which needs @langchain/core 1.4.2 or later.
    if (!atLeast('@langchain/core', '1.4.2'))
      ctx.skip(
        `deepagents requires @langchain/core 1.4.2 or later (installed ${versionOf('@langchain/core')})`,
      );
    const { createDeepAgent } = await import('deepagents');
    const analytics = setup();
    const call = (name: string, args: Record<string, unknown>, id: string) => [
      { name, args, id, type: 'tool_call' as const },
    ];
    const reply = (id: string, input: number, output: number, fields: Record<string, unknown>) =>
      new AIMessage({
        content: '',
        usage_metadata: {
          input_tokens: input,
          output_tokens: output,
          total_tokens: input + output,
        },
        response_metadata: { model_name: 'gpt-4o', id },
        ...fields,
      } as never);
    const model = new ScriptedChatModel([
      reply('d1', 900, 20, {
        tool_calls: call(
          'task',
          { description: 'check order 7', subagent_type: 'researcher' },
          'c0',
        ),
      }),
      reply('d2', 300, 10, { tool_calls: call('lookup_order', { orderId: '7' }, 'c1') }),
      reply('d3', 350, 8, { content: 'order 7 refunded' }),
      reply('d4', 1000, 15, { content: 'Your refund is done.' }),
    ]);
    const agent = createDeepAgent({
      model,
      tools: [lookupOrder],
      systemPrompt: 'be brief',
      name: 'support',
      subagents: [
        {
          name: 'researcher',
          description: 'looks things up',
          systemPrompt: 'research',
          tools: [lookupOrder],
        },
      ],
    });
    let id: string | undefined;
    const result = await aiInteraction(
      { userId: 'u', conversationId: 'c', feature: 'research_agent' },
      (interaction) => {
        id = interaction.id;
        return agent.invoke(
          { messages: [{ role: 'user', content: 'refund?' }] },
          { callbacks: [new RudderStackCallbackHandler()] },
        );
      },
    );
    expect(String(result.messages.at(-1)!.content)).toBe('Your refund is done.');
    const p = analytics.response();
    expect(p).toMatchObject({ interaction_id: id, llm_call_count: 4, tool_call_count: 2 });
    const byAgent = Object.fromEntries(
      (p.usage_breakdown as Array<Record<string, unknown>>).map((e) => [e.agent_name, e]),
    );
    expect(byAgent.support).toMatchObject({ call_count: 2 });
    expect(byAgent.researcher).toMatchObject({ call_count: 2, input_tokens: 650 });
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

  it('reports a chain that fails in app code as app_error; its tool failure keeps api_error', async () => {
    const analytics = setup({ toolBreakdown: true });
    const handler = new RudderStackCallbackHandler();
    const chain = RunnableLambda.from(async () => {
      throw new Error('bad state');
    });
    await expect(chain.invoke('x', { callbacks: [handler] })).rejects.toThrow('bad state');
    const failing = tool(
      () => {
        throw new Error('backend down');
      },
      { name: 'lookup', schema: z.object({}) },
    );
    await expect(failing.invoke({}, { callbacks: [handler] })).rejects.toThrow('backend down');
    const [chainAnswer, toolAnswer] = analytics
      .named('ai_response_received')
      .map((e) => e.properties);
    expect(chainAnswer).toMatchObject({ response_status: 'error', error_type: 'app_error' });
    expect(toolAnswer).toMatchObject({
      response_status: 'error',
      error_type: 'app_error',
      tool_breakdown: [expect.objectContaining({ error_types: { api_error: 1 } })],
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

  it('names the enclosing tool run as parent_tool of the tools a subagent runs inside it', async () => {
    const analytics = setup({ toolBreakdown: true });
    const lookup = tool(async () => 'shipped', {
      name: 'lookup_order',
      description: 'Look up an order',
      schema: z.object({}),
    });
    // A Deep Agents `task` tool: it runs a subagent whose own tool runs are its children.
    const task = tool(
      async (_input, config) =>
        lookup.invoke({}, { ...config, metadata: { lc_agent_name: 'researcher' } }),
      { name: 'task', description: 'Delegate to a subagent', schema: z.object({}) },
    );
    await aiInteraction({ userId: 'u' }, () =>
      task.invoke({}, { callbacks: [new RudderStackCallbackHandler({ agentName: 'root' })] }),
    );
    expect(analytics.response().tool_breakdown).toEqual([
      expect.objectContaining({
        agent_name: 'researcher',
        tool_name: 'lookup_order',
        parent_tool: 'task',
      }),
      expect.not.objectContaining({ parent_tool: expect.anything() }),
    ]);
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
      // @langchain/anthropic >= 1.6.5 reports usage only on message_delta, which a broken-off stream never reaches;
      // older releases report message_start's input tokens (incl. cache).
      total_input_tokens: atLeast('@langchain/anthropic', '1.6.5') ? 0 : 1208,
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
    const chunk = langchainUsageChunk;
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

  it('keeps the usage a stream reported before it failed, on the call and the answer', async () => {
    const analytics = setup({ emitLlmCalls: true });
    const handler = new RudderStackCallbackHandler();
    const chunk = langchainUsageChunk;
    await aiInteraction({ userId: 'u' }, async () => {
      handler.handleChatModelStart({ lc: 1, type: 'not_implemented', id: [] }, [[]], 'run-f');
      handler.handleLLMNewToken('', undefined, 'run-f', undefined, undefined, chunk(25, 0));
      handler.handleLLMNewToken('', undefined, 'run-f', undefined, undefined, chunk(0, 12));
      handler.handleLLMError(Object.assign(new Error('rate limited'), { status: 429 }), 'run-f');
    });
    expect(analytics.one('ai_llm_response_received').properties).toMatchObject({
      error_type: 'rate_limit',
      input_tokens: 25,
      output_tokens: 12,
    });
    expect(analytics.response()).toMatchObject({
      response_status: 'error',
      error_type: 'rate_limit',
      llm_call_count: 1,
      total_input_tokens: 25,
      total_output_tokens: 12,
    });
  });

  it('counts Gemini thinking (total_tokens beyond input and output) as output, streamed or not', async () => {
    const analytics = setup();
    const handler = new RudderStackCallbackHandler();
    // As @langchain/google-genai reports usage: output_tokens is candidatesTokenCount only.
    const usage = (input: number, output: number, total: number) => ({
      usage_metadata: { input_tokens: input, output_tokens: output, total_tokens: total },
    });
    const start = (runId: string, provider: string) =>
      handler.handleChatModelStart(
        { lc: 1, type: 'not_implemented', id: [] },
        [[]],
        runId,
        undefined,
        undefined,
        undefined,
        { ls_provider: provider, ls_model_name: 'gemini-2.5-flash' },
      );
    await aiInteraction({ userId: 'u' }, async () => {
      start('stream', 'google_genai');
      // Stream chunks carry the differences of Gemini's running totals.
      handler.handleLLMNewToken('', undefined, 'stream', undefined, undefined, {
        chunk: { message: usage(10, 2, 15) },
      });
      handler.handleLLMNewToken('', undefined, 'stream', undefined, undefined, {
        chunk: { message: usage(0, 3, 5) },
      });
      handler.handleLLMError(new Error('Aborted'), 'stream');
      start('invoke', 'google_vertexai');
      handler.handleLLMEnd(
        {
          generations: [
            [
              {
                text: 'ok',
                message: new AIMessage({ content: 'ok', ...usage(4, 1, 8) } as never),
              } as never,
            ],
          ],
        },
        'invoke',
      );
    });
    expect(analytics.response()).toMatchObject({
      total_input_tokens: 14,
      // (2 + 3) + (3 + 2) streamed, 1 + 3 invoked
      total_output_tokens: 14,
      total_reasoning_tokens: 8,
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
    // the interrupted run is paused, not a success; the resume answers
    expect(analytics.named('ai_response_received').map((e) => e.properties)).toEqual([
      expect.objectContaining({
        response_status: 'paused',
        pause_reason: 'human_input',
        llm_call_count: 0,
      }),
      expect.objectContaining({ response_status: 'success', llm_call_count: 1 }),
    ]);
    expect(analytics.named('ai_response_received')[0]!.properties).not.toHaveProperty('error_type');
    expect(analytics.named('ai_response_received')[1]!.properties).not.toHaveProperty(
      'pause_reason',
    );
  });

  it('pauses at interrupt() after Send branches and a subgraph, and resumes the same interaction', async () => {
    const analytics = setup();
    const handler = new RudderStackCallbackHandler();
    const model = chatOpenAI();
    const Section = Annotation.Root({
      name: Annotation<string>(),
      drafts: Annotation<string[]>({ reducer: (a, b) => a.concat(b), default: () => [] }),
    });
    const section = new StateGraph(Section)
      .addNode('draft', async (s) => ({ drafts: [String((await model.invoke(s.name)).content)] }))
      .addEdge(START, 'draft')
      .addEdge('draft', END)
      .compile();
    const State = Annotation.Root({
      drafts: Annotation<string[]>({ reducer: (a, b) => a.concat(b), default: () => [] }),
      answer: Annotation<string>(),
    });
    const graph = new StateGraph(State)
      .addNode('section', async (s: typeof Section.State) => ({
        drafts: (await section.invoke({ name: s.name })).drafts,
      }))
      .addNode('approve', () => {
        interrupt('approve?');
        return {};
      })
      .addNode('finish', async (s) => ({
        answer: String((await model.invoke(s.drafts.join(' '))).content),
      }))
      .addConditionalEdges(START, () => ['a', 'b'].map((name) => new Send('section', { name })))
      .addEdge('section', 'approve')
      .addEdge('approve', 'finish')
      .addEdge('finish', END)
      .compile({ checkpointer: new MemorySaver() });
    const config = {
      callbacks: [handler],
      configurable: { thread_id: 't2' },
      metadata: { user_id: 'u', interaction_id: 'turn-1' },
    };
    await graph.invoke({}, config);
    await graph.invoke(new Command({ resume: true }), config);
    expect(analytics.names()).toEqual([
      'ai_user_prompt_created',
      'ai_response_received',
      'ai_response_received',
    ]);
    expect(analytics.named('ai_response_received').map((e) => e.properties)).toEqual([
      expect.objectContaining({
        interaction_id: 'turn-1',
        response_status: 'paused',
        llm_call_count: 2,
      }),
      expect.objectContaining({
        interaction_id: 'turn-1',
        response_status: 'success',
        llm_call_count: 1,
      }),
    ]);
  });

  it('pauses an interrupt inside aiInteraction; the resume sends no prompt', async () => {
    const analytics = setup();
    const model = chatOpenAI();
    const graph = new StateGraph(MessagesAnnotation)
      .addNode('plan', async (state) => ({ messages: [await model.invoke(state.messages)] }))
      .addNode('finish', async (state) => {
        interrupt('approve?');
        return { messages: [await model.invoke(state.messages)] };
      })
      .addEdge(START, 'plan')
      .addEdge('plan', 'finish')
      .addEdge('finish', END)
      .compile({ checkpointer: new MemorySaver() });
    const config = {
      callbacks: [new RudderStackCallbackHandler()],
      configurable: { thread_id: 't-app' },
    };
    const ids = { userId: 'u', conversationId: 't-app', interactionId: 'turn-1' };
    await aiInteraction({ ...ids, promptText: 'hi' }, () =>
      graph.invoke({ messages: [{ role: 'user', content: 'hi' }] }, config),
    );
    await aiInteraction({ ...ids, emitPrompt: false }, () =>
      graph.invoke(new Command({ resume: true }), config),
    );
    expect(analytics.names()).toEqual([
      'ai_user_prompt_created',
      'ai_response_received',
      'ai_response_received',
    ]);
    expect(analytics.named('ai_response_received').map((e) => e.properties)).toEqual([
      expect.objectContaining({
        interaction_id: 'turn-1',
        response_status: 'paused',
        pause_reason: 'human_input',
        llm_call_count: 1,
      }),
      expect.objectContaining({
        interaction_id: 'turn-1',
        response_status: 'success',
        llm_call_count: 1,
      }),
    ]);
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

describe('limits: run map', () => {
  it('holds at most maxMapEntries runs, reporting limit_reached', () => {
    const calls: ErrorInfo[] = [];
    setup({ onError: (_e, info) => calls.push(info), limits: { maxMapEntries: 2 } });
    const handler = new RudderStackCallbackHandler();
    try {
      for (let i = 0; i < 3; i++) handler.handleChainStart({} as never, {}, `run-${String(i)}`);
      expect(handler.runCount).toBe(2);
      expect(calls).toEqual([{ kind: 'limit_reached', where: 'langchain.runs' }]);
    } finally {
      configure({ limits: null });
    }
  });
});

it.each(
  (['open', 'ended', 'paused', 'cancelled'] as const).flatMap((phase) =>
    (['chat', 'chain', 'tool', 'retriever'] as const).map((kind) => ({ phase, kind })),
  ),
)(
  'saved LangChain config preserves finished parent: $kind interaction=$phase',
  async ({ phase, kind }) => {
    const a = setup({ emitSpans: true });
    const original = startInteraction({ userId: 'original' });
    const target = startInteraction({ userId: 'joined' });
    const handler = new RudderStackCallbackHandler();
    let config: RunnableConfig | undefined;
    const chain = RunnableLambda.from(async (_input, c) => {
      config = c;
      if (phase === 'paused') original.pause();
      if (phase === 'cancelled') original.end({ status: 'cancelled' });
      return 'queued';
    });
    const retriever = new (class extends BaseRetriever {
      lc_namespace = ['test'];
      override async _getRelevantDocuments() {
        return [new Document({ pageContent: 'found' })];
      }
    })({});
    try {
      await original.run(() => chain.invoke('hi', { callbacks: [handler], runName: 'old-chain' }));
      if (phase === 'ended') original.end();
      const children: Record<typeof kind, () => Promise<unknown>> = {
        chat: () => new FakeListChatModel({ responses: ['ok'] }).invoke('hi', config),
        chain: () =>
          RunnableLambda.from(async () => 'ok').invoke('hi', { ...config, runName: 'late-chain' }),
        tool: () =>
          tool(async () => 'ok', { name: 'late-tool', schema: z.object({}) }).invoke({}, config),
        retriever: () => retriever.invoke('hi', { ...config, runName: 'late-retriever' }),
      };
      await joinInteraction({ interactionId: target.id }, children[kind]);
      target.end();
      original.end();
      const spans = a.named('ai_otel_span');
      const parent = spans.find((e) => e.properties.span_name === 'old-chain')!;
      const descendants = spans.filter((e) => e !== parent);
      expect(descendants).toHaveLength(1);
      for (const child of descendants) {
        expect(child.properties.parent_span_id).toBe(parent.properties.span_id);
        expect(child.properties.trace_id).toBe(parent.properties.trace_id);
        expect(child.properties.interaction_id).toBe(target.id);
        expect(child.userId).toBe('joined');
      }
      expect(handler.runCount).toBe(0);
    } finally {
      original.end();
      target.end();
    }
  },
);

it('finished LangChain lineage stays within maxMapEntries', async () => {
  setup({ emitSpans: true, limits: { maxMapEntries: 2 } });
  const original = startInteraction({ userId: 'u' });
  const handler = new RudderStackCallbackHandler();
  try {
    for (let i = 0; i < 3; i++)
      await original.run(() =>
        RunnableLambda.from(async () => 'done').invoke('hi', { callbacks: [handler] }),
      );
    expect(handler.runCount).toBe(0);
    expect(handler.finishedRunCount).toBe(2);
    original.end();
    expect(handler.runCount).toBe(0);
  } finally {
    original.end();
    configure({ limits: null });
  }
});

it.each(
  [false, true].flatMap((emitSpans) =>
    ['chat', 'tool', 'chain'].map((kind) => ({ emitSpans, kind })),
  ),
)(
  'late saved config under original open interaction: $kind emitSpans=$emitSpans',
  async ({ emitSpans, kind }) => {
    const a = setup({ emitSpans });
    const original = startInteraction({ userId: 'original' });
    const handler = new RudderStackCallbackHandler();
    let config: RunnableConfig | undefined;
    try {
      await original.run(async () => {
        await RunnableLambda.from(async (_i, c) => {
          config = c;
          return 'queued';
        }).invoke('hi', { callbacks: [handler], runName: 'parent' });
        const model = () => new FakeListChatModel({ responses: ['ok'] });
        if (kind === 'chat') await model().invoke('hi', config);
        if (kind === 'tool')
          await tool(async () => 'ok', { name: 'late-tool', schema: z.object({}) }).invoke(
            {},
            config,
          );
        if (kind === 'chain')
          await RunnableLambda.from(async (_i, c) => model().invoke('hi', c)).invoke('hi', config);
      });
      original.end();
      expect(a.response()[kind === 'tool' ? 'tool_call_count' : 'llm_call_count']).toBe(1);
    } finally {
      original.end();
    }
  },
);

it.each(
  [false, true].flatMap((emitSpans) =>
    ['chat', 'stream', 'chain', 'tool', 'retriever'].map((kind) => ({ emitSpans, kind })),
  ),
)(
  'explicit child interaction inside a join keeps its calls: $kind emitSpans=$emitSpans',
  async ({ emitSpans, kind }) => {
    const a = setup({ emitSpans, emitLlmCalls: true });
    const target = startInteraction({ userId: 'target', captureContent: true });
    const child = startInteraction({ userId: 'child', captureContent: false });
    const handler = new RudderStackCallbackHandler();
    try {
      const retriever = new (class extends BaseRetriever {
        lc_namespace = ['test'];
        override async _getRelevantDocuments() {
          return [new Document({ pageContent: 'found' })];
        }
      })({});
      await joinInteraction({ interactionId: target.id }, () =>
        child.run(() =>
          RunnableLambda.from(async (_i, c) => {
            if (kind === 'chat')
              return new FakeListChatModel({ responses: ['ok'] }).invoke(
                'child-private-content',
                c,
              );
            if (kind === 'stream') {
              for await (const _ of await new FakeListChatModel({ responses: ['ok'] }).stream(
                'child-private-content',
                c,
              )) {
                // Consume the stream through its terminal callback.
              }
              return 'ok';
            }
            if (kind === 'chain')
              return RunnableLambda.from(async (_i, inner) =>
                new FakeListChatModel({ responses: ['ok'] }).invoke('child-private-content', inner),
              ).invoke('child-private-content', { ...c, runName: 'inner-chain' });
            if (kind === 'tool')
              return tool(async () => 'ok', { name: 'inner-tool', schema: z.object({}) }).invoke(
                {},
                c,
              );
            return retriever.invoke('child-private-content', c);
          }).invoke('hi', { callbacks: [handler], runName: 'child-chain' }),
        ),
      );
      child.end();
      target.end();
      const answers = a.named('ai_response_received');
      expect(JSON.stringify(a.events)).not.toContain('child-private-content');
      if (kind !== 'retriever') {
        const field = kind === 'tool' ? 'tool_call_count' : 'llm_call_count';
        expect(answers.find((e) => e.userId === 'child')!.properties[field]).toBe(1);
        expect(answers.find((e) => e.userId === 'target')!.properties[field]).toBe(0);
      }
      if (emitSpans) expect(a.named('ai_otel_span').every((e) => e.userId === 'child')).toBe(true);
    } finally {
      child.end();
      target.end();
    }
  },
);

it.each(
  [false, true].flatMap((emitSpans) =>
    ['direct', 'nested-chain'].flatMap((kind) =>
      ['end', 'pause'].flatMap((exit) =>
        [false, true].flatMap((resumed) =>
          ['ambient', 'join'].map((scope) => ({ emitSpans, kind, exit, resumed, scope })),
        ),
      ),
    ),
  ),
)(
  'saved config cancels abandoned stream: $kind spans=$emitSpans exit=$exit resumed=$resumed scope=$scope',
  async ({ emitSpans, kind, exit, resumed, scope }) => {
    const a = setup({ emitSpans });
    const original = startInteraction({ userId: 'original' });
    const handler = new RudderStackCallbackHandler();
    let config: RunnableConfig | undefined;
    try {
      await original.run(() =>
        RunnableLambda.from(async (_i, c) => {
          config = c;
          return 'saved';
        }).invoke('hi', { callbacks: [handler], runName: 'original-parent' }),
      );
      if (resumed) {
        original.pause();
        original.resume();
      }
      const work = async () => {
        const model = new FakeListChatModel({ responses: ['hello'] });
        if (kind === 'direct') {
          let n = 0;
          for await (const _ of await model.stream('hi', config)) if (++n === 2) break;
        } else {
          await RunnableLambda.from(async (_i, c) => {
            let n = 0;
            for await (const _ of await model.stream('hi', c)) if (++n === 2) break;
            return 'stopped';
          }).invoke('hi', config);
        }
      };
      if (scope === 'join') await joinInteraction({ interactionId: original.id }, work);
      else await original.run(work);
      if (exit === 'end') original.end();
      else original.pause();
      const answer = a.named('ai_response_received').at(-1)!;
      expect(answer.properties.llm_call_count).toBe(1);
      if (exit === 'end') expect(answer.properties.error_type).toBe('cancelled');
      else expect(answer.properties.response_status).toBe('paused');
      expect(handler.runCount).toBe(0);
    } finally {
      original.resume();
      original.end();
    }
  },
);

/** A real LangChain model invoking a wrapped provider, exercising cross-observer deduplication. */
class SavedConfigWrappedModel extends BaseChatModel {
  override _llmType() {
    return 'saved-config-wrapped';
  }
  override getLsParams() {
    return { ls_provider: 'openai', ls_model_name: 'm', ls_model_type: 'chat' as const };
  }
  override async _generate(): Promise<ChatResult> {
    const response = await wrapOpenAI({
      chat: {
        completions: {
          create: async (_request: unknown) => ({
            id: 'wrapped-sibling-response',
            model: 'm',
            usage: { prompt_tokens: 2, completion_tokens: 1 },
            choices: [{ finish_reason: 'stop', message: { content: 'provider-answer' } }],
          }),
        },
      },
    }).chat.completions.create({
      model: 'm',
      messages: [{ role: 'user', content: 'child-private-content' }],
    });
    return {
      llmOutput: { id: response.id },
      generations: [{ text: 'provider-answer', message: new AIMessage('provider-answer') }],
    };
  }
}

it.each(
  [false, true].flatMap((emitSpans) =>
    ['resumed', 'restored'].flatMap((phase) =>
      ['ambient', 'join', 'queued-original'].flatMap((scope) =>
        [
          'invoke',
          'wrapped-chat',
          'chain',
          'tool',
          'retriever',
          'abandoned',
          'nested-abandoned',
        ].flatMap((kind) =>
          ['end', 'pause'].map((exit) => ({ emitSpans, phase, scope, kind, exit })),
        ),
      ),
    ),
  ),
)(
  'saved config continuation $phase $scope $kind exit=$exit spans=$emitSpans',
  async ({ emitSpans, phase, scope, kind, exit }) => {
    const a = setup({ emitSpans });
    const original = startInteraction({ userId: 'original' });
    const handler = new RudderStackCallbackHandler();
    let config: RunnableConfig | undefined;
    let target = original;
    try {
      await original.run(() =>
        RunnableLambda.from(async (_i, c) => {
          config = c;
          return 'saved';
        }).invoke('hi', { callbacks: [handler], runName: 'saved-parent' }),
      );
      const gate = Promise.withResolvers<void>();
      let queuedWork!: () => Promise<unknown>;
      const queued =
        scope === 'queued-original'
          ? original.run(async () => {
              await gate.promise;
              return queuedWork();
            })
          : undefined;
      const snapshot = original.pause();
      if (phase === 'restored')
        target = startInteraction({ resume: JSON.parse(JSON.stringify(snapshot)) });
      else original.resume();
      const work = async () => {
        const model = new FakeListChatModel({ responses: ['hello'] });
        if (kind === 'invoke') await model.invoke('hi', config);
        else if (kind === 'wrapped-chat')
          await new SavedConfigWrappedModel({}).invoke('hi', config);
        else if (kind === 'chain')
          await RunnableLambda.from(async (_i, c) => model.invoke('hi', c)).invoke('hi', config);
        else if (kind === 'tool')
          await tool(async () => 'ok', { name: 'late-tool', schema: z.object({}) }).invoke(
            {},
            config,
          );
        else if (kind === 'retriever')
          await new (class extends BaseRetriever {
            lc_namespace = ['review'];
            override async _getRelevantDocuments() {
              return [new Document({ pageContent: 'ok' })];
            }
          })({}).invoke('hi', config);
        else if (kind === 'nested-abandoned')
          await RunnableLambda.from(async (_i, c) => {
            let n = 0;
            for await (const _ of await model.stream('hi', c)) if (++n === 2) break;
            return 'stopped';
          }).invoke('hi', config);
        else {
          let n = 0;
          for await (const _ of await model.stream('hi', config)) if (++n === 2) break;
        }
      };
      if (queued) {
        queuedWork = work;
        gate.resolve();
        await queued;
      } else if (scope === 'join') await joinInteraction({ interactionId: target.id }, work);
      else await target.run(work);
      if (exit === 'end') target.end();
      else target.pause();
      const answer = a.named('ai_response_received').at(-1)!;
      expect(answer.properties[kind === 'tool' ? 'tool_call_count' : 'llm_call_count']).toBe(
        kind === 'retriever' ? 0 : 1,
      );
      if (kind.includes('abandoned')) {
        if (exit === 'end') expect(answer.properties.error_type).toBe('cancelled');
        else
          expect(
            (answer.properties.usage_breakdown as Array<{ error_count: number }> | undefined)?.[0]
              ?.error_count,
          ).toBe(1);
      }
      if (emitSpans) {
        const spans = a.named('ai_otel_span');
        expect(spans).toHaveLength(kind === 'chain' || kind === 'nested-abandoned' ? 3 : 2);
        const parent = spans.find((e) => e.properties.span_name === 'saved-parent')!;
        expect(
          spans
            .filter((e) => e !== parent)
            .some((e) => e.properties.parent_span_id === parent.properties.span_id),
        ).toBe(true);
        expect(spans.every((e) => e.properties.trace_id === parent.properties.trace_id)).toBe(true);
      }
      expect(handler.runCount).toBe(0);
    } finally {
      target.end();
      original.resume();
      original.end();
    }
  },
);

it.each(
  [false, true].flatMap((emitSpans) =>
    ['open', 'ended', 'paused', 'cancelled'].flatMap((phase) =>
      ['chat', 'wrapped-chat', 'chain', 'stream', 'tool', 'retriever'].map((kind) => ({
        emitSpans,
        phase,
        kind,
      })),
    ),
  ),
)(
  'saved config explicit child overrides enclosing join $phase $kind spans=$emitSpans',
  async ({ emitSpans, phase, kind }) => {
    const a = setup({ emitSpans, emitLlmCalls: true });
    const original = startInteraction({ userId: 'original', captureContent: true });
    const target = startInteraction({ userId: 'joined', captureContent: true });
    const child = startInteraction({ userId: 'child', captureContent: false });
    const handler = new RudderStackCallbackHandler();
    let config: RunnableConfig | undefined;
    try {
      await original.run(() =>
        RunnableLambda.from(async (_i, c) => {
          config = c;
          return 'saved';
        }).invoke('hi', { callbacks: [handler], runName: 'saved-parent' }),
      );
      if (phase === 'ended') original.end();
      if (phase === 'paused') original.pause();
      if (phase === 'cancelled') original.end({ status: 'cancelled' });
      const work = () =>
        child.run(async () => {
          const model = new FakeListChatModel({ responses: ['ok'] });
          if (kind === 'chat') return model.invoke('child-private-content', config);
          if (kind === 'wrapped-chat')
            return new SavedConfigWrappedModel({}).invoke('child-private-content', config);
          if (kind === 'chain')
            return RunnableLambda.from(async (_i, c) =>
              model.invoke('child-private-content', c),
            ).invoke('hi', config);
          if (kind === 'stream') {
            for await (const _ of await model.stream('child-private-content', config)) {
              // Consume every chunk through the terminal callback.
            }
            return 'ok';
          }
          if (kind === 'tool')
            return tool(async () => 'child-private-content', {
              name: 'child-tool',
              schema: z.object({ text: z.string() }),
            }).invoke({ text: 'child-private-content' }, config);
          return new (class extends BaseRetriever {
            lc_namespace = ['review'];
            override async _getRelevantDocuments() {
              return [new Document({ pageContent: 'child-private-content' })];
            }
          })({}).invoke('child-private-content', config);
        });
      await joinInteraction({ interactionId: target.id }, work);
      child.end();
      target.end();
      original.end();
      if (kind === 'wrapped-chat')
        expect(
          a
            .named('ai_response_received')
            .reduce((n, e) => n + Number(e.properties.llm_call_count), 0),
        ).toBe(1);
      if (kind !== 'retriever')
        expect(
          a.named('ai_response_received').find((e) => e.userId === 'child')?.properties[
            kind === 'tool' ? 'tool_call_count' : 'llm_call_count'
          ],
        ).toBe(1);
      if (emitSpans) {
        const spans = a
          .named('ai_otel_span')
          .filter((e) => e.properties.span_name !== 'saved-parent');
        expect(spans).toHaveLength(kind === 'chain' ? 2 : 1);
        expect(spans.every((e) => e.userId === 'child')).toBe(true);
      }
      expect(JSON.stringify(a.events)).not.toContain('child-private-content');
    } finally {
      original.end();
      target.end();
      child.end();
    }
  },
);
