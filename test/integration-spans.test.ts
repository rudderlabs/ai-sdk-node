import type { SDKMessage } from '@anthropic-ai/claude-agent-sdk';
import { AIMessage } from '@langchain/core/messages';
import { RunnableLambda } from '@langchain/core/runnables';
import { BaseChatModel } from '@langchain/core/language_models/chat_models';
import type { ChatResult } from '@langchain/core/outputs';
import { it, expect } from 'vitest';
import { aiInteraction, span } from '../src/index.ts';
import { wrapOpenAI } from '../src/openai/index.ts';
import { RudderStackCallbackHandler } from '../src/langchain/index.ts';
import { setup, type FakeAnalytics } from './helpers.ts';

const props = (a: FakeAnalytics) => a.named('ai_otel_span').map((e) => e.properties);
const provider = () =>
  wrapOpenAI({
    chat: {
      completions: {
        create: async (_params: unknown) => ({
          id: `r-${Math.random()}`,
          model: 'm',
          usage: { prompt_tokens: 2, completion_tokens: 1 },
          choices: [{ finish_reason: 'stop', message: { content: 'answer' } }],
        }),
      },
    },
  }).chat.completions.create({ model: 'm', messages: [{ role: 'user', content: 'hello' }] });
class WrappedModel extends BaseChatModel {
  _llmType() {
    return 'test';
  }
  override getLsParams() {
    return { ls_provider: 'openai', ls_model_name: 'm', ls_model_type: 'chat' as const };
  }
  async _generate(): Promise<ChatResult> {
    const response = await provider();
    return {
      llmOutput: { id: response.id },
      generations: [{ text: 'answer', message: new AIMessage('answer') }],
    };
  }
}
it('real LangChain binds wrapped provider work to model run and deduplicates, including parallel runs', async () => {
  const a = setup({ emitSpans: true, emitLlmCalls: true });
  const handler = new RudderStackCallbackHandler();
  const model = new WrappedModel({});
  const chain = RunnableLambda.from(async (input: string) => {
    await Promise.all([model.invoke(input), model.invoke(input)]);
    return input;
  });
  await aiInteraction({ userId: 'u' }, () =>
    span({ name: 'outer', operation: 'invoke_agent' }, () =>
      chain.invoke('hello', { callbacks: [handler] }),
    ),
  );
  const spans = props(a);
  expect(spans).toHaveLength(4);
  const models = spans.filter(
    (s) => (s.gen_ai as { operation_name?: string })?.operation_name === 'chat',
  );
  expect(models).toHaveLength(2);
  const root = spans.find((s) => s.span_name === 'RunnableLambda')!;
  expect(models.map((s) => s.parent_span_id)).toEqual([root.span_id, root.span_id]);
  expect(new Set(a.named('ai_llm_response_received').map((e) => e.properties.span_id))).toEqual(
    new Set(models.map((s) => s.span_id)),
  );
});
it('LangChain retriever, tool and chain parent IDs, content gating and errors', async () => {
  const a = setup({ emitSpans: true });
  const h = new RudderStackCallbackHandler();
  await aiInteraction({ userId: 'u' }, () => {
    h.handleChainStart({ lc: 1, type: 'not_implemented', id: [] }, { secret: 'private' }, 'root');
    h.handleRetrieverStart(
      { lc: 1, type: 'not_implemented', id: [] },
      'private',
      'retriever',
      'root',
    );
    h.handleRetrieverEnd([{ pageContent: 'private' }], 'retriever');
    h.handleToolStart({ lc: 1, type: 'not_implemented', id: ['search'] }, 'private', 't', 'root');
    h.handleToolError(new Error('failed'), 't');
    h.handleChainEnd('private', 'root');
  });
  expect(props(a)).toHaveLength(3);
  expect(props(a)[0]!.parent_span_id).toBe(props(a)[2]!.span_id);
  expect(props(a)[1]!.status_code).toBe('error');
  expect(JSON.stringify(a.named('ai_otel_span'))).not.toContain('private');
});

