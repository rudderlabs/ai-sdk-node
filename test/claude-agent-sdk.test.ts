// Runs the real Claude Agent SDK, which runs the real Claude Code binary, against the
// local mock Anthropic API. Queued-prompt regressions control query input/output ordering.
import { randomUUID } from 'node:crypto';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  createSdkMcpServer,
  query,
  tool,
  type Options,
  type SDKMessage,
  type SDKResultMessage,
  type SDKUserMessage,
} from '@anthropic-ai/claude-agent-sdk';
import { startMockLlmServer, type MockLlmServer } from '@internal/testkit';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { z } from 'zod';
import { aiContext, aiInteraction, flush, Interaction, registerPrice } from '../src/index.ts';
import { configure, startInteraction, type CreditCall, type ErrorInfo } from '../src/index.ts';
import {
  PromptWatch,
  type ClaudeUsageBaseline,
  ResultRecorder,
  recordClaudeResult,
  sessionCache,
  trackedQuery,
  trackMessages,
  usageSnapshot,
} from '../src/claude-agent-sdk/index.ts';
import { checkedClient, setup } from './helpers.ts';
import { BoundedMap } from '../src/core/bounded.ts';

vi.mock('@anthropic-ai/claude-agent-sdk', { spy: true });

let llm: MockLlmServer;
let configDir: string;
beforeAll(async () => {
  llm = await startMockLlmServer();
  configDir = mkdtempSync(join(tmpdir(), 'rudderstack-ai-claude-'));
});
afterAll(() => llm.close());

const registerPriceForTest = () =>
  registerPrice('claude-sonnet-4-5', { inputPerMtok: 3, outputPerMtok: 15, provider: 'anthropic' });

const support = createSdkMcpServer({
  name: 'support',
  tools: [
    tool('lookup_order', 'Look up an order', { orderId: z.string() }, async ({ orderId }) => ({
      content: [{ type: 'text', text: JSON.stringify({ orderId, status: 'shipped' }) }],
    })),
  ],
});

const options = (extra: Partial<Options> = {}): Options => ({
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
    CLAUDE_CONFIG_DIR: configDir,
    CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1',
    // 0.3.304+ defers MCP tools behind ToolSearch, which the mock LLM never calls.
    ENABLE_TOOL_SEARCH: 'false',
  },
  ...extra,
});

