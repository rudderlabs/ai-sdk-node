// A plain Agents run (not trackedRun) started by a tracked run's tool or guardrail belongs to the
// interaction active when it starts: inside joinInteraction that is the joined one, with its client
// and capture policy, for its model calls and its Agents spans. The tracked run's own model calls
// stay on the run's interaction, and the plain run's lifecycle never changes the run's state, even
// on the run's own Runner. Without a join the sub-run counts for the run, as an agent used as a
// tool does.
import {
  Agent,
  OpenAIChatCompletionsModel,
  OpenAIProvider,
  OpenAIResponsesModel,
  Runner,
  run,
  setTraceProcessors,
  setTracingDisabled,
  tool,
  type InputGuardrail,
  type Model,
} from '@openai/agents';
import { aisdk } from '@openai/agents-extensions/ai-sdk';
import { startMockLlmServer, type MockLlmServer } from '@internal/testkit';
import { convertArrayToReadableStream, MockLanguageModelV4 } from 'ai/test';
import OpenAI from 'openai';
import { afterAll, beforeAll, expect, it } from 'vitest';
import { joinInteraction, startInteraction } from '../src/index.ts';
import { wrapOpenAI } from '../src/openai/index.ts';
import { registerOpenAIAgentsTracing, trackedRun } from '../src/openai-agents/index.ts';
import { checkedClient, setup, type Emitted } from './helpers.ts';

const PRIVATE = 'joined-tenant-private-subrun-request';
const PUBLIC = 'outer-run-public-request';

let llm: MockLlmServer;
beforeAll(async () => {
  llm = await startMockLlmServer();
});
afterAll(() => llm.close());

interface Case {
  where: 'tool' | 'guardrail';
  wrapped: boolean;
  api: 'responses' | 'chat';
  /**
   * `run()` with a model instance, an untracked Runner resolving the sub-agent's model name, or
   * the tracked run's own Runner doing the same.
   */
  subRunner: 'run' | 'Runner' | 'same';
  subStreamed: boolean;
  emitSpans: boolean;
  join: boolean;
  /** The sub-run's call: completed, an HTTP 500, or an AI SDK adapter call (no response ID). */
  sub?: 'ok' | 'failure' | 'adapter' | 'adapter-failure';
}

const adapterUsage = {
  inputTokens: { total: 10, noCache: 10, cacheRead: 0, cacheWrite: 0 },
  outputTokens: { total: 4, text: 4, reasoning: 0 },
};

function adapterModel(fail: boolean): Model {
  const failure = () => {
    if (fail) throw new Error('adapter failure');
  };
  return aisdk(
    new MockLanguageModelV4({
      provider: 'messages',
      modelId: 'claude-haiku-4-5',
      doGenerate: async () => {
        failure();
        return {
          content: [{ type: 'text', text: 'sub answer' }],
          finishReason: { unified: 'stop', raw: 'end_turn' },
          usage: adapterUsage,
          warnings: [],
        };
      },
      doStream: async () => {
        failure();
        return {
          stream: convertArrayToReadableStream([
            { type: 'text-start', id: '0' },
            { type: 'text-delta', id: '0', delta: 'sub answer' },
            { type: 'text-end', id: '0' },
            {
              type: 'finish',
              finishReason: { unified: 'stop', raw: 'end_turn' },
              usage: adapterUsage,
            },
          ]),
        };
      },
    }),
  ) as Model;
}

