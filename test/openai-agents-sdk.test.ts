// Runs the real OpenAI Agents SDK against the local mock Responses API.
import {
  Agent,
  Runner,
  RunToolCallItem,
  RunToolCallOutputItem,
  setDefaultOpenAIClient,
  StreamedRunResult,
  tool,
} from '@openai/agents';
import { startMockLlmServer, type MockLlmServer } from '@internal/testkit';
import OpenAI from 'openai';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { z } from 'zod';
import { aiInteraction, registerPrice } from '../src/index.ts';
import { trackedRun } from '../src/openai-agents-sdk/index.ts';
import { checkedClient, setup } from './helpers.ts';

let llm: MockLlmServer;
beforeAll(async () => {
  llm = await startMockLlmServer();
  setDefaultOpenAIClient(new OpenAI({ apiKey: 'test', baseURL: llm.openaiBaseUrl, maxRetries: 0 }));
});
afterAll(() => llm.close());

const lookup = tool({
  name: 'lookup_order',
  description: 'Look up an order',
  parameters: z.object({ orderId: z.string() }),
  execute: ({ orderId }) => JSON.stringify({ orderId, status: 'shipped' }),
});

const failingLookup = tool({
  name: 'lookup_order',
  description: 'Look up an order',
  parameters: z.object({ orderId: z.string() }),
  execute: () => {
    throw new Error('warehouse offline');
  },
});

const agent = (model = 'gpt-4o-mini') =>
  new Agent({ name: 'support_agent', model, instructions: 'Help concisely.', tools: [lookup] });