describe('trackedQuery', () => {
  it('delivers a usage snapshot once through trackedQuery', async () => {
    setup();
    const snapshot = vi.fn();
    let final: SDKResultMessage | undefined;
    for await (const message of trackedQuery(
      { prompt: 'Hello', options: options() },
      { userId: 'u', onUsageSnapshot: snapshot },
    )) {
      if (message.type === 'result') final = message;
    }
    expect(final).toBeDefined();
    expect(snapshot).toHaveBeenCalledExactlyOnceWith(usageSnapshot(final!));
  });

  it('passes trackedQuery through untracked when requireInteraction has no outer interaction', async () => {
    const analytics = setup();
    const snapshot = vi.fn();
    let final: SDKResultMessage | undefined;
    for await (const message of trackedQuery(
      { prompt: 'Hello', options: options() },
      { requireInteraction: true, agentName: 'ignored', primary: true, onUsageSnapshot: snapshot },
    )) {
      if (message.type === 'result') final = message;
    }
    expect(analytics.names()).toEqual([]);
    expect(final).toBeDefined();
    expect(snapshot).toHaveBeenCalledExactlyOnceWith(usageSnapshot(final!));
  });

  describe.each(['trackMessages', 'trackedQuery'] as const)('%s agentName', (entryPoint) => {
    async function* stream(items: SDKMessage[]) {
      yield* items;
    }
    const threeRuns = async (named: boolean) => {
      const analytics = setup();
      const expected: Array<Record<string, unknown>> = [];
      await aiInteraction({ userId: 'u', promptText: 'Handle this request' }, async () => {
        for (const [i, agentName] of ['router', 'main', 'summarizer'].entries()) {
          const input = (i + 1) * 10;
          const output = (i + 1) * 5;
          const cost = (i + 1) * 0.01;
          const final = result({
            num_turns: 1,
            total_cost_usd: cost,
            modelUsage: {
              'claude-sonnet-4-5': {
                ...result().modelUsage['claude-opus-4-1']!,
                inputTokens: input,
                outputTokens: output,
                cacheReadInputTokens: 0,
                cacheCreationInputTokens: 0,
                costUSD: cost,
              },
            },
          });
          const tracking = named ? { agentName } : {};
          const messages =
            entryPoint === 'trackedQuery'
              ? trackedQuery({ prompt: 'Hello', options: options() }, tracking)
              : trackMessages(
                  stream([
                    assistantMessage({ id: agentName, input, output, sessionId: final.session_id }),
                    final,
                  ]),
                  tracking,
                );
          let received: SDKResultMessage | undefined;
          for await (const message of messages) {
            if (message.type === 'result') received = message;
          }
          expect(received).toBeDefined();
          const usage = received!.modelUsage['claude-sonnet-4-5']!;
          expected.push({
            ...(named ? { agent_name: agentName } : {}),
            provider: 'anthropic',
            model: 'claude-sonnet-4-5',
            call_count: entryPoint === 'trackedQuery' ? received!.num_turns : 1,
            input_tokens:
              usage.inputTokens + usage.cacheReadInputTokens + usage.cacheCreationInputTokens,
            output_tokens: usage.outputTokens,
            cost_usd: usage.costUSD,
          });
        }
      });
      return { analytics, expected };
    };

    it('splits three named runs in one interaction by agent_name with tokens and cost', async () => {
      const { analytics, expected } = await threeRuns(true);
      const rows = analytics.response().usage_breakdown as Array<Record<string, unknown>>;
      expect(rows).toHaveLength(3);
      for (const row of expected) {
        const actual = rows.find((r) => r.agent_name === row.agent_name);
        expect(actual).toMatchObject({ ...row, cost_usd: expect.any(Number) });
        expect(actual!.cost_usd).toBeCloseTo(row.cost_usd as number, 8);
      }
      expect(analytics.response().total_cost_usd).toBeCloseTo(
        expected.reduce((sum, row) => sum + (row.cost_usd as number), 0),
        8,
      );
    });

    it('merges three runs in one interaction into one unnamed group when agentName is omitted', async () => {
      const { analytics, expected } = await threeRuns(false);
      const rows = analytics.response().usage_breakdown as Array<Record<string, unknown>>;
      expect(rows).toHaveLength(1);
      expect(rows[0]).not.toHaveProperty('agent_name');
      for (const key of ['call_count', 'input_tokens', 'output_tokens', 'cost_usd']) {
        expect(rows[0]![key]).toBeCloseTo(
          expected.reduce((sum, row) => sum + (row[key] as number), 0),
          8,
        );
      }
    });
  });

  describe.each(['trackMessages', 'trackedQuery'] as const)('%s primary', (entryPoint) => {
    it.each([
      { primary: false, named: false, markRouter: false, expected: 'claude-haiku-4-5' },
      { primary: true, named: false, markRouter: false, expected: 'claude-sonnet-4-5' },
      { primary: true, named: true, markRouter: false, expected: 'claude-sonnet-4-5' },
      { primary: true, named: true, markRouter: true, expected: 'claude-sonnet-4-5' },
    ])(
      'selects $expected for router → main → summarizer (primary=$primary, agentName=$named, two marked=$markRouter)',
      async ({ primary, named, markRouter, expected }) => {
        const analytics = setup();
        await aiInteraction({ userId: 'u' }, async () => {
          for (const agentName of ['router', 'main', 'summarizer']) {
            const model = agentName === 'main' ? 'claude-sonnet-4-5' : 'claude-haiku-4-5';
            const tracking = {
              ...(primary
                ? { primary: agentName === 'main' || (agentName === 'router' && markRouter) }
                : {}),
              ...(named ? { agentName } : {}),
            };
            const final = result({
              num_turns: 1,
              total_cost_usd: 0.01,
              modelUsage: {
                [model]: {
                  ...result().modelUsage['claude-opus-4-1']!,
                  inputTokens: 3,
                  outputTokens: 2,
                  cacheReadInputTokens: 0,
                  cacheCreationInputTokens: 0,
                  costUSD: 0.01,
                },
              },
            });
            async function* stream() {
              yield assistantMessage({ id: agentName, model, sessionId: final.session_id });
              yield final;
            }
            const messages =
              entryPoint === 'trackedQuery'
                ? trackedQuery({ prompt: 'Hello', options: options({ model }) }, tracking)
                : trackMessages(stream(), tracking);
            for await (const _ of messages);
          }
        });
        expect(analytics.response()).toMatchObject({
          primary_model: expected,
          primary_provider: 'anthropic',
        });
        if (named)
          expect(analytics.response().usage_breakdown).toEqual(
            expect.arrayContaining(
              ['router', 'main', 'summarizer'].map((agent_name) =>
                expect.objectContaining({ agent_name }),
              ),
            ),
          );
      },
    );
  });

  it('delivers null once when trackedQuery is stopped early', async () => {
    setup();
    const snapshot = vi.fn();
    for await (const _ of trackedQuery(
      { prompt: 'Hello', options: options() },
      { userId: 'u', onUsageSnapshot: snapshot },
    ))
      break;
    expect(snapshot).toHaveBeenCalledExactlyOnceWith(null);
  });

  it('maps the SDK result to one response event with SDK-reported cost', async () => {
    const analytics = setup({ toolBreakdown: true });
    const types: string[] = [];
    await aiContext({ userId: 'user_42', conversationId: 'conv_5' }, async () => {
      for await (const m of trackedQuery(
        { prompt: 'Where is order 1234?', options: options() },
        { feature: 'support_agent' },
      ))
        types.push(m.type);
    });
    expect(types.at(-1)).toBe('result');
    const prompt = analytics.one('ai_user_prompt_created');
    const p = analytics.response();
    expect(prompt.properties.interaction_id).toBe(p.interaction_id);
    expect(p).toMatchObject({
      conversation_id: 'conv_5',
      feature: 'support_agent',
      response_status: 'success',
      primary_model: 'claude-sonnet-4-5',
      primary_provider: 'anthropic',
      tool_call_count: 1,
      llm_call_count: 2,
      finish_reason: 'end_turn',
    });
    expect(p.total_cost_usd).toBeGreaterThan(0);
    expect(analytics.integrations()).toEqual(['claude-agent-sdk', 'claude-agent-sdk']);
    expect(p.tool_breakdown).toEqual([
      {
        tool_name: 'lookup_order',
        mcp_server: 'support',
        call_count: 1,
        error_count: 0,
        duration_ms: expect.any(Number),
        measured_count: 1,
        max_duration_ms: expect.any(Number),
      },
    ]);
  });

  it('counts a tool_result with is_error as a failed tool call', async () => {
    const analytics = setup({ toolBreakdown: true });
    const failing = createSdkMcpServer({
      name: 'support',
      tools: [
        tool('lookup_order', 'Look up an order', { orderId: z.string() }, async () => ({
          content: [{ type: 'text', text: 'backend down' }],
          isError: true,
        })),
      ],
    });
    for await (const _ of trackedQuery(
      { prompt: 'Where is order 1234?', options: options({ mcpServers: { support: failing } }) },
      { userId: 'u' },
    ));
    expect(analytics.response().tool_breakdown).toEqual([
      {
        tool_name: 'lookup_order',
        mcp_server: 'support',
        call_count: 1,
        error_count: 1,
        error_types: { api_error: 1 },
        duration_ms: expect.any(Number),
        measured_count: 1,
        max_duration_ms: expect.any(Number),
      },
    ]);
  });

  it('reports into the enclosing aiInteraction with the adapter client and keeps trace_id', async () => {
    setup({ global: false });
    const analytics = checkedClient();
    await aiInteraction(
      {
        userId: 'u',
        conversationId: 'req_1',
        traceId: 'lf_trace_1',
        captureContent: true,
        promptText: 'hi',
      },
      async () => {
        for await (const _ of trackedQuery({ prompt: 'hi', options: options() }, { analytics }));
      },
    );
    expect(analytics.names()).toEqual(['ai_user_prompt_created', 'ai_response_received']);
    expect(analytics.response()).toMatchObject({
      trace_id: 'lf_trace_1',
      response_status: 'success',
    });
  });

  it('captures the answer text only with content capture on', async () => {
    const analytics = setup({ captureContent: true });
    for await (const _ of trackedQuery({ prompt: 'hello', options: options() }, { userId: 'u' }));
    expect(analytics.one('ai_user_prompt_created').properties.prompt_text).toBe('hello');
    expect(analytics.response().response_text).toContain('How can I help');
  });

  it('emits one interaction per turn of a streaming-input session, with per-turn usage', async () => {
    const analytics = setup();
    const turns = ['first question', 'second question'];
    let release!: () => void;
    async function* prompts(): AsyncGenerator<SDKUserMessage> {
      for (const [i, text] of turns.entries()) {
        if (i > 0) await new Promise<void>((r) => (release = r));
        yield {
          type: 'user',
          message: { role: 'user', content: text },
          parent_tool_use_id: null,
        };
      }
    }
    const q = trackedQuery(
      { prompt: prompts(), options: options() },
      { userId: 'u', conversationId: 'c' },
    );
    const results: SDKResultMessage[] = [];
    for await (const m of q) {
      if (m.type === 'result') {
        results.push(m);
        if (results.length === turns.length) break;
        release();
      }
    }
    const responses = analytics.named('ai_response_received').map((e) => e.properties);
    expect(responses).toHaveLength(2);
    expect(new Set(responses.map((r) => r.interaction_id)).size).toBe(2);
    expect(analytics.named('ai_user_prompt_created')).toHaveLength(2);
    // the second turn reports exactly the growth of the cumulative modelUsage, not the running total
    const [r1, r2] = results;
    const tokens = (r: SDKResultMessage) =>
      Object.values(r.modelUsage).reduce(
        (a, u) => a + u.inputTokens + u.cacheReadInputTokens + u.cacheCreationInputTokens,
        0,
      );
    expect(responses[1]).toMatchObject({
      llm_call_count: 1,
      total_input_tokens: tokens(r2!) - tokens(r1!),
    });
    expect(responses[1]!.total_cost_usd).toBeCloseTo(r2!.total_cost_usd - r1!.total_cost_usd, 8);
  });

  it('starts each streaming-input turn when its user message is sent, in one conversation', async () => {
    const analytics = setup({ captureContent: true });
    let release!: () => void;
    async function* prompts(): AsyncGenerator<SDKUserMessage> {
      yield { type: 'user', message: { role: 'user', content: 'first' }, parent_tool_use_id: null };
      await new Promise<void>((r) => (release = r));
      yield {
        type: 'user',
        message: { role: 'user', content: 'second' },
        parent_tool_use_id: null,
      };
    }
    let results = 0;
    for await (const m of trackedQuery(
      { prompt: prompts(), options: options() },
      { userId: 'u' },
    )) {
      if (m.type !== 'result') continue;
      if (++results === 2) break;
      // the next turn's clock starts when its message is sent, not when the reply arrives
      await new Promise((r) => setTimeout(r, 300));
      release();
    }
    const prompts_ = analytics.named('ai_user_prompt_created').map((e) => e.properties);
    expect(prompts_.map((p) => p.prompt_text)).toEqual(['first', 'second']);
    const responses = analytics.named('ai_response_received').map((e) => e.properties);
    expect(new Set(responses.map((r) => r.conversation_id)).size).toBe(1);
    // measured from the second message being sent (300 ms after the first answer), not from its reply
    expect(Number(responses[1]!.latency_ms)).toBeGreaterThan(0);
  });

  it.each(['outer first', 'stream first', 'untracked', 'new result'] as const)(
    'invalidates a snapshot when the second streaming prompt is accepted before output (%s)',
    async (mode) => {
      const analytics = setup();
      const callback = vi.fn();
      const interaction = mode === 'untracked' ? undefined : startInteraction({ userId: 'u' });
      let release!: () => void;
      const accepted = Promise.withResolvers<void>();
      async function* prompts(): AsyncGenerator<SDKUserMessage> {
        yield {
          type: 'user',
          message: { role: 'user', content: 'first' },
          parent_tool_use_id: null,
        };
        await new Promise<void>((resolve) => {
          release = resolve;
        });
        yield {
          type: 'user',
          message: { role: 'user', content: 'second' },
          parent_tool_use_id: null,
        };
        accepted.resolve();
      }
      const q = trackedQuery(
        { prompt: prompts(), options: options() },
        {
          interaction,
          requireInteraction: true,
          onUsageSnapshot: callback,
        },
      );
      let final: SDKResultMessage | undefined;
      for (;;) {
        const next = await q.next();
        if (next.value?.type === 'result') {
          final = next.value;
          break;
        }
        expect(next.done).toBe(false);
      }
      release();
      // The SDK has consumed the second input; the tracker has received no second-turn output.
      await accepted.promise;
      if (mode === 'new result') {
        for (;;) {
          const next = await q.next();
          if (next.value?.type === 'result') {
            final = next.value;
            break;
          }
          expect(next.done).toBe(false);
        }
      }
      if (mode === 'outer first') interaction!.end();
      await q.return();
      if (mode !== 'outer first') interaction?.end();
      expect(callback).toHaveBeenCalledExactlyOnceWith(
        mode === 'new result' ? usageSnapshot(final) : null,
      );
      if (mode === 'untracked') expect(analytics.names()).toEqual([]);
      else
        expect(analytics.response().response_status).toBe(
          mode === 'new result' ? 'success' : 'cancelled',
        );
    },
  );

  it.each(['owned', 'outer first', 'stream first', 'untracked'] as const)(
    'counts streaming prompts accepted before the first read (%s)',
    async (mode) => {
      const analytics = setup({ limits: { maxMapEntries: 1 }, captureContent: true });
      const callback = vi.fn();
      const interaction = mode.includes('first') ? startInteraction({ userId: 'u' }) : undefined;
      const final = result();
      const accepted = Promise.withResolvers<void>();
      async function* prompts(): AsyncGenerator<SDKUserMessage> {
        for (const text of ['first', 'second'])
          yield {
            type: 'user',
            message: { role: 'user', content: text },
            parent_tool_use_id: null,
          };
      }
      const querySpy = vi.mocked(query).mockImplementationOnce(({ prompt }) => {
        // The SDK consumes input independently of the caller reading its output.
        void (async () => {
          for await (const _ of prompt as AsyncIterable<SDKUserMessage>);
          accepted.resolve();
        })().catch(accepted.reject);
        return (async function* () {
          yield final;
        })() as ReturnType<typeof query>;
      });
      try {
        const q = trackedQuery(
          { prompt: prompts() },
          {
            userId: 'u',
            interaction,
            requireInteraction: mode === 'untracked',
            onUsageSnapshot: callback,
          },
        );
        await accepted.promise;
        await expect(q.next()).resolves.toMatchObject({ value: final, done: false });
        if (mode === 'outer first') interaction!.end();
        await q.return();
        if (mode === 'stream first') interaction!.end();
        expect(callback).toHaveBeenCalledExactlyOnceWith(null);
        if (mode === 'untracked') expect(analytics.names()).toEqual([]);
        else {
          const responses = analytics.named('ai_response_received').map((e) => e.properties);
          expect(responses.map((r) => r.response_status)).toEqual(
            mode === 'owned' ? ['success', 'cancelled'] : ['cancelled'],
          );
          if (mode === 'owned')
            expect(
              analytics.named('ai_user_prompt_created').map((e) => e.properties.prompt_text),
            ).toEqual([undefined, 'second']);
        }
      } finally {
        querySpy.mockRestore();
        configure({ limits: null });
      }
    },
  );

  it.each(
    ['owned', 'outer first', 'stream first', 'untracked'].flatMap((mode) =>
      [1, 2].map((resultCount) => ({ mode, resultCount })),
    ),
  )(
    'keeps queued prompts pending until each has a result ($mode, $resultCount results)',
    async ({ mode, resultCount }) => {
      const analytics = setup();
      const callback = vi.fn();
      const interaction = mode.includes('first') ? startInteraction({ userId: 'u' }) : undefined;
      const finals = [result(), result()];
      finals[1]!.session_id = finals[0]!.session_id;
      const accepted: SDKUserMessage[] = [];
      async function* prompts(): AsyncGenerator<SDKUserMessage> {
        for (const text of ['first', 'second'])
          yield {
            type: 'user',
            message: { role: 'user', content: text },
            parent_tool_use_id: null,
          };
      }
      // Control the SDK's input/output ordering: accept both prompts before any result.
      const querySpy = vi.mocked(query).mockImplementationOnce(({ prompt }) => {
        const source = async function* () {
          for await (const message of prompt as AsyncIterable<SDKUserMessage>)
            accepted.push(message);
          yield* finals.slice(0, resultCount);
        };
        return source() as ReturnType<typeof query>;
      });
      try {
        const q = trackedQuery(
          { prompt: prompts() },
          {
            userId: 'u',
            interaction,
            requireInteraction: mode === 'untracked',
            onUsageSnapshot: callback,
          },
        );
        for (const final of finals.slice(0, resultCount))
          await expect(q.next()).resolves.toMatchObject({ value: final, done: false });
        expect(accepted).toHaveLength(2);
        if (mode === 'outer first') interaction!.end();
        await q.return();
        if (mode === 'stream first') interaction!.end();
        expect(callback).toHaveBeenCalledExactlyOnceWith(
          resultCount === 2 ? usageSnapshot(finals[1]!) : null,
        );
        if (mode === 'untracked') expect(analytics.names()).toEqual([]);
        else {
          const responses = analytics.named('ai_response_received').map((e) => e.properties);
          expect(responses.map((r) => r.response_status)).toEqual(
            mode === 'owned'
              ? ['success', resultCount === 2 ? 'success' : 'cancelled']
              : [resultCount === 2 ? 'success' : 'cancelled'],
          );
        }
      } finally {
        querySpy.mockRestore();
      }
    },
  );

  it('reports the canonical model with per-model call counts when the CLI keys usage by alias', async () => {
    const analytics = setup();
    const DATED = 'claude-haiku-4-5-20251001';
    const usage = {
      input_tokens: 30,
      output_tokens: 10,
      cache_read_input_tokens: 0,
      cache_creation_input_tokens: 0,
    };
    // Claude Code streams its requests: reply with the Messages API event stream.
    const reply = (id: string, block: Record<string, unknown>, stop: string) => {
      const start =
        block.type === 'tool_use' ? { ...block, input: {} } : { type: 'text', text: '' };
      const delta =
        block.type === 'tool_use'
          ? { type: 'input_json_delta', partial_json: JSON.stringify(block.input) }
          : { type: 'text_delta', text: block.text };
      const message = {
        id,
        type: 'message',
        role: 'assistant',
        model: DATED,
        content: [],
        stop_reason: null,
        stop_sequence: null,
        usage,
      };
      return {
        sse: [
          { event: 'message_start', data: { type: 'message_start', message } },
          {
            event: 'content_block_start',
            data: { type: 'content_block_start', index: 0, content_block: start },
          },
          { event: 'content_block_delta', data: { type: 'content_block_delta', index: 0, delta } },
          { event: 'content_block_stop', data: { type: 'content_block_stop', index: 0 } },
          {
            event: 'message_delta',
            data: {
              type: 'message_delta',
              delta: { stop_reason: stop, stop_sequence: null },
              usage: { output_tokens: 10 },
            },
          },
          { event: 'message_stop', data: { type: 'message_stop' } },
        ],
      };
    };
    llm.script(
      'anthropic.messages',
      reply(
        'msg_dated_1',
        {
          type: 'tool_use',
          id: 'toolu_d1',
          name: 'mcp__support__lookup_order',
          input: { orderId: '1234' },
        },
        'tool_use',
      ),
      reply('msg_dated_2', { type: 'text', text: 'Order 1234 has shipped.' }, 'end_turn'),
    );
    for await (const _ of trackedQuery(
      { prompt: 'Where is order 1234?', options: options({ model: 'claude-haiku-4-5' }) },
      { userId: 'u' },
    ));
    llm.reset();
    const p = analytics.response();
    const breakdown = p.usage_breakdown as Array<Record<string, unknown>>;
    expect(p.primary_model).toBe('claude-haiku-4-5');
    expect(p.primary_provider).toBe('anthropic');
    const main = breakdown.find((e) => e.model === 'claude-haiku-4-5');
    expect(main, JSON.stringify(breakdown)).toMatchObject({ call_count: 2, provider: 'anthropic' });
    expect(breakdown.some((e) => e.model === DATED)).toBe(false);
  });

  it.each([undefined, 0.004])(
    'prices and credits each deployed ID once under one usage alias (SDK cost: %s)',
    async (sdkCost) => {
      const older = 'claude-sonnet-4-5-20250929';
      const newer = 'claude-sonnet-4-5-20251001';
      const credits = vi.fn(({ model }: CreditCall) => (model === older ? 1 : 3));
      const analytics = setup({ credits, emitLlmCalls: true });
      registerPrice(older, { provider: 'anthropic', inputPerMtok: 3, outputPerMtok: 15 });
      registerPrice(newer, { provider: 'anthropic', inputPerMtok: 15, outputPerMtok: 75 });
      const final = result({
        num_turns: 2,
        total_cost_usd: sdkCost ?? 0,
        usage: {
          input_tokens: 60,
          output_tokens: 20,
          cache_read_input_tokens: 0,
          cache_creation_input_tokens: 0,
        } as SDKResultMessage['usage'],
        modelUsage: {
          'claude-sonnet-4-5': {
            ...result().modelUsage['claude-opus-4-1']!,
            inputTokens: 60,
            outputTokens: 20,
            cacheReadInputTokens: 0,
            cacheCreationInputTokens: 0,
            costUSD: sdkCost ?? 0,
          },
        },
      });
      if (sdkCost === undefined) {
        Reflect.deleteProperty(final, 'total_cost_usd');
        Reflect.deleteProperty(final.modelUsage['claude-sonnet-4-5']!, 'costUSD');
      }
      const first = assistantMessage({
        id: 'older',
        model: older,
        input: 40,
        output: 8,
        sessionId: final.session_id,
      });
      async function* source() {
        yield first;
        yield first; // Repeated assistant messages must not duplicate usage or credits.
        yield assistantMessage({
          id: 'newer',
          model: newer,
          input: 20,
          output: 12,
          sessionId: final.session_id,
        });
        yield final;
      }
      vi.mocked(query).mockImplementationOnce(() => source() as ReturnType<typeof query>);
      for await (const _ of trackedQuery({ prompt: 'hi', options: { env: {} } }, { userId: 'u' }));

      expect(credits).toHaveBeenCalledTimes(2);
      for (const [model, inputTokens, outputTokens, costUsd] of [
        [older, 40, 8, sdkCost === undefined ? 0.00024 : 0.002],
        [newer, 20, 12, sdkCost === undefined ? 0.0012 : 0.002],
      ]) {
        expect(credits).toHaveBeenCalledWith(
          expect.objectContaining({
            provider: 'anthropic',
            model,
            inputTokens,
            outputTokens,
            costUsd,
            callCount: 1,
          }),
        );
      }
      expect(analytics.response()).toMatchObject({
        primary_model: 'claude-sonnet-4-5',
        llm_call_count: 2,
        total_input_tokens: 60,
        total_output_tokens: 20,
        total_cost_usd: sdkCost ?? 0.00144,
        total_credits: 4,
        usage_breakdown: [
          expect.objectContaining({
            model: 'claude-sonnet-4-5',
            call_count: 2,
            cost_usd: sdkCost ?? 0.00144,
            credits: 4,
          }),
        ],
      });
      expect(analytics.named('ai_llm_response_received')).toHaveLength(2);
      expect(analytics.named('ai_llm_response_received').map((e) => e.properties.model)).toEqual([
        'claude-sonnet-4-5',
        'claude-sonnet-4-5',
      ]);
    },
  );

  it.each([
    ['claude-sonnet-4-5-latest', 'claude-sonnet-4-5-20250929', 'claude-sonnet-4-5'],
    ['claude-3-5-sonnet', 'claude-3-5-sonnet-v2@20241022', 'claude-3-5-sonnet-v2'],
  ])(
    'matches usage alias %s before canonicalising emitted values',
    async (alias, deployed, emitted) => {
      const credits = vi.fn(() => 2);
      const analytics = setup({ credits, emitLlmCalls: true });
      registerPrice(deployed, { inputPerMtok: 3, outputPerMtok: 15 });
      const final = result({
        usage: { input_tokens: 60, output_tokens: 20 } as SDKResultMessage['usage'],
        modelUsage: {
          [alias]: {
            ...result().modelUsage['claude-opus-4-1']!,
            inputTokens: 60,
            outputTokens: 20,
            cacheReadInputTokens: 0,
            cacheCreationInputTokens: 0,
          },
        },
      });
      Reflect.deleteProperty(final.modelUsage[alias]!, 'costUSD');
      Reflect.deleteProperty(final, 'total_cost_usd');
      async function* source() {
        for (const id of ['first', 'second']) {
          yield assistantMessage({
            id,
            model: deployed,
            input: 30,
            output: 10,
            sessionId: final.session_id,
          });
        }
        yield final;
      }
      await aiInteraction({ userId: 'u' }, async () => {
        for await (const _ of trackMessages(source()));
      });
      expect(credits).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({
          model: deployed,
          callCount: 2,
          inputTokens: 60,
          outputTokens: 20,
          costUsd: 0.00048,
        }),
      );
      expect(analytics.response()).toMatchObject({
        primary_model: emitted,
        llm_call_count: 2,
        total_input_tokens: 60,
        total_output_tokens: 20,
        total_cost_usd: 0.00048,
        total_credits: 2,
        usage_breakdown: [expect.objectContaining({ model: emitted, call_count: 2 })],
      });
      expect(analytics.one('ai_llm_response_received').properties.model).toBe(emitted);
    },
  );

  it.each([false, true])(
    'conserves turn extras across deployed IDs (resumed: %s)',
    async (resumed) => {
      const older = 'claude-sonnet-4-5-20250929';
      const newer = 'claude-sonnet-4-5-20251001';
      // Reverse observation order too: server-tool ownership must not depend on it.
      for (const reverse of [false, true]) {
        const credits = vi.fn(() => 1);
        const analytics = setup({ credits, emitLlmCalls: true });
        for (const model of [older, newer])
          registerPrice(model, {
            inputPerMtok: 1,
            outputPerMtok: 2,
            cacheWritePerMtok: 5,
            cacheWrite1hPerMtok: 10,
            serverToolPerCall: { web_search: 0.01, web_fetch: 0.02 },
          });
        const final = result({
          usage: {
            input_tokens: 30,
            output_tokens: 6,
            cache_read_input_tokens: 0,
            cache_creation_input_tokens: 10,
            cache_creation: { ephemeral_1h_input_tokens: 8 },
            server_tool_use: { web_search_requests: 2, web_fetch_requests: 1 },
            service_tier: 'standard',
          } as SDKResultMessage['usage'],
          modelUsage: {
            'claude-sonnet-4-5-latest': {
              ...result().modelUsage['claude-opus-4-1']!,
              inputTokens: 30,
              outputTokens: 6,
              cacheReadInputTokens: 0,
              cacheCreationInputTokens: 10,
            },
          },
        });
        Reflect.deleteProperty(final.modelUsage['claude-sonnet-4-5-latest']!, 'costUSD');
        Reflect.deleteProperty(final, 'total_cost_usd');
        const messages = [
          [older, 10, 2, 3],
          [newer, 20, 4, 7],
        ] as const;
        await aiInteraction({ userId: 'u' }, (interaction) => {
          const recorder = new ResultRecorder(undefined, { resumed, remembered: false, env: {} });
          for (const [model, input, output, write] of reverse
            ? [...messages].reverse()
            : messages) {
            const message = assistantMessage({
              id: model,
              model,
              input,
              output,
              sessionId: final.session_id,
            });
            if (message.type === 'assistant')
              message.message.usage.cache_creation_input_tokens = write;
            recorder.observe(interaction, message);
          }
          recorder.record(interaction, final);
        });
        expect(credits).toHaveBeenCalledTimes(2);
        expect(credits).toHaveBeenCalledWith(
          expect.objectContaining({ model: older, costUsd: 0.000039 }),
        );
        expect(credits).toHaveBeenCalledWith(
          expect.objectContaining({ model: newer, costUsd: 0.040093 }),
        );
        expect(analytics.response()).toMatchObject({
          llm_call_count: 2,
          total_input_tokens: 40,
          total_output_tokens: 6,
          total_cost_usd: 0.040132,
          usage_breakdown: [
            expect.objectContaining({
              model: 'claude-sonnet-4-5',
              cache_write_tokens: 10,
              cache_write_1h_tokens: 8,
              server_tool_call_count: 3,
              server_tool_cost_usd: 0.04,
            }),
          ],
        });
        const events = analytics.named('ai_llm_response_received').map((e) => e.properties);
        expect(events.filter((e) => e.server_tool_call_count)).toHaveLength(1);
        expect(events.map((e) => e.cache_write_1h_tokens).sort()).toEqual([2, 6]);
        for (const event of events) {
          expect(event.cache_write_1h_tokens as number).toBeLessThanOrEqual(
            event.cache_write_tokens as number,
          );
          expect(event.service_tier).toBe('standard');
        }
      }
    },
  );

  it('records a cancelled call on the enclosing interaction when the caller stops early', async () => {
    const analytics = setup();
    await aiInteraction({ userId: 'u' }, async () => {
      for await (const _ of trackedQuery({ prompt: 'hi', options: options() })) break;
    });
    expect(analytics.response()).toMatchObject({
      response_status: 'cancelled',
      error_type: 'cancelled',
    });
  });

  it('reports an AbortController abort as cancelled, not an API error', async () => {
    const analytics = setup();
    const abortController = new AbortController();
    await expect(async () => {
      for await (const m of trackedQuery(
        { prompt: 'hi', options: options({ model: 'claude-hang', abortController }) },
        { userId: 'u' },
      ))
        if (m.type === 'system') abortController.abort();
    }).rejects.toThrow();
    expect(analytics.response()).toMatchObject({
      response_status: 'cancelled',
      error_type: 'cancelled',
    });
  });

  it('marks a run stopped early as cancelled and keeps the Query control methods', async () => {
    const analytics = setup();
    const q = trackedQuery({ prompt: 'hi', options: options() }, { userId: 'u' });
    expect(typeof q.interrupt).toBe('function');
    for await (const _ of q) break;
    expect(analytics.response().response_status).toBe('cancelled');
  });

  describe('resumed sessions (one query() per turn)', () => {
    // A resumed query's first result carries the whole session's modelUsage and total_cost_usd.
    // `seen`: whether this process tracked the first turn (its session is then known).
    async function twoTurns(
      second: (resume: string, first: SDKResultMessage) => Parameters<typeof trackedQuery>[1],
      { seen = true, resume = (id: string): Partial<Options> => ({ resume: id }) } = {},
    ): Promise<[SDKResultMessage, SDKResultMessage]> {
      const cwd = mkdtempSync(join(tmpdir(), 'rudderstack-ai-resume-'));
      const run = async (
        prompt: string,
        extra: Partial<Options>,
        tracking: Parameters<typeof trackedQuery>[1] | null,
      ) => {
        let result: SDKResultMessage | undefined;
        const params = { prompt, options: options({ persistSession: true, cwd, ...extra }) };
        for await (const m of tracking ? trackedQuery(params, tracking) : query(params))
          if (m.type === 'result') result = m;
        return result!;
      };
      const first = await run(
        'Where is order 1234?',
        {},
        seen ? { userId: 'u', conversationId: 'c' } : null,
      );
      const last = await run(
        'Thanks, anything else?',
        resume(first.session_id),
        second(first.session_id, first),
      );
      return [first, last];
    }

    const tokensOf = (u: SDKResultMessage['modelUsage'][string] | undefined) =>
      (u?.inputTokens ?? 0) + (u?.cacheReadInputTokens ?? 0) + (u?.cacheCreationInputTokens ?? 0);

    it('a session seen earlier in this process needs no baseline: exact SDK deltas', async () => {
      const analytics = setup();
      const [first, second] = await twoTurns(() => ({ userId: 'u' }));
      const turns = analytics.named('ai_response_received').map((e) => e.properties);
      expect(turns).toHaveLength(2);
      const m1 = first.modelUsage['claude-sonnet-4-5'];
      const m2 = second.modelUsage['claude-sonnet-4-5'];
      // SDK versions before usage restore on resume report the second run alone: a restored
      // counter holds the first turn plus this run's main-loop tokens.
      const u = second.usage;
      const run =
        u.input_tokens +
        (u.cache_read_input_tokens ?? 0) +
        (u.cache_creation_input_tokens ?? 0) +
        u.output_tokens;
      const restored =
        tokensOf(m2) + (m2?.outputTokens ?? 0) >= tokensOf(m1) + (m1?.outputTokens ?? 0) + run;
      expect(turns[1]).toMatchObject({
        conversation_id: turns[0]!.conversation_id,
        llm_call_count: 1,
        total_input_tokens: restored ? tokensOf(m2) - tokensOf(m1) : tokensOf(m2),
        total_output_tokens: restored
          ? (m2?.outputTokens ?? 0) - (m1?.outputTokens ?? 0)
          : (m2?.outputTokens ?? 0),
      });
      expect(turns[1]!.total_cost_usd).toBeCloseTo(
        restored ? second.total_cost_usd - first.total_cost_usd : second.total_cost_usd,
        8,
      );
    });

    it('keeps a resumed session in the conversation its first query minted', async () => {
      const analytics = setup();
      await twoTurns(() => ({ userId: 'u' }), { resume: (id) => ({ resume: id }) });
      const ids = analytics.events
        .filter((e) => e.event === 'ai_response_received')
        .map((e) => e.properties.conversation_id);
      expect(ids).toHaveLength(2);
      expect(ids[1]).toBe(ids[0]);
    });

    it('treats continue: true as resumed', async () => {
      const analytics = setup();
      const [, second] = await twoTurns(() => ({ userId: 'u' }), {
        seen: false,
        resume: () => ({ continue: true }),
      });
      const turn = analytics.response();
      expect(turn).toMatchObject({
        llm_call_count: 1,
        total_input_tokens: second.usage.input_tokens,
        total_output_tokens: second.usage.output_tokens,
      });
      expect(turn.total_cost_usd).toBeUndefined();
    });

    it('treats a forked session of an unseen parent as resumed', async () => {
      const analytics = setup();
      const [first, second] = await twoTurns(() => ({ userId: 'u' }), {
        seen: false,
        resume: (id) => ({ resume: id, forkSession: true }),
      });
      expect(second.session_id).not.toBe(first.session_id);
      expect(analytics.response()).toMatchObject({
        total_input_tokens: second.usage.input_tokens,
        total_output_tokens: second.usage.output_tokens,
      });
      expect(analytics.response().total_cost_usd).toBeUndefined();
    });

    it('reports only the resumed turn of an unseen session: tokens from this run, cost unset without prices', async () => {
      const analytics = setup();
      const [, second] = await twoTurns(() => ({ userId: 'u', conversationId: 'c' }), {
        seen: false,
      });
      const [turn2] = analytics.named('ai_response_received').map((e) => e.properties);
      expect(turn2).toMatchObject({
        response_status: 'success',
        llm_call_count: 1,
        total_input_tokens: second.usage.input_tokens,
        total_output_tokens: second.usage.output_tokens,
        primary_model: 'claude-sonnet-4-5',
      });
      expect(turn2!.total_cost_usd).toBeUndefined();
    });

    it('prices the resumed turn of an unseen session with registered prices', async () => {
      const analytics = setup();
      registerPriceForTest();
      const [, second] = await twoTurns(() => ({ userId: 'u', conversationId: 'c' }), {
        seen: false,
      });
      const [turn2] = analytics.named('ai_response_received').map((e) => e.properties);
      const expected =
        (second.usage.input_tokens * 3 + second.usage.output_tokens * 15) / 1_000_000;
      expect(turn2!.total_cost_usd).toBeCloseTo(expected, 8);
    });

    it('subtracts a usage baseline taken from the previous turn', async () => {
      const analytics = setup();
      const [first, second] = await twoTurns(
        (_, prev) => ({ userId: 'u', conversationId: 'c', usageBaseline: usageSnapshot(prev) }),
        { seen: false },
      );
      const [turn2] = analytics.named('ai_response_received').map((e) => e.properties);
      expect(turn2).toMatchObject({
        llm_call_count: 1,
        total_input_tokens: second.usage.input_tokens,
        total_output_tokens: second.usage.output_tokens,
      });
      // SDK versions that restore usage on resume report the session total; older ones this run only
      const restored =
        second.modelUsage['claude-sonnet-4-5']!.inputTokens > second.usage.input_tokens;
      expect(turn2!.total_cost_usd).toBeCloseTo(
        restored ? second.total_cost_usd - first.total_cost_usd : second.total_cost_usd,
        8,
      );
    });
  });

  it.each(['researcher', ' researcher '])(
    'attributes subagent model usage to the trimmed launching subagent_type (%s)',
    async (subagentType) => {
      const analytics = setup();
      const sessionId = randomUUID();
      async function* messages() {
        yield assistantMessage({
          id: 'main',
          input: 3,
          output: 2,
          toolId: 'task_1',
          toolName: 'Agent',
          toolInput: { subagent_type: subagentType, prompt: 'look it up' },
          sessionId,
        });
        yield assistantMessage({
          id: 'sub',
          input: 7,
          output: 4,
          parentToolUseId: 'task_1',
          sessionId,
        });
        yield result({
          session_id: sessionId,
          usage: {
            ...result().usage,
            input_tokens: 3,
            output_tokens: 2,
            cache_read_input_tokens: 0,
            cache_creation_input_tokens: 0,
          },
          modelUsage: {
            'claude-sonnet-4-5': {
              ...result().modelUsage['claude-opus-4-1']!,
              inputTokens: 10,
              outputTokens: 6,
              cacheReadInputTokens: 0,
              cacheCreationInputTokens: 0,
              costUSD: 0.00012,
            },
          },
        });
      }
      for await (const _ of trackMessages(messages(), { userId: 'u' }));
      const breakdown = analytics.response().usage_breakdown as Array<Record<string, unknown>>;
      expect(breakdown).toEqual([
        expect.objectContaining({
          agent_name: 'researcher',
          call_count: 1,
          input_tokens: 7,
          output_tokens: 4,
        }),
        expect.objectContaining({ call_count: 1, input_tokens: 3, output_tokens: 2 }),
      ]);
      expect(breakdown[1]).not.toHaveProperty('agent_name');
      // the model's cost, split by Claude price ratios (7 + 4*5 : 3 + 2*5, i.e. 27 : 13), adds up to the SDK's
      expect(breakdown.map((e) => e.cost_usd)).toEqual([0.000081, 0.000039]);
    },
  );

  it('keeps Claude subagent names ahead of the run agentName', async () => {
    const analytics = setup({ toolBreakdown: true });
    const sessionId = randomUUID();
    async function* messages() {
      yield assistantMessage({
        id: 'main',
        input: 3,
        output: 2,
        toolId: 'task_1',
        toolName: 'Agent',
        toolInput: { subagent_type: 'researcher', prompt: 'look it up' },
        sessionId,
      });
      yield assistantMessage({
        id: 'sub',
        agentName: 'message_fallback',
        input: 7,
        output: 4,
        parentToolUseId: 'task_1',
        sessionId,
      });
      yield result({
        session_id: sessionId,
        usage: {
          ...result().usage,
          input_tokens: 3,
          output_tokens: 2,
          cache_read_input_tokens: 0,
          cache_creation_input_tokens: 0,
        },
        modelUsage: {
          'claude-sonnet-4-5': {
            ...result().modelUsage['claude-opus-4-1']!,
            inputTokens: 10,
            outputTokens: 6,
            cacheReadInputTokens: 0,
            cacheCreationInputTokens: 0,
            costUSD: 0.00012,
          },
        },
      });
    }
    for await (const _ of trackMessages(messages(), { userId: 'u', agentName: 'main' }));
    const breakdown = analytics.response().usage_breakdown as Array<Record<string, unknown>>;
    expect(breakdown).toEqual([
      expect.objectContaining({
        agent_name: 'researcher',
        call_count: 1,
        input_tokens: 7,
        output_tokens: 4,
      }),
      expect.objectContaining({
        agent_name: 'main',
        call_count: 1,
        input_tokens: 3,
        output_tokens: 2,
      }),
    ]);
    expect(analytics.response().tool_breakdown).toEqual([
      { agent_name: 'main', tool_name: 'Agent', call_count: 1 },
      { agent_name: 'researcher', tool_name: 'tool', parent_tool: 'Agent', call_count: 1 },
    ]);
    // the model's cost, split by Claude price ratios (7 + 4*5 : 3 + 2*5, i.e. 27 : 13), adds up to the SDK's
    expect(breakdown.map((e) => e.cost_usd)).toEqual([0.000081, 0.000039]);
  });

  it.each(['researcher', ' researcher '])(
    'falls back to the trimmed message subagent_type when the launching call was not seen (%s)',
    async (subagentType) => {
      const analytics = setup({ toolBreakdown: true });
      async function* messages() {
        yield assistantMessage({
          id: 'sub',
          agentName: subagentType,
          toolId: 'search_1',
          toolName: 'search',
          parentToolUseId: 'task_unseen',
        });
        yield result();
      }
      for await (const _ of trackMessages(messages(), { userId: 'u', agentName: 'main' }));
      const [tool] = analytics.response().tool_breakdown as Array<Record<string, unknown>>;
      expect(tool).toEqual(
        expect.objectContaining({ agent_name: 'researcher', tool_name: 'search' }),
      );
      // the parent call's name is unknown: no parent_tool is guessed
      expect(tool).not.toHaveProperty('parent_tool');
    },
  );

  it('attributes subagent tools and nests them under the launching tool when resumed', async () => {
    const analytics = setup({ toolBreakdown: true });
    const sessionId = randomUUID();
    async function* messages() {
      yield assistantMessage({
        id: 'main',
        toolId: 'task_1',
        toolName: 'Task',
        toolInput: { subagent_type: 'researcher' },
        sessionId,
      });
      yield assistantMessage({
        id: 'sub',
        toolId: 'search_1',
        toolName: 'mcp__github__search',
        parentToolUseId: 'task_1',
        sessionId,
      });
      yield result({
        session_id: sessionId,
        usage: {
          ...result().usage,
          input_tokens: 10,
          output_tokens: 5,
          cache_read_input_tokens: 2,
          cache_creation_input_tokens: 1,
        },
        modelUsage: {
          'claude-sonnet-4-5': {
            ...result().modelUsage['claude-opus-4-1']!,
            inputTokens: 999,
          },
        },
      });
    }
    for await (const _ of trackMessages(messages(), { userId: 'u', resumed: true }));
    expect(analytics.response().usage_breakdown).toEqual([
      expect.objectContaining({ agent_name: 'researcher', call_count: 1 }),
      expect.objectContaining({ call_count: 1, input_tokens: 13 }),
    ]);
    expect(analytics.response().tool_breakdown).toEqual([
      { tool_name: 'Task', call_count: 1 },
      {
        agent_name: 'researcher',
        tool_name: 'search',
        mcp_server: 'github',
        parent_tool: 'Task',
        call_count: 1,
      },
    ]);
  });

  it('names a Task subagent from parent_tool_use_id and nests its tools under Task', async () => {
    SESSION = randomUUID();
    const analytics = setup({ toolBreakdown: true });
    async function* messages() {
      yield message('task_parent', 'claude-opus-4-1', [
        {
          type: 'tool_use',
          id: 'task_1',
          name: 'Task',
          input: { subagent_type: 'researcher', description: 'Look up the order' },
        },
      ]);
      yield message(
        'task_child',
        'claude-haiku-4-5',
        [{ type: 'tool_use', id: 'lookup_1', name: 'lookup_order', input: {} }],
        'task_1',
      );
      yield toolResults(
        [{ type: 'tool_result', tool_use_id: 'lookup_1', content: 'ok' }],
        'task_1',
      );
      yield toolResults([{ type: 'tool_result', tool_use_id: 'task_1', content: 'done' }]);
      yield result({ session_id: SESSION });
    }
    for await (const _ of trackMessages(messages(), { userId: 'u' }));
    const p = analytics.response();
    const rows = byKey(p.usage_breakdown, 'model');
    expect(rows['claude-haiku-4-5']).toMatchObject({ agent_name: 'researcher', call_count: 1 });
    expect(byKey(p.tool_breakdown, 'tool_name').lookup_order).toMatchObject({
      agent_name: 'researcher',
      parent_tool: 'Task', // the launching tool, as named
    });
  });

  it('times each tool from tool_use to tool_result, subagent tools included', async () => {
    SESSION = randomUUID();
    const analytics = setup({ toolBreakdown: true });
    async function* messages() {
      yield message('m1', 'claude-opus-4-1', [{ type: 'text', text: 'Checking the order.' }]);
      yield message('m1', 'claude-opus-4-1', [
        { type: 'tool_use', id: 't1', name: 'Task', input: {} },
      ]);
      // Task (t1) runs a subagent that calls lookup_order (t2), which fails
      yield message(
        'm2',
        'claude-haiku-4-5',
        [{ type: 'tool_use', id: 't2', name: 'lookup_order', input: {} }],
        't1',
      );
      yield toolResults(
        [{ type: 'tool_result', tool_use_id: 't2', content: 'boom', is_error: true }],
        't1',
      );
      yield toolResults([{ type: 'tool_result', tool_use_id: 't1', content: 'done' }]);
      // a server tool: no result block, so not measured
      yield message('m4', 'claude-opus-4-1', [
        { type: 'server_tool_use', id: 'srvtoolu_1', name: 'web_search', input: {} },
      ]);
      yield message('m3', 'claude-opus-4-1', [{ type: 'text', text: 'Refund issued.' }]);
      yield result({ session_id: SESSION });
    }
    for await (const _ of trackMessages(messages(), { userId: 'u' }));
    const p = analytics.response();
    const rows = p.tool_breakdown as Array<Record<string, unknown>>;
    expect(rows.map((e) => e.tool_name)).toEqual(['Task', 'lookup_order', 'web_search']);
    const tools = byKey(rows, 'tool_name');
    expect(tools.web_search).toEqual({ tool_name: 'web_search', call_count: 1 });
    expect(tools.lookup_order).toMatchObject({ error_count: 1, duration_ms: expect.any(Number) });
    expect(tools.Task).toMatchObject({ error_count: 0, duration_ms: expect.any(Number) });
    expect(rows.reduce((a, e) => a + (e.call_count as number), 0)).toBe(p.tool_call_count);
    expect(p.tool_call_count).toBe(3);
  });

  it('counts a resumed turn’s subagent tokens from its messages, the highest output per message', async () => {
    SESSION = randomUUID();
    const analytics = setup();
    const haiku = 'claude-haiku-4-5-20251001';
    const poet = 'claude-sonnet-5-5';
    const usage = {
      input_tokens: 10,
      cache_creation_input_tokens: 668,
      cache_read_input_tokens: 18664,
      output_tokens: 125,
    };
    const withUsage = (m: SDKMessage, u: Record<string, number>): SDKMessage => {
      (m as { message: { usage: unknown } }).message.usage = u;
      return m;
    };
    const subUsage = { input_tokens: 2, output_tokens: 6, cache_creation_input_tokens: 3797 };
    async function* messages() {
      // one API response, two content blocks: the same message ID twice, stream-start usage
      const main = () =>
        withUsage(message('msg_t2', haiku, [{ type: 'text', text: 'Orange, green' }]), {
          ...usage,
          output_tokens: 4,
        });
      yield main();
      yield withUsage(
        message('msg_sub', poet, [{ type: 'text', text: 'A line.' }], 't1'),
        subUsage,
      );
      // same call, a later block with a higher output count
      yield withUsage(message('msg_sub', poet, [{ type: 'text', text: 'More.' }], 't1'), {
        ...subUsage,
        output_tokens: 9,
      });
      yield main();
      const base = result().modelUsage;
      yield result({
        session_id: SESSION,
        num_turns: 1,
        usage: { ...result().usage, ...usage },
        modelUsage: {
          'claude-haiku-4-5': {
            ...base['claude-opus-4-1']!,
            inputTokens: 20,
            outputTokens: 516,
            cacheReadInputTokens: 18664,
            cacheCreationInputTokens: 19332,
            costUSD: 0.0286314,
          },
          [poet]: { ...base['claude-haiku-4-5']!, inputTokens: 99 },
        },
      });
    }
    for await (const _ of trackMessages(messages(), { userId: 'u', resumed: true }));
    const rows = byKey(analytics.response().usage_breakdown, 'model');
    expect(rows[poet]).toMatchObject({
      input_tokens: 2 + 3797,
      call_count: 1,
      output_tokens: 9, // the highest count seen for the message
      provider: 'aws.bedrock', // from the session's usage row
    });
    expect(rows['claude-haiku-4-5']).toMatchObject({ input_tokens: 10 + 18664 + 668 });
  });

  it('keeps native Claude Agent SDK MCP server names separate from tool names', async () => {
    const analytics = setup({ toolBreakdown: true });
    async function* messages() {
      yield assistantMessage({
        id: 'main',
        toolId: 'search_1',
        toolName: 'search',
        mcpServer: 'github',
      });
      yield result();
    }
    for await (const _ of trackMessages(messages(), { userId: 'u' }));
    expect(analytics.response().tool_breakdown).toEqual([
      { tool_name: 'search', mcp_server: 'github', call_count: 1 },
    ]);
  });

  it('records an API failure as an error and rethrows the SDK error', async () => {
    const analytics = setup();
    await expect(async () => {
      for await (const _ of trackedQuery(
        { prompt: 'hi', options: options({ model: 'claude-bad-request' }) },
        { userId: 'u' },
      ));
    }).rejects.toThrow(/400/);
    expect(analytics.response().response_status).toBe('error');
  });
});

