import { readFileSync } from 'node:fs';
import { describe, expect, it, vi } from 'vitest';
import { startInteraction, type PausedInteraction, type ToolCall } from '../src/index.ts';
import { withCallDetails } from '../src/core/interaction.ts';
import { forcedToolName } from '../src/core/structured-output.ts';
import { setup } from './helpers.ts';

interface Case {
  name: string;
  request: Record<string, unknown>;
  response_tool: ToolCall;
  result?: unknown;
  result_name?: string;
  result_before_pause?: boolean;
  pause?: boolean;
  emitted?: boolean;
  in_process?: boolean;
  empty_result?: boolean;
  suppressed_event?: boolean;
  no_tool?: boolean;
  expected: {
    forced_tool: string | null;
    tool_call_count: number;
    tool_events: number;
    segment_tool_call_counts?: number[];
    total_tool_call_count?: number;
  };
}
const fixture = JSON.parse(
  readFileSync(new URL('../spec/fixtures/structured-output-v0.1.json', import.meta.url), 'utf8'),
) as { cases: Case[]; lifecycle_cases: Case[] };

describe('shared structured-output fixture', () => {
  it.each([
    ...fixture.cases,
    ...fixture.lifecycle_cases.flatMap((c) => [
      c,
      { ...c, name: `${c.name} on same instance`, in_process: true },
    ]),
  ])('$name', (c) => {
    const name = forcedToolName(c.request);
    expect(name ?? null).toBe(c.expected.forced_tool);
    const analytics = setup({
      toolBreakdown: true,
      emitLlmCalls: true,
      eventRules: {
        tools: {
          Schema: c.suppressed_event ? { event: 'schema_done', when: () => false } : 'schema_done',
          lookup: 'lookup_done',
        },
      },
    });
    vi.stubEnv('RUDDERSTACK_AI_DEBUG', '1');
    const log = vi.spyOn(console, 'debug').mockImplementation(() => {});
    let interaction = startInteraction({ userId: 'u' });
    interaction.recordCall({
      provider: 'openai',
      model: 'gpt-4o',
      inputTokens: 10,
      outputTokens: 5,
    });
    if (!c.no_tool) {
      if (c.emitted) interaction.recordToolCall(1, [{ ...c.response_tool, error: false }]);
      withCallDetails({ forcedToolName: name }, () =>
        interaction.recordToolCall(1, [c.response_tool]),
      );
    }
    if (c.result_before_pause)
      interaction.recordToolResult(c.response_tool.id, { result: c.result }, c.result_name);
    if (c.pause) {
      const snapshot = interaction.pause({ reason: 'approval' });
      expect(analytics.named('schema_done')).toHaveLength(c.result_before_pause ? 1 : 0);
      if (c.expected.segment_tool_call_counts) {
        expect(snapshot!.pending_tools ?? []).toHaveLength(c.result_before_pause ? 0 : 1);
        if (!c.result_before_pause)
          expect(snapshot!.pending_tools![0]).toMatchObject({
            tool_call_id: c.response_tool.id,
            structured_candidate: true,
          });
      }
      expect(
        log.mock.calls.filter((a) => a.includes('structured output: forced tool with no result')),
      ).toHaveLength(0);
      if (c.in_process) interaction.resume();
      else
        interaction = startInteraction({
          resume: JSON.parse(JSON.stringify(snapshot)) as PausedInteraction,
        });
    }
    if (c.empty_result) interaction.recordToolResult(c.response_tool.id, {});
    if (Object.hasOwn(c, 'result') && !c.result_before_pause)
      interaction.recordToolResult(c.response_tool.id, { result: c.result }, c.result_name);
    interaction.end();
    interaction.end();
    const final = analytics.named('ai_response_received').at(-1)!.properties;
    expect(final.tool_call_count).toBe(c.expected.tool_call_count);
    expect(
      (final.tool_breakdown as Array<{ call_count: number }> | undefined)?.reduce(
        (n, t) => n + t.call_count,
        0,
      ) ?? 0,
    ).toBe(c.expected.tool_call_count);
    if (c.expected.segment_tool_call_counts) {
      const segments = analytics.named('ai_response_received').map((event) => event.properties);
      const counts = segments.map((segment) => segment.tool_call_count as number);
      const breakdowns = segments.map(
        (segment) =>
          (segment.tool_breakdown as Array<{ call_count: number }> | undefined)?.reduce(
            (n, tool) => n + tool.call_count,
            0,
          ) ?? 0,
      );
      expect.soft(counts.reduce((n, count) => n + count, 0)).toBe(c.expected.total_tool_call_count);
      expect
        .soft(breakdowns.reduce((n, count) => n + count, 0))
        .toBe(c.expected.total_tool_call_count);
      expect.soft(counts).toEqual(c.expected.segment_tool_call_counts);
      expect.soft(breakdowns).toEqual(c.expected.segment_tool_call_counts);
    }
    expect(analytics.named('schema_done').length + analytics.named('lookup_done').length).toBe(
      c.expected.tool_events,
    );
    const excluded =
      !c.no_tool &&
      name === c.response_tool.name &&
      !Object.hasOwn(c, 'result') &&
      !c.empty_result &&
      (!c.emitted || c.suppressed_event);
    expect(
      log.mock.calls.filter((a) => a.includes('structured output: forced tool with no result')),
    ).toEqual(
      excluded
        ? [
            [
              '[rudderstack-ai]',
              'structured output: forced tool with no result',
              c.response_tool.name,
              c.response_tool.id,
            ],
          ]
        : [],
    );
    expect(analytics.named('ai_llm_response_received')).toHaveLength(1);
    const first = analytics.named('ai_response_received')[0]!.properties;
    expect(first.llm_call_count).toBe(1);
    expect(first.total_input_tokens).toBe(10);
    expect(first.total_output_tokens).toBe(5);
  });
});