describe('trackedRun', () => {
  it('maps every model and tool call into one interaction with registered-price cost', async () => {
    const analytics = setup({ toolBreakdown: true });
    registerPrice('gpt-4o-mini', { inputPerMtok: 1, outputPerMtok: 2, provider: 'openai' });
    const result = await trackedRun(agent(), 'Where is order 1234?', undefined, {
      userId: 'user_42',
      conversationId: 'conv_agents',
      feature: 'support',
    });
    expect(result.finalOutput).toContain('shipped');
    const p = analytics.response();
    expect(p).toMatchObject({
      conversation_id: 'conv_agents',
      feature: 'support',
      response_status: 'success',
      primary_provider: 'openai',
      primary_model: 'gpt-4o-mini-2026-01-01',
      llm_call_count: 2,
      tool_call_count: 1,
      finish_reason: 'stop',
      total_cost_usd: expect.any(Number),
    });
    expect(p.usage_breakdown).toEqual([
      expect.objectContaining({ agent_name: 'support_agent', provider: 'openai', call_count: 2 }),
    ]);
    expect(p.tool_breakdown).toEqual([
      expect.objectContaining({ tool_name: 'lookup_order', call_count: 1, error_count: 0 }),
    ]);
    expect(analytics.integrations()).toEqual(['openai-agents', 'openai-agents']);
  });

  it('joins an active interaction, adopts its client, and respects a provider override', async () => {
    setup({ global: false });
    const analytics = checkedClient();
    await aiInteraction(
      { userId: 'u', conversationId: 'conv_active', promptText: 'hello' },
      async () => {
        await trackedRun(agent(), 'hello', undefined, { analytics, provider: 'openrouter' });
      },
    );
    expect(analytics.names()).toEqual(['ai_user_prompt_created', 'ai_response_received']);
    expect(analytics.response()).toMatchObject({
      conversation_id: 'conv_active',
      primary_provider: 'openrouter',
      llm_call_count: 1,
    });
  });

  it('returns the caller runner result and preserves runner lifecycle listeners', async () => {
    setup();
    const runner = new Runner({ model: 'gpt-4o-mini' });
    let starts = 0;
    runner.on('agent_start', () => starts++);
    await trackedRun(
      new Agent({ name: 'configured', instructions: 'Answer.' }),
      'hello',
      undefined,
      {
        userId: 'u',
        runner,
      },
    );
    expect(starts).toBe(1);
  });

  it('does not consume the caller stream and finalizes only after it completes', async () => {
    const analytics = setup();
    const result = await trackedRun(agent(), 'hello', { stream: true }, { userId: 'u' });
    expect(result).toBeInstanceOf(StreamedRunResult);
    const events = [];
    for await (const event of result) events.push(event);
    await result.completed;
    await new Promise<void>((resolve) => queueMicrotask(resolve));
    expect(events.some((event) => event.type === 'raw_model_stream_event')).toBe(true);
    expect(result.finalOutput).toContain('How can I help');
    expect(analytics.response()).toMatchObject({ response_status: 'success', llm_call_count: 1 });
  });

  it('keeps aiInteraction open for streamed Agents runs until usage and tools are recorded', async () => {
    const analytics = setup({ toolBreakdown: true });
    const result = await aiInteraction(
      { userId: 'u', conversationId: 'conv_stream_agents', promptText: 'Where is order 1234?' },
      () => trackedRun(agent(), 'Where is order 1234?', { stream: true }),
    );
    for await (const _event of result) {
      // Consume the caller-owned stream; the adapter observes completion without stealing it.
    }
    await result.completed;
    await new Promise<void>((resolve) => queueMicrotask(resolve));
    expect(analytics.names()).toEqual(['ai_user_prompt_created', 'ai_response_received']);
    expect(analytics.response()).toMatchObject({
      conversation_id: 'conv_stream_agents',
      response_status: 'success',
      llm_call_count: 2,
      tool_call_count: 1,
      total_input_tokens: expect.any(Number),
      total_output_tokens: expect.any(Number),
      tool_breakdown: [expect.objectContaining({ tool_name: 'lookup_order', error_count: 0 })],
    });
  });

  it('checks the Agents RunState shape used for resumed-run delta baselines', async () => {
    setup();
    const first = await trackedRun(agent(), 'Where is order 1234?', undefined, { userId: 'u' });
    const state = first.state as unknown as {
      _modelResponses?: unknown;
      _generatedItems?: unknown;
    };
    expect(Array.isArray(state._modelResponses)).toBe(true);
    expect(Array.isArray(state._generatedItems)).toBe(true);
    expect(state._modelResponses).toHaveLength(first.rawResponses.length);
    expect(state._generatedItems).toHaveLength(first.newItems.length);
  });

  it('counts only new model and tool items when resuming an Agents RunState', async () => {
    const analytics = setup({ toolBreakdown: true });
    const approvingTool = tool({
      name: 'lookup_order',
      description: 'Look up an order',
      parameters: z.object({ orderId: z.string() }),
      needsApproval: true,
      execute: ({ orderId }) => JSON.stringify({ orderId, status: 'shipped' }),
    });
    const approvingAgent = new Agent({
      name: 'support_agent',
      model: 'gpt-4o-mini',
      instructions: 'Help concisely.',
      tools: [approvingTool],
    });

    const first = await trackedRun(approvingAgent, 'Where is order 1234?', undefined, {
      userId: 'u',
      conversationId: 'conv_resume_first',
    });
    expect(first.interruptions).toHaveLength(1);
    first.state.approve(first.state.getInterruptions()[0]!);
    const resumed = await trackedRun(first.lastAgent!, first.state, undefined, {
      userId: 'u',
      conversationId: 'conv_resume_second',
    });
    expect(resumed.finalOutput).toContain('shipped');

    const responses = analytics.named('ai_response_received').map((event) => event.properties);
    expect(responses).toHaveLength(2);
    expect(responses[0]).toMatchObject({ llm_call_count: 1, tool_call_count: 1 });
    expect(responses[1]).toMatchObject({
      conversation_id: 'conv_resume_second',
      llm_call_count: 1,
      tool_call_count: 0,
    });
  });

  it('marks default error-as-result function tool failures as tool errors', async () => {
    const analytics = setup({ toolBreakdown: true });
    const brokenAgent = new Agent({
      name: 'support_agent',
      model: 'gpt-4o-mini',
      instructions: 'Help concisely.',
      tools: [failingLookup],
    });
    const result = await trackedRun(brokenAgent, 'Where is order 1234?', undefined, {
      userId: 'u',
    });
    expect(result.finalOutput).toContain('An error occurred while running the tool');
    expect(analytics.response()).toMatchObject({
      response_status: 'success',
      tool_call_count: 1,
      tool_breakdown: [expect.objectContaining({ tool_name: 'lookup_order', error_count: 1 })],
    });
  });

  it('records hosted, tool-search, and approval Agents items through the shared tool mapper', async () => {
    const analytics = setup({ toolBreakdown: true });
    const runner = new Runner();
    const bareAgent = new Agent({
      name: 'support_agent',
      model: 'gpt-4o-mini',
      instructions: 'Help.',
    });
    (runner as unknown as { run: () => Promise<unknown> }).run = async () => {
      const rawResponses = [
        {
          usage: {
            inputTokens: 2,
            outputTokens: 3,
            inputTokensDetails: [],
            outputTokensDetails: [],
          },
          output: [],
          responseId: 'resp_hosted',
          providerData: { model: 'gpt-4o-mini-2026-01-01', status: 'completed' },
        },
      ];
      const searchCall = {
        type: 'tool_search_call_item',
        rawItem: { type: 'tool_search_call', callId: 'search_1', arguments: { query: 'orders' } },
        agent: bareAgent,
      };
      const searchOutput = {
        type: 'tool_search_output_item',
        rawItem: {
          type: 'tool_search_output',
          callId: 'search_1',
          tools: [{ name: 'lookup_order' }],
          status: 'completed',
        },
        agent: bareAgent,
        output: [{ name: 'lookup_order' }],
      };
      const hostedCall = new RunToolCallItem(
        { type: 'hosted_tool_call', id: 'hosted_1', name: 'web_search', arguments: '{}' },
        bareAgent,
      );
      const hostedOutput = new RunToolCallOutputItem(
        { type: 'program_output', callId: 'hosted_1', output: 'done', status: 'completed' },
        bareAgent,
        'done',
      );
      const approval = {
        type: 'tool_approval_item',
        rawItem: {
          type: 'function_call',
          callId: 'approval_1',
          name: 'delete_order',
          arguments: '{"orderId":"1234"}',
        },
        agent: bareAgent,
        name: 'delete_order',
      };
      return {
        rawResponses,
        newItems: [searchCall, searchOutput, hostedCall, hostedOutput, approval],
        finalOutput: 'ok',
      };
    };

    await trackedRun(bareAgent, 'hello', undefined, { userId: 'u', runner });
    expect(analytics.response()).toMatchObject({
      tool_call_count: 3,
      tool_breakdown: expect.arrayContaining([
        expect.objectContaining({ tool_name: 'tool_search', call_count: 1, error_count: 0 }),
        expect.objectContaining({ tool_name: 'web_search', call_count: 1, error_count: 0 }),
        expect.objectContaining({ tool_name: 'delete_order', call_count: 1, error_count: 0 }),
      ]),
    });
  });

  it('reports provider failures and rethrows them unchanged', async () => {
    const analytics = setup();
    const error = await trackedRun(agent('gpt-insufficient-quota'), 'hello', undefined, {
      userId: 'u',
    }).catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(Error);
    expect(analytics.response()).toMatchObject({
      response_status: 'error',
      error_type: 'rate_limit',
    });
  });

  it('reports an aborted streaming run as cancelled without stealing control', async () => {
    const analytics = setup();
    const controller = new AbortController();
    const result = await trackedRun(
      agent('gpt-hang'),
      'hello',
      { stream: true, signal: controller.signal },
      { userId: 'u' },
    );
    controller.abort();
    await expect(result.completed).rejects.toThrow('aborted');
    await new Promise<void>((resolve) => queueMicrotask(resolve));
    expect(result.cancelled).toBe(true);
    expect(analytics.response()).toMatchObject({
      response_status: 'cancelled',
      error_type: 'cancelled',
    });
  });
});
