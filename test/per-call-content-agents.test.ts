import { messageStream } from './stream-helpers.ts';
// SDK-6798: per-call content (`input_messages`, `output_text`, `output_tool_calls`) of the OpenAI
// Agents SDK and Claude Agent SDK integrations. Real OpenAI models against the mock LLM server,
// and Claude message streams; every emitted event is schema-checked by `setup()`.
import type { SDKMessage, SDKResultMessage, SDKUserMessage } from '@anthropic-ai/claude-agent-sdk';
import { query } from '@anthropic-ai/claude-agent-sdk';
import { startMockLlmServer, type MockLlmServer } from '@internal/testkit';
import {
  Agent,
  OpenAIProvider,
  Runner,
  setTraceProcessors,
  setTracingDisabled,
  tool,
} from '@openai/agents';
import { assistantMessage, ScriptedModel } from '@openai/agents/testing';
import { randomUUID } from 'node:crypto';
import OpenAI from 'openai';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { z } from 'zod';
import { trackedQuery, trackMessages } from '../src/claude-agent-sdk/index.ts';
import { aiInteraction } from '../src/index.ts';
import { trackedRun, trackedRunStreamed } from '../src/openai-agents/index.ts';
import { setup, type Emitted } from './helpers.ts';

vi.mock('@anthropic-ai/claude-agent-sdk', { spy: true });

let llm: MockLlmServer;
beforeAll(async () => {
  llm = await startMockLlmServer();
  setTracingDisabled(false);
  setTraceProcessors([]);
});
afterAll(() => llm.close());

const CONTENT_FIELDS = ['input_messages', 'input_truncated', 'output_text', 'output_tool_calls'];
const calls = (analytics: ReturnType<typeof setup>): Emitted[] =>
  analytics.named('ai_llm_response_received');

