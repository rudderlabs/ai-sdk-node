import { readFileSync } from 'node:fs';
import { startMockLlmServer, type MockLlmServer } from '@internal/testkit';
import {
  addTraceProcessor,
  Agent,
  getCurrentSpan,
  InputGuardrailTripwireTriggered,
  MaxTurnsExceededError,
  ModelBehaviorError,
  OpenAIProvider,
  RunContext,
  Runner,
  RunState,
  setTraceProcessors,
  setTracingDisabled,
  tool,
  toolSearchTool,
  Usage,
  type MCPServer,
  type Model,
  type ModelProvider,
  type ModelRequest,
  type ModelResponse,
  type StreamEvent,
} from '@openai/agents';
import { aisdk, AiSdkModel as BaseAiSdkModel } from '@openai/agents-extensions/ai-sdk';
import {
  assistantMessage,
  functionCall,
  modelError,
  modelStream,
  modelStreamResponder,
  ScriptedModel,
} from '@openai/agents/testing';
import { convertArrayToReadableStream, MockLanguageModelV4 } from 'ai/test';
import OpenAI from 'openai';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { z } from 'zod';
import { aiInteraction, configure, Interaction, type ErrorInfo } from '../src/index.ts';
import { INTERACTION_ID_META } from '../src/internal/mcp-meta.ts';
import {
  registerOpenAIAgentsTracing,
  RudderStackAgentsTraceProcessor,
  rudderStackMcpToolMeta,
  trackedRun,
  trackedRunStreamed,
} from '../src/openai-agents/index.ts';
import { wrapOpenAI } from '../src/openai/index.ts';
import { sdkFault, setup } from './helpers.ts';

const response = (
  id: string,
  output: ModelResponse['output'],
  usage = new Usage({
    requests: 1,
    inputTokens: 10,
    outputTokens: 4,
    inputTokensDetails: [{ cached_tokens: 3 }],
  }),
): ModelResponse => ({
  responseId: id,
  usage,
  output,
  providerData: {
    id,
    model: 'gpt-test-2026-01-01',
    choices: [{ finish_reason: 'stop', message: { content: 'done' } }],
  },
});

const responseWithoutProviderData = (
  id: string,
  output: ModelResponse['output'],
): ModelResponse => {
  const value = response(id, output);
  delete value.providerData;
  return value;
};

class NamedModelProvider implements ModelProvider {
  constructor(
    readonly model: Model,
    readonly requested: string,
  ) {}
  getModel(modelName?: string): Model {
    expect(modelName).toBe(this.requested);
    return this.model;
  }
}

const runner = (model: Model) => new Runner({ model, tracingDisabled: false });
const tracking = { userId: 'user-1', conversationId: 'conversation-1' };

// The lowest-peers job installs an older @openai/agents than the dev dependency.
const agentsVersion = (
  JSON.parse(
    readFileSync(new URL('../package.json', import.meta.resolve('@openai/agents')), 'utf8'),
  ) as { version: string }
).version;
const agentsAtLeast = (min: string) =>
  agentsVersion.localeCompare(min, undefined, { numeric: true }) >= 0;

let llm: MockLlmServer;
beforeAll(async () => {
  llm = await startMockLlmServer();
  // Tracing is off by default under NODE_ENV=test; keep it on but never exported.
  setTracingDisabled(false);
  setTraceProcessors([]);
});
afterAll(() => llm.close());