const assistantMessage = ({
  id,
  model = 'claude-sonnet-4-5',
  agentName,
  input = 3,
  output = 2,
  toolId = 'tool_1',
  toolName = 'tool',
  toolInput = {},
  mcpServer,
  parentToolUseId = null,
  sessionId = randomUUID(),
}: {
  id: string;
  model?: string;
  agentName?: string;
  input?: number;
  output?: number;
  toolId?: string;
  toolName?: string;
  toolInput?: Record<string, unknown>;
  mcpServer?: string | undefined;
  parentToolUseId?: string | null;
  sessionId?: string;
}): SDKMessage => ({
  type: 'assistant' as const,
  message: {
    id,
    model,
    role: 'assistant' as const,
    content: [
      {
        type: mcpServer ? 'mcp_tool_use' : 'tool_use',
        id: toolId,
        name: toolName,
        server_name: mcpServer,
        input: toolInput,
      },
    ],
    stop_reason: null,
    stop_sequence: null,
    usage: {
      input_tokens: input,
      output_tokens: output,
      cache_read_input_tokens: 0,
      cache_creation_input_tokens: 0,
    } as never,
  } as never,
  parent_tool_use_id: parentToolUseId,
  ...(agentName ? { subagent_type: agentName } : {}),
  uuid: randomUUID(),
  session_id: sessionId,
});