describe('OpenAI Agents SDK per-call content', () => {
  const lookup = tool({
    name: 'lookup_order',
    description: 'Look up an order',
    parameters: z.object({ orderId: z.string() }),
    execute: () => 'shipped',
  });
  const usage = { prompt_tokens: 20, completion_tokens: 5, total_tokens: 25 };

  const chat = (id: string, message: Record<string, unknown>) => ({
    json: {
      id,
      object: 'chat.completion',
      created: 1,
      model: 'gpt-test',
      choices: [{ index: 0, finish_reason: 'stop', message: { role: 'assistant', ...message } }],
      usage,
    },
  });
  const responses = (id: string, output: unknown[], status = 'completed') => ({
    id,
    object: 'response',
    created_at: 1,
    status,
    model: 'gpt-test',
    output,
    usage: { input_tokens: 20, output_tokens: 5, total_tokens: 25 },
    error: null,
  });
  const reply = (text: string) => ({
    type: 'message',
    id: `msg_${text}`,
    role: 'assistant',
    status: 'completed',
    content: [{ type: 'output_text', text, annotations: [] }],
  });
  const toolCall = {
    type: 'function_call',
    id: 'fc_1',
    call_id: 'call_1',
    name: 'lookup_order',
    arguments: '{"orderId":"7"}',
    status: 'completed',
  };

  const runner = (useResponses: boolean) =>
    new Runner({
      modelProvider: new OpenAIProvider({
        openAIClient: new OpenAI({ apiKey: 'test', baseURL: llm.openaiBaseUrl, maxRetries: 0 }),
        useResponses,
      }),
      tracingDisabled: false,
    });
  const agent = () =>
    new Agent({
      name: 'support',
      instructions: 'You are a support bot.',
      model: 'gpt-test',
      tools: [lookup],
    });
  const tracking = { userId: 'user-1', conversationId: 'conversation-1' };
  const prompt = 'Where is order 7 for jane@example.com?';

  const scriptChatTurn = () => {
    llm.reset();
    llm.script(
      'openai.chat',
      chat('chat-1', {
        content: null,
        tool_calls: [
          {
            id: 'call_1',
            type: 'function',
            function: { name: 'lookup_order', arguments: '{"orderId":"7"}' },
          },
        ],
      }),
      chat('chat-2', { content: 'Order 7 shipped.' }),
    );
  };
  const scriptResponsesTurn = () => {
    llm.reset();
    llm.script(
      'openai.responses',
      { json: responses('resp-1', [toolCall]) },
      { json: responses('resp-2', [reply('Order 7 shipped.')]) },
    );
  };

  it('Chat Completions: system prompt, history, tool result, output, masked, call_index counts', async () => {
    const analytics = setup({ captureContent: true, emitLlmCalls: true });
    scriptChatTurn();
    await trackedRun(runner(false), agent(), prompt, {}, tracking);

    const [first, second] = calls(analytics);
    expect(first!.properties).toMatchObject({
      call_index: 1,
      input_messages: [
        { role: 'system', parts: [{ type: 'text', content: 'You are a support bot.' }] },
        { role: 'user', parts: [{ type: 'text', content: 'Where is order 7 for [email]?' }] },
      ],
      output_tool_calls: [{ name: 'lookup_order', arguments: { orderId: '7' } }],
    });
    expect(first!.properties).not.toHaveProperty('output_text');
    expect(second!.properties).toMatchObject({
      call_index: 2,
      output_text: 'Order 7 shipped.',
      input_messages: [
        { role: 'system' },
        { role: 'user' },
        {
          role: 'assistant',
          parts: [
            { type: 'tool_call', id: 'call_1', name: 'lookup_order', arguments: { orderId: '7' } },
          ],
        },
        {
          role: 'tool',
          parts: [{ type: 'tool_call_response', id: 'call_1', response: 'shipped' }],
        },
      ],
    });
    expect(second!.properties).not.toHaveProperty('output_tool_calls');
    expect(JSON.stringify(analytics.events)).not.toContain('jane@example.com');
  });

  it('Responses: the agent prompt leads, then input items, tool call and result', async () => {
    const analytics = setup({ captureContent: true, emitLlmCalls: true });
    scriptResponsesTurn();
    await trackedRun(runner(true), agent(), prompt, {}, tracking);

    const [first, second] = calls(analytics);
    expect(first!.properties).toMatchObject({
      call_index: 1,
      input_messages: [
        { role: 'system', parts: [{ type: 'text', content: 'You are a support bot.' }] },
        { role: 'user', parts: [{ type: 'text', content: 'Where is order 7 for [email]?' }] },
      ],
      output_tool_calls: [{ name: 'lookup_order', arguments: { orderId: '7' } }],
    });
    expect(second!.properties).toMatchObject({
      call_index: 2,
      output_text: 'Order 7 shipped.',
      input_messages: [
        { role: 'system' },
        { role: 'user' },
        {
          role: 'assistant',
          parts: [
            { type: 'tool_call', id: 'call_1', name: 'lookup_order', arguments: { orderId: '7' } },
          ],
        },
        {
          role: 'tool',
          parts: [{ type: 'tool_call_response', id: 'call_1', response: 'shipped' }],
        },
      ],
    });
  });

  it('leaves the agent prompt out when a callModelInputFilter may rewrite the input', async () => {
    const analytics = setup({ captureContent: true, emitLlmCalls: true });
    llm.reset();
    llm.script('openai.responses', { json: responses('resp-f', [reply('hi')]) });
    await trackedRun(
      runner(true),
      agent(),
      'hello',
      { callModelInputFilter: ({ modelData }) => modelData },
      tracking,
    );
    expect(calls(analytics)[0]!.properties.input_messages).toEqual([
      { role: 'user', parts: [{ type: 'text', content: 'hello' }] },
    ]);
  });

  it.each([false, true])(
    'capture off, emitLlmCalls on: only call_index (Responses: %s)',
    async (useResponses) => {
      const analytics = setup({ emitLlmCalls: true });
      if (useResponses) scriptResponsesTurn();
      else scriptChatTurn();
      await trackedRun(runner(useResponses), agent(), prompt, {}, tracking);
      expect(calls(analytics).map((c) => c.properties.call_index)).toEqual([1, 2]);
      for (const c of calls(analytics))
        for (const field of CONTENT_FIELDS) expect(c.properties).not.toHaveProperty(field);
    },
  );

  it('emitLlmCalls off: no per-call events, even with capture on', async () => {
    const analytics = setup({ captureContent: true });
    scriptChatTurn();
    await trackedRun(runner(false), agent(), prompt, {}, tracking);
    expect(calls(analytics)).toEqual([]);
  });

  it('streams a Responses run: input and what arrived', async () => {
    const analytics = setup({ captureContent: true, emitLlmCalls: true });
    llm.reset();
    const done = responses('resp-s', [reply('Streamed answer.')]);
    llm.script('openai.responses', {
      sse: [
        {
          event: 'response.created',
          data: {
            type: 'response.created',
            sequence_number: 0,
            response: { ...done, status: 'in_progress', output: [], usage: null },
          },
        },
        {
          event: 'response.completed',
          data: { type: 'response.completed', sequence_number: 1, response: done },
        },
      ],
    });
    const stream = await trackedRunStreamed(runner(true), agent(), prompt, {}, tracking);
    for await (const _event of stream);
    await stream.completed;
    await new Promise((resolve) => setImmediate(resolve));
    expect(calls(analytics)).toHaveLength(1);
    expect(calls(analytics)[0]!.properties).toMatchObject({
      call_index: 1,
      output_text: 'Streamed answer.',
      input_messages: [{ role: 'system' }, { role: 'user' }],
    });
  });

  it('a failed streamed call still sends its input', async () => {
    const analytics = setup({ captureContent: true, emitLlmCalls: true });
    llm.reset();
    const failed = responses('resp-x', [], 'failed');
    llm.script('openai.responses', {
      sse: [
        {
          event: 'response.created',
          data: {
            type: 'response.created',
            sequence_number: 0,
            response: { ...failed, status: 'in_progress', usage: null },
          },
        },
        {
          event: 'response.failed',
          data: {
            type: 'response.failed',
            sequence_number: 1,
            response: { ...failed, error: { code: 'server_error', message: 'boom' } },
          },
        },
      ],
    });
    const stream = await trackedRunStreamed(runner(true), agent(), prompt, {}, tracking);
    await expect(
      (async () => {
        for await (const _event of stream);
        await stream.completed;
      })(),
    ).rejects.toThrow();
    await new Promise((resolve) => setImmediate(resolve));
    const [call] = calls(analytics);
    expect(call!.properties).toMatchObject({
      error_type: 'api_error',
      input_messages: [{ role: 'system' }, { role: 'user' }],
    });
    expect(call!.properties).not.toHaveProperty('output_text');
  });

  it('a stream the caller stops reading: the call never ended, so no call event and no partial content', async () => {
    const analytics = setup({ captureContent: true, emitLlmCalls: true });
    llm.reset();
    llm.script('openai.responses', {
      hang_after: true,
      sse: [
        {
          event: 'response.created',
          data: {
            type: 'response.created',
            sequence_number: 0,
            response: responses('resp-h', [], 'in_progress'),
          },
        },
        {
          event: 'response.output_text.delta',
          data: {
            type: 'response.output_text.delta',
            sequence_number: 1,
            item_id: 'msg_1',
            output_index: 0,
            content_index: 0,
            delta: 'Partial',
          },
        },
      ],
    });
    const stream = await trackedRunStreamed(runner(true), agent(), 'hello', {}, tracking);
    for await (const _event of stream) break;
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(analytics.response()).toMatchObject({ response_status: 'cancelled' });
    expect(calls(analytics)).toEqual([]);
  });

  it('keeps output when tracing is off (a ModelResponse has no request)', async () => {
    const analytics = setup({ captureContent: true, emitLlmCalls: true });
    const model = new ScriptedModel([
      {
        responseId: 'resp-n',
        usage: new (await import('@openai/agents')).Usage({
          requests: 1,
          inputTokens: 10,
          outputTokens: 4,
        }),
        output: [assistantMessage('plain answer')],
      },
    ]);
    await trackedRun(
      new Runner({ model, tracingDisabled: true }),
      new Agent({ name: 'a', instructions: 'Help' }),
      'hello',
      {},
      tracking,
    );
    const [call] = calls(analytics);
    expect(call!.properties).toMatchObject({ call_index: 1, output_text: 'plain answer' });
    expect(call!.properties).not.toHaveProperty('input_messages');
  });

  it('does not change the caller input', async () => {
    setup({ captureContent: true, emitLlmCalls: true });
    scriptResponsesTurn();
    const input = [{ role: 'user' as const, content: 'hi jane@example.com' }];
    const copy = structuredClone(input);
    await trackedRun(runner(true), agent(), input, {}, tracking);
    expect(input).toEqual(copy);
  });
});

