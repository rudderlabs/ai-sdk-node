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

it.each(['microtask', 'start', 'end', 'both'])(
  'real Agents SDK emits ancestors behind a processor delaying %s callbacks',
  async (delay) => {
    const { Agent, Runner, Usage, setTraceProcessors, setTracingDisabled, withGenerationSpan } =
      await import('@openai/agents');
    const { assistantMessage } = await import('@openai/agents/testing');
    const { trackedRun, registerOpenAIAgentsTracing } =
      await import('../src/openai-agents/index.ts');
    const a = setup({ emitSpans: true, emitLlmCalls: true });
    setTracingDisabled(false);
    const processor = registerOpenAIAgentsTracing();
    let release!: () => void;
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    setTraceProcessors([
      {
        async onTraceStart() {},
        async onTraceEnd() {},
        async onSpanStart(sdkSpan) {
          if (sdkSpan.spanData.type !== 'generation' && ['start', 'both'].includes(delay))
            await held;
          else await Promise.resolve();
        },
        async onSpanEnd(sdkSpan) {
          if (sdkSpan.spanData.type !== 'generation' && ['end', 'both'].includes(delay)) await held;
        },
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
        span({ name: 'outer', operation: 'invoke_agent' }, () =>
          trackedRun(new Runner({ model }), new Agent({ name: 'agent', model }), 'hello'),
        ),
      );
      // Release only after both the run and its interaction have ended.
      release();
      await new Promise<void>((resolve) => setImmediate(resolve));
      const models = props(a).filter(
        (s) => (s.gen_ai as { operation_name?: string })?.operation_name === 'chat',
      );
      expect(models).toHaveLength(1);
      const tree = props(a);
      const task = tree.find((s) => s.span_name === 'Agent workflow')!;
      const agent = tree.find((s) => s.span_name === 'agent')!;
      const turn = tree.find((s) => s.span_name === 'turn')!;
      const outer = tree.find((s) => s.span_name === 'outer')!;
      expect(task).toBeDefined();
      expect(task.trace_id).toBe(outer.trace_id);
      // Start-only delays still resolve lazily while the outer span is active.
      expect(task.parent_span_id).toBe(delay === 'both' ? null : outer.span_id);
      expect(agent.parent_span_id).toBe(task.span_id);
      expect(turn.parent_span_id).toBe(agent.span_id);
      expect(models[0]!.parent_span_id).toBe(turn.span_id);
      expect(tree).toHaveLength(5);
      expect(tree.every((s) => s.status_code === 'ok')).toBe(true);

      expect(models[0]!.parent_span_id).toBe(
        props(a).find((s) => s.span_id === models[0]!.parent_span_id)?.span_id,
      );
      expect(
        a
          .named('ai_llm_response_received')
          .some((e) => e.properties.span_id === models[0]!.span_id),
      ).toBe(true);
    } finally {
      release();
      await processor.shutdown();
      setTraceProcessors([]);
    }
  },
);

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

it('manual spans inherit the standalone LangChain callback interaction and parent', async () => {
  const a = setup({ emitSpans: true });
  const chain = RunnableLambda.from(() =>
    span({ name: 'manual', operation: 'execute_tool' }, () => 'answer'),
  );
  expect(await chain.invoke('hello', { callbacks: [new RudderStackCallbackHandler()] })).toBe(
    'answer',
  );
  const manual = props(a).find((s) => s.span_name === 'manual')!;
  const root = props(a).find((s) => s.span_name === 'RunnableLambda')!;
  expect(manual.parent_span_id).toBe(root.span_id);
  expect(manual.trace_id).toBe(root.trace_id);
  expect(manual.interaction_id).toBe(root.interaction_id);
  expect(manual.interaction_id).toBeDefined();
});

it('Claude background Task parents survive query results until task completion', async () => {
  const { ClaudeIntegrationSpans } = await import('../src/claude-agent-sdk/spans.ts');
  const a = setup({ emitSpans: true });
  await aiInteraction({ userId: 'u' }, (interaction) => {
    const observer = new ClaudeIntegrationSpans();
    const observe = (message: unknown) => observer.observe(interaction, message as SDKMessage);
    observe({
      type: 'assistant',
      message: {
        id: 'main',
        model: 'm',
        content: [
          { type: 'tool_use', id: 'task', name: 'Task', input: { subagent_type: 'worker' } },
        ],
      },
    });
    observe({
      type: 'user',
      message: { content: [{ type: 'tool_result', tool_use_id: 'task', content: 'background' }] },
      tool_use_result: { detachedToolCall: true },
    });
    observe({ type: 'result', is_error: false });
    expect(props(a).some((s) => s.span_name === 'worker')).toBe(false);
    observe({
      type: 'assistant',
      parent_tool_use_id: 'task',
      message: {
        id: 'later',
        model: 'worker-model',
        content: [],
      },
    });
    observe({
      type: 'system',
      subtype: 'task_notification',
      tool_use_id: 'task',
      status: 'completed',
    });
    expect(props(a).some((s) => s.span_name === 'worker')).toBe(true);
    observe({ type: 'result', is_error: false });
  });
  const worker = props(a).find((s) => s.span_name === 'worker')!;
  const later = props(a).find((s) => s.span_name === 'chat worker-model')!;
  expect(later.parent_span_id).toBe(worker.span_id);
  expect(later.trace_id).toBe(worker.trace_id);
  expect(props(a).filter((s) => s.span_name === 'worker')).toHaveLength(1);
});

it.each(
  ['owned', 'outer'].flatMap((mode) =>
    ['notification', 'update', 'update-notification', 'notification-update'].flatMap((source) =>
      ['completed', 'failed', 'stopped', 'missing'].map((status) => ({ mode, source, status })),
    ),
  ),
)(
  'Claude background Task keeps its real $status status via $source across $mode stream turns',
  async ({ mode, source, status }) => {
    const { trackMessages } = await import('../src/claude-agent-sdk/index.ts');
    const a = setup({ emitSpans: true, captureContent: true });
    const result = {
      type: 'result',
      subtype: 'success',
      is_error: false,
      session_id: 's',
      result: 'answer',
      usage: {},
      num_turns: 1,
      modelUsage: {},
      total_cost_usd: 0,
      duration_ms: 0,
    };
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
        message: { content: [{ type: 'tool_result', tool_use_id: 'task', content: 'background' }] },
        tool_use_result: { detachedToolCall: true },
      },
      { type: 'system', subtype: 'task_started', task_id: 'background-task', tool_use_id: 'task' },
      result,
      {
        type: 'assistant',
        parent_tool_use_id: 'task',
        message: { id: 'later', model: 'worker-model', content: [] },
      },
      ...['pending', 'running', 'paused'].map((status) => ({
        type: 'system',
        subtype: 'task_updated',
        task_id: 'background-task',
        patch: { status },
      })),
      ...(status === 'missing'
        ? []
        : source.split('-').flatMap((source) => {
            const terminal =
              source === 'update'
                ? {
                    type: 'system',
                    subtype: 'task_updated',
                    task_id: 'background-task',
                    patch: { status: status === 'stopped' ? 'killed' : status },
                  }
                : {
                    type: 'system',
                    subtype: 'task_notification',
                    task_id: 'background-task',
                    status,
                  };
            return [terminal, terminal];
          })),
      result,
    ];
    const consume = async () => {
      let results = 0;
      for await (const _ of trackMessages(
        (async function* () {
          yield* messages as unknown as SDKMessage[];
        })(),
      )) {
        if (_.type === 'result' && ++results === 1)
          expect(props(a).some((s) => s.span_name === 'worker')).toBe(false);
        if (
          _.type === 'system' &&
          _.subtype === 'task_updated' &&
          ['pending', 'running', 'paused'].includes(_.patch.status ?? '')
        )
          expect(props(a).some((s) => s.span_name === 'worker')).toBe(false);
        if (
          _.type === 'system' &&
          (_.subtype === 'task_notification' ||
            (_.subtype === 'task_updated' &&
              ['completed', 'failed', 'killed'].includes(_.patch.status ?? '')))
        )
          expect(props(a).filter((s) => s.span_name === 'worker')).toHaveLength(1);
      }
    };
    if (mode === 'outer') await aiInteraction({ userId: 'u' }, consume);
    else await consume();
    const worker = props(a).find((s) => s.span_name === 'worker')!;
    const later = props(a).find((s) => s.span_name === 'chat worker-model')!;
    expect(later.parent_span_id).toBe(worker.span_id);
    expect(later.trace_id).toBe(worker.trace_id);
    expect(props(a).filter((s) => s.span_name === 'worker')).toHaveLength(1);
    expect(worker.status_code).toBe(status === 'completed' ? 'ok' : 'error');
    expect(later.status_code).toBe(status === 'completed' ? 'ok' : 'error');
    if (status !== 'completed')
      expect(worker.status_message).toBe(
        ['missing', 'stopped'].includes(status) ? 'cancelled' : status,
      );
  },
);