describe('OpenAI Agents SDK', () => {
  const adapterUsage = {
    inputTokens: { total: 10, noCache: 7, cacheRead: 3, cacheWrite: 0 },
    outputTokens: { total: 4, text: 4, reasoning: 0 },
  };
  const adapterTurn = (
    content: Awaited<ReturnType<MockLanguageModelV4['doGenerate']>>['content'],
  ) => ({
    content,
    finishReason: { unified: 'stop' as const, raw: 'end_turn' },
    usage: adapterUsage,
    warnings: [],
  });
  const lookup = () =>
    tool({
      name: 'lookup',
      description: 'Look up',
      parameters: z.object({}),
      execute: () => 'found',
    });
  const twoTurnAdapter = () =>
    aisdk(
      new MockLanguageModelV4({
        provider: 'messages',
        modelId: 'claude-haiku-4-5',
        doGenerate: [
          adapterTurn([
            { type: 'tool-call', toolCallId: 'lookup-1', toolName: 'lookup', input: '{}' },
          ]),
          adapterTurn([{ type: 'text', text: 'done' }]),
        ],
      }),
    ) as Model;
  const nativeToolResponse = (id: string, name: string, inputTokens = 10) => ({
    id,
    object: 'response',
    created_at: 1,
    status: 'completed',
    model: 'gpt-4o-mini',
    output: [
      {
        type: 'function_call',
        id: `fc_${id}`,
        call_id: `call_${id}`,
        name,
        arguments: '{}',
        status: 'completed',
      },
    ],
    usage: {
      input_tokens: inputTokens,
      output_tokens: inputTokens * 0.4,
      total_tokens: inputTokens * 1.4,
      input_tokens_details: { cached_tokens: 3 },
    },
  });
  const expectAdapterCalls = (analytics: ReturnType<typeof setup>, count = 2) => {
    expect(analytics.response()).toMatchObject({
      llm_call_count: count,
      primary_model: 'claude-haiku-4-5',
      total_input_tokens: count * 10,
      total_output_tokens: count * 4,
      usage_breakdown: [{ model: 'claude-haiku-4-5', call_count: count }],
    });
    expect(analytics.response().usage_breakdown).toHaveLength(1);
    const calls = analytics.named('ai_llm_response_received');
    expect(calls).toHaveLength(count);
    expect(calls.map((call) => call.properties.response_id)).not.toContain('FAKE_ID');
  };

  it.each([false, true])(
    'observes frozen=%s provider and model without own mutations',
    async (frozen) => {
      const analytics = setup({ emitLlmCalls: true });
      const model = twoTurnAdapter();
      const provider = new NamedModelProvider(model, 'alias');
      if (frozen) {
        Object.freeze(model);
        Object.freeze(provider);
      }
      const before = [model, provider].map((value) => Reflect.ownKeys(value));
      await trackedRun(
        new Runner({ modelProvider: provider, tracingDisabled: true }),
        new Agent({ name: 'triage', model: 'alias', tools: [lookup()] }),
        'hello',
        {},
        tracking,
      );
      expectAdapterCalls(analytics);
      for (const [index, value] of [model, provider].entries()) {
        expect(Reflect.ownKeys(value)).toEqual(before[index]);
        expect(Object.isFrozen(value)).toBe(frozen);
      }
    },
  );

  it('passes patched models through outside trackedRun and in a concurrent untracked Runner', async () => {
    const analytics = setup({ emitLlmCalls: true });
    let started = 0;
    let release!: () => void;
    const barrier = new Promise<void>((resolve) => {
      release = resolve;
    });
    const model = aisdk(
      new MockLanguageModelV4({
        provider: 'messages',
        modelId: 'claude-haiku-4-5',
        doGenerate: async () => {
          if (++started === 2) release();
          await barrier;
          return adapterTurn([{ type: 'text', text: 'done' }]);
        },
      }),
    ) as Model;
    const agent = new Agent({ name: 'triage', model });
    const results = await Promise.all([
      trackedRun(new Runner({ tracingDisabled: true }), agent, 'hello', {}, tracking),
      new Runner({ tracingDisabled: true }).run(agent, 'hello'),
    ]);
    expect(results.map((result) => result.finalOutput)).toEqual(['done', 'done']);
    expectAdapterCalls(analytics, 1);
    const before = analytics.events.length;
    expect((await new Runner({ tracingDisabled: true }).run(agent, 'hello')).finalOutput).toBe(
      'done',
    );
    expect(analytics.events).toHaveLength(before);
  });

  it('preserves the original promise, iterator, receiver and request outside a tracked run', async () => {
    const analytics = setup({ emitLlmCalls: true });
    const promise = Promise.resolve(response('passthrough', [assistantMessage('done')]));
    const iterable = (async function* (): AsyncGenerator<StreamEvent> {
      yield* [];
    })();
    const requests: ModelRequest[] = [];
    class PassThroughModel implements Model {
      getResponse(request: ModelRequest) {
        expect(this).toBe(model);
        requests.push(request);
        return promise;
      }
      getStreamedResponse(request: ModelRequest) {
        expect(this).toBe(model);
        requests.push(request);
        return iterable;
      }
    }
    class InheritedModel extends PassThroughModel {}
    const model = new InheritedModel();
    const original = PassThroughModel.prototype.getResponse;
    const provider = new NamedModelProvider(model, 'alias');
    await trackedRun(
      new Runner({ modelProvider: provider, tracingDisabled: true }),
      new Agent({ name: 'triage', model: 'alias' }),
      'hello',
      {},
      tracking,
    );
    const patched = PassThroughModel.prototype.getResponse;
    expect(patched).not.toBe(original);
    expect(Object.hasOwn(InheritedModel.prototype, 'getResponse')).toBe(false);
    const before = analytics.events.length;
    const request = requests[0]!;
    expect(model.getResponse(request)).toBe(promise);
    expect(model.getStreamedResponse(request)).toBe(iterable);
    expect(provider.getModel('alias')).toBe(model);
    expect(requests.slice(1)).toEqual([request, request]);
    expect(analytics.events).toHaveLength(before);
    await trackedRun(
      new Runner({ modelProvider: provider, tracingDisabled: true }),
      new Agent({ name: 'triage', model: 'alias' }),
      'hello',
      {},
      tracking,
    );
    expect(PassThroughModel.prototype.getResponse).toBe(patched);
  });

  it.each([false, true])(
    'counts delegating prototype overrides once, streamed=%s',
    async (streamed) => {
      const analytics = setup({ emitLlmCalls: true });
      class AiSdkModel extends BaseAiSdkModel {
        override getResponse(request: ModelRequest) {
          return super.getResponse(request);
        }
        override getStreamedResponse(request: ModelRequest) {
          return super.getStreamedResponse(request);
        }
      }
      const model = new AiSdkModel(
        new MockLanguageModelV4({
          provider: 'messages',
          modelId: 'claude-haiku-4-5',
          doGenerate: adapterTurn([{ type: 'text', text: 'done' }]),
          doStream: async () => ({
            stream: convertArrayToReadableStream([
              { type: 'text-start', id: '0' },
              { type: 'text-delta', id: '0', delta: 'done' },
              { type: 'text-end', id: '0' },
              {
                type: 'finish',
                finishReason: { unified: 'stop', raw: 'end_turn' },
                usage: adapterUsage,
              },
            ]),
          }),
        }),
      );
      const agent = new Agent({ name: 'triage', model: model as Model });
      const runner = new Runner({ tracingDisabled: true });
      if (streamed)
        await (
          await trackedRunStreamed(runner, agent, 'hello', {}, tracking)
        ).completed;
      else await trackedRun(runner, agent, 'hello', {}, tracking);
      expectAdapterCalls(analytics, 1);
    },
  );

  it.each([false, true])(
    'matches observed adapter calls after an own-method fallback, streamed=%s',
    async (streamed) => {
      const analytics = setup({ emitLlmCalls: true });
      const adapter = aisdk(
        new MockLanguageModelV4({
          provider: 'messages',
          modelId: 'claude-haiku-4-5',
          doGenerate: adapterTurn([{ type: 'text', text: 'done' }]),
          doStream: async () => ({
            stream: convertArrayToReadableStream([
              { type: 'text-start', id: '0' },
              { type: 'text-delta', id: '0', delta: 'done' },
              { type: 'text-end', id: '0' },
              {
                type: 'finish',
                finishReason: { unified: 'stop', raw: 'end_turn' },
                usage: adapterUsage,
              },
            ]),
          }),
        }),
      ) as Model;
      const specialist = new Agent({ name: 'orders', model: adapter });
      const handoffItem = functionCall('transfer_to_orders', '{}', { callId: 'handoff-1' });
      const handoff = response('native-fallback', [handoffItem]);
      const native: Model = {
        getResponse: async () => handoff,
        getStreamedResponse: async function* () {
          yield {
            type: 'response_done',
            response: {
              id: handoff.responseId!,
              output: [handoffItem],
              usage: {
                requests: 1,
                inputTokens: 10,
                outputTokens: 4,
                totalTokens: 14,
                inputTokensDetails: [{ cached_tokens: 3 }],
                outputTokensDetails: [],
              },
            },
          };
        },
      };
      const agent = new Agent({ name: 'triage', model: native, handoffs: [specialist] });
      const run = new Runner({ tracingDisabled: true });
      if (streamed) await (await trackedRunStreamed(run, agent, 'hello', {}, tracking)).completed;
      else await trackedRun(run, agent, 'hello', {}, tracking);
      expect(analytics.response()).toMatchObject({
        llm_call_count: 2,
        total_input_tokens: 20,
        total_output_tokens: 8,
      });
      expect(analytics.named('ai_llm_response_received').map((event) => event.properties)).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            agent_name: 'triage',
            model: streamed ? null : 'gpt-test-2026-01-01',
          }),
          expect.objectContaining({ agent_name: 'orders', model: 'claude-haiku-4-5' }),
        ]),
      );
    },
  );

  it.each([false, true])(
    'calls a stream iterator return() only when the consumer closes early (frozen stream: %s)',
    async (frozen) => {
      const maybeFrozen = <T>(value: T) => (frozen ? Object.freeze(value) : value);
      setup({ emitLlmCalls: true });
      let returns = 0;
      class FinishedStreamModel implements Model {
        async getResponse() {
          return response('finished', [assistantMessage('done')]);
        }
        getStreamedResponse(): AsyncIterable<StreamEvent> {
          let sent = false;
          return maybeFrozen({
            [Symbol.asyncIterator]: () =>
              maybeFrozen({
                next: () => {
                  if (sent) return Promise.resolve({ done: true as const, value: undefined });
                  sent = true;
                  return Promise.resolve({
                    done: false as const,
                    value: {
                      type: 'response_done' as const,
                      response: {
                        id: 'finished',
                        output: [assistantMessage('done')],
                        usage: {
                          requests: 1,
                          inputTokens: 10,
                          outputTokens: 4,
                          totalTokens: 14,
                          inputTokensDetails: [],
                          outputTokensDetails: [],
                        },
                      },
                    },
                  });
                },
                // Cancelling a request that already completed fails, like some custom models.
                return: () => {
                  returns += 1;
                  return Promise.reject(new Error('request already completed'));
                },
              }),
          });
        }
      }
      const agent = new Agent({ name: 'triage', model: new FinishedStreamModel() });
      const result = await trackedRunStreamed(
        new Runner({ tracingDisabled: true }),
        agent,
        'hello',
        {},
        tracking,
      );
      await expect(result.completed).resolves.toBeUndefined();
      expect(returns).toBe(0);
    },
  );

  it.each(['immutable', 'observation throws'] as const)(
    'falls back without throwing when %s',
    async (reason) => {
      const analytics = setup({ emitLlmCalls: true });
      class FallbackModel implements Model {
        async getResponse() {
          return response('fallback-' + reason, [assistantMessage('done')]);
        }
        async *getStreamedResponse(): AsyncIterable<StreamEvent> {
          yield* [];
        }
      }
      const model = new FallbackModel();
      if (reason === 'immutable') Object.freeze(FallbackModel.prototype);
      else
        Object.defineProperty(model, 'constructor', {
          get() {
            throw new Error('observation failed');
          },
        });
      const before = Reflect.ownKeys(model);
      vi.stubEnv('RUDDERSTACK_AI_DEBUG', '1');
      const log = vi.spyOn(console, 'debug').mockImplementation(() => {});
      try {
        const run = new Runner({ tracingDisabled: true });
        const agent = new Agent({ name: 'triage', model });
        await trackedRun(run, agent, 'hello', {}, tracking);
        await trackedRun(run, agent, 'hello', {}, tracking);
        expect(analytics.named('ai_response_received').map((event) => event.properties)).toEqual([
          expect.objectContaining({ llm_call_count: 1, primary_model: 'gpt-test-2026-01-01' }),
          expect.objectContaining({ llm_call_count: 1, primary_model: 'gpt-test-2026-01-01' }),
        ]);
        // Immutable getResponse and getStreamedResponse each log their reason once.
        expect(log).toHaveBeenCalledTimes(reason === 'immutable' ? 2 : 1);
        expect(Reflect.ownKeys(model)).toEqual(before);
      } finally {
        log.mockRestore();
        vi.unstubAllEnvs();
      }
    },
  );

  it('uses main counting and one debug log for an own-property provider', async () => {
    const analytics = setup({ emitLlmCalls: true });
    vi.stubEnv('RUDDERSTACK_AI_DEBUG', '1');
    const log = vi.spyOn(console, 'debug').mockImplementation(() => {});
    const model = aisdk(
      new MockLanguageModelV4({
        provider: 'messages',
        modelId: 'claude-haiku-4-5',
        doGenerate: adapterTurn([{ type: 'text', text: 'done' }]),
      }),
    ) as Model;
    const provider = { getModel: () => model };
    const before = Reflect.ownKeys(provider);
    try {
      for (const tracingDisabled of [false, true]) {
        await trackedRun(
          new Runner({ modelProvider: provider, tracingDisabled }),
          new Agent({ name: 'triage', model: 'alias' }),
          'hello',
          {},
          tracking,
        );
      }
      expect(analytics.named('ai_response_received').map((event) => event.properties)).toEqual([
        expect.objectContaining({ llm_call_count: 2, total_input_tokens: 20 }),
        expect.objectContaining({ llm_call_count: 1, primary_model: 'alias' }),
      ]);
      expect(Reflect.ownKeys(provider)).toEqual(before);
      expect(log).toHaveBeenCalledTimes(1);
    } finally {
      log.mockRestore();
      vi.unstubAllEnvs();
    }
  });

  it.each([false, true])(
    'counts empty aisdk responses without metadata, tracingDisabled=%s',
    async (tracingDisabled) => {
      const analytics = setup({ emitLlmCalls: true });
      const model = aisdk(
        new MockLanguageModelV4({
          provider: 'messages',
          modelId: 'claude-haiku-4-5',
          doGenerate: [adapterTurn([]), adapterTurn([{ type: 'text', text: 'done' }])],
        }),
      ) as Model;
      await trackedRun(
        new Runner({ tracingDisabled }),
        new Agent({ name: 'triage', model, tools: [lookup()] }),
        'hello',
        {},
        tracking,
      );
      expectAdapterCalls(analytics);
    },
  );

  it.each([false, true])(
    'counts an aisdk turn once when a tripped output guardrail empties its output, tracingDisabled=%s',
    async (tracingDisabled) => {
      const analytics = setup({ emitLlmCalls: true });
      const model = aisdk(
        new MockLanguageModelV4({
          provider: 'messages',
          modelId: 'claude-haiku-4-5',
          doGenerate: adapterTurn([
            { type: 'text', text: 'thinking' },
            { type: 'tool-call', toolCallId: 'lookup-1', toolName: 'lookup', input: '{}' },
          ]),
        }),
      ) as Model;
      const agent = new Agent({
        name: 'triage',
        model,
        tools: [lookup()],
        toolUseBehavior: 'stop_on_first_tool',
        outputGuardrails: [
          {
            name: 'reject',
            execute: () => Promise.resolve({ outputInfo: 'rejected', tripwireTriggered: true }),
          },
        ],
      });
      await expect(
        trackedRun(new Runner({ tracingDisabled }), agent, 'hello', {}, tracking),
      ).rejects.toThrow();
      expectAdapterCalls(analytics, 1);
    },
  );

  it.each([false, true])(
    'counts streamed aisdk handoffs with reused text item IDs, tracingDisabled=%s',
    async (tracingDisabled) => {
      const analytics = setup({ emitLlmCalls: true });
      const streamModel = (handoff = false) =>
        aisdk(
          new MockLanguageModelV4({
            provider: 'messages',
            modelId: 'claude-haiku-4-5',
            doStream: async () => ({
              stream: convertArrayToReadableStream([
                { type: 'text-start' as const, id: '0' },
                { type: 'text-delta' as const, id: '0', delta: 'done' },
                { type: 'text-end' as const, id: '0' },
                ...(handoff
                  ? [
                      {
                        type: 'tool-call' as const,
                        toolCallId: 'handoff-1',
                        toolName: 'transfer_to_orders',
                        input: '{}',
                      },
                    ]
                  : []),
                {
                  type: 'finish' as const,
                  finishReason: { unified: 'stop' as const, raw: 'end_turn' },
                  usage: adapterUsage,
                },
              ]),
            }),
          }),
        ) as Model;
      const specialist = new Agent({ name: 'orders', model: streamModel() });
      const triage = new Agent({
        name: 'triage',
        model: streamModel(true),
        handoffs: [specialist],
      });
      const result = await trackedRunStreamed(
        new Runner({ tracingDisabled }),
        triage,
        'hello',
        {},
        tracking,
      );
      await result.completed;
      expect(analytics.response()).toMatchObject({
        llm_call_count: 2,
        total_input_tokens: 20,
        total_output_tokens: 8,
        usage_breakdown: expect.arrayContaining([
          expect.objectContaining({ agent_name: 'triage', call_count: 1 }),
          expect.objectContaining({ agent_name: 'orders', call_count: 1 }),
        ]),
      });
      expect(analytics.named('ai_llm_response_received')).toHaveLength(2);
    },
  );

  it('isolates concurrent tracked aisdk runs in one interaction', async () => {
    const analytics = setup({ emitLlmCalls: true });
    let release!: () => void;
    const barrier = new Promise<void>((resolve) => {
      release = resolve;
    });
    let started = 0;
    const model = aisdk(
      new MockLanguageModelV4({
        provider: 'messages',
        modelId: 'claude-haiku-4-5',
        doGenerate: async () => {
          if (++started === 2) release();
          await barrier;
          return adapterTurn([{ type: 'text', text: 'done' }]);
        },
      }),
    ) as Model;
    const run = new Runner({ tracingDisabled: false });
    await aiInteraction(tracking, () =>
      Promise.all([
        trackedRun(run, new Agent({ name: 'triage', model }), 'hello'),
        trackedRun(run, new Agent({ name: 'triage', model }), 'hello'),
      ]),
    );
    expect(started).toBe(2);
    expectAdapterCalls(analytics);
  });

  it.each([false, true])(
    'uses the executed aisdk model ahead of the runner default, tracingDisabled=%s',
    async (tracingDisabled) => {
      const analytics = setup({ emitLlmCalls: true });
      await trackedRun(
        new Runner({ model: 'gpt-4o-mini', tracingDisabled }),
        new Agent({ name: 'triage', model: twoTurnAdapter(), tools: [lookup()] }),
        'hello',
        {},
        tracking,
      );
      expectAdapterCalls(analytics);
    },
  );

  it.each([false, true])(
    'detects a provider-resolved aisdk model, tracingDisabled=%s',
    async (tracingDisabled) => {
      const analytics = setup({ emitLlmCalls: true });
      const provider = new NamedModelProvider(twoTurnAdapter(), 'provider-alias');
      await trackedRun(
        new Runner({ modelProvider: provider, tracingDisabled }),
        new Agent({ name: 'triage', model: 'provider-alias', tools: [lookup()] }),
        'hello',
        {},
        tracking,
      );
      expectAdapterCalls(analytics);
    },
  );

  it.each([false, true])(
    'counts empty streamed provider-resolved aisdk turns, tracingDisabled=%s',
    async (tracingDisabled) => {
      const analytics = setup({ emitLlmCalls: true });
      const spans: string[] = [];
      const processor = new RudderStackAgentsTraceProcessor();
      const onStart = vi.spyOn(processor, 'onSpanStart').mockImplementation((span) => {
        spans.push(span.spanData.type);
        return Promise.resolve();
      });
      addTraceProcessor(processor);
      let calls = 0;
      const model = aisdk(
        new MockLanguageModelV4({
          provider: 'messages',
          modelId: 'claude-haiku-4-5',
          doStream: async () => ({
            stream: convertArrayToReadableStream([
              ...(calls++
                ? [
                    { type: 'text-start' as const, id: '0' },
                    { type: 'text-delta' as const, id: '0', delta: 'done' },
                    { type: 'text-end' as const, id: '0' },
                  ]
                : []),
              {
                type: 'finish' as const,
                finishReason: { unified: 'stop' as const, raw: 'end_turn' },
                usage: adapterUsage,
              },
            ]),
          }),
        }),
      ) as Model;
      try {
        const result = await trackedRunStreamed(
          new Runner({ modelProvider: new NamedModelProvider(model, 'alias'), tracingDisabled }),
          new Agent({ name: 'triage', model: 'alias' }),
          'hello',
          {},
          tracking,
        );
        await result.completed;
        expectAdapterCalls(analytics);
        expect(calls).toBe(2);
        if (tracingDisabled) expect(spans).toEqual([]);
        else expect(spans).toContain('generation');
      } finally {
        onStart.mockRestore();
        setTraceProcessors([registerOpenAIAgentsTracing()]);
      }
    },
  );

  it.each([false, true])(
    'keeps completed adapter calls before a provider failure, tracingDisabled=%s',
    async (tracingDisabled) => {
      const analytics = setup({ emitLlmCalls: true, toolBreakdown: true });
      const error = new Error('provider failed');
      let calls = 0;
      const model = aisdk(
        new MockLanguageModelV4({
          provider: 'messages',
          modelId: 'claude-haiku-4-5',
          doGenerate: async () => {
            if (calls++) throw error;
            return adapterTurn([
              { type: 'tool-call', toolCallId: 'lookup-1', toolName: 'lookup', input: '{}' },
            ]);
          },
        }),
      ) as Model;
      await expect(
        trackedRun(
          new Runner({ tracingDisabled }),
          new Agent({ name: 'triage', model, tools: [lookup()] }),
          'hello',
          {},
          tracking,
        ),
      ).rejects.toBe(error);
      expect(analytics.response()).toMatchObject({
        llm_call_count: 2,
        primary_model: 'claude-haiku-4-5',
        total_input_tokens: 10,
        total_output_tokens: 4,
        tool_call_count: 1,
        usage_breakdown: [{ model: 'claude-haiku-4-5', call_count: 2, error_count: 1 }],
      });
      expect(analytics.named('ai_llm_response_received')).toHaveLength(2);
    },
  );

  it.each([false, true])(
    'keeps native fine-tuned model names in mixed adapter handoffs, tracingDisabled=%s',
    async (tracingDisabled) => {
      const analytics = setup({ emitLlmCalls: true });
      const adapter = aisdk(
        new MockLanguageModelV4({
          provider: 'messages',
          modelId: 'claude-haiku-4-5',
          doGenerate: adapterTurn([{ type: 'text', text: 'done' }]),
        }),
      ) as Model;
      const specialist = new Agent({ name: 'orders', model: adapter });
      const nativeName = 'ft:gpt-4o-mini:org:custom:123';
      const native = new ScriptedModel([
        response('native-1', [functionCall('transfer_to_orders', '{}', { callId: 'handoff-1' })]),
      ]);
      const triage = new Agent({ name: 'triage', model: nativeName, handoffs: [specialist] });
      await trackedRun(
        new Runner({ modelProvider: new NamedModelProvider(native, nativeName), tracingDisabled }),
        triage,
        'hello',
        {},
        tracking,
      );
      expect(analytics.response()).toMatchObject({
        llm_call_count: 2,
        total_input_tokens: 20,
        total_output_tokens: 8,
        usage_breakdown: expect.arrayContaining([
          expect.objectContaining({ agent_name: 'triage', model: nativeName, call_count: 1 }),
          expect.objectContaining({
            agent_name: 'orders',
            model: 'claude-haiku-4-5',
            call_count: 1,
          }),
        ]),
      });
      expect(analytics.named('ai_llm_response_received')).toHaveLength(2);
    },
  );

  it.each([
    { tracingDisabled: false, streamed: false },
    { tracingDisabled: true, streamed: false },
    { tracingDisabled: false, streamed: true },
    { tracingDisabled: true, streamed: true },
  ])(
    'counts only current responses after approval and a native to adapter handoff, tracingDisabled=$tracingDisabled streamed=$streamed',
    async ({ tracingDisabled, streamed }) => {
      const analytics = setup({ emitLlmCalls: true });
      const specialist = new Agent({
        name: 'orders',
        model: aisdk(
          new MockLanguageModelV4({
            provider: 'messages',
            modelId: 'claude-haiku-4-5',
            doGenerate: adapterTurn([{ type: 'text', text: 'done' }]),
            doStream: async () => ({
              stream: convertArrayToReadableStream([
                { type: 'text-start', id: '0' },
                { type: 'text-delta', id: '0', delta: 'done' },
                { type: 'text-end', id: '0' },
                {
                  type: 'finish',
                  finishReason: { unified: 'stop', raw: 'end_turn' },
                  usage: adapterUsage,
                },
              ]),
            }),
          }),
        ) as Model,
      });
      const approval = tool({
        name: 'approve_order',
        description: 'Approve order',
        parameters: z.object({}),
        needsApproval: true,
        execute: () => 'approved',
      });
      const nativeName = 'gpt-4o-mini';
      llm.reset();
      const handoffResponse = nativeToolResponse('handoff-native', 'transfer_to_orders', 20);
      llm.script(
        'openai.responses',
        { json: nativeToolResponse('approval-native', 'approve_order') },
        streamed
          ? {
              sse: [
                {
                  event: 'response.completed',
                  data: {
                    type: 'response.completed',
                    sequence_number: 0,
                    response: handoffResponse,
                  },
                },
              ],
            }
          : { json: handoffResponse },
      );
      const agent = new Agent({
        name: 'triage',
        model: nativeName,
        tools: [approval],
        handoffs: [specialist],
      });
      const runner = new Runner({
        modelProvider: new OpenAIProvider({ apiKey: 'test', baseURL: llm.openaiBaseUrl }),
        tracingDisabled,
      });
      await aiInteraction(tracking, async () => {
        const paused = await trackedRun(runner, agent, 'hello');
        expect(paused.interruptions).toHaveLength(1);
        paused.state.approve(paused.interruptions[0]!);
        if (streamed) {
          const resumed = await trackedRunStreamed(runner, agent, paused.state);
          await resumed.completed;
        } else await trackedRun(runner, agent, paused.state);
      });
      expect(analytics.response()).toMatchObject({
        llm_call_count: 3,
        total_input_tokens: 40,
        total_output_tokens: 16,
      });
      const calls = analytics.named('ai_llm_response_received');
      expect(calls).toHaveLength(3);
      expect(calls.map((call) => call.properties.response_id)).not.toContain('FAKE_ID');
      expect(calls.map((call) => call.properties.model).sort()).toEqual(
        [nativeName, nativeName, 'claude-haiku-4-5'].sort(),
      );
    },
  );

  it.each([false, true])(
    'keeps native context usage before adapter tool success and provider failure, tracingDisabled=%s',
    async (tracingDisabled) => {
      const analytics = setup({ emitLlmCalls: true, toolBreakdown: true });
      const error = new Error('provider failed');
      let calls = 0;
      const adapter = aisdk(
        new MockLanguageModelV4({
          provider: 'messages',
          modelId: 'claude-haiku-4-5',
          doGenerate: async () => {
            if (calls++) throw error;
            return adapterTurn([
              { type: 'tool-call', toolCallId: 'lookup-1', toolName: 'lookup', input: '{}' },
            ]);
          },
        }),
      ) as Model;
      const specialist = new Agent({ name: 'orders', model: adapter, tools: [lookup()] });
      const nativeName = 'gpt-4o-mini';
      llm.reset();
      llm.script('openai.responses', {
        json: nativeToolResponse('native-before-error', 'transfer_to_orders'),
      });
      const agent = new Agent({ name: 'triage', model: nativeName, handoffs: [specialist] });
      await expect(
        trackedRun(
          new Runner({
            modelProvider: new OpenAIProvider({ apiKey: 'test', baseURL: llm.openaiBaseUrl }),
            tracingDisabled,
          }),
          agent,
          'hello',
          {},
          tracking,
        ),
      ).rejects.toBe(error);
      expect(analytics.response()).toMatchObject({
        llm_call_count: 3,
        total_input_tokens: 20,
        total_output_tokens: 8,
        total_cached_input_tokens: 6,
      });
      const events = analytics.named('ai_llm_response_received');
      expect(events).toHaveLength(3);
      expect(events.filter((call) => call.properties.model === 'claude-haiku-4-5')).toHaveLength(2);
      expect(events.map((call) => call.properties.response_id)).not.toContain('FAKE_ID');
    },
  );

  it.each([
    { tracingDisabled: false, responseIds: false, traceIncludeSensitiveData: true },
    { tracingDisabled: true, responseIds: false, traceIncludeSensitiveData: true },
    { tracingDisabled: false, responseIds: true, traceIncludeSensitiveData: true },
    { tracingDisabled: true, responseIds: true, traceIncludeSensitiveData: true },
    { tracingDisabled: false, responseIds: true, traceIncludeSensitiveData: false },
  ])(
    'counts aisdk tool turns once with $tracingDisabled tracingDisabled and $responseIds responseIds',
    async ({ tracingDisabled, responseIds, traceIncludeSensitiveData }) => {
      const analytics = setup();
      const usage = {
        inputTokens: { total: 10, noCache: 7, cacheRead: 3, cacheWrite: 0 },
        outputTokens: { total: 4, text: 4, reasoning: 0 },
      };
      const mock = new MockLanguageModelV4({
        provider: 'messages',
        modelId: 'claude-haiku-4-5',
        doGenerate: [
          {
            content: [
              { type: 'tool-call', toolCallId: 'lookup-1', toolName: 'lookup', input: '{}' },
            ],
            finishReason: { unified: 'tool-calls', raw: 'tool_use' },
            usage,
            warnings: [],
            ...(responseIds ? { response: { id: 'anthropic-1' } } : {}),
          },
          {
            content: [{ type: 'text', text: 'done' }],
            finishReason: { unified: 'stop', raw: 'end_turn' },
            usage,
            warnings: [],
            ...(responseIds ? { response: { id: 'anthropic-2' } } : {}),
          },
        ],
      });
      const agent = new Agent({
        name: 'triage',
        // The extension's rawUsage declaration is incompatible with exactOptionalPropertyTypes.
        model: aisdk(mock) as Model,
        tools: [
          tool({
            name: 'lookup',
            description: 'Look up',
            parameters: z.object({}),
            execute: () => 'found',
          }),
        ],
      });
      const result = await trackedRun(
        new Runner({ tracingDisabled, traceIncludeSensitiveData }),
        agent,
        'hello',
        {},
        tracking,
      );
      expect(result.finalOutput).toBe('done');
      expect(mock.doGenerateCalls).toHaveLength(2);
      expect(analytics.response()).toMatchObject({
        llm_call_count: 2,
        primary_model: 'claude-haiku-4-5',
        total_input_tokens: 20,
        total_output_tokens: 8,
        total_cached_input_tokens: 6,
        tool_call_count: 1,
        usage_breakdown: [
          { model: 'claude-haiku-4-5', call_count: 2, input_tokens: 20, output_tokens: 8 },
        ],
      });
      expect(analytics.response().usage_breakdown).toHaveLength(1);
    },
  );

  it.each([false, true])(
    'names a streamed aisdk response with tracingDisabled=%s',
    async (tracingDisabled) => {
      const analytics = setup();
      const model = aisdk(
        new MockLanguageModelV4({
          provider: 'messages',
          modelId: 'claude-haiku-4-5',
          doStream: async () => ({
            stream: convertArrayToReadableStream([
              { type: 'text-start', id: 'text-1' },
              { type: 'text-delta', id: 'text-1', delta: 'done' },
              { type: 'text-end', id: 'text-1' },
              {
                type: 'finish',
                finishReason: { unified: 'stop', raw: 'end_turn' },
                usage: {
                  inputTokens: { total: 10, noCache: 10, cacheRead: 0, cacheWrite: 0 },
                  outputTokens: { total: 4, text: 4, reasoning: 0 },
                },
              },
            ]),
          }),
        }),
      ) as Model;
      const result = await trackedRunStreamed(
        new Runner({ model, tracingDisabled }),
        new Agent({ name: 'triage' }),
        'hello',
        {},
        tracking,
      );
      await result.completed;
      expect(analytics.response()).toMatchObject({
        llm_call_count: 1,
        primary_model: 'claude-haiku-4-5',
        total_input_tokens: 10,
        total_output_tokens: 4,
        usage_breakdown: [{ model: 'claude-haiku-4-5', call_count: 1 }],
      });
      expect(analytics.response().usage_breakdown).toHaveLength(1);
    },
  );

  it('tracks a single agent run with usage and agent attribution', async () => {
    const analytics = setup({ captureContent: true, toolBreakdown: true });
    const agent = new Agent({ name: 'triage', instructions: 'Help' });
    const result = await trackedRun(
      runner(new ScriptedModel([response('resp-1', [assistantMessage('done')])])),
      agent,
      'hello',
      {},
      tracking,
    );

    expect(result.finalOutput).toBe('done');
    expect(analytics.one('ai_user_prompt_created').properties.prompt_text).toBe('hello');
    expect(analytics.response()).toMatchObject({
      conversation_id: 'conversation-1',
      response_status: 'success',
      response_text: 'done',
      llm_call_count: 1,
      total_input_tokens: 10,
      total_output_tokens: 4,
      total_cached_input_tokens: 3,
      usage_breakdown: [{ agent_name: 'triage', call_count: 1 }],
    });
    expect(analytics.integrations()).toEqual(['openai-agents', 'openai-agents']);
  });

  it('runs untracked, with a warning, when tracking cannot start', async () => {
    const analytics = setup();
    const agent = new Agent({ name: 'triage', instructions: 'Help' });
    const broken = { interaction: {} } as unknown as typeof tracking;
    const result = await trackedRun(
      runner(new ScriptedModel([response('resp-1', [assistantMessage('done')])])),
      agent,
      'hello',
      {},
      broken,
    );
    expect(result.finalOutput).toBe('done');
    expect(analytics.events).toEqual([]);
    const streamed = await trackedRunStreamed(
      runner(new ScriptedModel([response('resp-2', [assistantMessage('done')])])),
      agent,
      'hello',
      {},
      broken,
    );
    await streamed.completed;
    expect(analytics.events).toEqual([]);
  });

  it('supports resumed RunState input, structured output, and all cached-token detail entries', async () => {
    const analytics = setup({ captureContent: true });
    const agent = new Agent({
      name: 'resumed',
      instructions: 'Help',
      outputType: z.object({ answer: z.string() }),
    });
    const state = new RunState(new RunContext(), 'original prompt', agent, 10);
    const usage = new Usage({
      requests: 1,
      inputTokens: 10,
      outputTokens: 4,
      inputTokensDetails: [{ cached_tokens: 2 }, { cached_tokens: 3 }],
    });

    const result = await trackedRun(
      runner(
        new ScriptedModel([response('resp-state', [assistantMessage('{"answer":"done"}')], usage)]),
      ),
      agent,
      state,
      {},
      tracking,
    );

    expect(result.finalOutput).toEqual({ answer: 'done' });
    expect(analytics.one('ai_user_prompt_created').properties).not.toHaveProperty('prompt_text');
    expect(analytics.response()).toMatchObject({ total_cached_input_tokens: 5 });
    expect(analytics.response()).not.toHaveProperty('response_text');
  });

  it('deduplicates a response already reported by another OpenAI integration', async () => {
    const analytics = setup();
    const agent = new Agent({ name: 'triage', instructions: 'Help' });

    await aiInteraction(tracking, async (interaction) => {
      interaction.recordCall({
        integration: 'openai',
        provider: 'openai',
        responseId: 'resp-deduped',
        model: 'gpt-test',
        inputTokens: 10,
        outputTokens: 4,
      });
      await trackedRun(
        runner(new ScriptedModel([response('resp-deduped', [assistantMessage('done')])])),
        agent,
        'hello',
      );
    });

    expect(analytics.response()).toMatchObject({
      llm_call_count: 1,
      total_input_tokens: 10,
      total_output_tokens: 4,
      usage_breakdown: [expect.objectContaining({ agent_name: 'triage', call_count: 1 })],
    });
  });

  it.each([
    ['Chat Completions', false, 'gpt-test-cache'],
    ['Responses', true, 'gpt-test-cache'],
    ['Chat Completions fine-tuned', false, 'ft:gpt-4o-mini:org:test'],
    ['Responses fine-tuned', true, 'ft:gpt-4o-mini:org:test'],
  ] as const)('tracks the real %s model adapter', async (_name, useResponses, modelName) => {
    const analytics = setup();
    const provider = new OpenAIProvider({
      apiKey: 'test',
      baseURL: llm.openaiBaseUrl,
      useResponses,
    });
    const agent = new Agent({ name: 'support', instructions: 'Help', model: modelName });

    try {
      await trackedRun(
        new Runner({ modelProvider: provider, tracingDisabled: false }),
        agent,
        'hello',
        {},
        tracking,
      );
    } finally {
      await provider.close();
    }

    expect(analytics.response()).toMatchObject({
      response_status: 'success',
      // The agent's configured model name, in both SDKs.
      primary_model: modelName,
      primary_provider: 'openai',
      llm_call_count: 1,
      usage_breakdown: [expect.objectContaining({ agent_name: 'support', call_count: 1 })],
    });
    // Chat Completions spans carry the raw prompt_tokens/completion_tokens usage shape.
    expect(analytics.response().total_input_tokens).toBeGreaterThan(0);
    expect(analytics.response().total_output_tokens).toBeGreaterThan(0);
  });

  it('attributes calls after a handoff to the specialist', async () => {
    const analytics = setup();
    const specialist = new Agent({ name: 'orders', instructions: 'Handle orders' });
    const triage = new Agent({ name: 'triage', instructions: 'Route', handoffs: [specialist] });
    const handoffName = `transfer_to_${specialist.name}`;
    const model = new ScriptedModel([
      response('resp-h1', [functionCall(handoffName, '{}', { callId: 'handoff-1' })]),
      response('resp-h2', [assistantMessage('order found')]),
    ]);

    await trackedRun(runner(model), triage, 'where is order 123?', {}, tracking);

    expect(analytics.response()).toMatchObject({
      llm_call_count: 2,
      usage_breakdown: expect.arrayContaining([
        expect.objectContaining({ agent_name: 'triage', call_count: 1 }),
        expect.objectContaining({ agent_name: 'orders', call_count: 1 }),
      ]),
    });
  });

  it('records function tools and agents-as-tools with the invoking agent', async () => {
    const analytics = setup({ toolBreakdown: true });
    const lookup = tool({
      name: 'lookup_order',
      description: 'Look up an order',
      parameters: { type: 'object', properties: {}, additionalProperties: false, required: [] },
      execute: () => 'shipped',
    });
    const specialist = new Agent({ name: 'orders', instructions: 'Answer order questions' });
    const specialistTool = specialist.asTool({
      toolName: 'ask_orders',
      toolDescription: 'Ask orders',
    });
    const agent = new Agent({
      name: 'triage',
      instructions: 'Help',
      tools: [lookup, specialistTool],
    });
    const model = new ScriptedModel([
      response('resp-t1', [functionCall('lookup_order', '{}', { callId: 'call-1' })]),
      response('resp-t2', [functionCall('ask_orders', '{}', { callId: 'call-2' })]),
      response('resp-t3', [assistantMessage('done')]),
    ]);

    await trackedRun(runner(model), agent, 'help', {}, tracking);

    expect(analytics.response()).toMatchObject({
      tool_call_count: 2,
      tool_breakdown: expect.arrayContaining([
        expect.objectContaining({ tool_name: 'lookup_order', call_count: 1 }),
        expect.objectContaining({ tool_name: 'ask_orders', call_count: 1 }),
      ]),
    });
  });

  it('puts token usage on model-call spans only, never on run or turn spans', async () => {
    const analytics = setup({ emitSpans: true });
    setTraceProcessors([registerOpenAIAgentsTracing()]);
    const scripted = (...contents: object[]) =>
      aisdk(
        new MockLanguageModelV4({
          modelId: 'gpt-test',
          doGenerate: contents.map((content) => ({
            content: [content],
            finishReason: { unified: 'stop', raw: 'stop' },
            usage: {
              inputTokens: { total: 10, noCache: 10, cacheRead: 0, cacheWrite: 0 },
              outputTokens: { total: 4, text: 4, reasoning: 0 },
            },
            warnings: [],
          })) as never,
        }),
      ) as Model;
    const answer = { type: 'text', text: 'done' };
    const call = { type: 'tool-call', toolCallId: 'c1', toolName: 'ask_orders' };
    const specialist = new Agent({ name: 'orders', model: scripted(answer) });
    const agent = new Agent({
      name: 'triage',
      model: scripted({ ...call, input: '{"input":"hi"}' }, answer),
      tools: [specialist.asTool({ toolName: 'ask_orders', toolDescription: 'Ask orders' })],
    });

    await trackedRun(new Runner({ tracingDisabled: false }), agent, 'help', {}, tracking);

    const spans = analytics
      .named('ai_otel_span')
      .map((e) => e.properties.gen_ai as Record<string, unknown>);
    const usage = (operation: string) =>
      spans
        .filter((s) => s.operation_name === operation)
        .map((s) => [s.input_tokens, s.output_tokens]);
    expect(usage('chat')).toEqual([
      [10, 4],
      [10, 4],
      [10, 4],
    ]);
    expect(usage('invoke_agent').length).toBeGreaterThan(0);
    expect(usage('invoke_agent').flat().filter(Boolean)).toEqual([]);
    expect(analytics.response()).toMatchObject({ llm_call_count: 3, total_input_tokens: 30 });
  });

  it('keeps token usage in the trace without sensitive trace data', async () => {
    const analytics = setup({ emitSpans: true });
    setTraceProcessors([registerOpenAIAgentsTracing()]);
    const openAIClient = new OpenAI({ apiKey: 'test', baseURL: llm.openaiBaseUrl });
    const modelProvider = new OpenAIProvider({ openAIClient, useResponses: true });
    const plain = new Runner({
      modelProvider,
      tracingDisabled: false,
      traceIncludeSensitiveData: false,
    });

    await trackedRun(plain, new Agent({ name: 'a', model: 'gpt-test' }), 'help', {}, tracking);

    const tokens = Object.fromEntries(
      analytics
        .named('ai_otel_span')
        .map((e) => [
          e.properties.span_name,
          (e.properties.gen_ai as Record<string, unknown>).input_tokens,
        ]),
    );
    // Older versions put usage on the response span here too.
    expect(tokens.response ?? tokens['Agent workflow']).toBe(
      analytics.response().total_input_tokens,
    );
  });

  it.each([
    'tool',
    'guardrail',
    'instructions',
    'direct call',
    'scoped direct call',
    'direct call, model resolved in the callback',
  ])('keeps run totals when only another model call reports usage: %s', async (place) => {
    const analytics = setup({ emitSpans: true });
    setTraceProcessors([registerOpenAIAgentsTracing()]);
    const openAIClient = new OpenAI({ apiKey: 'test', baseURL: llm.openaiBaseUrl });
    const traced = await new OpenAIProvider({ openAIClient }).getModel('gpt-test');
    const specialist = new Agent({ name: 'orders', model: traced });
    // ScriptedModel creates no model-call spans.
    const model = new ScriptedModel([
      ...(place === 'tool'
        ? [response('resp-n1', [functionCall('ask_orders', '{"input":"hi"}', { callId: 'c1' })])]
        : []),
      response('resp-n2', [assistantMessage('done')]),
    ]);
    const nested = runner(model);
    const check = {
      name: 'check',
      execute: async () => {
        await nested.run(specialist, 'hi');
        return { outputInfo: {}, tripwireTriggered: false };
      },
    };
    const direct = async () => {
      const helper = place.includes('resolved')
        ? await new OpenAIProvider({ openAIClient }).getModel('gpt-test')
        : traced;
      await helper.getResponse({
        input: 'hi',
        modelSettings: {},
        tools: [],
        outputType: 'text',
        handoffs: [],
        tracing: true,
      });
      return 'Help';
    };
    const agent = new Agent({
      name: 'triage',
      ...(place === 'tool' && {
        tools: [specialist.asTool({ toolName: 'ask_orders', toolDescription: 'Ask orders' })],
      }),
      ...(place === 'guardrail' && { inputGuardrails: [check] }),
      ...(place === 'instructions' && {
        instructions: async () => (await nested.run(specialist, 'hi')).finalOutput ?? '',
      }),
      ...(place.startsWith('direct call') && { instructions: direct }),
      ...(place === 'scoped direct call' && {
        instructions: () => aiInteraction({ userId: 'helper' }, direct),
      }),
    });

    await trackedRun(nested, agent, 'help', {}, tracking);

    const inputs = (name: string) =>
      analytics
        .named('ai_otel_span')
        .filter((e) => e.properties.span_name === name)
        .map((e) => (e.properties.gen_ai as Record<string, unknown>).input_tokens);
    expect(inputs('response').filter(Boolean)).toHaveLength(1);
    // Older versions have no run span.
    if (inputs('Agent workflow').length)
      expect(inputs('Agent workflow').filter(Boolean)).toHaveLength(1);
  });

  it('leaves direct calls to a custom model as they are', async () => {
    setup();
    class Custom implements Model {
      async getResponse(..._args: unknown[]) {
        return response('resp-c', [assistantMessage('done')]);
      }
      async *getStreamedResponse(..._args: unknown[]): AsyncGenerator<never, never> {
        try {
          yield 'first' as never;
        } catch (error) {
          yield error as never;
        }
        return 'last' as never;
      }
    }
    const helper = new Custom();
    const direct = async () => {
      expect((await helper.getResponse()).responseId).toBe('resp-c');
      const stream = helper.getStreamedResponse();
      expect(stream[Symbol.asyncIterator]()).toBe(stream);
      expect(await stream.next()).toEqual({ done: false, value: 'first' });
      expect(await stream.throw('oops')).toEqual({ done: false, value: 'oops' });
      expect(await stream.return('end' as never)).toEqual({ done: true, value: 'end' });
      return 'Help';
    };
    const agent = new Agent({ name: 'triage', model: new Custom(), instructions: direct });

    const result = await trackedRun(new Runner(), agent, 'help', {}, tracking);

    expect(result.finalOutput).toBe('done');
    await direct();
  });

  it.each([false, true])(
    'reports usage once with a provider of ready-made models (streamed: %s)',
    async (stream) => {
      const analytics = setup({ emitSpans: true });
      setTraceProcessors([registerOpenAIAgentsTracing()]);
      const openAIClient = new OpenAI({ apiKey: 'test', baseURL: llm.openaiBaseUrl });
      const model = await new OpenAIProvider({ openAIClient }).getModel('gpt-test');
      const ready = new Runner({ modelProvider: { getModel: () => model } });
      const agent = new Agent({ name: 'triage', model: 'gpt-test' });

      if (stream) {
        const result = await trackedRunStreamed(ready, agent, 'help', {}, tracking);
        for await (const _ of result);
        await result.completed;
      } else await trackedRun(ready, agent, 'help', {}, tracking);

      const withUsage = analytics
        .named('ai_otel_span')
        .filter((e) => (e.properties.gen_ai as Record<string, unknown>).input_tokens)
        .map((e) => e.properties.span_name);
      expect(withUsage).toEqual(['response']);
    },
  );

  it('maps guardrail trips and provider errors to run status', async () => {
    const analytics = setup();
    const blocked = new Agent({
      name: 'guarded',
      instructions: 'Help',
      inputGuardrails: [
        {
          name: 'blocked input',
          execute: async () => ({ outputInfo: {}, tripwireTriggered: true }),
        },
      ],
    });

    await expect(
      trackedRun(runner(new ScriptedModel()), blocked, 'blocked', {}, tracking),
    ).rejects.toBeInstanceOf(InputGuardrailTripwireTriggered);
    expect(analytics.response()).toMatchObject({
      response_status: 'error',
      error_type: 'guardrail_trip',
      llm_call_count: 0,
    });

    const second = setup();
    const failing = new Agent({ name: 'failing', instructions: 'Help' });
    const error = Object.assign(new Error('rate limited'), { status: 429 });
    await expect(
      trackedRun(runner(new ScriptedModel([modelError(error)])), failing, 'hello', {}, tracking),
    ).rejects.toBe(error);
    expect(second.response()).toMatchObject({ response_status: 'error', error_type: 'rate_limit' });
  });

  it('tracks streamed runs, sessions, first-token timing, and model fallback', async () => {
    const analytics = setup();
    const agent = new Agent({
      name: 'streamer',
      instructions: 'Help',
      model: 'gpt-stream-fallback',
    });
    const session = {
      getSessionId: async () => 'session-42',
      getItems: async () => [],
      addItems: async () => {},
      popItem: async () => undefined,
      clearSession: async () => {},
    };
    const stream = await trackedRunStreamed(
      new Runner({
        modelProvider: new NamedModelProvider(
          new ScriptedModel([
            responseWithoutProviderData('resp-stream', [assistantMessage('streamed')]),
          ]),
          'gpt-stream-fallback',
        ),
        tracingDisabled: false,
      }),
      agent,
      'hello',
      { session },
      { userId: 'user-1' },
    );
    for await (const _event of stream) {
      // Consume the SDK stream to completion.
    }
    await stream.completed;
    await new Promise((resolve) => setImmediate(resolve));
    expect(analytics.response()).toMatchObject({
      conversation_id: 'session-42',
      primary_model: 'gpt-stream-fallback',
      llm_call_count: 1,
      usage_breakdown: [expect.objectContaining({ model: 'gpt-stream-fallback' })],
    });
    expect(analytics.response().time_to_first_token_ms).toEqual(expect.any(Number));
  });

  it('keeps a joined streamed interaction open until delayed consumption completes', async () => {
    const analytics = setup();
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    async function* delayedStream(): AsyncGenerator<StreamEvent> {
      yield { type: 'response_started' };
      await gate;
      yield { type: 'output_text_delta', delta: 'joined' };
      yield {
        type: 'response_done',
        response: {
          id: 'resp-joined-stream',
          usage: { inputTokens: 10, outputTokens: 4, totalTokens: 14 },
          output: [assistantMessage('joined')],
          providerData: { model: 'gpt-test-2026-01-01' },
        },
      };
    }
    const agent = new Agent({ name: 'streamer', instructions: 'Help' });

    const stream = await aiInteraction(tracking, () =>
      trackedRunStreamed(runner(new ScriptedModel([modelStream(delayedStream())])), agent, 'hello'),
    );
    expect(analytics.named('ai_response_received')).toHaveLength(0);

    release();
    for await (const _event of stream) {
      // Consume after the aiInteraction callback has returned.
    }
    await stream.completed;
    await new Promise((resolve) => setImmediate(resolve));

    expect(analytics.response()).toMatchObject({
      llm_call_count: 1,
      total_input_tokens: 10,
      total_output_tokens: 4,
    });
  });

  it('finalizes owned streamed runs as cancelled when iteration stops early', async () => {
    const analytics = setup();
    const agent = new Agent({ name: 'streamer', instructions: 'Help' });
    const stream = await trackedRunStreamed(
      runner(new ScriptedModel([response('resp-cancelled', [assistantMessage('cancelled')])])),
      agent,
      'hello',
      {},
      tracking,
    );

    for await (const _event of stream) break;
    await new Promise((resolve) => setImmediate(resolve));

    expect(analytics.response()).toMatchObject({
      response_status: 'cancelled',
      error_type: 'cancelled',
    });
  });

  it('records hosted tool-search calls in tool accounting', async () => {
    const analytics = setup({ toolBreakdown: true });
    const agent = new Agent({
      name: 'searcher',
      instructions: 'Search for tools.',
      tools: [toolSearchTool({ execution: 'client' })],
    });
    const output = [
      {
        type: 'tool_search_call' as const,
        id: 'tool-search-1',
        callId: 'tool-search-call-1',
        arguments: { query: 'orders' },
        execution: 'client' as const,
        status: 'completed',
      },
      {
        type: 'tool_search_output' as const,
        id: 'tool-search-output-1',
        callId: 'tool-search-call-1',
        tools: [{ name: 'lookup_order' }],
        execution: 'client' as const,
        status: 'completed',
      },
      assistantMessage('done'),
    ] as ModelResponse['output'];

    await trackedRun(
      runner(new ScriptedModel([response('resp-search', output)])),
      agent,
      'hello',
      {},
      tracking,
    );

    expect(analytics.response()).toMatchObject({
      tool_call_count: 1,
      tool_breakdown: [expect.objectContaining({ tool_name: 'tool_search', call_count: 1 })],
    });
  });
  it.each([
    ['Chat Completions', false],
    ['Responses', true],
  ] as const)(
    'counts each %s call once when the OpenAI client is also wrapped',
    async (_name, useResponses) => {
      const analytics = setup();
      llm.reset();
      const client = wrapOpenAI(new OpenAI({ apiKey: 'test', baseURL: llm.openaiBaseUrl }));
      const agent = new Agent({ name: 'support', instructions: 'Help', model: 'gpt-test' });

      await trackedRun(
        new Runner({ modelProvider: new OpenAIProvider({ openAIClient: client, useResponses }) }),
        agent,
        'hello',
        {},
        tracking,
      );

      expect(analytics.response()).toMatchObject({
        llm_call_count: 1,
        usage_breakdown: [expect.objectContaining({ agent_name: 'support', call_count: 1 })],
      });
    },
  );

  it('records a provider error once when the OpenAI client is also wrapped', async () => {
    const analytics = setup();
    llm.reset();
    llm.script('openai.responses', { status: 500, json: { error: { message: 'boom' } } });
    const client = wrapOpenAI(
      new OpenAI({ apiKey: 'test', baseURL: llm.openaiBaseUrl, maxRetries: 0 }),
    );
    const agent = new Agent({ name: 'support', instructions: 'Help', model: 'gpt-test' });

    await expect(
      trackedRun(
        new Runner({ modelProvider: new OpenAIProvider({ openAIClient: client }) }),
        agent,
        'hello',
        {},
        tracking,
      ),
    ).rejects.toThrow();

    expect(analytics.response()).toMatchObject({
      response_status: 'error',
      error_type: 'api_error',
      llm_call_count: 1,
    });
  });

  it('does not record calls a wrapped client already reported again when a later call fails (tracing off)', async () => {
    const analytics = setup();
    llm.reset();
    llm.script(
      'openai.responses',
      {
        json: {
          id: 'resp_w1',
          object: 'response',
          created_at: 1,
          status: 'completed',
          model: 'gpt-test',
          output: [
            {
              type: 'function_call',
              id: 'fc_w1',
              call_id: 'call_w1',
              name: 'lookup_order',
              arguments: '{}',
              status: 'completed',
            },
          ],
          usage: { input_tokens: 30, output_tokens: 5, total_tokens: 35 },
        },
      },
      { status: 500, json: { error: { message: 'boom' } } },
    );
    const client = wrapOpenAI(
      new OpenAI({ apiKey: 'test', baseURL: llm.openaiBaseUrl, maxRetries: 0 }),
    );
    const lookup = tool({
      name: 'lookup_order',
      description: 'Look up an order',
      parameters: { type: 'object', properties: {}, additionalProperties: false, required: [] },
      execute: () => 'shipped',
    });
    const agent = new Agent({
      name: 'support',
      instructions: 'Help',
      model: 'gpt-test',
      tools: [lookup],
    });
    await expect(
      trackedRun(
        new Runner({
          modelProvider: new OpenAIProvider({ openAIClient: client }),
          tracingDisabled: true,
        }),
        agent,
        'hello',
        {},
        tracking,
      ),
    ).rejects.toThrow();
    expect(analytics.response()).toMatchObject({
      response_status: 'error',
      llm_call_count: 2,
      total_input_tokens: 30,
    });
  });

  it('leaves calls before a handoff unattributed and unpriced when a later call fails (tracing off)', async () => {
    const analytics = setup({
      emitLlmCalls: true,
      prices: { 'model-b': { inputPerMtok: 1, outputPerMtok: 1 } },
    });
    const specialist = new Agent({ name: 'specialist', instructions: 'Help', model: 'model-b' });
    const triage = new Agent({
      name: 'triage',
      instructions: 'Route',
      model: 'model-a',
      handoffs: [specialist],
    });
    const error = Object.assign(new Error('rate limited'), { status: 429 });
    const models: Record<string, Model> = {
      'model-a': new ScriptedModel([
        response('resp-h1', [functionCall('transfer_to_specialist', '{}', { callId: 'call-h1' })]),
      ]),
      'model-b': new ScriptedModel([modelError(error)]),
    };
    const provider: ModelProvider = { getModel: (name?: string) => models[name ?? '']! };
    await expect(
      trackedRun(
        new Runner({ modelProvider: provider, tracingDisabled: true }),
        triage,
        'hello',
        {},
        tracking,
      ),
    ).rejects.toBe(error);
    const [earlier] = analytics.named('ai_llm_response_received').map((e) => e.properties);
    expect(earlier).toMatchObject({ input_tokens: 10, model: null });
    expect(earlier).not.toHaveProperty('agent_name');
    expect(earlier).not.toHaveProperty('cost_usd');
    expect(analytics.response()).toMatchObject({ llm_call_count: 2, total_input_tokens: 10 });
  });

  it('keeps the reasoning tokens of calls before a failed one (tracing off)', async () => {
    const analytics = setup();
    const lookup = tool({
      name: 'lookup_order',
      description: 'Look up an order',
      parameters: { type: 'object', properties: {}, additionalProperties: false, required: [] },
      execute: () => 'shipped',
    });
    const agent = new Agent({ name: 'triage', instructions: 'Help', tools: [lookup] });
    const error = Object.assign(new Error('rate limited'), { status: 429 });
    const model = new ScriptedModel([
      response(
        'resp-r1',
        [functionCall('lookup_order', '{}', { callId: 'call-r1' })],
        new Usage({
          requests: 1,
          inputTokens: 10,
          outputTokens: 4,
          outputTokensDetails: [{ reasoning_tokens: 2 }],
        }),
      ),
      modelError(error),
    ]);
    await expect(
      trackedRun(new Runner({ model, tracingDisabled: true }), agent, 'hello', {}, tracking),
    ).rejects.toBe(error);
    expect(analytics.response()).toMatchObject({
      total_input_tokens: 10,
      total_reasoning_tokens: 2,
    });
  });

  it("keeps a failed streamed response's usage when the caller only awaits completion", async () => {
    const analytics = setup({ emitLlmCalls: true });
    llm.reset();
    const body = (status: string, usage: unknown) => ({
      id: 'resp_c1',
      object: 'response',
      created_at: 1,
      status,
      model: 'gpt-test',
      output: [],
      usage,
      error: status === 'failed' ? { code: 'server_error', message: 'boom' } : null,
    });
    llm.script('openai.responses', {
      sse: [
        {
          event: 'response.created',
          data: {
            type: 'response.created',
            sequence_number: 0,
            response: body('in_progress', null),
          },
        },
        {
          event: 'response.failed',
          data: {
            type: 'response.failed',
            sequence_number: 1,
            response: body('failed', { input_tokens: 40, output_tokens: 3, total_tokens: 43 }),
          },
        },
      ],
    });
    const client = new OpenAI({ apiKey: 'test', baseURL: llm.openaiBaseUrl, maxRetries: 0 });
    const agent = new Agent({ name: 'support', instructions: 'Help', model: 'gpt-test' });
    const stream = await trackedRunStreamed(
      new Runner({
        modelProvider: new OpenAIProvider({ openAIClient: client }),
        tracingDisabled: false,
      }),
      agent,
      'hello',
      {},
      tracking,
    );
    await expect(stream.completed).rejects.toThrow();
    await new Promise((resolve) => setImmediate(resolve));
    expect(analytics.one('ai_llm_response_received').properties).toMatchObject({
      error_type: 'api_error',
      input_tokens: 40,
      output_tokens: 3,
    });
  });

  it('records a streamed failed response once when a wrapped client reported it (tracing off)', async () => {
    const analytics = setup();
    llm.reset();
    const body = (status: string, usage: unknown) => ({
      id: 'resp_wf1',
      object: 'response',
      created_at: 1,
      status,
      model: 'gpt-test',
      output: [],
      usage,
      error: status === 'failed' ? { code: 'server_error', message: 'boom' } : null,
    });
    llm.script('openai.responses', {
      sse: [
        {
          event: 'response.created',
          data: {
            type: 'response.created',
            sequence_number: 0,
            response: body('in_progress', null),
          },
        },
        {
          event: 'response.failed',
          data: {
            type: 'response.failed',
            sequence_number: 1,
            response: body('failed', { input_tokens: 40, output_tokens: 3, total_tokens: 43 }),
          },
        },
      ],
    });
    const client = wrapOpenAI(
      new OpenAI({ apiKey: 'test', baseURL: llm.openaiBaseUrl, maxRetries: 0 }),
    );
    const agent = new Agent({ name: 'support', instructions: 'Help', model: 'gpt-test' });
    const stream = await trackedRunStreamed(
      new Runner({
        modelProvider: new OpenAIProvider({ openAIClient: client }),
        tracingDisabled: true,
      }),
      agent,
      'hello',
      {},
      tracking,
    );
    await expect(
      (async () => {
        for await (const _event of stream);
        await stream.completed;
      })(),
    ).rejects.toThrow();
    await new Promise((resolve) => setImmediate(resolve));
    expect(analytics.response()).toMatchObject({
      response_status: 'error',
      error_type: 'api_error',
      llm_call_count: 1,
      total_input_tokens: 40,
    });
  });

  it('leaves the context fallback of several requests unpriced, keeping tokens and count (tracing off)', async () => {
    const analytics = setup({
      emitLlmCalls: true,
      prices: { 'gpt-test': { inputPerMtok: 1, outputPerMtok: 1 } },
    });
    const lookup = tool({
      name: 'lookup_order',
      description: 'Look up an order',
      parameters: { type: 'object', properties: {}, additionalProperties: false, required: [] },
      execute: () => 'shipped',
    });
    const agent = new Agent({
      name: 'triage',
      instructions: 'Help',
      model: 'gpt-test',
      tools: [lookup],
    });
    const error = Object.assign(new Error('rate limited'), { status: 429 });
    const model = new ScriptedModel([
      response('resp-m1', [functionCall('lookup_order', '{}', { callId: 'call-m1' })]),
      response('resp-m2', [functionCall('lookup_order', '{}', { callId: 'call-m2' })]),
      modelError(error),
    ]);
    await expect(
      trackedRun(
        new Runner({ modelProvider: { getModel: () => model }, tracingDisabled: true }),
        agent,
        'hello',
        {},
        tracking,
      ),
    ).rejects.toBe(error);
    const [aggregate] = analytics.named('ai_llm_response_received').map((e) => e.properties);
    expect(aggregate).toMatchObject({ input_tokens: 20 });
    expect(aggregate).not.toHaveProperty('cost_usd');
    expect(analytics.response()).toMatchObject({ llm_call_count: 3, total_input_tokens: 20 });
    expect(analytics.response()).not.toHaveProperty('total_cost_usd');
  });

  it.each([{ successful: false }, '{"successful":false}'])(
    'marks vendor failure output %j as failed',
    async (output) => {
      const analytics = setup({
        toolBreakdown: true,
        eventRules: { tools: { lookup_order: 'order_looked_up' } },
      });
      const lookup = tool({
        name: 'lookup_order',
        description: 'Look up',
        parameters: z.object({}),
        execute: () => output,
      });
      const agent = new Agent({ name: 'orders', tools: [lookup] });
      const model = new ScriptedModel([
        response('vendor-1', [functionCall('lookup_order', '{}', { callId: 'vendor-call' })]),
        response('vendor-2', [assistantMessage('done')]),
      ]);
      await trackedRun(runner(model), agent, 'help', {}, tracking);
      expect(analytics.one('order_looked_up').properties).toMatchObject({
        tool_status: 'error',
        error_type: 'api_error',
      });
      expect(analytics.response().tool_breakdown).toEqual([
        expect.objectContaining({ call_count: 1, error_count: 1, error_types: { api_error: 1 } }),
      ]);
    },
  );

  it('marks a function tool that threw as failed', async () => {
    const analytics = setup({ toolBreakdown: true });
    const failing = tool({
      name: 'lookup_order',
      description: 'Look up an order',
      parameters: { type: 'object', properties: {}, additionalProperties: false, required: [] },
      execute: () => {
        throw new Error('database down');
      },
    });
    const agent = new Agent({ name: 'orders', instructions: 'Help', tools: [failing] });
    const model = new ScriptedModel([
      response('resp-f1', [functionCall('lookup_order', '{}', { callId: 'call-f1' })]),
      response('resp-f2', [assistantMessage('sorry')]),
    ]);

    await trackedRun(runner(model), agent, 'help', {}, tracking);

    expect(analytics.response().tool_breakdown).toEqual([
      {
        agent_name: 'orders',
        tool_name: 'lookup_order',
        call_count: 1,
        error_count: 1,
        error_types: { api_error: 1 },
        duration_ms: expect.any(Number),
        measured_count: 1,
        max_duration_ms: expect.any(Number),
      },
    ]);
  });

  it('still counts every top-level call with Agents SDK tracing disabled', async () => {
    const analytics = setup();
    const lookup = tool({
      name: 'lookup_order',
      description: 'Look up an order',
      parameters: { type: 'object', properties: {}, additionalProperties: false, required: [] },
      execute: () => 'shipped',
    });
    const agent = new Agent({ name: 'triage', instructions: 'Help', tools: [lookup] });
    const model = new ScriptedModel([
      response('resp-d1', [functionCall('lookup_order', '{}', { callId: 'call-d1' })]),
      response('resp-d2', [assistantMessage('done')]),
    ]);

    await trackedRun(new Runner({ model, tracingDisabled: true }), agent, 'hello', {}, tracking);

    expect(analytics.response()).toMatchObject({ llm_call_count: 2, total_input_tokens: 20 });
  });

  it.each([
    [false, false],
    [true, false],
    [false, true],
    [true, true],
  ])(
    'keeps the calls before a model call that failed (streamed: %s, tracing disabled: %s)',
    async (streamed, tracingDisabled) => {
      const analytics = setup({ emitLlmCalls: true });
      const lookup = tool({
        name: 'lookup_order',
        description: 'Look up an order',
        parameters: { type: 'object', properties: {}, additionalProperties: false, required: [] },
        execute: () => 'shipped',
      });
      const agent = new Agent({ name: 'triage', instructions: 'Help', tools: [lookup] });
      const error = Object.assign(new Error('rate limited'), { status: 429 });
      const model = new ScriptedModel([
        response('resp-f1', [functionCall('lookup_order', '{}', { callId: 'call-f1' })]),
        modelError(error),
      ]);
      const run = new Runner({ model, tracingDisabled });
      if (streamed) {
        const stream = await trackedRunStreamed(run, agent, 'hello', {}, tracking);
        await expect(
          (async () => {
            for await (const _event of stream);
            await stream.completed;
          })(),
        ).rejects.toBe(error);
        await new Promise((resolve) => setImmediate(resolve));
      } else {
        await expect(trackedRun(run, agent, 'hello', {}, tracking)).rejects.toBe(error);
      }
      expect(
        analytics.named('ai_llm_response_received').map((e) => e.properties.error_type),
      ).toEqual([undefined, 'rate_limit']);
      expect(analytics.response()).toMatchObject({
        response_status: 'error',
        error_type: 'rate_limit',
        llm_call_count: 2,
        total_input_tokens: 10,
        total_output_tokens: 4,
      });
    },
  );

  it('reports a model call that failed in flight as the call failure: a failed response stays api_error', async () => {
    const analytics = setup({ emitLlmCalls: true });
    const agent = new Agent({ name: 'triage', instructions: 'Help' });
    // As the OpenAI Responses model raises for a failed or incomplete terminal response.
    const failed = new ModelBehaviorError(
      'ended with unsuccessful terminal state "response.failed"',
    );
    Object.defineProperty(failed, 'responseStarted', { value: true });
    await expect(
      trackedRun(runner(new ScriptedModel([modelError(failed)])), agent, 'hello', {}, tracking),
    ).rejects.toBe(failed);
    expect(analytics.one('ai_llm_response_received').properties.error_type).toBe('api_error');
    expect(analytics.response()).toMatchObject({
      response_status: 'error',
      error_type: 'api_error',
      llm_call_count: 1,
    });
  });

  it.each([false, true])(
    'reports an error raised with no model call in flight as app_error (streamed: %s)',
    async (streamed) => {
      const analytics = setup({ emitLlmCalls: true });
      const lookup = tool({
        name: 'lookup_order',
        description: 'Look up an order',
        parameters: { type: 'object', properties: {}, additionalProperties: false, required: [] },
        errorFunction: null,
        execute: () => {
          throw new Error('backend down');
        },
      });
      const agent = new Agent({ name: 'triage', instructions: 'Help', tools: [lookup] });
      const model = new ScriptedModel([
        response('resp-t1', [functionCall('lookup_order', '{}', { callId: 'call-t1' })]),
      ]);
      if (streamed) {
        const stream = await trackedRunStreamed(runner(model), agent, 'hello', {}, tracking);
        await expect(
          (async () => {
            for await (const _event of stream);
            await stream.completed;
          })(),
        ).rejects.toThrow();
        await new Promise((resolve) => setImmediate(resolve));
      } else {
        await expect(trackedRun(runner(model), agent, 'hello', {}, tracking)).rejects.toThrow();
      }
      expect(
        analytics.named('ai_llm_response_received').map((e) => e.properties.error_type),
      ).toEqual([undefined]);
      expect(analytics.response()).toMatchObject({
        response_status: 'error',
        error_type: 'app_error',
        llm_call_count: 1,
        total_input_tokens: 10,
      });
    },
  );

  it.each([
    [false, false],
    [true, false],
    [false, true],
    [true, true],
  ])(
    'fails a Chat Completions stream that ends without a finish_reason from 0.22 (tracing off: %s, wrapped client: %s)',
    async (tracingDisabled, wrapped) => {
      const analytics = setup({ emitLlmCalls: true });
      const chunk = (fields: Record<string, unknown>) =>
        `data: ${JSON.stringify({ id: 'chatcmpl-u1', object: 'chat.completion.chunk', created: 1, model: 'gpt-test', ...fields })}\n\n`;
      const body = [
        chunk({ choices: [{ index: 0, delta: { role: 'assistant', content: 'Hel' } }] }),
        chunk({
          choices: [],
          usage: { prompt_tokens: 30, completion_tokens: 6, total_tokens: 36 },
        }),
        'data: [DONE]\n\n',
      ].join('');
      // 0.22 checks for a finish_reason only on the official endpoint; fetch never leaves the process.
      const openai = new OpenAI({
        apiKey: 'test',
        baseURL: 'https://api.openai.com/v1',
        maxRetries: 0,
        fetch: () =>
          Promise.resolve(new Response(body, { headers: { 'content-type': 'text/event-stream' } })),
      });
      const client = wrapped ? wrapOpenAI(openai) : openai;
      const agent = new Agent({ name: 'support', instructions: 'Help', model: 'gpt-test' });
      const stream = await trackedRunStreamed(
        new Runner({
          modelProvider: new OpenAIProvider({ openAIClient: client, useResponses: false }),
          tracingDisabled,
        }),
        agent,
        'hello',
        {},
        tracking,
      );
      const run = (async () => {
        for await (const _event of stream);
        await stream.completed;
      })();
      const raises = agentsAtLeast('0.22.0');
      if (raises) await expect(run).rejects.toBeInstanceOf(ModelBehaviorError);
      else await run;
      await new Promise((resolve) => setImmediate(resolve));
      const call = analytics.one('ai_llm_response_received').properties;
      expect(call).toMatchObject({ input_tokens: 30, output_tokens: 6 });
      if (wrapped) {
        // The wrapped client's record of the stream as it ended wins over the run's failed call.
        expect(call).not.toHaveProperty('error_type');
        expect(call).not.toHaveProperty('finish_reason');
      } else
        expect(call).toMatchObject(
          raises ? { error_type: 'api_error' } : { finish_reason: 'stop' },
        );
      expect(analytics.response()).toMatchObject({
        response_status: raises ? 'error' : 'success',
        ...(raises ? { error_type: 'api_error' } : {}),
        llm_call_count: 1,
        total_input_tokens: 30,
        total_output_tokens: 6,
      });
    },
  );

  it('keeps the usage a streamed model call reported before it failed', async () => {
    const analytics = setup({ emitLlmCalls: true });
    const agent = new Agent({ name: 'triage', instructions: 'Help' });
    const error = Object.assign(new Error('rate limited'), { status: 429 });
    const model = new ScriptedModel([
      modelStreamResponder(async function* () {
        yield { type: 'response_started' };
        yield { type: 'output_text_delta', delta: 'Hel' };
        yield {
          type: 'model',
          event: {
            id: 'chatcmpl-a',
            object: 'chat.completion.chunk',
            choices: [],
            usage: {
              prompt_tokens: 30,
              completion_tokens: 6,
              total_tokens: 36,
              prompt_tokens_details: { cached_tokens: 4 },
            },
          },
        };
        throw error;
      }),
    ]);
    const stream = await trackedRunStreamed(runner(model), agent, 'hello', {}, tracking);
    await expect(
      (async () => {
        for await (const _event of stream);
        await stream.completed;
      })(),
    ).rejects.toBe(error);
    await new Promise((resolve) => setImmediate(resolve));
    expect(analytics.one('ai_llm_response_received').properties).toMatchObject({
      error_type: 'rate_limit',
      input_tokens: 30,
      output_tokens: 6,
      cached_input_tokens: 4,
    });
    expect(analytics.response()).toMatchObject({
      response_status: 'error',
      llm_call_count: 1,
      total_input_tokens: 30,
      total_output_tokens: 6,
    });
  });

  it.each([false, true])(
    'ends a run stopped at max turns as incomplete (streamed: %s)',
    async (streamed) => {
      const analytics = setup();
      const lookup = tool({
        name: 'lookup_order',
        description: 'Look up an order',
        parameters: { type: 'object', properties: {}, additionalProperties: false, required: [] },
        execute: () => 'shipped',
      });
      const agent = new Agent({ name: 'looper', instructions: 'Help', tools: [lookup] });
      const model = new ScriptedModel([
        response('resp-m1', [functionCall('lookup_order', '{}', { callId: 'call-m1' })]),
        response('resp-m2', [functionCall('lookup_order', '{}', { callId: 'call-m2' })]),
      ]);
      if (streamed) {
        const stream = await trackedRunStreamed(
          runner(model),
          agent,
          'help',
          { maxTurns: 1 },
          tracking,
        );
        await expect(
          (async () => {
            for await (const _event of stream);
            await stream.completed;
          })(),
        ).rejects.toBeInstanceOf(MaxTurnsExceededError);
        await new Promise((resolve) => setImmediate(resolve));
      } else {
        await expect(
          trackedRun(runner(model), agent, 'help', { maxTurns: 1 }, tracking),
        ).rejects.toBeInstanceOf(MaxTurnsExceededError);
      }
      expect(analytics.response()).toMatchObject({
        response_status: 'incomplete',
        error_type: 'max_turns',
      });
    },
  );

  it.each([false, true])(
    'pauses a run waiting for tool approval (streamed: %s)',
    async (streamed) => {
      const analytics = setup();
      const refund = tool({
        name: 'refund',
        description: 'Refund an order',
        parameters: { type: 'object', properties: {}, additionalProperties: false, required: [] },
        needsApproval: true,
        execute: () => 'refunded',
      });
      const agent = new Agent({ name: 'billing', instructions: 'Help', tools: [refund] });
      const model = new ScriptedModel([
        response('resp-a1', [functionCall('refund', '{}', { callId: 'call-a1' })]),
      ]);
      let interruptions: unknown[];
      if (streamed) {
        const stream = await trackedRunStreamed(runner(model), agent, 'refund', {}, tracking);
        for await (const _event of stream);
        await stream.completed;
        await new Promise((resolve) => setImmediate(resolve));
        interruptions = stream.interruptions;
      } else {
        interruptions = (await trackedRun(runner(model), agent, 'refund', {}, tracking))
          .interruptions;
      }
      expect(interruptions).toHaveLength(1);
      expect(analytics.response()).toMatchObject({
        response_status: 'paused',
        pause_reason: 'approval',
        llm_call_count: 1,
      });
      expect(analytics.response()).not.toHaveProperty('error_type');
    },
  );

  it("hints a paused outcome into the caller's interaction", async () => {
    const analytics = setup();
    const refund = tool({
      name: 'refund',
      description: 'Refund an order',
      parameters: { type: 'object', properties: {}, additionalProperties: false, required: [] },
      needsApproval: true,
      execute: () => 'refunded',
    });
    const agent = new Agent({ name: 'billing', instructions: 'Help', tools: [refund] });
    const model = new ScriptedModel([
      response('resp-a2', [functionCall('refund', '{}', { callId: 'call-a2' })]),
    ]);
    await aiInteraction(tracking, () => trackedRun(runner(model), agent, 'refund'));
    expect(analytics.response()).toMatchObject({
      response_status: 'paused',
      pause_reason: 'approval',
    });
  });

  it('reports the service tier and per-call billed server tools of each model response', async () => {
    const analytics = setup({ emitLlmCalls: true });
    const raw = {
      id: 'resp-tier',
      model: 'gpt-test-2026-01-01',
      status: 'completed',
      service_tier: 'flex',
      output: [
        { type: 'web_search_call', id: 'ws_1', status: 'completed' },
        { type: 'code_interpreter_call', id: 'ci_1', status: 'completed' },
        { type: 'function_call', id: 'fc_1', call_id: 'c1', name: 'f', arguments: '{}' },
      ],
    };
    const agent = new Agent({ name: 'searcher', instructions: 'Help' });
    await trackedRun(
      runner(
        new ScriptedModel([
          { ...response('resp-tier', [assistantMessage('done')]), providerData: raw },
        ]),
      ),
      agent,
      'hello',
      {},
      tracking,
    );
    expect(analytics.one('ai_llm_response_received').properties).toMatchObject({
      service_tier: 'flex',
      server_tool_call_count: 2,
    });
  });

  it('reads a string mcp_data on the function span as the MCP server', async () => {
    const analytics = setup({ toolBreakdown: true });
    const lookup = tool({
      name: 'lookup_order',
      description: 'Look up an order',
      parameters: { type: 'object', properties: {}, additionalProperties: false, required: [] },
      execute: () => {
        // The declared span type: `mcp_data?: string`.
        const span = getCurrentSpan();
        if (span?.spanData.type === 'function') span.spanData.mcp_data = 'docs';
        return 'shipped';
      },
    });
    const agent = new Agent({ name: 'orders', instructions: 'Help', tools: [lookup] });
    const model = new ScriptedModel([
      response('resp-ms1', [functionCall('lookup_order', '{}', { callId: 'call-ms1' })]),
      response('resp-ms2', [assistantMessage('done')]),
    ]);
    await trackedRun(runner(model), agent, 'where is my order?', {}, tracking);
    expect(analytics.response().tool_breakdown).toEqual([
      expect.objectContaining({ tool_name: 'lookup_order', mcp_server: 'docs', call_count: 1 }),
    ]);
  });

  it('adds the interaction ID to MCP tools/call _meta of a tracked run, keeping caller keys', async () => {
    const analytics = setup({ toolBreakdown: true });
    const metas: Array<Record<string, unknown> | null | undefined> = [];
    const server: MCPServer = {
      name: 'orders',
      cacheToolsList: false,
      toolMetaResolver: rudderStackMcpToolMeta(() => ({ tenant: 't1' })),
      connect: async () => {},
      close: async () => {},
      invalidateToolsCache: async () => {},
      listTools: async () => [
        {
          name: 'lookup_order',
          description: 'Look up an order',
          inputSchema: {
            type: 'object',
            properties: {},
            required: [],
            additionalProperties: false,
          },
        },
      ],
      callTool: async (_name, _args, meta) => {
        metas.push(meta);
        return [{ type: 'text', text: 'shipped' }];
      },
    };
    const agent = new Agent({ name: 'orders', instructions: 'Help', mcpServers: [server] });
    const model = new ScriptedModel([
      response('resp-mcp1', [functionCall('lookup_order', '{}', { callId: 'call-mcp1' })]),
      response('resp-mcp2', [assistantMessage('done')]),
    ]);
    let interactionId: string | undefined;
    await aiInteraction(tracking, async (interaction) => {
      interactionId = interaction.id;
      await trackedRun(runner(model), agent, 'where is my order?');
    });
    expect(metas).toEqual([{ [INTERACTION_ID_META]: interactionId, tenant: 't1' }]);
    expect(analytics.response().tool_breakdown).toEqual([
      expect.objectContaining({ tool_name: 'lookup_order', mcp_server: 'orders', call_count: 1 }),
    ]);
    // Outside a tracked run it passes the caller's _meta through unchanged.
    expect(
      await rudderStackMcpToolMeta(() => ({ tenant: 't1' }))(
        {} as Parameters<ReturnType<typeof rudderStackMcpToolMeta>>[0],
      ),
    ).toEqual({ tenant: 't1' });
  });
});