const result = (overrides: Partial<SDKResultMessage> = {}): SDKResultMessage =>
  ({
    type: 'result',
    subtype: 'success',
    is_error: false,
    num_turns: 4,
    duration_ms: 9000,
    duration_api_ms: 8000,
    total_cost_usd: 0.2415,
    stop_reason: 'end_turn',
    result: 'Refund issued.',
    usage: {
      input_tokens: 50,
      output_tokens: 900,
      cache_read_input_tokens: 0,
      cache_creation_input_tokens: 0,
    },
    modelUsage: {
      'claude-opus-4-1': {
        inputTokens: 2000,
        outputTokens: 800,
        cacheReadInputTokens: 10000,
        cacheCreationInputTokens: 1000,
        costUSD: 0.2385,
        provider: 'firstParty',
        webSearchRequests: 0,
        contextWindow: 200000,
        maxOutputTokens: 32000,
      },
      'claude-haiku-4-5': {
        inputTokens: 1500,
        outputTokens: 100,
        cacheReadInputTokens: 0,
        cacheCreationInputTokens: 0,
        costUSD: 0.003,
        provider: 'bedrock',
        webSearchRequests: 0,
        contextWindow: 200000,
        maxOutputTokens: 32000,
      },
    },
    permission_denials: [],
    uuid: '00000000-0000-0000-0000-000000000000',
    // A fresh session each time: a session's later results are differences from its earlier ones.
    session_id: randomUUID(),
    ...overrides,
  }) as SDKResultMessage;

describe('first-read interaction binding', () => {
  it('binds already accepted streaming prompts to the consuming interaction', async () => {
    const analytics = setup({ limits: { maxMapEntries: 1 } });
    const callback = vi.fn();
    const accepted = Promise.withResolvers<void>();
    const final = result();
    vi.mocked(query).mockImplementationOnce(({ prompt }) => {
      void (async () => {
        for await (const _ of prompt as AsyncIterable<SDKUserMessage>);
        accepted.resolve();
      })().catch(accepted.reject);
      return (async function* () {
        yield final;
      })() as ReturnType<typeof query>;
    });
    const tracked = trackedQuery(
      {
        prompt: (async function* () {
          for (const text of ['first', 'second'])
            yield {
              type: 'user',
              message: { role: 'user', content: text },
              parent_tool_use_id: null,
            };
        })(),
      },
      { userId: 'u', requireInteraction: true, onUsageSnapshot: callback },
    );
    try {
      await accepted.promise;
      await aiInteraction({ userId: 'u' }, async () => {
        for await (const _ of tracked);
      });
      expect(analytics.response()).toMatchObject({
        response_status: 'error',
        error_type: 'no_result',
        total_input_tokens: 14500,
        total_output_tokens: 900,
      });
      expect(callback).toHaveBeenCalledExactlyOnceWith(null);
    } finally {
      configure({ limits: null });
    }
  });

  it.each(['trackMessages', 'trackedQuery'] as const)(
    'orders marked %s runs by first read when construction order is reversed',
    async (entryPoint) => {
      const analytics = setup();
      const run = (model: string) => {
        const final = result({ modelUsage: { [model]: result().modelUsage['claude-opus-4-1']! } });
        const source = (async function* () {
          yield assistantMessage({ id: model, model, sessionId: final.session_id });
          yield final;
        })();
        if (entryPoint === 'trackMessages') return trackMessages(source, { primary: true });
        vi.mocked(query).mockImplementationOnce(() => source as ReturnType<typeof query>);
        return trackedQuery({ prompt: model }, { primary: true });
      };
      const lastRead = run('claude-sonnet-4-5');
      const firstRead = run('claude-haiku-4-5');
      await aiInteraction({ userId: 'u' }, async () => {
        await firstRead.next();
        for await (const _ of lastRead);
        for await (const _ of firstRead);
      });
      expect(analytics.response().primary_model).toBe('claude-sonnet-4-5');
    },
  );

  it.each(
    ['trackMessages', 'trackedQuery'].flatMap((entryPoint) =>
      [false, true].flatMap((requireInteraction) =>
        [
          'success',
          'error_max_turns',
          'resume',
          'continue',
          'resume baseline',
          'continue baseline',
        ].map((mode) => ({ entryPoint, requireInteraction, mode })),
      ),
    ),
  )(
    'records a preconstructed $entryPoint into the consuming interaction ($mode, requireInteraction=$requireInteraction)',
    async ({ entryPoint, requireInteraction, mode }) => {
      const analytics = setup();
      registerPriceForTest();
      registerPrice('summarizer', { inputPerMtok: 1, outputPerMtok: 1, provider: 'openai' });
      const callback = vi.fn();
      const resumed = mode.startsWith('resume') || mode.startsWith('continue');
      const baseline = result({
        modelUsage: {
          'claude-sonnet-4-5': {
            ...result().modelUsage['claude-opus-4-1']!,
            inputTokens: 400,
            outputTokens: 80,
            cacheReadInputTokens: 0,
            cacheCreationInputTokens: 0,
            costUSD: 0.004,
          },
        },
        total_cost_usd: 0.004,
      });
      const final = result({
        session_id: baseline.session_id,
        usage: { ...result().usage, input_tokens: 1000, output_tokens: 200 },
        subtype: mode === 'error_max_turns' ? 'error_max_turns' : 'success',
        is_error: mode === 'error_max_turns',
        modelUsage: {
          'claude-sonnet-4-5': {
            ...baseline.modelUsage['claude-sonnet-4-5']!,
            inputTokens: resumed ? 1400 : 1000,
            outputTokens: resumed ? 280 : 200,
            costUSD: resumed ? 0.014 : 0.01,
          },
        },
        total_cost_usd: resumed ? 0.014 : 0.01,
      });
      const source = (async function* () {
        yield assistantMessage({
          id: 'main',
          input: 1000,
          output: 200,
          sessionId: final.session_id,
        });
        yield final;
      })();
      const tracking = {
        userId: 'u',
        requireInteraction,
        agentName: 'main',
        primary: true,
        onUsageSnapshot: callback,
        usageBaseline: mode.endsWith('baseline') ? usageSnapshot(baseline) : undefined,
      };
      let tracked: AsyncIterable<SDKMessage>;
      if (entryPoint === 'trackedQuery') {
        vi.mocked(query).mockImplementationOnce(() => source as ReturnType<typeof query>);
        tracked = trackedQuery(
          {
            prompt: 'Hello',
            options: mode.startsWith('resume')
              ? { resume: final.session_id }
              : mode.startsWith('continue')
                ? { continue: true }
                : {},
          },
          tracking,
        );
      } else tracked = trackMessages(source, { ...tracking, resumed });
      let interactionId: string | undefined;
      await aiInteraction({ userId: 'u', promptText: 'Hello' }, async (interaction) => {
        interactionId = interaction.id;
        for await (const _ of tracked);
        if (mode !== 'error_max_turns')
          interaction.recordCall({ model: 'summarizer', provider: 'openai' });
      });
      expect(analytics.response()).toMatchObject({
        interaction_id: interactionId,
        total_input_tokens: 1000,
        total_output_tokens: 200,
        total_cost_usd: resumed && !mode.endsWith('baseline') ? 0.006 : 0.01,
        primary_model: 'claude-sonnet-4-5',
        response_status: mode === 'error_max_turns' ? 'incomplete' : 'success',
        ...(mode === 'error_max_turns' ? { error_type: 'max_turns' } : {}),
        usage_breakdown: expect.arrayContaining([expect.objectContaining({ agent_name: 'main' })]),
      });
      if (mode !== 'error_max_turns') expect(analytics.response().error_type).toBeUndefined();
      expect(callback).toHaveBeenCalledExactlyOnceWith(usageSnapshot(final));
    },
  );
});