async function scenario(c: Case) {
  const outerClient = setup({ emitSpans: c.emitSpans, emitLlmCalls: true });
  const targetClient = checkedClient();
  const processor = registerOpenAIAgentsTracing();
  setTracingDisabled(false);
  setTraceProcessors([processor]);
  // The run's interaction captures content; the joined one does not and has its own client.
  const outer = startInteraction({ userId: 'outer', captureContent: true });
  const target = startInteraction({
    userId: 'joined',
    accountId: 'joined-tenant',
    captureContent: false,
    analytics: targetClient,
  });
  const raw = new OpenAI({ apiKey: 'test', baseURL: llm.openaiBaseUrl, maxRetries: 0 });
  const client = c.wrapped ? wrapOpenAI(raw) : raw;
  const useResponses = c.api === 'responses';
  const runner = new Runner({
    modelProvider: new OpenAIProvider({ openAIClient: client, useResponses }),
  });
  const sub = c.sub ?? 'ok';
  const subName = sub === 'failure' ? 'gpt-sub-server-error' : 'gpt-sub';
  const subModel = sub.startsWith('adapter')
    ? adapterModel(sub === 'adapter-failure')
    : c.subRunner !== 'run'
      ? subName
      : useResponses
        ? new OpenAIResponsesModel(client, subName)
        : new OpenAIChatCompletionsModel(client, subName);
  const subRun = async (): Promise<void> => {
    const subAgent = new Agent({
      name: 'sub-agent',
      instructions: `Answer ${PRIVATE}`,
      model: subModel,
    });
    const subRunner =
      c.subRunner === 'same'
        ? runner
        : c.subRunner === 'Runner'
          ? new Runner({
              modelProvider: new OpenAIProvider({ openAIClient: client, useResponses }),
            })
          : undefined;
    try {
      if (c.subStreamed) {
        const result = subRunner
          ? await subRunner.run(subAgent, PRIVATE, { stream: true })
          : await run(subAgent, PRIVATE, { stream: true });
        for await (const _event of result);
        await result.completed;
      } else if (subRunner) await subRunner.run(subAgent, PRIVATE);
      else await run(subAgent, PRIVATE);
    } catch (error) {
      // A failed sub-run is the tool's or guardrail's to handle; the run goes on.
      if (!sub.endsWith('failure')) throw error;
    }
  };
  const appWork = () => (c.join ? joinInteraction({ interactionId: target.id }, subRun) : subRun());
  const lookup = tool({
    name: 'lookup_order',
    description: 'Looks up an order',
    parameters: {
      type: 'object',
      properties: { orderId: { type: 'string' } },
      required: ['orderId'],
      additionalProperties: false,
    },
    execute: async () => {
      await appWork();
      return 'shipped';
    },
  });
  const guardrail: InputGuardrail = {
    name: 'subrun-guardrail',
    execute: async () => {
      await appWork();
      return { tripwireTriggered: false, outputInfo: null };
    },
  };
  const agent = new Agent({
    name: 'outer-agent',
    model: 'gpt-outer',
    tools: c.where === 'tool' ? [lookup] : [],
    inputGuardrails: c.where === 'guardrail' ? [guardrail] : [],
  });
  // The mock model calls lookup_order for an order number, then answers.
  const input = c.where === 'tool' ? `Where is order 12345? ${PUBLIC}` : PUBLIC;
  try {
    await trackedRun(runner, agent, input, {}, { interaction: outer });
    for (let i = 0; i < 5; i++) await new Promise<void>((r) => setImmediate(r));
  } finally {
    target.end();
    outer.end();
    setTraceProcessors([]);
    setTracingDisabled(true);
    await processor.shutdown();
  }
  return { outer, target, outerClient, targetClient };
}

const gen = (e: Emitted) => e.properties.gen_ai as Record<string, unknown> | undefined;
const isChat = (e: Emitted) => e.event === 'ai_otel_span' && gen(e)?.operation_name === 'chat';
const spanNames = (client: { events: Emitted[] }) =>
  client.events.filter((e) => e.event === 'ai_otel_span').map((e) => e.properties.span_name);

async function expectOwners(c: Case) {
  const r = await scenario(c);
  const all = [...r.outerClient.events, ...r.targetClient.events];
  const countOf = (id: string) =>
    all.find((e) => e.event === 'ai_response_received' && e.properties.interaction_id === id)
      ?.properties.llm_call_count;
  const runTurns = c.where === 'tool' ? 2 : 1;
  const outerCalls = r.outerClient.named('ai_llm_response_received');
  const targetCalls = r.targetClient.named('ai_llm_response_received');
  // The run's own calls keep the run's agent, model and prompt, whatever the sub-run did.
  const ownCalls = outerCalls.filter((e) => JSON.stringify(e).includes(PUBLIC));
  expect(ownCalls.map((e) => e.properties.interaction_id)).toEqual(
    Array(runTurns).fill(r.outer.id),
  );
  for (const e of ownCalls) {
    expect(String(e.properties.model)).toMatch(/^gpt-outer/);
    expect(JSON.stringify(e)).not.toContain(PRIVATE);
  }
  const breakdown = r.outerClient.response().usage_breakdown as Array<Record<string, unknown>>;
  const ownBreakdown = breakdown.filter((b) => b.agent_name === 'outer-agent');
  expect(ownBreakdown.reduce((n, b) => n + Number(b.call_count), 0)).toBe(runTurns);
  for (const b of ownBreakdown) expect(String(b.model)).toMatch(/^gpt-outer/);
  if (c.join) {
    expect([countOf(r.outer.id), countOf(r.target.id)], 'llm_call_count').toEqual([runTurns, 1]);
    expect(outerCalls).toHaveLength(runTurns);
    // The sub-run's call: once, on the joined client and interaction, without content.
    expect(targetCalls.map((e) => e.properties.interaction_id)).toEqual([r.target.id]);
    if (c.sub?.endsWith('failure')) expect(targetCalls[0]?.properties.error_type).toBeDefined();
    expect(all.filter((e) => JSON.stringify(e).includes(PRIVATE)).map((e) => e.event)).toEqual([]);
    expect(JSON.stringify(r.targetClient.events)).not.toContain(PUBLIC);
    for (const e of r.targetClient.events) expect(e.properties.interaction_id).toBe(r.target.id);
    if (c.emitSpans) {
      expect(spanNames(r.outerClient)).toContain('outer-agent');
      expect(spanNames(r.outerClient)).not.toContain('sub-agent');
      expect(spanNames(r.targetClient)).toContain('sub-agent');
    }
    if (c.emitSpans && (c.sub ?? 'ok') === 'ok') {
      expect(
        [r.outerClient, r.targetClient].map((client) => client.events.filter(isChat).length),
        'chat spans (outer, joined)',
      ).toEqual([runTurns, 1]);
      // The sub-run's Agents spans (its workflow, turn, agent and model call) report to the join.
      expect(spanNames(r.targetClient).sort()).toEqual(
        [
          'Agent workflow',
          c.api === 'responses' ? 'response' : 'generation',
          'sub-agent',
          'turn',
        ].sort(),
      );
      expect(spanNames(r.outerClient).filter((name) => name === 'Agent workflow')).toHaveLength(1);
    }
  } else {
    // An agent run from the run's own tool or guardrail keeps counting for the run.
    expect([countOf(r.outer.id), countOf(r.target.id)], 'llm_call_count').toEqual([
      runTurns + 1,
      0,
    ]);
    expect(outerCalls.map((e) => e.properties.interaction_id)).toEqual(
      Array(runTurns + 1).fill(r.outer.id),
    );
    expect(targetCalls).toEqual([]);
    if (c.emitSpans)
      expect(
        [r.outerClient, r.targetClient].map((client) => client.events.filter(isChat).length),
        'chat spans (outer, joined)',
      ).toEqual([runTurns + 1, 0]);
  }
}