it.each(['manual', 'wrapper', 'integration'])(
  'Agents roots capture the active %s parent at start, while framework children reserve theirs',
  async (kind) => {
    const { RudderStackAgentsTraceProcessor } = await import('../src/openai-agents/index.ts');
    const { beginIntegrationSpan, beginWrapperSpan, finishWrapperSpan, withWrapperSpan } =
      await import('../src/core/span.ts');
    const { state } = await import('../src/core/state.ts');
    const a = setup({ emitSpans: true });
    const processor = new RudderStackAgentsTraceProcessor();
    const sdk = (spanId: string, parentId: string | null) =>
      ({
        spanId,
        parentId,
        traceId: 'capture-trace',
        startedAt: new Date().toISOString(),
        endedAt: null,
        error: null,
        spanData: { type: 'agent', name: spanId },
      }) as unknown as Parameters<typeof processor.onSpanStart>[0];
    try {
      await aiInteraction({ userId: 'u' }, async (interaction) => {
        const start = async () => {
          await processor.onSpanStart(sdk('root', null));
          await processor.onSpanStart(sdk('child', 'late-parent'));
        };
        if (kind === 'manual') await span({ name: 'outer', operation: 'invoke_agent' }, start);
        else if (kind === 'wrapper') {
          const parent = beginWrapperSpan(interaction, Date.now())!;
          await withWrapperSpan(parent, start);
          finishWrapperSpan(parent, interaction, {});
        } else {
          const parent = beginIntegrationSpan(interaction, 'outer', 'invoke_agent')!;
          await state.spanStore.run(parent.ctx, start);
          parent.end();
        }
        // Completion under a different active span cannot change the captured parent.
        await span({ name: 'other', operation: 'invoke_agent' }, async () => {
          await processor.onSpanEnd(sdk('root', null));
          await processor.onSpanEnd(sdk('child', 'late-parent'));
          await processor.onSpanStart(sdk('late-parent', 'root'));
          await processor.onSpanEnd(sdk('late-parent', 'root'));
          await processor.onTraceEnd({ traceId: 'capture-trace' });
        });
      });
      const tree = props(a);
      const root = tree.find((s) => s.span_name === 'root')!;
      const child = tree.find((s) => s.span_name === 'child')!;
      const late = tree.find((s) => s.span_name === 'late-parent')!;
      const outer = tree.find(
        (s) => !['root', 'child', 'late-parent', 'other'].includes(String(s.span_name)),
      )!;
      expect(root.parent_span_id).toBe(outer.span_id);
      expect(root.trace_id).toBe(outer.trace_id);
      expect(root.interaction_id).toBe(outer.interaction_id);
      expect(child.parent_span_id).toBe(late.span_id);
      expect(late.parent_span_id).toBe(root.span_id);
      expect(tree).toHaveLength(5);
    } finally {
      await processor.shutdown();
    }
  },
);