import { ConverseCommand, ConverseStreamCommand } from '@aws-sdk/client-bedrock-runtime';
import { aiInteraction } from '../src/index.ts';
import { wrapOpenAI } from '../src/openai/index.ts';
import { wrapAnthropic } from '../src/anthropic/index.ts';
import { wrapBedrock } from '../src/bedrock/index.ts';
import { wrapGoogleGenAI } from '../src/google-genai/index.ts';
import { rudderstackMiddleware } from '../src/vercel-ai-sdk/index.ts';
import { recordSpan } from '../src/tracing/product-events.ts';
import { OTEL_PRESET } from '../src/tracing/mapper.ts';
import { fixtureToSpan } from './tracing/helpers.ts';

interface ProviderCase extends Case {
  provider: string;
  provider_response: Record<string, unknown>;
  provider_stream?: Array<Record<string, unknown>>;
}
async function* frames(values: unknown[]) {
  yield* values;
}
async function invoke(c: ProviderCase, stream: boolean) {
  const response = stream ? frames(c.provider_stream!) : c.provider_response;
  const params = { model: 'gpt-4o', messages: [], ...c.request, stream };
  switch (c.provider) {
    case 'openai-chat':
      return wrapOpenAI({
        chat: { completions: { create: async (_params: unknown) => response } },
      }).chat.completions.create(params);
    case 'openai-responses':
      return wrapOpenAI({
        responses: { create: async (_params: unknown) => response },
      }).responses.create(params);
    case 'anthropic':
      return wrapAnthropic({
        messages: { create: async (_params: unknown) => response },
      }).messages.create(params);
    case 'bedrock': {
      const output = stream ? { stream: response } : response;
      const client = wrapBedrock({ send: async (_command: unknown) => output });
      const Command = stream ? ConverseStreamCommand : ConverseCommand;
      return client
        .send(new Command({ modelId: 'claude-sonnet-4-5', messages: [], ...c.request }))
        .then((r) => (stream ? (r as { stream: unknown }).stream : r));
    }
    case 'gemini': {
      const client = wrapGoogleGenAI({
        models: {
          generateContent: async (_params: unknown) => response,
          generateContentStream: async (_params: unknown) => response,
        },
      });
      return client.models[stream ? 'generateContentStream' : 'generateContent']({
        model: 'gemini-2.5-flash',
        contents: [],
        ...c.request,
      });
    }
    case 'vercel': {
      const middleware = rudderstackMiddleware();
      const model = { provider: 'openai', modelId: 'gpt-4o' };
      const params = { prompt: [], ...c.request };
      if (stream) {
        type Args = Parameters<NonNullable<typeof middleware.wrapStream>>[0];
        const result = await middleware.wrapStream!({
          model,
          params,
          doStream: async () => ({
            stream: new ReadableStream({
              start(controller) {
                for (const part of c.provider_stream!) controller.enqueue(part);
                controller.close();
              },
            }),
          }),
        } as unknown as Args);
        return result.stream;
      }
      type Args = Parameters<NonNullable<typeof middleware.wrapGenerate>>[0];
      return middleware.wrapGenerate!({
        model,
        params,
        doGenerate: async () => response,
      } as unknown as Args);
    }
    default:
      throw new Error(c.provider);
  }
}
describe('shared structured-output provider payloads', () => {
  const providers = fixture.cases.filter((c) => 'provider' in c) as ProviderCase[];
  for (const stream of [false, true]) {
    it.each(providers.filter((c) => !stream || c.provider_stream))(
      `$name (stream: ${String(stream)})`,
      async (c) => {
        const analytics = setup({
          toolBreakdown: true,
          emitLlmCalls: true,
          eventRules: { tools: { Schema: 'schema_done' } },
        });
        await aiInteraction({ userId: 'u' }, async () => {
          const result = await invoke(c, stream);
          if (stream) for await (const _part of result as AsyncIterable<unknown>);
          else expect(result).toBe(c.provider_response);
        });
        expect(analytics.response()).toMatchObject({
          llm_call_count: 1,
          tool_call_count: 0,
          total_input_tokens: 10,
          total_output_tokens: 5,
        });
        expect(analytics.named('schema_done')).toHaveLength(0);
        expect(analytics.response().tool_breakdown).toBeUndefined();
      },
    );
  }
});