const places = ['tool', 'guardrail'] as const;
const apis = ['responses', 'chat'] as const;
const bools = [false, true];

const matrix: Case[] = places.flatMap((where) =>
  bools.flatMap((wrapped) =>
    apis.flatMap((api) =>
      (['run', 'Runner'] as const).flatMap((subRunner) =>
        bools.flatMap((subStreamed) =>
          bools.flatMap((emitSpans) =>
            [true, false].map((join) => ({
              where,
              wrapped,
              api,
              subRunner,
              subStreamed,
              emitSpans,
              join,
            })),
          ),
        ),
      ),
    ),
  ),
);

it.each(matrix)(
  'plain sub-run in a $where, wrapped=$wrapped $api $subRunner streamed=$subStreamed spans=$emitSpans join=$join',
  expectOwners,
);

// A failed call and an AI SDK adapter call carry no response ID: each is still recorded once.
it.each(
  places.flatMap((where) =>
    bools.flatMap((wrapped) =>
      apis.flatMap((api) =>
        (['run', 'Runner'] as const).flatMap((subRunner) =>
          bools.flatMap((subStreamed) =>
            bools.map((emitSpans): Case => ({
              where,
              wrapped,
              api,
              subRunner,
              subStreamed,
              emitSpans,
              join: true,
              sub: 'failure',
            })),
          ),
        ),
      ),
    ),
  ),
)(
  'failed sub-run call in a $where counts once in the join: wrapped=$wrapped $api $subRunner streamed=$subStreamed spans=$emitSpans',
  expectOwners,
);

it.each(
  places.flatMap((where) =>
    (['adapter', 'adapter-failure'] as const).flatMap((sub) =>
      bools.flatMap((subStreamed) =>
        bools.map((emitSpans): Case => ({
          where,
          wrapped: true,
          api: 'responses',
          subRunner: 'run',
          subStreamed,
          emitSpans,
          join: true,
          sub,
        })),
      ),
    ),
  ),
)(
  'AI SDK adapter sub-run call in a $where counts once in the join: $sub streamed=$subStreamed spans=$emitSpans',
  expectOwners,
);

// A plain run on the tracked run's own Runner leaves the run's agent, model and prompt alone.
it.each(
  places.flatMap((where) =>
    bools.flatMap((wrapped) =>
      apis.flatMap((api) =>
        bools.flatMap((subStreamed) =>
          bools.flatMap((emitSpans) =>
            [true, false].map((join): Case => ({
              where,
              wrapped,
              api,
              subRunner: 'same',
              subStreamed,
              emitSpans,
              join,
            })),
          ),
        ),
      ),
    ),
  ),
)(
  'plain sub-run on the run’s own Runner in a $where: wrapped=$wrapped $api streamed=$subStreamed spans=$emitSpans join=$join',
  expectOwners,
);