describe('pre-start close', () => {
  it.each(['return', 'throw'] as const)(
    'preserves the caller outcome when pre-start source cleanup rejects (%s)',
    async (method) => {
      const onError = vi.fn();
      const analytics = setup({ onError });
      const callback = vi.fn();
      const cleanupError = new Error('source cleanup failed');
      const failure = new Error('closed before reading');
      const source = (async function* () {
        yield result();
      })();
      const close = vi.spyOn(source, 'return').mockRejectedValue(cleanupError);
      const read = vi.spyOn(source, 'next');
      const tracked = trackMessages(source, { userId: 'u', onUsageSnapshot: callback });

      if (method === 'throw') {
        await expect(tracked.throw(failure)).rejects.toBe(failure);
        expect(onError).toHaveBeenCalledExactlyOnceWith(cleanupError, {
          kind: 'internal',
          where: 'claude-agent-sdk',
        });
      } else {
        await expect(tracked.return()).rejects.toBe(cleanupError);
        expect(onError).not.toHaveBeenCalled();
      }
      await expect(tracked.return()).resolves.toEqual({ value: undefined, done: true });
      await expect(tracked.next()).resolves.toEqual({ value: undefined, done: true });
      expect(close).toHaveBeenCalledTimes(1);
      expect(read).not.toHaveBeenCalled();
      expect(callback).toHaveBeenCalledExactlyOnceWith(null);
      expect(analytics.response()).toMatchObject({
        response_status: 'cancelled',
        error_type: 'cancelled',
      });
    },
  );

  it.each(['return', 'throw'] as const)(
    'closes the underlying SDK query once before its first next (%s)',
    async (method) => {
      setup();
      const callback = vi.fn();
      const source = (async function* () {
        yield result();
      })();
      const close = vi.fn(() => source.return());
      const read = vi.spyOn(source, 'next');
      // The SDK Query's return performs cleanup; its iterator is a separate generator.
      const sdkQuery = {
        next: source.next.bind(source),
        return: close,
        [Symbol.asyncIterator]: () => source,
      };
      vi.mocked(query).mockImplementationOnce(
        () => sdkQuery as unknown as ReturnType<typeof query>,
      );
      const tracked = trackedQuery({ prompt: 'Hello' }, { userId: 'u', onUsageSnapshot: callback });
      const failure = new Error('closed before reading');
      if (method === 'throw') await expect(tracked.throw(failure)).rejects.toBe(failure);
      else await tracked.return();
      await tracked.return();
      expect(close).toHaveBeenCalledTimes(1);
      expect(read).not.toHaveBeenCalled();
      expect(callback).toHaveBeenCalledExactlyOnceWith(null);
      await expect(tracked.next()).resolves.toEqual({ value: undefined, done: true });
    },
  );

  it.each(['return', 'throw'] as const)(
    'finalizes trackMessages before its first next (%s)',
    async (method) => {
      const analytics = setup();
      const callback = vi.fn();
      const read = vi.fn();
      const failure = new Error('closed before reading');
      const tracked = trackMessages(
        (async function* () {
          read();
          yield result();
        })(),
        { userId: 'u', onUsageSnapshot: callback },
      );
      if (method === 'throw') await expect(tracked.throw(failure)).rejects.toBe(failure);
      else await expect(tracked.return()).resolves.toEqual({ value: undefined, done: true });
      await tracked.return();
      await expect(tracked.next()).resolves.toEqual({ value: undefined, done: true });
      expect(read).not.toHaveBeenCalled();
      expect(callback).toHaveBeenCalledExactlyOnceWith(null);
      expect(analytics.response()).toMatchObject({
        response_status: 'cancelled',
        error_type: 'cancelled',
      });
    },
  );

  it.each(['return', 'throw'] as const)(
    'finalizes accepted streaming prompts before its first next (%s)',
    async (method) => {
      const analytics = setup({ captureContent: true });
      const callback = vi.fn();
      const watchRead = Promise.withResolvers<void>();
      const acceptLater = Promise.withResolvers<void>();
      const finishedInput = Promise.withResolvers<void>();
      const failure = new Error('closed before reading');
      async function* prompts(): AsyncGenerator<SDKUserMessage> {
        for (const text of ['first', 'second', 'after close']) {
          if (text === 'after close') {
            watchRead.resolve();
            await acceptLater.promise;
          }
          yield {
            type: 'user',
            message: { role: 'user', content: text },
            parent_tool_use_id: null,
          };
        }
      }
      const querySpy = vi.mocked(query).mockImplementationOnce(({ prompt }) => {
        void (async () => {
          for await (const _ of prompt as AsyncIterable<SDKUserMessage>);
          finishedInput.resolve();
        })().catch(finishedInput.reject);
        return (async function* () {
          yield result();
        })() as ReturnType<typeof query>;
      });
      try {
        const tracked = trackedQuery(
          { prompt: prompts() },
          { userId: 'u', onUsageSnapshot: callback },
        );
        await watchRead.promise;
        if (method === 'throw') await expect(tracked.throw(failure)).rejects.toBe(failure);
        else await tracked.return();
        await tracked.return();
        acceptLater.resolve();
        await finishedInput.promise;
        expect(callback).toHaveBeenCalledExactlyOnceWith(null);
        expect(
          analytics.named('ai_response_received').map((e) => e.properties.response_status),
        ).toEqual(['cancelled', 'cancelled']);
        expect(analytics.named('ai_user_prompt_created')).toHaveLength(2);
      } finally {
        acceptLater.resolve();
        querySpy.mockRestore();
      }
    },
  );
});

describe('trackMessages primary fallbacks', () => {
  it.each(['trackMessages', 'trackedQuery'] as const)(
    'requalifies a newer marked %s run after a failed result then success',
    async (entryPoint) => {
      const analytics = setup();
      await aiInteraction({ userId: 'u' }, async (interaction) => {
        const run = (model: string, failsFirst = false) => {
          const messages = (async function* () {
            const usage = result().modelUsage['claude-haiku-4-5']!;
            const final = result({ modelUsage: { [model]: usage } });
            if (failsFirst) {
              const failed = { ...final, is_error: true };
              yield assistantMessage({
                id: `${model}-failed`,
                model,
                sessionId: failed.session_id,
              });
              yield failed;
              final.modelUsage[model] = {
                ...usage,
                inputTokens: usage.inputTokens * 2,
                outputTokens: usage.outputTokens * 2,
                costUSD: usage.costUSD * 2,
              };
            }
            yield assistantMessage({ id: model, model, sessionId: final.session_id });
            yield final;
          })();
          if (entryPoint === 'trackMessages') return trackMessages(messages, { primary: true });
          vi.mocked(query).mockImplementationOnce(() => messages as ReturnType<typeof query>);
          return trackedQuery({ prompt: model }, { primary: true });
        };
        for await (const _ of run('claude-sonnet-4-5'));
        for await (const _ of run('claude-haiku-4-5', true));
        interaction.recordCall({ model: 'summarizer', provider: 'openai' });
      });
      expect(analytics.response()).toMatchObject({
        primary_model: 'claude-haiku-4-5',
        primary_provider: 'aws.bedrock',
      });
    },
  );

  it.each(
    ['trackMessages', 'trackedQuery'].flatMap((entryPoint) =>
      ['cleanup', 'result'].map((last) => ({ entryPoint, last })),
    ),
  )(
    'keeps the later started marked run primary when the older $entryPoint finishes $last last',
    async ({ entryPoint, last }) => {
      const analytics = setup();
      await aiInteraction({ userId: 'u' }, async (interaction) => {
        const run = (model: string) => {
          const final = result();
          const messages = (async function* () {
            yield assistantMessage({ id: model, model, sessionId: final.session_id });
            yield final;
          })();
          if (entryPoint === 'trackMessages') return trackMessages(messages, { primary: true });
          vi.mocked(query).mockImplementationOnce(() => messages as ReturnType<typeof query>);
          return trackedQuery({ prompt: model }, { primary: true });
        };
        const older = run('claude-sonnet-4-5');
        await older.next();
        if (last === 'cleanup') await older.next();
        const newer = run('claude-haiku-4-5');
        for await (const _ of newer);
        for await (const _ of older);
        interaction.recordCall({ model: 'summarizer', provider: 'openai' });
      });
      expect(analytics.response()).toMatchObject({
        primary_model: 'claude-haiku-4-5',
        primary_provider: 'aws.bedrock',
      });
    },
  );

  it('keeps a successful marked result primary when the consumer closes at that result', async () => {
    const analytics = setup();
    await aiInteraction({ userId: 'u' }, async (interaction) => {
      async function* main() {
        yield assistantMessage({ id: 'main' });
        yield result();
      }
      for await (const message of trackMessages(main(), { primary: true }))
        if (message.type === 'result') break;
      interaction.recordCall({ model: 'summarizer', provider: 'openai' });
    });
    expect(analytics.response().primary_model).toBe('claude-sonnet-4-5');
  });

  it.each(['stream error', 'injected consumer error'])(
    'keeps a successful marked result primary after a later %s',
    async (mode) => {
      const analytics = setup();
      const failure = new Error('consumer failed');
      const final = result();
      await aiInteraction({ userId: 'u' }, async (interaction) => {
        async function* main() {
          yield assistantMessage({ id: 'main', sessionId: final.session_id });
          yield final;
          throw failure;
        }
        const tracked = trackMessages(main(), { primary: true, agentName: 'main' });
        await tracked.next();
        await expect(tracked.next()).resolves.toMatchObject({ value: final, done: false });
        await expect(
          mode === 'injected consumer error' ? tracked.throw(failure) : tracked.next(),
        ).rejects.toBe(failure);
        interaction.recordCall({ model: 'summarizer', provider: 'openai' });
      });
      expect(analytics.response()).toMatchObject({
        primary_model: 'claude-sonnet-4-5',
        primary_provider: 'anthropic',
      });
    },
  );

  it.each(['failed result', 'stream error', 'empty', 'zeroed', 'unfinished'])(
    'keeps the default rule for a marked run with %s',
    async (mode) => {
      const analytics = setup();
      await aiInteraction({ userId: 'u' }, async (interaction) => {
        interaction.recordCall({ model: 'router', provider: 'openai' });
        const final = result({
          ...(mode === 'failed result' ? { is_error: true } : {}),
          ...(mode === 'zeroed' ? { modelUsage: {}, usage: {} as never, total_cost_usd: 0 } : {}),
        });
        async function* main() {
          if (mode === 'empty') return;
          yield assistantMessage({ id: 'main', sessionId: final.session_id });
          if (mode === 'stream error') throw new Error('run failed');
          if (mode === 'unfinished') return;
          yield final;
        }
        const consume = async () => {
          for await (const _ of trackMessages(main(), { primary: true, agentName: 'main' }));
        };
        if (mode.includes('error')) await expect(consume()).rejects.toThrow('run failed');
        else await consume();
        interaction.recordCall({ model: 'summarizer', provider: 'openai' });
      });
      expect(analytics.response()).toMatchObject({
        primary_model: 'summarizer',
        primary_provider: 'openai',
      });
    },
  );

  it('selects the served main-loop model ahead of a more expensive subagent', async () => {
    const analytics = setup();
    const model = 'claude-sonnet-4-5-20250929';
    const final = result({
      modelUsage: {
        ...result().modelUsage,
        'claude-sonnet-4-5': {
          ...result().modelUsage['claude-haiku-4-5']!,
          provider: 'bedrock',
        },
      },
    });
    async function* main() {
      yield assistantMessage({ id: 'main', model, sessionId: final.session_id });
      yield assistantMessage({
        id: 'subagent',
        model: 'claude-opus-4-1',
        parentToolUseId: 'task_1',
        sessionId: final.session_id,
      });
      yield final;
    }
    await aiInteraction({ userId: 'u' }, async (interaction) => {
      for await (const _ of trackMessages(main(), { primary: true, agentName: 'main' }));
      interaction.recordCall({ model: 'summarizer', provider: 'openai' });
    });
    expect(analytics.response()).toMatchObject({
      primary_model: 'claude-sonnet-4-5',
      primary_provider: 'aws.bedrock',
    });
  });
});

describe('trackMessages agentName fallbacks', () => {
  it.each(['result only', 'main-loop usage only', 'resumed', 'unfinished'] as const)(
    'names every recorded call when the stream is %s',
    async (mode) => {
      const analytics = setup({ emitLlmCalls: true });
      registerPriceForTest();
      const final = result(mode === 'main-loop usage only' ? { modelUsage: {} } : {});
      async function* messages() {
        if (mode === 'resumed' || mode === 'unfinished') {
          yield assistantMessage({ id: 'main', sessionId: final.session_id });
        }
        if (mode !== 'unfinished') yield final;
      }
      for await (const _ of trackMessages(messages(), {
        userId: 'u',
        agentName: 'router',
        resumed: mode === 'resumed',
      }));
      const rows = analytics.response().usage_breakdown as Array<Record<string, unknown>>;
      expect(rows.length).toBeGreaterThan(0);
      expect(rows.every((row) => row.agent_name === 'router')).toBe(true);
      const calls = analytics.named('ai_llm_response_received');
      expect(calls.length).toBeGreaterThan(0);
      expect(calls.every((event) => event.properties.agent_name === 'router')).toBe(true);
    },
  );

  it('ignores agentName without an interaction when requireInteraction is true', async () => {
    const analytics = setup({ emitLlmCalls: true, toolBreakdown: true });
    const items = [assistantMessage({ id: 'main' }), result()];
    async function* messages() {
      yield* items;
    }
    const seen: SDKMessage[] = [];
    for await (const item of trackMessages(messages(), {
      requireInteraction: true,
      agentName: 'ignored',
      primary: true,
    }))
      seen.push(item);
    expect(seen).toEqual(items);
    expect(analytics.names()).toEqual([]);
  });
});