it('Agents explicit parent IDs resolve when a child completes before the parent starts', async () => {
  const { RudderStackAgentsTraceProcessor } = await import('../src/openai-agents/index.ts');
  const a = setup({ emitSpans: true });
  const processor = new RudderStackAgentsTraceProcessor();
  const sdk = (spanId: string, parentId: string | null) =>
    ({
      spanId,
      parentId,
      traceId: 'sdk-trace',
      startedAt: new Date().toISOString(),
      endedAt: null,
      error: null,
      spanData: { type: 'agent', name: spanId },
      // The SDK's previousSpan is a restoration pointer, deliberately unrelated to parentId.
      previousSpan: { spanId: 'child' },
    }) as unknown as Parameters<typeof processor.onSpanStart>[0];
  await aiInteraction({ userId: 'u' }, async () => {
    await processor.onSpanStart(sdk('child', 'parent'));
    await processor.onSpanEnd(sdk('child', 'parent'));
    await processor.onSpanStart(sdk('parent', null));
    await processor.onSpanEnd(sdk('parent', null));
    await processor.onTraceEnd({ traceId: 'sdk-trace' });
  });
  const child = props(a).find((s) => s.span_name === 'child')!;
  const parent = props(a).find((s) => s.span_name === 'parent')!;
  expect(child.parent_span_id).toBe(parent.span_id);
  expect(parent.parent_span_id).toBeNull();
  expect(child.trace_id).toBe(parent.trace_id);
  expect(processor.sizes).toEqual({ spans: 0, traces: 0 });
});