const spanFixture = fixture as unknown as {
  span_cases: Array<{
    name: string;
    attributes: Record<string, unknown>;
    result_attributes?: Record<string, unknown>;
    expected_tool_call_count: number;
    no_exclusion?: boolean;
  }>;
};
describe('shared structured-output spans', () => {
  it.each(spanFixture.span_cases)('$name', async (c) => {
    const analytics = setup({
      toolBreakdown: true,
      eventRules: { tools: { Schema: 'schema_done' } },
    });
    vi.stubEnv('RUDDERSTACK_AI_DEBUG', '1');
    const log = vi.spyOn(console, 'debug').mockImplementation(() => {});
    await aiInteraction({ userId: 'u' }, (interaction) => {
      const span = (attributes: Record<string, unknown>, spanId: string) =>
        fixtureToSpan({
          traceId: 'a'.repeat(32),
          spanId,
          name: 'chat',
          kind: 'client',
          startTimeUnixNano: '1000000000',
          endTimeUnixNano: '1100000000',
          attributes: {
            'rudderstack.interaction_id': interaction.id,
            'gen_ai.operation.name': 'chat',
            'gen_ai.request.model': 'gpt-4o',
            'gen_ai.usage.input_tokens': 10,
            'gen_ai.usage.output_tokens': 5,
            ...attributes,
          },
        });
      recordSpan(span(c.attributes, 'b'.repeat(16)), OTEL_PRESET);
      if (c.result_attributes) recordSpan(span(c.result_attributes, 'c'.repeat(16)), OTEL_PRESET);
    });
    expect(
      log.mock.calls.filter((args) =>
        args.includes('structured output: forced tool with no result'),
      ),
    ).toHaveLength(c.expected_tool_call_count || c.no_exclusion ? 0 : 1);
    expect(analytics.response().tool_call_count).toBe(c.expected_tool_call_count);
    expect(analytics.named('schema_done')).toHaveLength(c.expected_tool_call_count);
  });
});

describe('outcomes before forced candidate recognition', () => {
  it.each(
    [true, false].flatMap((events) =>
      (['result', 'empty result', 'span', 'inline result', 'emitted event'] as const)
        .map((outcome) => ({ events, outcome }))
        .filter(({ outcome }) => events || outcome !== 'emitted event'),
    ),
  )('keeps a tool with an earlier $outcome (events: $events)', ({ outcome, events }) => {
    const analytics = setup({
      toolBreakdown: true,
      eventRules: events ? { tools: { Schema: 'schema_done' } } : null,
    });
    const interaction = startInteraction({ userId: 'u' });
    interaction.recordToolCall(1, [{ id: 'schema', name: 'Schema' }]);
    if (outcome === 'result') interaction.recordToolResult('schema', { result: { ok: true } });
    if (outcome === 'empty result') interaction.recordToolResult('schema', {});
    if (outcome === 'span')
      interaction.recordToolCall(1, [{ id: 'schema', name: 'Schema', span: true }]);
    if (outcome === 'inline result')
      interaction.recordToolCall(1, [{ id: 'schema', name: 'Schema', result: { ok: true } }]);
    if (outcome === 'emitted event')
      interaction.recordToolCall(1, [{ id: 'schema', name: 'Schema', error: false }]);
    const emittedBefore = analytics.named('schema_done').length;
    withCallDetails({ forcedToolName: 'Schema' }, () =>
      interaction.recordToolCall(1, [{ id: 'schema', name: 'Schema' }]),
    );
    interaction.end();
    expect(analytics.response().tool_call_count).toBe(1);
    expect(analytics.response().tool_breakdown).toMatchObject([{ call_count: 1 }]);
    expect(analytics.named('schema_done')).toHaveLength(events ? 1 : 0);
    if (outcome === 'emitted event' && events) expect(emittedBefore).toBe(1);
  });
});