// ---------------------------------------------------------------------------------------------

describe('Claude Agent SDK per-call content', () => {
  const stream = messageStream;
  const sessionId = () => randomUUID();
  const usage = (input: number, output: number) =>
    ({
      input_tokens: input,
      output_tokens: output,
      cache_read_input_tokens: 0,
      cache_creation_input_tokens: 0,
    }) as never;
  const assistant = (
    id: string,
    content: unknown[],
    {
      input = 10,
      output = 5,
      parent = null,
      session = 's',
    }: { input?: number; output?: number; parent?: string | null; session?: string } = {},
  ): SDKMessage =>
    ({
      type: 'assistant',
      message: {
        id,
        model: 'claude-sonnet-4-5',
        role: 'assistant',
        content,
        stop_reason: null,
        stop_sequence: null,
        usage: usage(input, output),
      },
      parent_tool_use_id: parent,
      uuid: randomUUID(),
      session_id: session,
    }) as never;
  const toolResult = (id: string, content: unknown, parent: string | null = null): SDKMessage =>
    ({
      type: 'user',
      message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: id, content }] },
      parent_tool_use_id: parent,
      uuid: randomUUID(),
      session_id: 's',
    }) as never;
  const result = (input: number, output: number, session = 's'): SDKResultMessage =>
    ({
      type: 'result',
      subtype: 'success',
      is_error: false,
      num_turns: 2,
      duration_ms: 100,
      duration_api_ms: 80,
      total_cost_usd: 0.01,
      stop_reason: 'end_turn',
      result: 'Order 7 shipped.',
      usage: usage(input, output),
      modelUsage: {
        'claude-sonnet-4-5': {
          inputTokens: input,
          outputTokens: output,
          cacheReadInputTokens: 0,
          cacheCreationInputTokens: 0,
          costUSD: 0.01,
          provider: 'firstParty',
          webSearchRequests: 0,
          contextWindow: 200000,
          maxOutputTokens: 32000,
        },
      },
      permission_denials: [],
      uuid: randomUUID(),
      session_id: session,
    }) as never;

  const toolUse = { type: 'tool_use', id: 'tu_1', name: 'lookup_order', input: { orderId: '7' } };
  const drain = async (messages: AsyncIterable<SDKMessage>) => {
    for await (const _ of messages);
  };
  const turn = (session: string): SDKMessage[] => [
    assistant('m1', [{ type: 'text', text: 'Let me look.' }, toolUse], { session }),
    toolResult('tu_1', 'shipped'),
    assistant('m2', [{ type: 'text', text: 'Order 7 shipped.' }], {
      input: 30,
      output: 7,
      session,
    }),
    result(40, 12, session),
  ];

  it('one event per assistant message: prompt, tool call, tool result, output, shared totals', async () => {
    const analytics = setup({ captureContent: true, emitLlmCalls: true });
    const session = sessionId();
    await drain(
      trackMessages(stream(turn(session)), {
        userId: 'u',
        promptText: 'Where is order 7 for jane@example.com?',
      }),
    );
    const [first, second] = calls(analytics);
    expect(calls(analytics)).toHaveLength(2);
    expect(first!.properties).toMatchObject({
      call_index: 1,
      input_messages: [
        { role: 'user', parts: [{ type: 'text', content: 'Where is order 7 for [email]?' }] },
      ],
      output_text: 'Let me look.',
      output_tool_calls: [{ name: 'lookup_order', arguments: { orderId: '7' } }],
    });
    expect(second!.properties).toMatchObject({
      call_index: 2,
      output_text: 'Order 7 shipped.',
      input_messages: [
        { role: 'user' },
        {
          role: 'assistant',
          parts: [
            { type: 'text', content: 'Let me look.' },
            { type: 'tool_call', id: 'tu_1', name: 'lookup_order', arguments: { orderId: '7' } },
          ],
        },
        { role: 'tool', parts: [{ type: 'tool_call_response', id: 'tu_1', response: 'shipped' }] },
      ],
    });
    expect(second!.properties).not.toHaveProperty('output_tool_calls');
    // The split keeps the SDK's totals.
    const sum = (key: string) =>
      calls(analytics).reduce((n, c) => n + Number(c.properties[key]), 0);
    expect(sum('input_tokens')).toBe(40);
    expect(sum('output_tokens')).toBe(12);
    expect(sum('cost_usd')).toBeCloseTo(0.01, 8);
    expect(analytics.response()).toMatchObject({ llm_call_count: 2, total_input_tokens: 40 });
    expect(JSON.stringify(analytics.events)).not.toContain('jane@example.com');
  });

  it('totals are the same with content off', async () => {
    const withContent = setup({ captureContent: true, emitLlmCalls: true });
    await drain(trackMessages(stream(turn(sessionId())), { userId: 'u' }));
    const on = withContent.response();
    const without = setup({ emitLlmCalls: true });
    await drain(trackMessages(stream(turn(sessionId())), { userId: 'u' }));
    const off = without.response();
    for (const key of ['llm_call_count', 'total_input_tokens', 'total_output_tokens'])
      expect(on[key]).toBe(off[key]);
    expect(on.total_cost_usd).toBeCloseTo(off.total_cost_usd as number, 8);
  });

  it('capture off, emitLlmCalls on: only call_index', async () => {
    const analytics = setup({ emitLlmCalls: true });
    await drain(trackMessages(stream(turn(sessionId())), { userId: 'u', promptText: 'hi' }));
    expect(calls(analytics).map((c) => c.properties.call_index)).toEqual([1]);
    for (const field of CONTENT_FIELDS)
      expect(calls(analytics)[0]!.properties).not.toHaveProperty(field);
  });

  it('emitLlmCalls off: no per-call events', async () => {
    const analytics = setup({ captureContent: true });
    await drain(trackMessages(stream(turn(sessionId())), { userId: 'u', promptText: 'hi' }));
    expect(calls(analytics)).toEqual([]);
  });

  it('without a known prompt the history starts at what the stream shows', async () => {
    const analytics = setup({ captureContent: true, emitLlmCalls: true });
    await drain(trackMessages(stream(turn(sessionId())), { userId: 'u' }));
    const [first, second] = calls(analytics);
    expect(first!.properties).not.toHaveProperty('input_messages');
    expect(
      (second!.properties.input_messages as Array<{ role: string }>).map((m) => m.role),
    ).toEqual(['assistant', 'tool']);
  });

  it('keeps a custom system prompt and the tool-result blocks, never image bytes', async () => {
    const analytics = setup({ captureContent: true, emitLlmCalls: true });
    const session = sessionId();
    vi.mocked(query).mockImplementationOnce(
      () =>
        stream([
          assistant('m1', [toolUse], { session }),
          toolResult('tu_1', [
            { type: 'text', text: 'chart' },
            { type: 'image', source: { type: 'base64', media_type: 'image/png', data: 'AAAA' } },
          ]),
          assistant('m2', [{ type: 'text', text: 'ok' }], { session }),
          result(40, 12, session),
        ]) as ReturnType<typeof query>,
    );
    await drain(
      trackedQuery({
        prompt: 'draw',
        options: { systemPrompt: 'You draw charts.' },
      }),
    );
    const [first, second] = calls(analytics);
    expect(first!.properties.input_messages).toEqual([
      { role: 'system', parts: [{ type: 'text', content: 'You draw charts.' }] },
      { role: 'user', parts: [{ type: 'text', content: 'draw' }] },
    ]);
    const tool = (second!.properties.input_messages as Array<Record<string, unknown>>).at(-1);
    expect(tool).toEqual({
      role: 'tool',
      parts: [
        {
          type: 'tool_call_response',
          id: 'tu_1',
          response: [
            { type: 'text', text: 'chart' },
            { type: 'image', source: { type: 'base64', media_type: 'image/png' } },
          ],
        },
      ],
    });
    expect(JSON.stringify(analytics.events)).not.toContain('AAAA');
  });

  it('a preset system prompt is not shown: the CLI does not expose it', async () => {
    const analytics = setup({ captureContent: true, emitLlmCalls: true });
    vi.mocked(query).mockImplementationOnce(
      () => stream(turn(sessionId())) as ReturnType<typeof query>,
    );
    await drain(
      trackedQuery({
        prompt: 'hi',
        options: { systemPrompt: { type: 'preset', preset: 'claude_code', append: 'Be brief.' } },
      }),
    );
    expect(
      (calls(analytics)[0]!.properties.input_messages as Array<{ role: string }>).map(
        (m) => m.role,
      ),
    ).toEqual(['user']);
  });

  it('a subagent has its own history, seeded with the prompt it was launched with', async () => {
    const analytics = setup({ captureContent: true, emitLlmCalls: true });
    const session = sessionId();
    const launch = {
      type: 'tool_use',
      id: 'tu_task',
      name: 'Task',
      input: { subagent_type: 'researcher', prompt: 'Find order 7' },
    };
    await drain(
      trackMessages(
        stream([
          assistant('main-1', [launch], { session }),
          assistant('sub-1', [{ type: 'text', text: 'Found it.' }], {
            parent: 'tu_task',
            session,
          }),
          toolResult('tu_task', 'Found it.'),
          assistant('main-2', [{ type: 'text', text: 'Done.' }], { session }),
          result(30, 15, session),
        ]),
        { userId: 'u', promptText: 'Research order 7' },
      ),
    );
    const byOutput = (text: string) =>
      calls(analytics).find((c) => c.properties.output_text === text)!.properties;
    expect(byOutput('Found it.').input_messages).toEqual([
      { role: 'user', parts: [{ type: 'text', content: 'Find order 7' }] },
    ]);
    expect(
      (byOutput('Done.').input_messages as Array<{ role: string }>).map((m) => m.role),
    ).toEqual(['user', 'assistant', 'tool']);
  });

  it('a run that ends without a result still reports each message it saw', async () => {
    const analytics = setup({ captureContent: true, emitLlmCalls: true });
    await drain(
      trackMessages(
        stream([
          assistant('m1', [{ type: 'text', text: 'Working' }, toolUse]),
          toolResult('tu_1', 'shipped'),
          assistant('m2', [{ type: 'text', text: 'Almost' }]),
        ]),
        { userId: 'u', promptText: 'go' },
      ),
    );
    expect(calls(analytics).map((c) => c.properties.output_text)).toEqual(['Working', 'Almost']);
    expect(calls(analytics)[1]!.properties.input_messages).toHaveLength(3);
  });

  it('does not change the messages the caller passed in', async () => {
    setup({ captureContent: true, emitLlmCalls: true });
    const prompt = (async function* () {
      yield {
        type: 'user',
        message: { role: 'user', content: 'jane@example.com' },
        parent_tool_use_id: null,
      } as SDKUserMessage;
    })();
    const messages = turn(sessionId());
    const copy = structuredClone(messages);
    vi.mocked(query).mockImplementationOnce(() => stream(messages) as ReturnType<typeof query>);
    await drain(trackedQuery({ prompt }));
    expect(messages).toEqual(copy);
  });

  it('works inside an interaction the app opened', async () => {
    const analytics = setup({ captureContent: true, emitLlmCalls: true });
    await aiInteraction({ userId: 'u', promptText: 'Where is order 7?' }, async () => {
      await drain(trackMessages(stream(turn(sessionId())), { promptText: 'Where is order 7?' }));
    });
    expect(calls(analytics)).toHaveLength(2);
    expect(calls(analytics)[0]!.properties.call_index).toBe(1);
  });
});