it.each(['start-first', 'end-first', 'root-first'])(
  'Agents late ancestors reuse reserved IDs outside any interaction with %s callbacks',
  async (order) => {
    const { RudderStackAgentsTraceProcessor } = await import('../src/openai-agents/index.ts');
    const a = setup({ emitSpans: true });
    const processor = new RudderStackAgentsTraceProcessor();
    const sdk = (spanId: string, parentId: string | null) =>
      ({
        spanId,
        parentId,
        traceId: 'late-trace',
        startedAt: new Date().toISOString(),
        endedAt: new Date().toISOString(),
        error: null,
        spanData: { type: 'agent', name: spanId },
      }) as unknown as Parameters<typeof processor.onSpanStart>[0];
    await aiInteraction({ userId: 'u' }, async () => {
      await processor.onSpanStart(sdk('child', 'parent'));
      await processor.onSpanEnd(sdk('child', 'parent'));
      await processor.onTraceEnd({ traceId: 'late-trace' });
    });
    const ancestors = [sdk('parent', 'root'), sdk('root', null)];
    if (order === 'root-first') ancestors.reverse();
    for (const ancestor of ancestors) {
      if (order !== 'end-first') await processor.onSpanStart(ancestor);
      await processor.onSpanEnd(ancestor);
      await processor.onSpanStart(ancestor);
      await processor.onSpanEnd(ancestor);
    }
    const tree = props(a);
    expect(tree).toHaveLength(3);
    const child = tree.find((s) => s.span_name === 'child')!;
    const parent = tree.find((s) => s.span_name === 'parent')!;
    const root = tree.find((s) => s.span_name === 'root')!;
    expect(child.parent_span_id).toBe(parent.span_id);
    expect(parent.parent_span_id).toBe(root.span_id);
    expect(root.parent_span_id).toBeNull();
    expect(new Set(tree.map((s) => s.trace_id)).size).toBe(1);
    expect(new Set(tree.map((s) => s.interaction_id)).size).toBe(1);
    expect(tree.every((s) => s.status_code === 'ok')).toBe(true);
    expect(processor.sizes).toEqual({ spans: 0, traces: 0 });
    await processor.shutdown();
    expect(processor.reservedIds).toBe(0);
  },
);