describe('recordClaudeResult', () => {
  it('names every model in a standalone result with agentName', () => {
    const analytics = setup();
    recordClaudeResult(result(), { userId: 'u', agentName: 'main' });
    const rows = analytics.response().usage_breakdown as Array<Record<string, unknown>>;
    expect(rows).toHaveLength(2);
    expect(rows.every((row) => row.agent_name === 'main')).toBe(true);
  });

  it('maps a result standalone: normalised tokens, SDK cost, top-cost primary model', () => {
    const analytics = setup();
    const props = recordClaudeResult(result(), { userId: 'u' });
    expect(props).toMatchObject({
      response_status: 'success',
      primary_model: 'claude-opus-4-1',
      primary_provider: 'anthropic',
      total_input_tokens: 13000 + 1500,
      total_cached_input_tokens: 10000,
      total_cost_usd: 0.2415,
      finish_reason: 'end_turn',
    });
    const breakdown = props!.usage_breakdown as Array<Record<string, unknown>>;
    expect(breakdown.find((e) => e.model === 'claude-haiku-4-5')!.provider).toBe('aws.bedrock');
    expect(analytics.names()).toEqual(['ai_response_received']);
  });

  it('attributes num_turns to the main model when no assistant messages were observed', () => {
    setup();
    const props = recordClaudeResult(result(), { userId: 'u' });
    const breakdown = props!.usage_breakdown as Array<Record<string, unknown>>;
    expect(breakdown.find((e) => e.model === 'claude-opus-4-1')!.call_count).toBe(4);
    expect(breakdown.find((e) => e.model === 'claude-haiku-4-5')!.call_count).toBe(1);
    expect(props!.llm_call_count).toBe(5);
  });

  it('uses explicit per-model call counts when given', () => {
    setup();
    const props = recordClaudeResult(result(), {
      userId: 'u',
      callsByModel: { 'claude-opus-4-1': 3, 'claude-haiku-4-5': 2 },
    });
    expect(props!.llm_call_count).toBe(5);
  });

  it('keeps other model usage and cost when only the main model has an explicit call count', () => {
    setup();
    const props = recordClaudeResult(result(), {
      userId: 'u',
      callsByModel: { 'claude-opus-4-1': 3 },
    });
    expect(props!.usage_breakdown).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ model: 'claude-opus-4-1', call_count: 3, cost_usd: 0.2385 }),
        expect.objectContaining({
          model: 'claude-haiku-4-5',
          input_tokens: 1500,
          output_tokens: 100,
          cost_usd: 0.003,
        }),
      ]),
    );
    expect(props!.total_cost_usd).toBeCloseTo(0.2415);
  });

  it('maps error subtypes and API errors', () => {
    const analytics = setup();
    recordClaudeResult(result({ subtype: 'error_max_turns', is_error: true } as never), {
      userId: 'u',
    });
    recordClaudeResult(result({ is_error: true, api_error_status: 429 }), { userId: 'u' });
    recordClaudeResult(result({ is_error: true, api_error_status: 504 }), { userId: 'u' });
    recordClaudeResult(result({ is_error: true, api_error_status: 500 }), { userId: 'u' });
    recordClaudeResult(result({ terminal_reason: 'aborted_streaming' } as never), { userId: 'u' });
    const [maxTurns, rateLimited, timedOut, failed, aborted] = analytics
      .named('ai_response_received')
      .map((e) => e.properties);
    expect(maxTurns).toMatchObject({ response_status: 'incomplete', error_type: 'max_turns' });
    expect(rateLimited).toMatchObject({ response_status: 'error', error_type: 'rate_limit' });
    expect(timedOut).toMatchObject({ response_status: 'timeout', error_type: 'timeout' });
    expect(failed).toMatchObject({ response_status: 'error', error_type: 'api_error' });
    expect(aborted).toMatchObject({ response_status: 'cancelled', error_type: 'cancelled' });
  });

  it('falls back to main-loop usage when there is no per-model data', () => {
    const analytics = setup();
    recordClaudeResult(result({ modelUsage: {} }), { userId: 'u' });
    expect(analytics.response()).toMatchObject({
      total_input_tokens: 50,
      total_output_tokens: 900,
      total_cost_usd: 0.2415,
      llm_call_count: 4,
    });
  });

  it('carries an error result into an enclosing interaction without ending it', async () => {
    const analytics = setup();
    await aiInteraction({ userId: 'u' }, (interaction) => {
      recordClaudeResult(result({ subtype: 'error_max_turns', is_error: true } as never), {
        end: false,
      });
      expect(interaction.ended).toBe(false);
    });
    expect(analytics.response()).toMatchObject({
      response_status: 'incomplete',
      error_type: 'max_turns',
      primary_model: 'claude-opus-4-1',
    });
  });

  it('acceptOutput clears the cap the adapter reported for an enclosed result', async () => {
    const analytics = setup();
    const capped = () => result({ stop_reason: 'max_tokens' });
    await aiInteraction({ userId: 'u' }, (interaction) => {
      recordClaudeResult(capped(), { end: false });
      interaction.acceptOutput();
    });
    await aiInteraction({ userId: 'u' }, (interaction) => {
      recordClaudeResult(capped(), { end: false });
      interaction.acceptOutput();
      interaction.end({ status: 'error', errorType: 'app_error' });
    });
    await aiInteraction({ userId: 'u' }, (interaction) => {
      recordClaudeResult(capped(), { end: false });
      interaction.hintOutcome('error', 'rate_limit');
      interaction.acceptOutput();
    });
    const [success, appError, unrelated] = analytics
      .named('ai_response_received')
      .map((m) => m.properties);
    expect(success).toMatchObject({ response_status: 'success', finish_reason: 'max_tokens' });
    expect(appError).toMatchObject({ response_status: 'error', error_type: 'app_error' });
    expect(unrelated).toMatchObject({ response_status: 'error', error_type: 'rate_limit' });
  });

  it('reports a run stopped at its budget as incomplete', () => {
    setup();
    const props = recordClaudeResult(
      result({ subtype: 'error_max_budget_usd', is_error: true } as never),
      { userId: 'u' },
    );
    expect(props).toMatchObject({ response_status: 'incomplete', error_type: 'max_budget_usd' });
  });

  it('reports a last answer cut off at max_tokens as incomplete, owned or enclosed', async () => {
    const analytics = setup();
    const capped = () => result({ stop_reason: 'max_tokens' });
    const owned = recordClaudeResult(capped(), { userId: 'u' });
    await aiInteraction({ userId: 'u' }, () => {
      recordClaudeResult(capped(), { end: false });
    });
    const enclosed = analytics.named('ai_response_received').at(-1)!.properties;
    for (const props of [owned, enclosed]) {
      expect(props).toMatchObject({
        response_status: 'incomplete',
        error_type: 'length',
        finish_reason: 'max_tokens',
      });
    }
  });

  it('reports a deferred tool call as paused, owned or inside an enclosing interaction', async () => {
    const analytics = setup();
    const deferred = () =>
      result({
        stop_reason: 'tool_use',
        terminal_reason: 'tool_deferred',
        deferred_tool_use: { id: 'toolu_1', name: 'approve', input: {} },
      } as never);
    expect(recordClaudeResult(deferred(), { userId: 'u' })).toMatchObject({
      response_status: 'paused',
      pause_reason: 'deferred_tool',
    });
    await aiInteraction({ userId: 'u' }, () => {
      recordClaudeResult(deferred(), { end: false });
    });
    expect(analytics.named('ai_response_received').at(-1)!.properties).toMatchObject({
      response_status: 'paused',
      pause_reason: 'deferred_tool',
    });
  });

  it('reports the main loop service tier, server tool calls and 1-hour cache writes', () => {
    setup();
    const props = recordClaudeResult(
      result({
        usage: {
          input_tokens: 50,
          output_tokens: 900,
          cache_read_input_tokens: 0,
          cache_creation_input_tokens: 1000,
          cache_creation: { ephemeral_1h_input_tokens: 400, ephemeral_5m_input_tokens: 600 },
          service_tier: 'standard',
          speed: 'fast',
          server_tool_use: { web_search_requests: 2, web_fetch_requests: 1 },
        },
      } as never),
      { userId: 'u' },
    );
    const opus = (props!.usage_breakdown as Array<Record<string, unknown>>).find(
      (e) => e.model === 'claude-opus-4-1',
    );
    expect(opus).toMatchObject({
      service_tier: 'fast',
      server_tool_call_count: 3,
      cache_write_1h_tokens: 400,
    });
  });

  it('fails the enclosing interaction for an error result with unchanged cumulative usage', async () => {
    const analytics = setup();
    await aiInteraction({ userId: 'u' }, (i) => {
      i.recordCall({
        provider: 'anthropic',
        model: 'claude-opus-4-1',
        inputTokens: 1,
        outputTokens: 1,
      });
      recordClaudeResult(
        result({
          subtype: 'error_during_execution',
          is_error: true,
          modelUsage: {
            'claude-opus-4-1': {
              inputTokens: 0,
              outputTokens: 0,
              cacheReadInputTokens: 0,
              cacheCreationInputTokens: 0,
              costUSD: 0,
              webSearchRequests: 0,
              contextWindow: 0,
              maxOutputTokens: 0,
            },
          },
        } as never),
        { end: false },
      );
    });
    expect(analytics.response()).toMatchObject({
      response_status: 'error',
      error_type: 'during_execution',
    });
  });

  it('subtracts a usage baseline from a resumed session result', () => {
    setup();
    const earlier = result({
      total_cost_usd: 0.2,
      modelUsage: {
        'claude-opus-4-1': {
          ...result().modelUsage['claude-opus-4-1']!,
          inputTokens: 1500,
          outputTokens: 600,
          cacheReadInputTokens: 8000,
          cacheCreationInputTokens: 1000,
          costUSD: 0.2,
        },
      },
    });
    const props = recordClaudeResult(result(), {
      userId: 'u',
      usageBaseline: usageSnapshot(earlier),
    });
    expect(props).toMatchObject({
      total_input_tokens: 500 + 2000 + 1500,
      total_output_tokens: 200 + 100,
      total_cost_usd: 0.0415,
    });
  });

  it('ignores a baseline the result does not carry (SDKs that do not restore usage on resume)', () => {
    setup();
    const opus = result().modelUsage['claude-opus-4-1']!;
    // 13800 opus tokens now, below the baseline's 13000 plus this run's 950 main-loop tokens
    const earlier = result({
      total_cost_usd: 0.2,
      modelUsage: { 'claude-opus-4-1': { ...opus, inputTokens: 1200, costUSD: 0.2 } },
    });
    const props = recordClaudeResult(result(), {
      userId: 'u',
      usageBaseline: usageSnapshot(earlier),
    });
    expect(props).toMatchObject({ total_input_tokens: 13000 + 1500, total_cost_usd: 0.2415 });
  });

  it('records no call for a zeroed result (an interrupted run), never a placeholder cost', () => {
    const analytics = setup();
    recordClaudeResult(
      result({
        subtype: 'error_during_execution',
        is_error: true,
        terminal_reason: 'aborted_streaming',
        total_cost_usd: 0,
        modelUsage: {},
        usage: {
          input_tokens: 0,
          output_tokens: 0,
          cache_read_input_tokens: 0,
          cache_creation_input_tokens: 0,
        },
      } as never),
      { userId: 'u' },
    );
    const p = analytics.response();
    expect(p).toMatchObject({ response_status: 'cancelled', llm_call_count: 0 });
    expect(p).not.toHaveProperty('total_cost_usd');
    expect(p).not.toHaveProperty('usage_breakdown');
  });

  it('leaves a call unpriced when the SDK reported no cost', () => {
    setup();
    const opus = { ...result().modelUsage['claude-opus-4-1']!, costUSD: undefined };
    const props = recordClaudeResult(
      result({
        modelUsage: { 'claude-opus-4-1': opus as never },
        total_cost_usd: undefined as never,
      }),
      { userId: 'u' },
    );
    expect(props).not.toHaveProperty('total_cost_usd');
    expect(props!.total_input_tokens).toBe(13000);
  });

  it('dates a new interaction from the result duration', () => {
    setup();
    const props = recordClaudeResult(result({ duration_ms: 1500 }), { userId: 'u' });
    expect(Number(props!.latency_ms)).toBeGreaterThanOrEqual(1499);
  });

  it('counts a later result of the same session as the difference from the earlier one', () => {
    setup();
    const session_id = randomUUID();
    const earlier = result({
      session_id,
      total_cost_usd: 0.2,
      modelUsage: {
        'claude-opus-4-1': {
          ...result().modelUsage['claude-opus-4-1']!,
          inputTokens: 1500,
          outputTokens: 600,
          cacheReadInputTokens: 8000,
          cacheCreationInputTokens: 1000,
          costUSD: 0.2,
        },
      },
    });
    recordClaudeResult(earlier, { userId: 'u' });
    expect(recordClaudeResult(result({ session_id }), { userId: 'u' })).toMatchObject({
      total_input_tokens: 500 + 2000 + 1500,
      total_cost_usd: 0.0415,
    });
  });

  it('reports thinkingTokens as reasoning tokens, as the difference from the earlier result', () => {
    setup();
    const session_id = randomUUID();
    const opus = result().modelUsage['claude-opus-4-1']!;
    const withThinking = (outputTokens: number, thinkingTokens: number, costUSD: number) =>
      result({
        session_id,
        total_cost_usd: costUSD,
        // This turn's main-loop usage, so the later result reads as cumulative.
        usage: { ...result().usage, input_tokens: 0, output_tokens: 200 },
        modelUsage: {
          'claude-opus-4-1': { ...opus, outputTokens, costUSD, thinkingTokens },
        },
      });
    expect(recordClaudeResult(withThinking(600, 200, 0.2), { userId: 'u' })).toMatchObject({
      total_output_tokens: 600,
      total_reasoning_tokens: 200,
    });
    expect(recordClaudeResult(withThinking(800, 260, 0.3), { userId: 'u' })).toMatchObject({
      total_output_tokens: 200,
      total_reasoning_tokens: 60,
    });
    // No thinkingTokens recorded: no reasoning field.
    expect(recordClaudeResult(result(), { userId: 'u' })).not.toHaveProperty(
      'total_reasoning_tokens',
    );
  });

  it('with resumed and no known session, reports no session-wide cost', () => {
    setup();
    const props = recordClaudeResult(result(), { userId: 'u', resumed: true });
    expect(props).not.toHaveProperty('total_cost_usd');
  });

  it('does not classify an interaction it opens unless asked', async () => {
    const analytics = setup({
      classifier: { classify: () => ({ intent: 'x', outcome: 'resolved' }) },
    });
    recordClaudeResult(result(), { userId: 'u' });
    recordClaudeResult(result(), { userId: 'u', classify: true });
    await flush();
    expect(analytics.named('ai_interaction_classified')).toHaveLength(1);
  });

  it('reports the result stop reason as the finish reason', () => {
    setup();
    expect(recordClaudeResult(result(), { userId: 'u' })).toMatchObject({
      finish_reason: 'end_turn',
    });
  });

  it('records into the active interaction without ending it when end is false', async () => {
    const analytics = setup();
    await aiInteraction({ userId: 'u' }, (interaction) => {
      expect(recordClaudeResult(result(), { end: false })).toBeUndefined();
      expect(interaction.ended).toBe(false);
    });
    expect(analytics.response().total_cost_usd).toBe(0.2415);
  });
});

// A fresh session per test: results of a session seen earlier in this process are differences.
let SESSION = randomUUID();

/** An assistant message as the SDK yields it, with any content blocks. */
const message = (
  id: string,
  model: string,
  content: Array<Record<string, unknown>>,
  parentToolUseId: string | null = null,
): SDKMessage =>
  ({
    type: 'assistant',
    message: { id, model, role: 'assistant', content, stop_reason: null, stop_sequence: null },
    parent_tool_use_id: parentToolUseId,
    uuid: randomUUID(),
    session_id: SESSION,
  }) as unknown as SDKMessage;

/** A user message carrying tool results, as the SDK yields it. */
const toolResults = (
  content: Array<Record<string, unknown>>,
  parentToolUseId: string | null = null,
): SDKMessage =>
  ({
    type: 'user',
    message: { role: 'user', content },
    parent_tool_use_id: parentToolUseId,
    uuid: randomUUID(),
    session_id: SESSION,
  }) as unknown as SDKMessage;

const byKey = (rows: unknown, key: string): Record<string, Record<string, unknown>> =>
  Object.fromEntries((rows as Array<Record<string, unknown>>).map((r) => [String(r[key]), r]));