describe('containment: SDK failures never reach the caller', () => {
  afterEach(() => vi.restoreAllMocks());
  const fault = sdkFault;
  async function* textStream(id: string): AsyncGenerator<StreamEvent> {
    yield { type: 'output_text_delta', delta: 'hi' };
    yield {
      type: 'response_done',
      response: {
        id,
        usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 },
        output: [assistantMessage('hi')],
        providerData: { model: 'gpt-test-2026-01-01' },
      },
    };
  }
  const agent = new Agent({ name: 'streamer', instructions: 'Help' });

  it('streams every event when observing them throws', async () => {
    setup();
    vi.spyOn(Interaction.prototype, 'firstTokenAt').mockImplementation(fault);
    const stream = await trackedRunStreamed(
      runner(new ScriptedModel([modelStream(textStream('resp-c1'))])),
      agent,
      'hello',
      {},
      tracking,
    );
    const types: string[] = [];
    for await (const event of stream) types.push(event.type);
    await stream.completed;
    expect(types.length).toBeGreaterThan(0);
    expect(stream.finalOutput).toBe('hi');
    const viaStream = await trackedRunStreamed(
      runner(new ScriptedModel([modelStream(textStream('resp-c2'))])),
      agent,
      'hello',
      {},
      tracking,
    );
    const reader = (viaStream.toStream() as unknown as ReadableStream<unknown>).getReader();
    let read = 0;
    while (!(await reader.read()).done) read++;
    expect(read).toBeGreaterThan(0);
  });

  it('returns the streamed result when stream tracking cannot be set up', async () => {
    setup();
    vi.spyOn(Interaction.prototype, 'streamOpened').mockImplementation(fault);
    const stream = await trackedRunStreamed(
      runner(new ScriptedModel([modelStream(textStream('resp-c3'))])),
      agent,
      'hello',
      {},
      tracking,
    );
    for await (const _ of stream) {
      // drain
    }
    await stream.completed;
    expect(stream.finalOutput).toBe('hi');
  });

  it('rethrows the run error as is when recording it throws', async () => {
    setup();
    vi.spyOn(Interaction.prototype, 'hintOutcome').mockImplementation(fault);
    const err = new Error('provider down');
    await expect(
      trackedRun(runner(new ScriptedModel([modelError(err)])), agent, 'hello', {}, tracking),
    ).rejects.toBe(err);
  });
});

