// An interaction activated explicitly inside a tracked OpenAI Agents run (aiInteraction, aiTask or
// interaction.run, with or without an enclosing join) owns the work started in it, with its own
// capture policy. Reproduces the python#123 review's Node parity finding against the real runner.
import {
  Agent,
  OpenAIProvider,
  Runner,
  Usage,
  setTraceProcessors,
  setTracingDisabled,
  tool,
  type Model,
  type ModelResponse,
} from '@openai/agents';
import { ScriptedModel, assistantMessage, functionCall } from '@openai/agents/testing';
import { aisdk } from '@openai/agents-extensions/ai-sdk';
import { startMockLlmServer, type MockLlmServer } from '@internal/testkit';
import { convertArrayToReadableStream, MockLanguageModelV4 } from 'ai/test';
import { afterAll, beforeAll, expect, it } from 'vitest';
import * as sdk from '../src/index.ts';
import type { CaptureContent, Interaction } from '../src/index.ts';
import {
  registerOpenAIAgentsTracing,
  trackedRun,
  trackedRunStreamed,
} from '../src/openai-agents/index.ts';
import { checkedClient, setup, type FakeAnalytics } from './helpers.ts';

const PRIVATE = 'private-subagent-request';

let llm: MockLlmServer;
beforeAll(async () => {
  llm = await startMockLlmServer();
});
afterAll(() => llm.close());

type Api = 'responses' | 'chat' | 'aisdk';
type Scope = 'interaction' | 'task' | 'run' | 'none';
interface Case {
  api: Api;
  emitSpans: boolean;
  nestedStream?: boolean;
  scope: Scope;
  joined?: boolean;
  placement?: 'tool' | 'guardrail';
  outerStreamed?: boolean;
  outerCapture?: CaptureContent;
  childCapture?: CaptureContent;
  /** The explicit scope sends through its own RudderStack client. */
  childClient?: boolean;
}

const adapterUsage = {
  inputTokens: { total: 10, noCache: 10, cacheRead: 0, cacheWrite: 0 },
  outputTokens: { total: 4, text: 4, reasoning: 0 },
};

