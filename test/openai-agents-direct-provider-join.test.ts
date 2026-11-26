// A wrapped provider call made directly by a tool or guardrail of a tracked OpenAI Agents run is
// not the run's model call: inside joinInteraction it belongs to the joined interaction, under that
// interaction's client and capture policy, never to the run's. Without a join it stays in the
// run's interaction, which is the ambient one.
import {
  Agent,
  Runner,
  Usage,
  setTraceProcessors,
  setTracingDisabled,
  tool,
  type InputGuardrail,
  type Model,
  type ModelResponse,
  type StreamEvent,
} from '@openai/agents';
import { startMockLlmServer, type MockLlmServer } from '@internal/testkit';
import OpenAI from 'openai';
import { afterAll, beforeAll, expect, it } from 'vitest';
import { joinInteraction, startInteraction } from '../src/index.ts';
import { wrapOpenAI } from '../src/openai/index.ts';
import { registerOpenAIAgentsTracing, trackedRun } from '../src/openai-agents/index.ts';
import { checkedClient, setup, type Emitted } from './helpers.ts';

const PRIVATE = 'joined-tenant-private-request';
const OUTER_TURNS = ['outer-1', 'outer-2'];

let llm: MockLlmServer;
beforeAll(async () => {
  llm = await startMockLlmServer();
});
afterAll(() => llm.close());

interface Case {
  where: 'tool' | 'guardrail';
  api: 'responses' | 'chat';
  streamed: boolean;
  emitSpans: boolean;
  tracing: boolean;
  join: boolean;
}

const response = (id: string, output: ModelResponse['output']): ModelResponse => ({
  usage: new Usage({ requests: 1, inputTokens: 3, outputTokens: 1 }),
  responseId: id,
  output,
});

const answer = (id: string) =>
  response(id, [
    {
      type: 'message',
      role: 'assistant',
      status: 'completed',
      content: [{ type: 'output_text', text: 'done' }],
    },
  ]);

/** The run's own model is scripted: a tool call (tool placement), then an answer. */
function scriptedModel(where: Case['where']): Model {
  let turns = 0;
  return {
    getResponse: async () =>
      where === 'tool' && ++turns === 1
        ? response(OUTER_TURNS[0]!, [
            {
              type: 'function_call',
              callId: 'tool-1',
              name: 'direct',
              arguments: '{}',
              status: 'completed',
            },
          ])
        : answer(where === 'tool' ? OUTER_TURNS[1]! : OUTER_TURNS[0]!),
    // eslint-disable-next-line require-yield -- the run is not streamed
    async *getStreamedResponse(): AsyncIterable<StreamEvent> {
      throw new Error('unused');
    },
  };
}

async function scenario(c: Case) {
  const outerClient = setup({ emitSpans: c.emitSpans, emitLlmCalls: true });
  const targetClient = checkedClient();
  const processor = c.tracing ? registerOpenAIAgentsTracing() : undefined;
  setTracingDisabled(!c.tracing);
  setTraceProcessors(processor ? [processor] : []);
  // The run's interaction captures content; the joined one does not and has its own client.
  const outer = startInteraction({ userId: 'outer', captureContent: true });
  const target = startInteraction({
    userId: 'joined',
    accountId: 'joined-tenant',
    captureContent: false,
    analytics: targetClient,
  });
  const openai = wrapOpenAI(
    new OpenAI({ apiKey: 'test', baseURL: llm.openaiBaseUrl, maxRetries: 0 }),
  );
  const direct = async (): Promise<void> => {
    const stream = c.streamed;
    if (c.api === 'responses') {
      const result = await openai.responses.create({
        model: 'gpt-test',
        input: PRIVATE,
        ...(stream ? { stream: true as const } : {}),
      });
      if (stream) for await (const _event of result as AsyncIterable<unknown>);
    } else {
      const result = await openai.chat.completions.create({
        model: 'gpt-test',
        messages: [{ role: 'user', content: PRIVATE }],
        ...(stream ? { stream: true as const } : {}),
      });
      if (stream) for await (const _event of result as AsyncIterable<unknown>);
    }
  };
  const appCall = () => (c.join ? joinInteraction({ interactionId: target.id }, direct) : direct());
  const direct_tool = tool({
    name: 'direct',
    description: 'Calls the provider directly',
    parameters: { type: 'object', properties: {}, required: [], additionalProperties: false },
    execute: async () => {
      await appCall();
      return 'ok';
    },
  });
  const guardrail: InputGuardrail = {
    name: 'direct-guardrail',
    execute: async () => {
      await appCall();
      return { tripwireTriggered: false, outputInfo: null };
    },
  };
  const model = scriptedModel(c.where);
  const agent = new Agent({
    name: 'outer-agent',
    model,
    tools: c.where === 'tool' ? [direct_tool] : [],
    inputGuardrails: c.where === 'guardrail' ? [guardrail] : [],
  });
  try {
    await outer.run(() => trackedRun(new Runner({ model }), agent, 'hi'));
    for (let i = 0; i < 5; i++) await new Promise<void>((r) => setImmediate(r));
  } finally {
    target.end();
    outer.end();
    setTraceProcessors([]);
    setTracingDisabled(true);
    await processor?.shutdown();
  }
  return { outer, target, outerClient, targetClient };
}