it('Agents reservations across ended traces stay within the configured map limit', async () => {
  const { RudderStackAgentsTraceProcessor } = await import('../src/openai-agents/index.ts');
  setup({ emitSpans: true, limits: { maxMapEntries: 4 }, onError: () => undefined });
  const processor = new RudderStackAgentsTraceProcessor();
  for (let i = 0; i < 8; i++) {
    await aiInteraction({ userId: 'u' }, async () => {
      const sdk = {
        spanId: `child-${i}`,
        parentId: `parent-${i}`,
        traceId: `trace-${i}`,
        startedAt: new Date().toISOString(),
        endedAt: new Date().toISOString(),
        error: null,
        spanData: { type: 'agent', name: 'child' },
      } as unknown as Parameters<typeof processor.onSpanStart>[0];
      await processor.onSpanStart(sdk);
      await processor.onSpanEnd(sdk);
      await processor.onTraceEnd({ traceId: sdk.traceId });
    });
    expect(processor.reservedIds).toBeLessThanOrEqual(4);
    expect(processor.sizes).toEqual({ spans: 0, traces: 0 });
  }
  await processor.shutdown();
  expect(processor.reservedIds).toBe(0);
});

it.each([
  { mode: 'owned', closure: 'return' },
  { mode: 'outer', closure: 'return' },
  { mode: 'owned', closure: 'source-error' },
  { mode: 'outer', closure: 'source-error' },
  { mode: 'outer', closure: 'interaction-end' },
])('Claude cancels unfinished background work on $mode $closure', async ({ mode, closure }) => {
  const { trackMessages } = await import('../src/claude-agent-sdk/index.ts');
  const a = setup({ emitSpans: true, captureContent: true });
  const failure = new Error('source failed');
  const source = (async function* () {
    yield {
      type: 'assistant',
      message: {
        id: 'main',
        model: 'm',
        content: [
          { type: 'tool_use', id: 'task', name: 'Task', input: { subagent_type: 'worker' } },
        ],
      },
    };
    yield {
      type: 'user',
      message: { content: [{ type: 'tool_result', tool_use_id: 'task', content: 'background' }] },
      tool_use_result: { detachedToolCall: true },
    };
    yield {
      type: 'assistant',
      parent_tool_use_id: 'task',
      message: { id: 'subagent', model: 'worker-model', content: [] },
    };
    yield {
      type: 'result',
      subtype: 'success',
      is_error: false,
      session_id: 's',
      result: 'answer',
      usage: {},
      num_turns: 1,
      modelUsage: {},
      total_cost_usd: 0,
      duration_ms: 0,
    };
    throw failure;
  })() as AsyncGenerator<SDKMessage>;
  const consume = async (interaction?: Parameters<Parameters<typeof aiInteraction>[1]>[0]) => {
    const tracked = trackMessages(source);
    for (let i = 0; i < 4; i++) await tracked.next();
    expect(props(a).some((s) => s.span_name === 'worker')).toBe(false);
    expect(props(a).some((s) => s.span_name === 'chat worker-model')).toBe(false);
    if (closure === 'interaction-end') {
      interaction!.end();
      expect(props(a).find((s) => s.span_name === 'worker')?.status_message).toBe('cancelled');
      await tracked.return();
    } else if (closure === 'source-error') await expect(tracked.next()).rejects.toBe(failure);
    else await tracked.return();
  };
  if (mode === 'outer') await aiInteraction({ userId: 'u' }, consume);
  else await consume();
  for (const name of ['worker', 'chat worker-model']) {
    const emitted = props(a).filter((s) => s.span_name === name);
    expect(emitted).toHaveLength(1);
    expect(emitted[0]).toMatchObject({ status_code: 'error', status_message: 'cancelled' });
  }
});
