import Anthropic from '@anthropic-ai/sdk';
import { context, trace, SpanKind } from '@opentelemetry/api';
import { NodeTracerProvider } from '@opentelemetry/sdk-trace-node';
import { startMockLlmServer, type MockLlmServer } from '@internal/testkit';
import { afterAll, beforeAll, expect, it } from 'vitest';
import { startInteraction, type PausedInteraction } from '../src/index.ts';
import { wrapAnthropic } from '../src/anthropic/index.ts';
import { createSpanProcessor } from '../src/tracing/index.ts';
import { setup, type FakeAnalytics } from './helpers.ts';

let llm: MockLlmServer;
let analytics: FakeAnalytics;
const provider = new NodeTracerProvider({
  spanProcessors: [
    createSpanProcessor({
      analytics: { track: (message) => analytics.track(message) },
      processor: 'simple',
      productEvents: true,
    }),
  ],
});
provider.register();
beforeAll(async () => {
  llm = await startMockLlmServer();
});
afterAll(async () => {
  await provider.shutdown();
  await llm.close();
});

it.each(
  [false, true].flatMap((json) =>
    [false, true].flatMap((emitSpans) =>
      [false, true].map((resultOnly) => ({ json, emitSpans, resultOnly })),
    ),
  ),
)(
  'nested tracing parent preserves wrapper approval (JSON=$json, spans=$emitSpans, result only=$resultOnly)',
  async ({ json, emitSpans, resultOnly }) => {
    analytics = setup({
      emitLlmCalls: true,
      emitSpans,
      eventRules: { tools: { approve: 'Approved' } },
    });
    llm.script('anthropic.messages', {
      json: {
        id: 'msg-approval',
        type: 'message',
        role: 'assistant',
        model: 'claude-haiku-4-5',
        content: [{ type: 'tool_use', id: 'approval', name: 'approve', input: {} }],
        stop_reason: 'tool_use',
        stop_sequence: null,
        usage: { input_tokens: 10, output_tokens: 2 },
      },
    });
    let interaction = startInteraction({ userId: 'u', emitPrompt: false });
    await interaction.run(async () => {
      const parent = provider.getTracer('framework').startSpan('chat claude-haiku-4-5', {
        kind: SpanKind.CLIENT,
        attributes: {
          'gen_ai.operation.name': 'chat',
          'gen_ai.provider.name': 'anthropic',
          'gen_ai.request.model': 'claude-haiku-4-5',
          'gen_ai.usage.input_tokens': 10,
          'gen_ai.usage.output_tokens': 2,
        },
      });
      try {
        await context.with(trace.setSpan(context.active(), parent), async () => {
          await wrapAnthropic(
            new Anthropic({ apiKey: 'test', baseURL: llm.anthropicBaseUrl, maxRetries: 0 }),
          ).messages.create({
            model: 'claude-haiku-4-5',
            max_tokens: 20,
            messages: [{ role: 'user', content: 'hi' }],
          });
        });
      } finally {
        parent.end();
      }
    });
    const snapshot = interaction.pause();
    expect(snapshot?.pending_tools).toHaveLength(1);
    if (json)
      interaction = startInteraction({
        resume: JSON.parse(JSON.stringify(snapshot)) as PausedInteraction,
      });
    else interaction.resume();
    if (resultOnly) interaction.recordToolResult('approval', { result: 'approved', error: false });
    else
      interaction.recordToolCall(1, [
        { id: 'approval', name: 'approve', result: 'approved', error: false },
      ]);
    interaction.end();
    const responses = analytics.named('ai_response_received').map((e) => e.properties);
    expect(responses.map((p) => p.llm_call_count)).toEqual([1, 0]);
    expect(responses.map((p) => p.tool_call_count)).toEqual([0, 1]);
    expect(analytics.named('Approved').map((e) => e.properties.tool_status)).toEqual(['success']);
  },
);