const isChat = (e: Emitted) =>
  e.event === 'ai_otel_span' &&
  (e.properties.gen_ai as { operation_name?: string } | undefined)?.operation_name === 'chat';
const ofCall = (e: Emitted) =>
  !OUTER_TURNS.includes(
    (e.properties.response_id as string | undefined) ??
      (e.properties.gen_ai as { response_id?: string } | undefined)?.response_id ??
      '',
  );

const matrix = (['tool', 'guardrail'] as const).flatMap((where) =>
  (['responses', 'chat'] as const).flatMap((api) =>
    [false, true].flatMap((streamed) =>
      [false, true].flatMap((emitSpans) =>
        [false, true].flatMap((tracing) =>
          [true, false].map((join) => ({ where, api, streamed, emitSpans, tracing, join })),
        ),
      ),
    ),
  ),
);

it.each(matrix)(
  'direct provider call in a $where, $api streamed=$streamed spans=$emitSpans agentsTracing=$tracing join=$join',
  async (c) => {
    const r = await scenario(c);
    const owner = c.join ? 'target' : 'outer';
    const all = [...r.outerClient.events, ...r.targetClient.events];
    const countOf = (id: string) =>
      all.find((e) => e.event === 'ai_response_received' && e.properties.interaction_id === id)
        ?.properties.llm_call_count;
    const runTurns = c.where === 'tool' ? OUTER_TURNS.length : 1;
    expect([countOf(r.outer.id), countOf(r.target.id)]).toEqual(
      c.join ? [runTurns, 1] : [runTurns + 1, 0],
    );
    // One per-call event for the direct call, in its owner's interaction and client only.
    const perCall = all.filter((e) => e.event === 'ai_llm_response_received' && ofCall(e));
    expect(perCall.map((e) => e.properties.interaction_id)).toEqual([
      (owner === 'target' ? r.target : r.outer).id,
    ]);
    const client = owner === 'target' ? r.targetClient : r.outerClient;
    expect(
      client.events.filter((e) => ofCall(e) && e.event === 'ai_llm_response_received'),
    ).toHaveLength(1);
    // The joined interaction does not capture content, so the private request reaches no event.
    const leaks = all.filter((e) => JSON.stringify(e).includes(PRIVATE));
    if (c.join) expect(leaks.map((e) => e.event)).toEqual([]);
    for (const e of r.targetClient.events) expect(e.properties.interaction_id).toBe(r.target.id);
    if (c.emitSpans) {
      const chat = all.filter((e) => isChat(e) && ofCall(e));
      expect(chat.map((e) => e.properties.interaction_id)).toEqual([
        (owner === 'target' ? r.target : r.outer).id,
      ]);
    }
  },
);
