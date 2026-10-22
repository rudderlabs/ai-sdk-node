// Declared tool events through every integration that yields tool calls, against the mock LLM
// server (which calls lookup_order for "order 12345"). Shows what each one can observe.
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createOpenAI } from '@ai-sdk/openai';
import { LegacyOpenTelemetry, OpenTelemetry } from '@ai-sdk/otel';
import Anthropic from '@anthropic-ai/sdk';
import { createSdkMcpServer, tool as sdkTool } from '@anthropic-ai/claude-agent-sdk';
import { startMockLlmServer, type MockLlmServer } from '@internal/testkit';
import { tool as lcTool } from '@langchain/core/tools';
import { BasicTracerProvider } from '@opentelemetry/sdk-trace-base';
import { generateText, stepCountIs, tool, wrapLanguageModel } from 'ai';
import OpenAI from 'openai';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { z } from 'zod';
import { aiInteraction } from '../src/index.ts';
import { wrapAnthropic } from '../src/anthropic/index.ts';
import { trackedQuery } from '../src/claude-agent-sdk/index.ts';
import { RudderStackCallbackHandler } from '../src/langchain/index.ts';
import { wrapOpenAI } from '../src/openai/index.ts';
import { createVercelAISDKSpanProcessor } from '../src/tracing/vercel-ai-sdk/index.ts';
import { rudderstackMiddleware } from '../src/vercel-ai-sdk/index.ts';
import { setup } from './helpers.ts';

(globalThis as { AI_SDK_LOG_WARNINGS?: boolean }).AI_SDK_LOG_WARNINGS = false;

let llm: MockLlmServer;
beforeAll(async () => {
  llm = await startMockLlmServer();
});
afterAll(() => llm.close());

const PROMPT = 'Where is order 12345?';
const RESULT = { orderId: '12345', status: 'shipped' };

/** Records what the rule saw; only `order_id` and `saw_result` are sent. */
function track(toolName = 'lookup_order') {
  const seen: Array<{ args: unknown; result: unknown }> = [];
  const analytics = setup({
    eventRules: {
      tools: {
        [toolName]: {
          event: 'order_looked_up',
          properties: (args: { orderId?: string } | undefined, result: unknown) => {
            seen.push({ args, result });
            return { order_id: args?.orderId, saw_result: result !== undefined };
          },
        },
      },
    },
  });
  return { analytics, seen };
}

const openai = () =>
  wrapOpenAI(new OpenAI({ apiKey: 'sk-test', baseURL: llm.openaiBaseUrl, maxRetries: 0 }));
const anthropic = () =>
  wrapAnthropic(
    new Anthropic({ apiKey: 'sk-ant-test', baseURL: llm.anthropicBaseUrl, maxRetries: 0 }),
  );
const chatTools = [
  {
    type: 'function' as const,
    function: { name: 'lookup_order', parameters: { type: 'object', properties: {} } },
  },
];

