/* eslint-disable @typescript-eslint/no-explicit-any -- framework fixture wire shapes */
import { vi } from 'vitest';
import type { Interaction } from '../src/index.ts';
import type { SerializerCase } from './serializer-capture-driver.ts';

export async function agentsFixture(value: any, i: Interaction): Promise<void> {
  const { Agent, Runner } = await import('@openai/agents');
  const { RudderStackAgentsTraceProcessor, trackedRun } =
    await import('../src/openai-agents/index.ts');
  const processor = new RudderStackAgentsTraceProcessor();
  const runner = new Runner({ modelProvider: { getModel: async () => ({}) as never } });
  const original = vi.spyOn(runner, 'run').mockImplementation(async () => {
    const appSpan = {
      traceId: 'trace',
      spanId: 'span',
      parentId: null,
      spanData: {
        type: 'response',
        _input: [],
        _response: {
          id: 'one',
          output: [{ type: 'function_call', call_id: 't', name: 'lookup', input: value }],
          usage: { input_tokens: 2, output_tokens: 1 },
        },
      },
      startedAt: new Date().toISOString(),
      endedAt: new Date().toISOString(),
    };
    await processor.onSpanStart(appSpan as never);
    await processor.onSpanEnd(appSpan as never);
    return { rawResponses: [], newItems: [], finalOutput: 'answer' } as never;
  });
  try {
    await i.run(() =>
      trackedRun(runner, new Agent({ name: 'agent', model: 'm' }), 'hello', {}, { userId: 'u' }),
    );
  } finally {
    original.mockRestore();
    await processor.shutdown();
  }
}
export async function frameworkFixture(
  c: SerializerCase,
  value: any,
  i: Interaction,
): Promise<void> {
  const framework = c.setup.framework;
  if (framework === 'openai_agents') return agentsFixture(value, i);
  if (framework === 'langchain') {
    const { RudderStackCallbackHandler } = await import('../src/langchain/index.ts');
    const handler = new RudderStackCallbackHandler();
    i.run(() => {
      handler.handleChatModelStart({ lc: 1, type: 'constructor', id: [], kwargs: {} }, [[]], 'run');
      handler.handleLLMEnd(
        {
          generations: [
            [
              {
                text: 'answer',
                message: { type: 'ai', tool_calls: [{ id: 't', name: 'lookup', args: value }] },
              },
            ],
          ],
        } as any,
        'run',
      );
    });
    return;
  }
  if (framework === 'mastra') {
    const { RudderStackExporter } = await import('../src/mastra/index.ts');
    const { SpanType, TracingEventType } = await import('@mastra/core/observability');
    const exporter = new RudderStackExporter();
    const root = {
      id: 'root',
      traceId: 'trace',
      name: 'agent',
      type: SpanType.AGENT_RUN,
      startTime: new Date(),
    };
    const step = {
      id: 'step',
      traceId: 'trace',
      parentSpanId: 'root',
      name: 'model',
      type: SpanType.MODEL_STEP,
      startTime: new Date(),
      input: [],
      output: { text: 'answer', toolCalls: [{ name: 'lookup', args: value }] },
      attributes: { model: 'm', provider: 'openai', usage: { inputTokens: 2, outputTokens: 1 } },
    };
    try {
      await i.run(async () => {
        for (const [type, exportedSpan] of [
          [TracingEventType.SPAN_STARTED, root],
          [TracingEventType.SPAN_ENDED, step],
          [TracingEventType.SPAN_ENDED, root],
        ])
          await exporter.exportTracingEvent({ type, exportedSpan } as never);
      });
    } finally {
      await exporter.shutdown();
    }
    return;
  }
  if (framework === 'claude_agent') {
    const { trackMessages } = await import('../src/claude-agent-sdk/index.ts');
    async function* messages() {
      yield {
        type: 'assistant',
        message: {
          id: 'one',
          model: 'm',
          content: [{ type: 'tool_use', id: 't', name: 'lookup', input: value }],
          usage: { input_tokens: 2, output_tokens: 1 },
        },
        session_id: 's',
        uuid: 'one',
        parent_tool_use_id: null,
      };
      yield {
        type: 'result',
        subtype: 'success',
        is_error: false,
        session_id: 's',
        uuid: 'two',
        result: 'answer',
        usage: { input_tokens: 2, output_tokens: 1 },
        modelUsage: {
          m: {
            inputTokens: 2,
            outputTokens: 1,
            cacheReadInputTokens: 0,
            cacheCreationInputTokens: 0,
            costUSD: 0,
          },
        },
        total_cost_usd: 0,
        num_turns: 1,
        duration_ms: 1,
        duration_api_ms: 1,
      };
    }
    await i.run(async () => {
      for await (const _message of trackMessages(messages() as never, { userId: 'u' })) {
        /* consume original messages */
      }
    });
    return;
  }
  throw Error(`Unknown applicable framework: ${framework}`);
}