describe('usage snapshot callbacks', () => {
  const stream = async function* (items: SDKMessage[], fail?: Error): AsyncGenerator<SDKMessage> {
    yield* items;
    if (fail) throw fail;
  };

  it.each(['outer first', 'stream first'] as const)(
    'cancels a new user turn after a result with a null snapshot (%s)',
    async (closeOrder) => {
      const analytics = setup();
      const callback = vi.fn();
      const interaction = startInteraction({ userId: 'u' });
      const user: SDKUserMessage = {
        type: 'user',
        message: { role: 'user', content: 'Next question' },
        parent_tool_use_id: null,
        uuid: randomUUID(),
        session_id: SESSION,
      };
      const tracked = trackMessages(stream([result(), user]), {
        interaction,
        onUsageSnapshot: callback,
      });
      await tracked.next();
      const callStarted = vi.spyOn(interaction, 'callStarted');
      await expect(tracked.next()).resolves.toMatchObject({ value: user, done: false });
      expect(callStarted).not.toHaveBeenCalled();
      callStarted.mockRestore();
      if (closeOrder === 'outer first') interaction.end();
      await tracked.return();
      if (closeOrder === 'stream first') interaction.end();
      expect(analytics.response()).toMatchObject({
        response_status: 'cancelled',
        error_type: 'cancelled',
      });
      expect(callback).toHaveBeenCalledExactlyOnceWith(null);
    },
  );

  it.each(['outer first', 'stream first'] as const)(
    'keeps a completed turn successful with a fresh snapshot (%s)',
    async (closeOrder) => {
      const analytics = setup();
      const callback = vi.fn();
      const interaction = startInteraction({ userId: 'u' });
      const final = result();
      const tracked = trackMessages(stream([final]), {
        interaction,
        onUsageSnapshot: callback,
      });
      await tracked.next();
      if (closeOrder === 'outer first') interaction.end();
      await tracked.return();
      if (closeOrder === 'stream first') interaction.end();
      expect(analytics.response().response_status).toBe('success');
      expect(callback).toHaveBeenCalledExactlyOnceWith(usageSnapshot(final));
    },
  );

  it.each(
    [false, true].flatMap((requireInteraction) =>
      ['result', 'missing', 'later output'].flatMap((freshness) =>
        ['break', 'return', 'iterate'].map((ending) => ({ requireInteraction, freshness, ending })),
      ),
    ),
  )(
    'preserves only a fresh snapshot on consumer close failure ($freshness, $ending, requireInteraction=$requireInteraction)',
    async ({ requireInteraction, freshness, ending }) => {
      setup();
      const callback = vi.fn();
      const failure = new Error('source close failed');
      const final = result();
      const reply = assistantMessage({ id: 'later' });
      const items =
        freshness === 'result' ? [final] : freshness === 'missing' ? [reply] : [final, reply];
      const close = vi.fn(() => {
        throw failure;
      });
      const source = async function* () {
        try {
          yield* items;
        } finally {
          close();
        }
      };
      const seen: SDKMessage[] = [];
      const consume = async () => {
        for await (const item of trackMessages(source(), {
          userId: 'u',
          requireInteraction,
          onUsageSnapshot: callback,
        })) {
          seen.push(item);
          if (seen.length === items.length) {
            if (ending === 'break') break;
            if (ending === 'return') return;
          }
        }
      };
      await expect(consume()).rejects.toBe(failure);
      expect(seen).toEqual(items);
      expect(close).toHaveBeenCalledOnce();
      expect(callback).toHaveBeenCalledExactlyOnceWith(
        freshness === 'result' && ending !== 'iterate' ? usageSnapshot(final) : null,
      );
    },
  );

  it.each(
    [false, true].flatMap((owned) => ['throw', 'return'].map((ending) => ({ owned, ending }))),
  )(
    'classifies consumer termination after an assistant message ($ending, owned=$owned)',
    async ({ owned, ending }) => {
      const analytics = setup();
      const close = vi.fn();
      const callback = vi.fn(() => close.mock.calls.length);
      const failure = new Error('consumer failed');
      const consume = async (interaction?: Interaction) => {
        const reply = assistantMessage({ id: 'first' });
        const source = (async function* () {
          try {
            yield* stream([reply, result()]);
          } finally {
            close();
          }
        })();
        const tracked = trackMessages(source, {
          userId: 'u',
          interaction,
          onUsageSnapshot: callback,
        });
        await expect(tracked.next()).resolves.toMatchObject({ value: reply, done: false });
        expect(callback).not.toHaveBeenCalled();
        if (ending === 'throw') await expect(tracked.throw(failure)).rejects.toBe(failure);
        else await tracked.return();
        await tracked.return();
      };
      if (owned) await consume();
      else await aiInteraction({ userId: 'u' }, consume);
      expect(analytics.response()).toMatchObject({
        response_status: ending === 'throw' ? 'error' : 'cancelled',
        error_type: ending === 'throw' ? 'app_error' : 'cancelled',
      });
      expect(close).toHaveBeenCalledOnce();
      expect(callback).toHaveBeenCalledExactlyOnceWith(null);
      expect(callback).toHaveReturnedWith(1);
    },
  );

  it.each(['messages', 'query'] as const)(
    'closes the source before clearing a fresh snapshot on consumer throw (%s)',
    async (entryPoint) => {
      setup();
      const close = vi.fn();
      const callback = vi.fn(() => close.mock.calls.length);
      const failure = new Error('consumer failed');
      const final = result();
      const source = (async function* () {
        try {
          yield final;
        } finally {
          close();
        }
      })();
      // Query exposes a separate iterator whose finally closes the SDK run.
      const sdkQuery = { [Symbol.asyncIterator]: () => source };
      if (entryPoint === 'query')
        vi.mocked(query).mockImplementationOnce(
          () => sdkQuery as unknown as ReturnType<typeof query>,
        );
      const tracking = { userId: 'u', onUsageSnapshot: callback };
      const tracked =
        entryPoint === 'query'
          ? trackedQuery({ prompt: 'Hello' }, tracking)
          : trackMessages(source, tracking);
      await expect(tracked.next()).resolves.toMatchObject({ value: final, done: false });
      await expect(tracked.throw(failure)).rejects.toBe(failure);
      await tracked.return();
      expect(close).toHaveBeenCalledOnce();
      expect(callback).toHaveBeenCalledExactlyOnceWith(null);
      expect(callback).toHaveReturnedWith(1);
    },
  );

  it('closes without waiting for a deferred async snapshot callback', async () => {
    const analytics = setup();
    const deferred = Promise.withResolvers<void>();
    let callbackDone = false;
    const callback = vi.fn(async () => {
      await deferred.promise;
      callbackDone = true;
    });
    const final = result();
    const items = [assistantMessage({ id: 'm1' }), final];
    const seen: SDKMessage[] = [];
    let closed = false;
    const close = (async () => {
      for await (const m of trackMessages(stream(items), {
        userId: 'u',
        onUsageSnapshot: callback,
      }))
        seen.push(m);
      closed = true;
    })();
    try {
      await vi.waitFor(() => expect(closed).toBe(true));
      expect(callbackDone).toBe(false);
      expect(callback).toHaveBeenCalledExactlyOnceWith(usageSnapshot(final));
      expect(seen).toEqual(items);
      expect(analytics.response().response_status).toBe('success');
    } finally {
      deferred.resolve();
      await close;
    }
    await vi.waitFor(() => expect(callbackDone).toBe(true));
  });

  it.each([false, true])(
    'contains async snapshot rejection and preserves messages and stream error (failed=%s)',
    async (failed) => {
      const onError = vi.fn();
      const analytics = setup({ onError });
      const deferred = Promise.withResolvers<void>();
      const callbackError = new Error('snapshot persistence failed');
      const streamError = new Error('original stream error');
      const final = result();
      const items = [assistantMessage({ id: 'm1' }), final];
      const seen: SDKMessage[] = [];
      const callback = vi.fn(async () => {
        await deferred.promise;
      });
      const close = (async () => {
        for await (const m of trackMessages(stream(items, failed ? streamError : undefined), {
          userId: 'u',
          onUsageSnapshot: callback,
        }))
          seen.push(m);
      })();
      try {
        if (failed) await expect(close).rejects.toBe(streamError);
        else await close;
        expect(seen).toEqual(items);
        expect(callback).toHaveBeenCalledExactlyOnceWith(failed ? null : usageSnapshot(final));
        expect(analytics.response().response_status).toBe('success');
        expect(onError).not.toHaveBeenCalled();
      } finally {
        deferred.reject(callbackError);
      }
      await vi.waitFor(() =>
        expect(onError).toHaveBeenCalledExactlyOnceWith(callbackError, {
          kind: 'user_callback',
          where: 'claude-agent-sdk.onUsageSnapshot',
        }),
      );
    },
  );

  it('contains synchronous snapshot callback throws', async () => {
    const onError = vi.fn();
    setup({ onError });
    const error = new Error('sync callback failed');
    const final = result();
    const seen: SDKMessage[] = [];
    for await (const m of trackMessages(stream([final]), {
      userId: 'u',
      onUsageSnapshot: () => {
        throw error;
      },
    }))
      seen.push(m);
    expect(seen).toEqual([final]);
    expect(onError).toHaveBeenCalledExactlyOnceWith(error, {
      kind: 'user_callback',
      where: 'claude-agent-sdk.onUsageSnapshot',
    });
  });

  const empty = () =>
    result({
      modelUsage: {},
      total_cost_usd: 0,
      usage: {
        input_tokens: 0,
        output_tokens: 0,
        cache_read_input_tokens: 0,
        cache_creation_input_tokens: 0,
      } as SDKResultMessage['usage'],
    });

  it.each([
    ['zeroed', () => empty(), false],
    [
      'cancelled and zeroed',
      () => result({ ...empty(), terminal_reason: 'aborted_streaming' }),
      false,
    ],
    ['cancelled with usage', () => result({ terminal_reason: 'aborted_streaming' }), false],
    ['error with usage', () => result({ is_error: true, api_error_status: 401 }), true],
    ['timeout with usage', () => result({ is_error: true, api_error_status: 504 }), true],
    ['normal', () => result(), true],
  ] as const)('delivers the %s result snapshot once', async (_name, makeResult, fresh) => {
    setup();
    const callback = vi.fn();
    const final = makeResult();
    // A previous fresh result must be replaced, including when tracking is disabled.
    const items = [result(), final];
    const seen: SDKMessage[] = [];
    for await (const m of trackMessages(stream(items), {
      requireInteraction: true,
      onUsageSnapshot: callback,
    }))
      seen.push(m);
    expect(seen).toEqual(items);
    expect(callback).toHaveBeenCalledExactlyOnceWith(fresh ? usageSnapshot(final) : null);
  });

  it.each(['zeroed', 'cancelled'] as const)(
    'a fresh resumed recorder counts only current-turn usage after a %s result',
    async (kind) => {
      const analytics = setup();
      let baseline: ClaudeUsageBaseline | null = usageSnapshot(result());
      const previous =
        kind === 'zeroed' ? empty() : result({ terminal_reason: 'aborted_streaming' });
      for await (const _ of trackMessages(stream([previous]), {
        userId: 'u',
        onUsageSnapshot: (snapshot) => {
          baseline = snapshot;
        },
      }));
      expect(baseline).toBeNull();
      // A new recorder represents a process restart; the session cache must not hide the bug.
      const recorder = new ResultRecorder(undefined, {
        resumed: true,
        remembered: false,
        baseline: baseline ?? undefined,
      });
      const interaction = startInteraction({ userId: 'u' });
      const final = result({
        num_turns: 1,
        total_cost_usd: 0.01,
        usage: { input_tokens: 10, output_tokens: 4 } as SDKResultMessage['usage'],
        modelUsage: {
          'claude-sonnet-4-5': {
            inputTokens: 110,
            outputTokens: 44,
            cacheReadInputTokens: 0,
            cacheCreationInputTokens: 0,
            costUSD: 0.01,
            webSearchRequests: 0,
            contextWindow: 200000,
            maxOutputTokens: 32000,
          },
        },
      });
      recorder.observe(interaction, assistantMessage({ id: 'current', input: 10, output: 4 }));
      recorder.observe(interaction, final);
      recorder.record(interaction, final);
      interaction.end();
      const current = analytics.named('ai_response_received').at(-1)!.properties;
      expect(current).toMatchObject({ total_input_tokens: 10, total_output_tokens: 4 });
      expect(current).not.toHaveProperty('total_cost_usd');
    },
  );
});

describe('containment', () => {
  const stream = async function* (items: SDKMessage[], fail?: unknown): AsyncGenerator<SDKMessage> {
    for (const item of items) yield item;
    // eslint-disable-next-line @typescript-eslint/only-throw-error -- a hostile non-Error value on purpose
    if (fail !== undefined) throw fail;
  };

  it('passes messages through when starting a turn fails', async () => {
    setup();
    const spy = vi.spyOn(Interaction.prototype, 'keepPrompt').mockImplementation(() => {
      throw new Error('sdk bug');
    });
    const items = [assistantMessage({ id: 'm1' }), result()];
    const seen: SDKMessage[] = [];
    try {
      for await (const m of trackMessages(stream(items), { userId: 'u' })) seen.push(m);
    } finally {
      spy.mockRestore();
    }
    expect(seen).toEqual(items);
  });

  it('passes messages through when adopting the outer interaction fails', async () => {
    setup();
    const spy = vi.spyOn(Interaction.prototype, 'adoptAnalytics').mockImplementation(() => {
      throw new Error('sdk bug');
    });
    const items = [assistantMessage({ id: 'm1' }), result()];
    const seen: SDKMessage[] = [];
    try {
      await aiInteraction({ userId: 'u' }, async () => {
        for await (const m of trackMessages(stream(items))) seen.push(m);
      });
    } finally {
      spy.mockRestore();
    }
    expect(seen).toEqual(items);
  });

  it('rethrows the stream error unchanged even when the SDK cannot classify it', async () => {
    setup();
    const hostile = new Proxy(
      {},
      {
        get() {
          throw new Error('sdk bug');
        },
      },
    );
    const read = async (): Promise<void> => {
      for await (const _ of trackMessages(stream([assistantMessage({ id: 'm1' })], hostile), {
        userId: 'u',
      }));
    };
    await expect(read()).rejects.toBe(hostile);
  });
});