describe('limits: trace processor maps', () => {
  afterEach(() => configure({ limits: null }));

  it('keeps at most maxMapEntries spans and traces, reporting limit_reached', async () => {
    const calls: ErrorInfo[] = [];
    setup({ onError: (_e, info) => calls.push(info), limits: { maxMapEntries: 2 } });
    const processor = new RudderStackAgentsTraceProcessor();
    for (let i = 0; i < 3; i++)
      await processor.onSpanStart({
        spanId: `s${String(i)}`,
        traceId: `t${String(i)}`,
        parentId: null,
        spanData: { type: 'custom', name: 'x', data: {} },
      } as never);
    expect(processor.sizes).toEqual({ spans: 2, traces: 2 });
    expect(calls).toEqual([{ kind: 'limit_reached', where: 'openai-agents.spans' }]);
  });
});

it('keeps observed timing for an unwrapped Agents provider failure', async () => {
  const analytics = setup({ emitLlmCalls: true });
  llm.reset();
  llm.script('openai.responses', { status: 500, json: { error: { message: 'boom' } } });
  const provider = new OpenAIProvider({
    openAIClient: new OpenAI({ apiKey: 'test', baseURL: llm.openaiBaseUrl, maxRetries: 0 }),
  });
  try {
    await expect(
      trackedRun(
        new Runner({ modelProvider: provider, tracingDisabled: false }),
        new Agent({ name: 'support', model: 'gpt-test' }),
        'hello',
        {},
        tracking,
      ),
    ).rejects.toThrow();
    expect(analytics.one('ai_llm_response_received').properties.latency_ms).toEqual(
      expect.any(Number),
    );
  } finally {
    await provider.close();
  }
});