describe('declared tool events per integration', () => {
  it.each([false, true])(
    'OpenAI chat (stream: %s): args, output, unknown outcome',
    async (stream) => {
      const { analytics, seen } = track();
      await aiInteraction({ userId: 'u1' }, async () => {
        const client = openai();
        const messages: OpenAI.ChatCompletionMessageParam[] = [{ role: 'user', content: PROMPT }];
        let call: { id: string; function: { name: string; arguments: string } } | undefined;
        if (stream) {
          const s = await client.chat.completions.create({
            model: 'gpt-mock',
            messages,
            tools: chatTools,
            stream: true,
          });
          let id = '';
          let args = '';
          for await (const chunk of s) {
            const tc = chunk.choices[0]?.delta.tool_calls?.[0];
            id ||= tc?.id ?? '';
            args += tc?.function?.arguments ?? '';
          }
          call = { id, function: { name: 'lookup_order', arguments: args } };
        } else {
          const r = await client.chat.completions.create({
            model: 'gpt-mock',
            messages,
            tools: chatTools,
          });
          call = r.choices[0]?.message.tool_calls?.[0] as typeof call;
        }
        await client.chat.completions.create({
          model: 'gpt-mock',
          messages: [
            ...messages,
            { role: 'assistant', content: null, tool_calls: [{ type: 'function', ...call! }] },
            { role: 'tool', tool_call_id: call!.id, content: JSON.stringify(RESULT) },
          ],
        });
      });
      expect(analytics.one('order_looked_up').properties).toMatchObject({
        tool_name: 'lookup_order',
        tool_status: 'unknown',
        order_id: '12345',
        saw_result: true,
      });
      expect(seen).toEqual([{ args: { orderId: '12345' }, result: RESULT }]);
    },
  );

  it.each([false, true])('OpenAI Responses (stream: %s): args and output', async (stream) => {
    const { analytics, seen } = track();
    const tools = [
      {
        type: 'function' as const,
        name: 'lookup_order',
        parameters: { type: 'object', properties: {} },
        strict: false,
      },
    ];
    await aiInteraction({ userId: 'u1' }, async () => {
      const client = openai();
      let item: { call_id: string; name: string; arguments: string } | undefined;
      if (stream) {
        const s = await client.responses.create({
          model: 'gpt-mock',
          input: PROMPT,
          tools,
          stream: true,
        });
        for await (const e of s)
          if (e.type === 'response.output_item.done' && e.item.type === 'function_call')
            item = e.item;
      } else {
        const r = await client.responses.create({ model: 'gpt-mock', input: PROMPT, tools });
        item = r.output.find((o) => o.type === 'function_call');
      }
      await client.responses.create({
        model: 'gpt-mock',
        tools,
        input: [
          { role: 'user', content: PROMPT },
          {
            type: 'function_call',
            call_id: item!.call_id,
            name: item!.name,
            arguments: item!.arguments,
          },
          { type: 'function_call_output', call_id: item!.call_id, output: JSON.stringify(RESULT) },
        ],
      });
    });
    expect(analytics.one('order_looked_up').properties).toMatchObject({
      tool_status: 'unknown',
      order_id: '12345',
    });
    expect(seen).toEqual([{ args: { orderId: '12345' }, result: RESULT }]);
  });

  it.each([false, true])('Anthropic (stream: %s): args, result and outcome', async (stream) => {
    const { analytics, seen } = track();
    const tools = [
      { name: 'lookup_order', description: 'Look up', input_schema: { type: 'object' as const } },
    ];
    await aiInteraction({ userId: 'u1' }, async () => {
      const client = anthropic();
      const messages: Anthropic.MessageParam[] = [{ role: 'user', content: PROMPT }];
      const first = stream
        ? await client.messages
            .stream({ model: 'claude-haiku-4-5', max_tokens: 100, messages, tools })
            .finalMessage()
        : await client.messages.create({
            model: 'claude-haiku-4-5',
            max_tokens: 100,
            messages,
            tools,
          });
      const use = first.content.find((b) => b.type === 'tool_use')!;
      await client.messages.create({
        model: 'claude-haiku-4-5',
        max_tokens: 100,
        tools,
        messages: [
          ...messages,
          { role: 'assistant', content: first.content },
          {
            role: 'user',
            content: [
              { type: 'tool_result', tool_use_id: use.id, content: JSON.stringify(RESULT) },
            ],
          },
        ],
      });
    });
    expect(analytics.one('order_looked_up').properties).toMatchObject({
      tool_status: 'success',
      order_id: '12345',
    });
    expect(seen).toEqual([{ args: { orderId: '12345' }, result: RESULT }]);
  });

  const lookupOrder = tool({
    description: 'Look up an order by id',
    inputSchema: z.object({ orderId: z.string() }),
    execute: async ({ orderId }) => ({ orderId, status: 'shipped' }),
  });

  it('Vercel AI SDK middleware: args, result, outcome and agent name', async () => {
    const { analytics, seen } = track();
    const model = wrapLanguageModel({
      model: createOpenAI({ baseURL: llm.openaiBaseUrl, apiKey: 'test' }).chat('gpt-mock'),
      middleware: rudderstackMiddleware({ agentName: 'support' }),
    });
    await aiInteraction({ userId: 'u1' }, () =>
      generateText({
        model,
        prompt: PROMPT,
        tools: { lookup_order: lookupOrder },
        stopWhen: stepCountIs(3),
      }),
    );
    expect(analytics.one('order_looked_up').properties).toMatchObject({
      tool_status: 'success',
      agent_name: 'support',
      order_id: '12345',
    });
    expect(seen).toEqual([{ args: { orderId: '12345' }, result: RESULT }]);
  });

  it('LangChain tool runs: args, result, outcome and measured duration', async () => {
    const { analytics, seen } = track();
    const run = lcTool(async ({ orderId }) => JSON.stringify({ orderId, status: 'shipped' }), {
      name: 'lookup_order',
      description: 'Look up',
      schema: z.object({ orderId: z.string() }),
    });
    await aiInteraction({ userId: 'u1' }, () =>
      run.invoke(
        { name: 'lookup_order', args: { orderId: '12345' }, id: 'call_9', type: 'tool_call' },
        { callbacks: [new RudderStackCallbackHandler()] },
      ),
    );
    expect(analytics.one('order_looked_up').properties).toMatchObject({
      tool_call_id: 'call_9',
      tool_status: 'success',
      tool_duration_ms: expect.any(Number),
      order_id: '12345',
    });
    expect(seen).toEqual([{ args: { orderId: '12345' }, result: RESULT }]);
  });

  it('Claude Agent SDK: args, result, outcome and measured duration', async () => {
    const { analytics, seen } = track('mcp__support__lookup_order');
    const support = createSdkMcpServer({
      name: 'support',
      tools: [
        sdkTool(
          'lookup_order',
          'Look up an order',
          { orderId: z.string() },
          async ({ orderId }) => ({
            content: [{ type: 'text', text: JSON.stringify({ orderId, status: 'shipped' }) }],
          }),
        ),
      ],
    });
    for await (const _ of trackedQuery(
      {
        prompt: PROMPT,
        options: {
          model: 'claude-sonnet-4-5',
          maxTurns: 4,
          settingSources: [],
          persistSession: false,
          mcpServers: { support },
          allowedTools: ['mcp__support__lookup_order'],
          env: {
            ...process.env,
            ANTHROPIC_BASE_URL: llm.anthropicBaseUrl,
            ANTHROPIC_API_KEY: 'test',
            CLAUDE_CONFIG_DIR: mkdtempSync(join(tmpdir(), 'rudderstack-ai-claude-')),
            CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1',
            // 0.3.304+ defers MCP tools behind ToolSearch, which the mock LLM never calls.
            ENABLE_TOOL_SEARCH: 'false',
          },
        },
      },
      { userId: 'u1' },
    ));
    expect(analytics.one('order_looked_up').properties).toMatchObject({
      tool_status: 'success',
      tool_duration_ms: expect.any(Number),
      order_id: '12345',
      saw_result: true,
    });
    // a single text block is parsed, as for the Anthropic wrapper and OpenAI
    expect(seen).toEqual([{ args: { orderId: '12345' }, result: RESULT }]);
  });

  it.each([
    ['OpenTelemetry', (p: BasicTracerProvider) => new OpenTelemetry({ tracer: p.getTracer('ai') })],
    [
      'LegacyOpenTelemetry',
      (p: BasicTracerProvider) => new LegacyOpenTelemetry({ tracer: p.getTracer('ai') }),
    ],
  ])('tracing productEvents (%s): args, result, outcome and duration', async (_, create) => {
    const { analytics, seen } = track();
    const provider = new BasicTracerProvider({
      spanProcessors: [
        createVercelAISDKSpanProcessor({ analytics, processor: 'simple', productEvents: true }),
      ],
    });
    await aiInteraction({ userId: 'u1' }, () =>
      generateText({
        model: createOpenAI({ baseURL: llm.openaiBaseUrl, apiKey: 'test' }).chat('gpt-mock'),
        prompt: PROMPT,
        tools: { lookup_order: lookupOrder },
        stopWhen: stepCountIs(3),
        telemetry: { integrations: [create(provider)] },
      }),
    );
    await provider.shutdown();
    expect(analytics.one('order_looked_up').properties).toMatchObject({
      tool_status: 'success',
      tool_duration_ms: expect.any(Number),
    });
    expect(seen).toEqual([{ args: { orderId: '12345' }, result: RESULT }]);
  });
});