describe('a run that ends without a result', () => {
  const stream = async function* (items: SDKMessage[], fail?: unknown): AsyncGenerator<SDKMessage> {
    for (const item of items) yield item;
    // eslint-disable-next-line @typescript-eslint/only-throw-error -- the test's own error value
    if (fail !== undefined) throw fail;
  };
  // m1 arrives as two messages (one per content block) repeating the same usage.
  const items = () => [
    assistantMessage({ id: 'm1', input: 10, output: 4, toolId: 't1' }),
    assistantMessage({ id: 'm1', input: 10, output: 4, toolId: 't2' }),
    assistantMessage({ id: 'm2', input: 7, output: 3, toolId: 't3' }),
  ];

  it('counts the assistant messages seen before the run failed as successful, priced calls', async () => {
    const analytics = setup({ emitLlmCalls: true });
    registerPriceForTest();
    const error = Object.assign(new Error('rate limited'), { status: 429 });
    await expect(async () => {
      for await (const _ of trackMessages(stream(items(), error), { userId: 'u' }));
    }).rejects.toBe(error);
    const calls = analytics.named('ai_llm_response_received');
    expect(calls.length).toBeGreaterThan(0);
    for (const e of calls) expect(e.properties).not.toHaveProperty('error_type');
    const p = analytics.response();
    expect(p).toMatchObject({
      response_status: 'error',
      error_type: 'rate_limit',
      llm_call_count: 2,
      total_input_tokens: 17,
      total_output_tokens: 7,
      usage_breakdown: [expect.objectContaining({ call_count: 2, error_count: 0 })],
    });
    expect(p.total_cost_usd).toBeCloseTo((17 * 3 + 7 * 15) / 1e6, 10);
  });

  it('prices each unfinished message as its own call, against its own input length', async () => {
    const analytics = setup({ emitLlmCalls: true });
    // Combined input (17) would cross the long-context threshold; each call (10, 7) does not.
    registerPrice('claude-sonnet-4-5', {
      inputPerMtok: 3,
      outputPerMtok: 15,
      provider: 'anthropic',
      longContext: { inputPerMtok: 6, outputPerMtok: 22.5, thresholdTokens: 15 },
    });
    for await (const _ of trackMessages(stream(items()), { userId: 'u' }));
    const calls = analytics.named('ai_llm_response_received').map((e) => e.properties);
    expect(calls.map((c) => c.input_tokens)).toEqual([10, 7]);
    expect(analytics.response().total_cost_usd).toBeCloseTo((17 * 3 + 7 * 15) / 1e6, 10);
  });

  it('keeps a later unfinished turn of an enclosing interaction after an earlier result', async () => {
    const analytics = setup({ emitLlmCalls: true });
    const error = Object.assign(new Error('rate limited'), { status: 429 });
    await aiInteraction({ userId: 'u' }, async () => {
      for await (const _ of trackMessages(
        stream([assistantMessage({ id: 'm0' }), result(), ...items()], error),
      ));
    }).catch(() => {});
    const inputs = analytics
      .named('ai_llm_response_received')
      .map((e) => e.properties.input_tokens);
    expect(inputs).toEqual(expect.arrayContaining([10, 7]));
  });

  it('records an unfinished message that reported no usage as usage unknown, unpriced', async () => {
    const analytics = setup({ emitLlmCalls: true });
    registerPriceForTest();
    const bare = assistantMessage({ id: 'm9' }) as { message: { usage?: unknown } };
    delete bare.message.usage;
    for await (const _ of trackMessages(stream([bare as unknown as SDKMessage]), { userId: 'u' }));
    const call = analytics.one('ai_llm_response_received').properties;
    expect(call).toMatchObject({ input_tokens: 0, output_tokens: 0 });
    expect(call).not.toHaveProperty('cost_usd');
    expect(analytics.response()).toMatchObject({ llm_call_count: 1 });
    expect(analytics.response()).not.toHaveProperty('total_cost_usd');
  });

  it("keeps its own stream failure's error_type in an enclosing interaction", async () => {
    const analytics = setup();
    await aiInteraction({ userId: 'u' }, async () => {
      for await (const _ of trackMessages(
        stream(items(), new Error('process exited with code 1')),
      ));
    }).catch(() => {});
    expect(analytics.response()).toMatchObject({
      response_status: 'error',
      error_type: 'api_error',
    });
  });

  it.each([
    ['an error result', 'error_during_execution'],
    ['a successful result', 'success'],
  ] as const)(
    'ends an enclosing answer with output after %s and no new result as no_result',
    async (_name, subtype) => {
      const analytics = setup();
      await aiInteraction({ userId: 'u' }, async () => {
        for await (const _ of trackMessages(
          stream([
            assistantMessage({ id: 'm0' }),
            result({ subtype, is_error: subtype !== 'success' }),
            assistantMessage({ id: 'm1', input: 10, output: 4 }),
          ]),
        ));
      });
      expect(analytics.response()).toMatchObject({
        response_status: 'error',
        error_type: 'no_result',
      });
    },
  );

  it('ends an owned turn with output after an error result and no new result as no_result', async () => {
    const analytics = setup();
    for await (const _ of trackMessages(
      stream([
        assistantMessage({ id: 'm0' }),
        result({ subtype: 'error_during_execution', is_error: true }),
        assistantMessage({ id: 'm1', input: 10, output: 4 }),
      ]),
      { userId: 'u' },
    ));
    const answers = analytics.named('ai_response_received').map((e) => e.properties);
    expect(answers.at(-1)).toMatchObject({ response_status: 'error', error_type: 'no_result' });
  });

  it('does not count an unfinished turn again in the next result of its session', async () => {
    const analytics = setup();
    const session = randomUUID();
    const sonnet = (input: number, output: number, cost: number) => ({
      'claude-sonnet-4-5': {
        inputTokens: input,
        outputTokens: output,
        cacheReadInputTokens: 0,
        cacheCreationInputTokens: 0,
        costUSD: cost,
        webSearchRequests: 0,
        contextWindow: 200000,
        maxOutputTokens: 32000,
      },
    });
    const turnResult = (input: number, output: number, cumulative: [number, number, number]) =>
      result({
        session_id: session,
        num_turns: 1,
        total_cost_usd: cumulative[2],
        usage: {
          input_tokens: input,
          output_tokens: output,
          cache_read_input_tokens: 0,
          cache_creation_input_tokens: 0,
        },
        modelUsage: sonnet(...cumulative),
      } as unknown as Partial<SDKResultMessage>);
    // Turn A completes, turn B fails without a result, turn C resumes the session.
    await expect(async () => {
      for await (const _ of trackMessages(
        stream(
          [
            assistantMessage({ id: 'mA', input: 100, output: 10, sessionId: session }),
            turnResult(100, 10, [100, 10, 0.01]),
            assistantMessage({ id: 'mB', input: 50, output: 5, sessionId: session }),
          ],
          Object.assign(new Error('overloaded'), { status: 529 }),
        ),
        { userId: 'u', conversationId: 'c' },
      ));
    }).rejects.toThrow('overloaded');
    for await (const _ of trackMessages(
      stream([
        assistantMessage({ id: 'mC', input: 30, output: 3, sessionId: session }),
        turnResult(30, 3, [180, 18, 0.025]),
      ]),
      { userId: 'u', conversationId: 'c', resumed: true },
    ));
    const answers = analytics.named('ai_response_received').map((e) => e.properties);
    expect(answers.map((a) => [a.total_input_tokens, a.total_output_tokens])).toEqual([
      [100, 10],
      [50, 5],
      [30, 3],
    ]);
  });

  it('bounds the session caches when completed sessions keep ending unfinished', async () => {
    setup();
    const limit = sessionCache.limit;
    sessionCache.limit = 3;
    const ids = Array.from({ length: 6 }, () => randomUUID());
    try {
      for (const [i, session] of ids.entries()) {
        await expect(async () => {
          for await (const _ of trackMessages(
            stream(
              [
                assistantMessage({ id: `a${String(i)}`, sessionId: session }),
                result({ session_id: session }),
                assistantMessage({ id: `b${String(i)}`, sessionId: session }),
              ],
              new Error('process exited'),
            ),
            { userId: 'u', conversationId: `c${String(i)}` },
          ));
        }).rejects.toThrow('process exited');
      }
      expect(sessionCache.sizes()).toEqual({ sessions: 0, conversations: 3 });
      expect(ids.map((id) => sessionCache.conversation(id))).toEqual([
        undefined,
        undefined,
        undefined,
        'c3',
        'c4',
        'c5',
      ]);
    } finally {
      sessionCache.limit = limit;
    }
  });

  it('keeps the classifier for its own stream failure: a process error without a status is api_error', async () => {
    const analytics = setup();
    await expect(async () => {
      for await (const _ of trackMessages(
        stream(items(), new Error('process exited with code 1')),
        {
          userId: 'u',
        },
      ));
    }).rejects.toThrow('process exited');
    expect(analytics.response()).toMatchObject({
      response_status: 'error',
      error_type: 'api_error',
    });
  });

  it('keeps that usage when the stream ends without a result, and inside an enclosing interaction', async () => {
    const analytics = setup();
    for await (const _ of trackMessages(stream(items()), { userId: 'u' }));
    await aiInteraction({ userId: 'u' }, async () => {
      for await (const _ of trackMessages(stream(items(), new Error('boom'))));
    }).catch(() => {});
    const [ended, enclosed] = analytics.named('ai_response_received').map((e) => e.properties);
    expect(ended).toMatchObject({
      response_status: 'error',
      error_type: 'no_result',
      llm_call_count: 2,
      total_input_tokens: 17,
      total_output_tokens: 7,
      usage_breakdown: [expect.objectContaining({ error_count: 0 })],
    });
    // The integration's own stream failed: the enclosing interaction keeps its error_type.
    expect(enclosed).toMatchObject({
      response_status: 'error',
      error_type: 'api_error',
      llm_call_count: 2,
      total_input_tokens: 17,
      total_output_tokens: 7,
    });
  });
});

describe('limits: per-stream maps', () => {
  afterEach(() => configure({ limits: null }));

  it.each(
    ['owned', 'outer', 'untracked'].flatMap((mode) =>
      [false, true].flatMap((captureContent) =>
        [99, 100].map((resultCount) => ({ mode, captureContent, resultCount })),
      ),
    ),
  )(
    'bounds 100 pre-read prompts and preserves counts ($mode, captureContent=$captureContent, $resultCount results)',
    async ({ mode, captureContent, resultCount }) => {
      const calls: ErrorInfo[] = [];
      const analytics = setup({
        captureContent,
        limits: { maxMapEntries: 1 },
        onError: (_e, info) => calls.push(info),
      });
      const callback = vi.fn();
      const interaction = mode === 'outer' ? startInteraction({ userId: 'u' }) : undefined;
      const accepted = Promise.withResolvers<void>();
      let acceptedCount = 0;
      const sizes: number[] = [];
      const originalSet = BoundedMap.prototype.set;
      const mapSpy = vi.spyOn(BoundedMap.prototype, 'set').mockImplementation(function (
        this: BoundedMap<unknown, unknown>,
        key,
        value,
      ) {
        const map = originalSet.call(this, key, value);
        if (value && typeof value === 'object' && 'at' in value && 'text' in value) {
          sizes.push(map.size);
          expect(value.text).toBe(captureContent ? `prompt ${String(key)}` : undefined);
        }
        return map;
      });
      async function* prompts(): AsyncGenerator<SDKUserMessage> {
        for (let i = 1; i <= 100; i++)
          yield {
            type: 'user',
            message: { role: 'user', content: `prompt ${String(i)}` },
            parent_tool_use_id: null,
          };
      }
      const finals = Array.from({ length: resultCount }, (_, i) =>
        result({ result: `answer ${String(i + 1)}` }),
      );
      const querySpy = vi.mocked(query).mockImplementationOnce(({ prompt }) => {
        void (async () => {
          for await (const _ of prompt as AsyncIterable<SDKUserMessage>) acceptedCount++;
          accepted.resolve();
        })().catch(accepted.reject);
        return (async function* () {
          yield* finals;
        })() as ReturnType<typeof query>;
      });
      try {
        const q = trackedQuery(
          { prompt: prompts() },
          {
            userId: 'u',
            interaction,
            requireInteraction: mode === 'untracked',
            onUsageSnapshot: callback,
          },
        );
        await accepted.promise;
        expect(acceptedCount).toBe(100);
        expect(sizes).toEqual(Array<number>(100).fill(1));
        expect(calls).toEqual([
          { kind: 'limit_reached', where: 'claude-agent-sdk.pendingPrompts' },
        ]);
        for (const final of finals)
          await expect(q.next()).resolves.toMatchObject({ value: final, done: false });
        await q.return();
        interaction?.end();
        expect(callback).toHaveBeenCalledExactlyOnceWith(
          resultCount === 100 ? usageSnapshot(finals.at(-1)!) : null,
        );
        if (mode === 'untracked') expect(analytics.names()).toEqual([]);
        else if (mode === 'outer')
          expect(analytics.response().response_status).toBe(
            resultCount === 100 ? 'success' : 'cancelled',
          );
        else {
          const responses = analytics.named('ai_response_received');
          const prompts = analytics.named('ai_user_prompt_created');
          expect(responses).toHaveLength(100);
          expect(prompts).toHaveLength(100);
          expect(responses.map((e) => e.properties.response_status)).toEqual([
            ...Array<string>(resultCount).fill('success'),
            ...Array<string>(100 - resultCount).fill('cancelled'),
          ]);
          expect(responses.map((e) => e.properties.interaction_id)).toEqual(
            prompts.map((e) => e.properties.interaction_id),
          );
          expect(prompts.map((e) => e.properties.prompt_text)).toEqual([
            ...Array<undefined>(99).fill(undefined),
            captureContent ? 'prompt 100' : undefined,
          ]);
          if (captureContent)
            expect(responses.slice(0, resultCount).map((e) => e.properties.response_text)).toEqual(
              finals.map((final) => (final as { result: string }).result),
            );
        }
      } finally {
        mapSpy.mockRestore();
        querySpy.mockRestore();
      }
    },
  );

  it('holds at most maxMapEntries prompts sent before a turn listens', async () => {
    const calls: ErrorInfo[] = [];
    setup({
      captureContent: true,
      onError: (_e, info) => calls.push(info),
      limits: { maxMapEntries: 2 },
    });
    const watch = new PromptWatch();
    const sent = (async function* () {
      for (const text of ['a', 'b', 'c'])
        yield { type: 'user', message: { role: 'user', content: text } } as never;
    })();
    for await (const _ of watch.wrap(sent)) {
      // the SDK reads the prompts
    }
    const heard: Array<string | undefined> = [];
    watch.listen((p) => heard.push(p.text));
    expect(heard).toEqual(['b', 'c']);
    expect(calls).toEqual([{ kind: 'limit_reached', where: 'claude-agent-sdk.pendingPrompts' }]);
  });

  it('keeps at most maxMapEntries assistant messages and tool calls per stream', () => {
    const calls: ErrorInfo[] = [];
    setup({ onError: (_e, info) => calls.push(info), limits: { maxMapEntries: 2 } });
    const recorder = new ResultRecorder();
    const interaction = startInteraction({ userId: 'u' });
    for (let i = 0; i < 3; i++)
      recorder.observe(interaction, {
        type: 'assistant',
        parent_tool_use_id: null,
        message: {
          id: `m${String(i)}`,
          model: 'claude-sonnet-4-5',
          usage: { input_tokens: 1, output_tokens: 1 },
          content: [{ type: 'tool_use', id: `t${String(i)}`, name: 'Read', input: {} }],
        },
      } as never);
    expect(recorder.sizes).toEqual({ seenMessages: 2, seenTools: 2, turnMessages: 2 });
    expect(calls).toEqual([{ kind: 'limit_reached', where: 'claude-agent-sdk.seenMessages' }]);
    interaction.end();
  });
});

describe('audit Agent provider and outcome regressions', () => {
  const interrupted = () =>
    result({
      subtype: 'error_during_execution',
      is_error: true,
      terminal_reason: 'aborted_streaming',
      modelUsage: {},
      usage: {} as never,
      total_cost_usd: 0,
    } as never);
  async function* messages(final = interrupted()) {
    yield assistantMessage({ id: 'main', model: 'claude-opus-5', sessionId: final.session_id });
    yield final;
  }

  it.each([
    ['CLAUDE_CODE_USE_BEDROCK', 'aws.bedrock'],
    ['CLAUDE_CODE_USE_VERTEX', 'gcp.vertex_ai'],
  ])('uses query options.env for interrupted aliases: %s', async (flag, provider) => {
    const analytics = setup();
    vi.stubEnv('CLAUDE_CODE_USE_BEDROCK', '0');
    vi.stubEnv('CLAUDE_CODE_USE_VERTEX', '0');
    vi.mocked(query).mockImplementationOnce(() => messages() as ReturnType<typeof query>);
    try {
      for await (const _ of trackedQuery(
        { prompt: 'hi', options: { env: { [flag]: '1' } } },
        { userId: 'u' },
      )) {
        /* consume */
      }
      expect(analytics.response()).toMatchObject({
        primary_provider: provider,
        primary_model: 'claude-opus-5',
        response_status: 'cancelled',
        llm_call_count: 0,
      });
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it.each([
    ['CLAUDE_CODE_USE_BEDROCK', 'aws.bedrock'],
    ['CLAUDE_CODE_USE_VERTEX', 'gcp.vertex_ai'],
  ])('uses process.env when query has no env: %s', async (flag, provider) => {
    const analytics = setup();
    vi.stubEnv('CLAUDE_CODE_USE_BEDROCK', '0');
    vi.stubEnv('CLAUDE_CODE_USE_VERTEX', '0');
    vi.stubEnv(flag, '1');
    vi.mocked(query).mockImplementationOnce(() => messages() as ReturnType<typeof query>);
    try {
      for await (const _ of trackedQuery({ prompt: 'hi' }, { userId: 'u' })) {
        /* consume */
      }
      expect(analytics.response().primary_provider).toBe(provider);
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it.each([
    ['CLAUDE_CODE_USE_BEDROCK', 'aws.bedrock'],
    ['CLAUDE_CODE_USE_VERTEX', 'gcp.vertex_ai'],
  ])('uses query env for a run ending without a result: %s', async (flag, provider) => {
    const analytics = setup();
    async function* source() {
      yield assistantMessage({ id: 'main', model: 'claude-opus-5' });
    }
    vi.mocked(query).mockImplementationOnce(() => source() as ReturnType<typeof query>);
    for await (const _ of trackedQuery(
      { prompt: 'hi', options: { env: { [flag]: '1' } } },
      { userId: 'u' },
    )) {
      /* consume */
    }
    expect(analytics.response()).toMatchObject({
      primary_provider: provider,
      primary_model: 'claude-opus-5',
      llm_call_count: 1,
    });
    expect(analytics.response().usage_breakdown).toEqual([
      expect.objectContaining({ provider, model: 'claude-opus-5' }),
    ]);
  });

  it('an explicit empty query env overrides process flags', async () => {
    const analytics = setup();
    vi.stubEnv('CLAUDE_CODE_USE_BEDROCK', '1');
    vi.mocked(query).mockImplementationOnce(() => messages() as ReturnType<typeof query>);
    try {
      for await (const _ of trackedQuery({ prompt: 'hi', options: { env: {} } }, { userId: 'u' })) {
        /* consume */
      }
      expect(analytics.response().primary_provider).toBe('anthropic');
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it.each(['bedrock', 'vertex'])(
    'remembers usage provider over the environment: %s',
    async (provider) => {
      const analytics = setup();
      const first = result({
        modelUsage: {
          'claude-opus-5': {
            ...result().modelUsage['claude-opus-4-1']!,
            provider,
          },
        },
      });
      async function* source() {
        yield* messages(first);
        yield* messages(interrupted());
      }
      for await (const _ of trackMessages(source(), { userId: 'u' })) {
        /* consume */
      }
      expect(analytics.named('ai_response_received').at(-1)!.properties.primary_provider).toBe(
        provider === 'bedrock' ? 'aws.bedrock' : 'gcp.vertex_ai',
      );
    },
  );

  it.each([
    [504, 'timeout', 'timeout'],
    [429, 'error', 'rate_limit'],
    [500, 'error', 'api_error'],
  ] as const)(
    'keeps provider classification for %s after app_error',
    async (code, status, errorType) => {
      const analytics = setup();
      await aiInteraction({ userId: 'u' }, async (interaction) => {
        for await (const _ of trackMessages(
          messages(result({ is_error: true, api_error_status: code })),
          { interaction },
        )) {
          /* consume */
        }
        // eslint-disable-next-line @typescript-eslint/no-deprecated -- supported legacy app marker
        interaction.noteOutcome('error', 'app_error');
      });
      expect(analytics.response()).toMatchObject({
        response_status: status,
        error_type: errorType,
      });
    },
  );
});