function nestedModel(api: Api): Model | string {
  if (api !== 'aisdk') return 'gpt-4o-mini';
  return aisdk(
    new MockLanguageModelV4({
      provider: 'messages',
      modelId: 'claude-haiku-4-5',
      doGenerate: async () => ({
        content: [{ type: 'text', text: 'private-subagent-answer' }],
        finishReason: { unified: 'stop', raw: 'end_turn' },
        usage: adapterUsage,
        warnings: [],
      }),
      doStream: async () => ({
        stream: convertArrayToReadableStream([
          { type: 'text-start', id: '0' },
          { type: 'text-delta', id: '0', delta: 'private-subagent-answer' },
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
}

const outerResponse = (id: string, output: ModelResponse['output']): ModelResponse => ({
  responseId: id,
  usage: new Usage({ requests: 1, inputTokens: 10, outputTokens: 4 }),
  output,
});

interface Outcome {
  a: FakeAnalytics;
  /** Where the explicit scope's events go. */
  childEvents: FakeAnalytics;
  outer: Interaction;
  target: Interaction;
  childId: () => string | undefined;
  /** The private request and the nested run's answer. */
  secrets: () => string[];
}

async function scenario(c: Case): Promise<Outcome> {
  const a = setup({ emitSpans: c.emitSpans, emitLlmCalls: true });
  const childClient = c.childClient ? checkedClient() : undefined;
  const analytics = childClient ? { analytics: childClient } : {};
  const processor = registerOpenAIAgentsTracing();
  setTracingDisabled(false);
  setTraceProcessors([processor]);
  const outer = sdk.startInteraction({ userId: 'outer', captureContent: c.outerCapture ?? true });
  // Captures everything: work that wrongly went to the joined interaction would show up.
  const target = sdk.startInteraction({ userId: 'joined', captureContent: true });
  let childId: string | undefined;
  let answer: unknown;
  const nested = async () => {
    const runner = new Runner({
      modelProvider: new OpenAIProvider({
        apiKey: 'test',
        baseURL: llm.openaiBaseUrl,
        useResponses: c.api === 'responses',
      }),
    });
    const agent = new Agent({ name: 'private-child', model: nestedModel(c.api) });
    if (!c.nestedStream) answer = (await runner.run(agent, PRIVATE)).finalOutput;
    else {
      const result = await runner.run(agent, PRIVATE, { stream: true });
      for await (const _event of result);
      await result.completed;
      answer = result.finalOutput;
    }
    expect(typeof answer === 'string' && answer.length > 10).toBe(true);
    return answer;
  };
  const scoped = async () => {
    const capture = c.childCapture ?? false;
    if (c.scope === 'none') return nested();
    if (c.scope === 'interaction')
      return sdk.aiInteraction({ userId: 'child', captureContent: capture, ...analytics }, (i) => {
        childId = i.id;
        return nested();
      });
    if (c.scope === 'task')
      return sdk.aiTask('private-task', { captureContent: capture, ...analytics }, (i) => {
        childId = i.id;
        return nested();
      });
    const child = sdk.startInteraction({ userId: 'child', captureContent: capture, ...analytics });
    childId = child.id;
    try {
      return await child.run(nested);
    } finally {
      child.end();
    }
  };
  const delegateWork = async () => {
    if (c.joined) await sdk.joinInteraction({ interactionId: target.id }, scoped);
    else await scoped();
  };
  const guardrail = c.placement === 'guardrail';
  const delegate = tool({
    name: 'delegate',
    description: 'Run a private child agent',
    parameters: { type: 'object', properties: {}, required: [], additionalProperties: false },
    execute: async () => {
      await delegateWork();
      return 'delegated';
    },
  });
  const model = new ScriptedModel(
    guardrail
      ? [outerResponse('outer-1', [assistantMessage('done')])]
      : [
          outerResponse('outer-1', [functionCall('delegate', '{}', { callId: 'tool-1' })]),
          outerResponse('outer-2', [assistantMessage('done')]),
        ],
  );
  const agent = new Agent({
    name: 'outer-agent',
    model,
    tools: guardrail ? [] : [delegate],
    inputGuardrails: guardrail
      ? [
          {
            name: 'screen',
            runInParallel: false,
            execute: async () => {
              await delegateWork();
              return { tripwireTriggered: false, outputInfo: null };
            },
          },
        ]
      : [],
  });
  const runner = new Runner({ model });
  try {
    await outer.run(async () => {
      if (c.outerStreamed) {
        const result = await trackedRunStreamed(runner, agent, 'hello');
        for await (const _event of result);
        await result.completed;
        expect(result.finalOutput).toBe('done');
      } else expect((await trackedRun(runner, agent, 'hello')).finalOutput).toBe('done');
    });
    await new Promise<void>((r) => setImmediate(r));
    target.end();
    outer.end();
  } finally {
    setTraceProcessors([]);
    setTracingDisabled(true);
    await processor.shutdown();
  }
  return {
    a,
    childEvents: childClient ?? a,
    outer,
    target,
    childId: () => childId,
    secrets: () => [PRIVATE, String(answer)],
  };
}

/** Events, in every client, carrying the private request or the nested run's answer. */
const leaks = (r: Outcome) =>
  [...new Set([r.a, r.childEvents])]
    .flatMap((client) => client.events)
    .filter((e) => r.secrets().some((secret) => JSON.stringify(e).includes(secret)))
    .map((e) => e.event);
const llmCalls = (a: FakeAnalytics, id: string | undefined) =>
  a.named('ai_response_received').find((e) => e.properties.interaction_id === id)?.properties
    .llm_call_count;
const perCall = (a: FakeAnalytics, id: string | undefined) =>
  a.named('ai_llm_response_received').filter((e) => e.properties.interaction_id === id).length;
const chatSpans = (a: FakeAnalytics) =>
  a
    .named('ai_otel_span')
    .filter(
      (e) =>
        (e.properties.gen_ai as { operation_name?: string } | undefined)?.operation_name === 'chat',
    );

function expectChildOwnsNestedWork(c: Case, r: Outcome) {
  const { a, childEvents, outer, target, childId } = r;
  const outerCalls = c.placement === 'guardrail' ? 1 : 2;
  expect({
    outer: llmCalls(a, outer.id),
    child: llmCalls(childEvents, childId()),
    joined: llmCalls(a, target.id),
  }).toEqual({ outer: outerCalls, child: 1, joined: 0 });
  expect({ outer: perCall(a, outer.id), child: perCall(childEvents, childId()) }).toEqual({
    outer: outerCalls,
    child: 1,
  });
  // A separate client gets all of the child's events, and only those.
  if (childEvents !== a) {
    expect(a.events.filter((e) => e.properties.interaction_id === childId())).toEqual([]);
    expect(new Set(childEvents.events.map((e) => e.properties.interaction_id))).toEqual(
      new Set([childId()]),
    );
  }
  if (c.emitSpans) {
    // The nested run's model call and agent spans report into the child.
    const spans = childEvents.named('ai_otel_span');
    const nestedSpans = [
      ...chatSpans(childEvents),
      ...spans.filter((e) => e.properties.span_name === 'private-child'),
    ];
    expect(nestedSpans.length).toBeGreaterThan(0);
    expect(new Set(nestedSpans.map((e) => e.properties.interaction_id))).toEqual(
      new Set([childId()]),
    );
  }
}

const matrix = (['responses', 'chat'] as const).flatMap((api) =>
  [false, true].flatMap((emitSpans) =>
    [false, true].flatMap((nestedStream) =>
      (['interaction', 'task', 'run'] as const).flatMap((scope) =>
        [false, true].map((joined) => ({ api, emitSpans, nestedStream, scope, joined })),
      ),
    ),
  ),
);

it.each(matrix)(
  'a capture-off $scope scope in a tool owns its nested run: $api, spans=$emitSpans, streamed=$nestedStream, joined=$joined',
  async (c) => {
    const r = await scenario(c);
    expect(leaks(r)).toEqual([]);
    expectChildOwnsNestedWork(c, r);
  },
);

it.each(
  [false, true].flatMap((emitSpans) =>
    [false, true].flatMap((nestedStream) =>
      (['interaction', 'task', 'run'] as const).map((scope) => ({
        api: 'aisdk' as const,
        emitSpans,
        nestedStream,
        scope,
      })),
    ),
  ),
)(
  'a capture-off $scope scope owns a nested AI SDK adapter run: spans=$emitSpans, streamed=$nestedStream',
  async (c) => {
    const r = await scenario(c);
    expect(leaks(r)).toEqual([]);
    expectChildOwnsNestedWork(c, r);
  },
);

it.each(
  (['responses', 'chat'] as const).flatMap((api) =>
    [false, true].flatMap((emitSpans) =>
      [false, true].map((nestedStream) => ({
        api,
        emitSpans,
        nestedStream,
        scope: 'run' as const,
        placement: 'guardrail' as const,
      })),
    ),
  ),
)(
  'a capture-off scope in an input guardrail owns its nested run: $api, spans=$emitSpans, streamed=$nestedStream',
  async (c) => {
    const r = await scenario(c);
    expect(leaks(r)).toEqual([]);
    expectChildOwnsNestedWork(c, r);
  },
);

it.each(
  (['responses', 'chat'] as const).flatMap((api) =>
    [false, true].map((emitSpans) => ({
      api,
      emitSpans,
      nestedStream: true,
      scope: 'interaction' as const,
      outerStreamed: true,
    })),
  ),
)(
  'a capture-off scope owns its nested run inside a streamed tracked run: $api, spans=$emitSpans',
  async (c) => {
    const r = await scenario(c);
    expect(leaks(r)).toEqual([]);
    expectChildOwnsNestedWork(c, r);
  },
);

it.each(
  (['responses', 'chat'] as const).flatMap((api) =>
    [false, true].flatMap((emitSpans) =>
      (['interaction', 'task', 'run'] as const).flatMap((scope) =>
        [false, true].map((joined) => ({ api, emitSpans, scope, joined, childClient: true })),
      ),
    ),
  ),
)(
  'a capture-off $scope scope with its own client gets its nested run there: $api, spans=$emitSpans, joined=$joined',
  async (c) => {
    const r = await scenario(c);
    expect(leaks(r)).toEqual([]);
    expectChildOwnsNestedWork(c, r);
  },
);

it.each(['responses', 'chat'] as const)(
  'per-feature flags of the explicit scope apply, not the run’s: llmCalls on, spans off (%s)',
  async (api) => {
    const c: Case = {
      api,
      emitSpans: true,
      scope: 'run',
      outerCapture: false,
      childCapture: { llmCalls: true, spans: false },
    };
    const r = await scenario(c);
    const child = r.childId();
    // Only the child's per-call event carries its input; no span and no outer event does.
    expect(
      r.a.events.filter((e) => JSON.stringify(e).includes(PRIVATE)).map((e) => e.event),
    ).toEqual(['ai_llm_response_received']);
    expect(
      r.a
        .named('ai_llm_response_received')
        .filter((e) => JSON.stringify(e).includes(PRIVATE))
        .map((e) => e.properties.interaction_id),
    ).toEqual([child]);
    expectChildOwnsNestedWork(c, r);
  },
);

it.each(['responses', 'chat'] as const)(
  'per-feature flags of the explicit scope apply, not the run’s: llmCalls off, spans on (%s)',
  async (api) => {
    const c: Case = {
      api,
      emitSpans: true,
      scope: 'run',
      outerCapture: { llmCalls: true, spans: false },
      childCapture: { llmCalls: false, spans: true },
    };
    const r = await scenario(c);
    const child = r.childId();
    const leaked = r.a.events.filter((e) => JSON.stringify(e).includes(PRIVATE));
    expect(leaked.length).toBeGreaterThan(0);
    expect(new Set(leaked.map((e) => e.event))).toEqual(new Set(['ai_otel_span']));
    expect(new Set(leaked.map((e) => e.properties.interaction_id))).toEqual(new Set([child]));
    expectChildOwnsNestedWork(c, r);
  },
);

it.each(
  (['responses', 'chat'] as const).flatMap((api) =>
    [false, true].map((emitSpans) => ({ api, emitSpans, scope: 'none' as const, joined: true })),
  ),
)(
  'a plain run started under a join alone inside a tracked run counts for the join: $api, spans=$emitSpans',
  async (c) => {
    const { a, outer, target } = await scenario(c);
    expect({ outer: llmCalls(a, outer.id), joined: llmCalls(a, target.id) }).toEqual({
      outer: 2,
      joined: 1,
    });
  },
);