it('real Agents SDK model execution joins its generation span even behind an async processor', async () => {
  const { Agent, Runner, Usage, setTraceProcessors, setTracingDisabled, withGenerationSpan } =
    await import('@openai/agents');
  const { assistantMessage } = await import('@openai/agents/testing');
  const { trackedRun, registerOpenAIAgentsTracing } = await import('../src/openai-agents/index.ts');
  const a = setup({ emitSpans: true, emitLlmCalls: true });
  setTracingDisabled(false);
  const processor = registerOpenAIAgentsTracing();
  setTraceProcessors([
    {
      async onTraceStart() {},
      async onTraceEnd() {},
      async onSpanStart() {
        await Promise.resolve();
      },
      async onSpanEnd() {},
      async shutdown() {},
      async forceFlush() {},
    },
    processor,
  ]);
  const model = {
    async getResponse() {
      return withGenerationSpan(
        async (sdkSpan) => {
          await provider();
          const usage = new Usage({ requests: 1, inputTokens: 2, outputTokens: 1 });
          sdkSpan.spanData.usage = { input_tokens: 2, output_tokens: 1 };
          return { usage, output: [assistantMessage('answer')], responseId: 'agents-response' };
        },
        { data: { model: 'm' } },
      );
    },
    async *getStreamedResponse() {
      yield* [];
      throw new Error('not used');
    },
  };
  try {
    await aiInteraction({ userId: 'u' }, () =>
      trackedRun(new Runner({ model }), new Agent({ name: 'agent', model }), 'hello'),
    );
    // Agents processors dispatch asynchronously; finish the already scheduled notifications.
    await Promise.resolve();
    const models = props(a).filter(
      (s) => (s.gen_ai as { operation_name?: string })?.operation_name === 'chat',
    );
    expect(models).toHaveLength(1);
    expect(models[0]!.parent_span_id).toBe(
      props(a).find((s) => s.span_id === models[0]!.parent_span_id)?.span_id,
    );
    expect(
      a.named('ai_llm_response_received').some((e) => e.properties.span_id === models[0]!.span_id),
    ).toBe(true);
  } finally {
    await processor.shutdown();
    setTraceProcessors([]);
  }
});

it('integration spans contain transport failures and preserve synchronous app results', async () => {
  const { configure } = await import('../src/index.ts');
  const a = setup({ emitSpans: true, onError: () => undefined });
  configure({
    analytics: {
      track(e) {
        if (e.event === 'ai_otel_span') throw new Error('transport');
        a.track(e);
      },
    },
  });
  const h = new RudderStackCallbackHandler();
  await aiInteraction({ userId: 'u' }, () => {
    h.handleChainStart({ lc: 1, type: 'not_implemented', id: [] }, {}, 'r');
    expect(h.handleChainEnd({}, 'r')).toBeUndefined();
    return 'result';
  });
  expect(a.response().response_status).toBe('success');
});

it('a standalone LangChain model keeps its wrapped provider in its owned interaction', async () => {
  const a = setup({ emitSpans: true });
  await new WrappedModel({}).invoke('hello', { callbacks: [new RudderStackCallbackHandler()] });
  expect(props(a)).toHaveLength(1);
  expect(a.named('ai_response_received')).toHaveLength(1);
  expect(a.response().llm_call_count).toBe(1);
});

it('Claude observes an unstreamed subagent answer under its launch span', async () => {
  const { ClaudeIntegrationSpans } = await import('../src/claude-agent-sdk/spans.ts');
  const a = setup({ emitSpans: true });
  await aiInteraction({ userId: 'u' }, (interaction) => {
    const observer = new ClaudeIntegrationSpans();
    const messages = [
      {
        type: 'assistant',
        message: {
          id: 'main',
          model: 'm',
          content: [
            { type: 'tool_use', id: 'task', name: 'Task', input: { subagent_type: 'worker' } },
          ],
        },
      },
      {
        type: 'user',
        message: { content: [{ type: 'tool_result', tool_use_id: 'task', content: 'answer' }] },
        tool_use_result: { resolvedModel: 'm', usage: { input_tokens: 2, output_tokens: 1 } },
      },
      { type: 'result', is_error: false },
    ];
    for (const message of messages) observer.observe(interaction, message as unknown as SDKMessage);
  });
  const agent = props(a).find((s) => s.span_name === 'worker')!;
  const model = props(a).find((s) => s.parent_span_id === agent.span_id)!;
  expect(model.gen_ai).toMatchObject({ operation_name: 'chat', input_tokens: 2, output_tokens: 1 });
});

it('Vercel retries retain one model span and failures are still rethrown unchanged', async () => {
  const { rudderstackMiddleware } = await import('../src/vercel-ai-sdk/index.ts');
  const a = setup({ emitSpans: true });
  const middleware = rudderstackMiddleware();
  const failure = new Error('retry');
  const model = { modelId: 'm', provider: 'openai' };
  const params = { prompt: [] };
  const invoke = (doGenerate: () => Promise<unknown>) =>
    middleware.wrapGenerate!({ model, params, doGenerate } as unknown as Parameters<
      NonNullable<typeof middleware.wrapGenerate>
    >[0]);
  await aiInteraction({ userId: 'u' }, async () => {
    await expect(
      invoke(async () => {
        throw failure;
      }),
    ).rejects.toBe(failure);
    expect(props(a)).toHaveLength(0);
    await invoke(async () => ({
      content: [{ type: 'text', text: 'answer' }],
      usage: { inputTokens: 2, outputTokens: 1 },
      finishReason: 'stop',
    }));
  });
  expect(props(a)).toHaveLength(1);
  expect(props(a)[0]!.status_code).toBe('ok');
});
