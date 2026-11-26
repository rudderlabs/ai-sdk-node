// Real Agents event dispatch and provider models: listener work must use its ambient scope,
// including async resources that outlive dispatch, without claiming the run's model calls.
import {
  Agent,
  OpenAIProvider,
  Runner,
  Usage,
  setTraceProcessors,
  setTracingDisabled,
  tool,
  type Model,
  type ModelRequest,
  type ModelResponse,
  type StreamEvent,
} from '@openai/agents';
import { startMockLlmServer, type MockLlmServer } from '@internal/testkit';
import OpenAI from 'openai';
import { afterAll, beforeAll, expect, it } from 'vitest';
import { joinInteraction, startInteraction } from '../src/index.ts';
import { wrapOpenAI } from '../src/openai/index.ts';
import {
  registerOpenAIAgentsTracing,
  trackedRun,
  trackedRunStreamed,
} from '../src/openai-agents/index.ts';
import { checkedClient, setup } from './helpers.ts';

const PRIVATE = 'private-listener-model-request';
const PUBLIC = 'public-run-request';
const events = [
  'agent_start',
  'agent_end',
  'agent_handoff',
  'agent_tool_start',
  'agent_tool_end',
] as const;
type Event = (typeof events)[number];
type Schedule = 'sync' | 'promise' | 'timeout' | 'microtask';
const schedules: Schedule[] = ['sync', 'promise', 'timeout', 'microtask'];
let llm: MockLlmServer;
beforeAll(async () => {
  llm = await startMockLlmServer();
});
afterAll(() => llm.close());

function scripted(id: string, name: string): Model {
  const response: ModelResponse = {
    responseId: id,
    usage: new Usage({ requests: 1, inputTokens: 3, outputTokens: 1 }),
    output: [{ type: 'function_call', callId: id, name, arguments: '{}', status: 'completed' }],
  };
  return {
    async getResponse() {
      return response;
    },
    async *getStreamedResponse(): AsyncIterable<StreamEvent> {
      yield {
        type: 'response_done',
        response: {
          id,
          output: [
            { type: 'function_call', callId: id, name, arguments: '{}', status: 'completed' },
          ],
          usage: { requests: 1, inputTokens: 3, outputTokens: 1, totalTokens: 4 },
        },
      };
    },
  };
}

interface Case {
  agentListener: boolean;
  event: Event;
  responses: boolean;
  streamed: boolean;
  runStreamed: boolean;
  spans: boolean;
  outerCapture: boolean;
  targetCapture: boolean;
  join: boolean;
  schedule: Schedule;
  awaited: boolean;
  wrapped?: boolean;
  tracing?: boolean;
  nested?: boolean;
}

async function scenario(c: Case): Promise<void> {
  const outerClient = setup({ emitSpans: c.spans, emitLlmCalls: true });
  const targetClient = checkedClient();
  const nestedClient = checkedClient();
  setTracingDisabled(c.tracing === false);
  setTraceProcessors([registerOpenAIAgentsTracing()]);
  const outer = startInteraction({ userId: 'outer', captureContent: c.outerCapture });
  const target = startInteraction({
    userId: 'private',
    analytics: targetClient,
    captureContent: c.targetCapture,
  });
  const inner = c.nested
    ? startInteraction({ userId: 'nested', analytics: nestedClient, captureContent: true })
    : undefined;
  const openai = new OpenAI({ apiKey: 'test', baseURL: llm.openaiBaseUrl, maxRetries: 0 });
  const provider = new OpenAIProvider({
    openAIClient: c.wrapped === false ? openai : wrapOpenAI(openai),
    useResponses: c.responses,
  });
  const delegate = await provider.getModel('gpt-test');
  const request: ModelRequest = {
    input: PRIVATE,
    modelSettings: {},
    tools: [],
    outputType: 'text',
    handoffs: [],
    tracing: c.tracing !== false,
  };
  let pending: Promise<void> | undefined;
  let fired = false;
  let dispatchReturned = false;
  const work = async () => {
    if (c.schedule !== 'sync') expect(dispatchReturned).toBe(true);
    if (c.nested) {
      // The nested run's own model still wins over a bare join entered by that model.
      const nestedModel: Model = {
        getResponse: (r) =>
          joinInteraction({ interactionId: target.id }, () => delegate.getResponse(r)),
        async *getStreamedResponse(r) {
          const iterator = delegate.getStreamedResponse(r)[Symbol.asyncIterator]();
          while (true) {
            const next = await joinInteraction({ interactionId: target.id }, () => iterator.next());
            if (next.done) return;
            yield next.value;
          }
        },
      };
      const nestedAgent = new Agent({ name: 'nested', model: nestedModel });
      const nestedRunner = new Runner();
      if (c.streamed) {
        const result = await trackedRunStreamed(
          nestedRunner,
          nestedAgent,
          PRIVATE,
          {},
          { interaction: inner! },
        );
        for await (const _event of result);
        await result.completed;
      } else await trackedRun(nestedRunner, nestedAgent, PRIVATE, {}, { interaction: inner! });
    } else if (c.streamed) {
      for await (const _event of delegate.getStreamedResponse(request));
    } else await delegate.getResponse(request);
  };
  const launch = () => {
    if (c.schedule === 'sync') return work();
    if (c.schedule === 'promise') return Promise.resolve().then(work);
    return new Promise<void>((resolve, reject) => {
      const callback = () => {
        void work().then(resolve, reject);
      };
      if (c.schedule === 'timeout') setTimeout(callback, 0);
      else queueMicrotask(callback);
    });
  };
  const listener = () => {
    if (fired) return;
    fired = true;
    pending = c.join ? joinInteraction({ interactionId: target.id }, launch) : launch();
    dispatchReturned = true;
    return pending;
  };
  // The SDK ignores listener return values. Async listeners await their work internally;
  // the next own model can also await it, while fire-and-forget work is settled after the run.
  const callback = c.awaited
    ? async () => {
        await listener();
      }
    : () => {
        void listener();
      };
  const lookup = tool({
    name: 'lookup',
    description: 'lookup',
    parameters: { type: 'object', properties: {}, required: [], additionalProperties: false },
    execute: () => 'found',
  });
  const toolModel = scripted('own-tool', 'lookup');
  let turns = 0;
  const own: Model = {
    async getResponse(r) {
      if (c.awaited) await pending;
      return ++turns === 1 ? toolModel.getResponse(r) : delegate.getResponse(r);
    },
    async *getStreamedResponse(r) {
      if (c.awaited) await pending;
      yield* ++turns === 1 ? toolModel.getStreamedResponse(r) : delegate.getStreamedResponse(r);
    },
  };
  const specialist = new Agent({ name: 'orders', model: own, tools: [lookup] });
  const agent = new Agent({
    name: 'triage',
    model: scripted('own-handoff', 'transfer_to_orders'),
    handoffs: [specialist],
  });
  const runner = new Runner();
  if (c.agentListener) {
    agent.on(c.event, callback);
    specialist.on(c.event, callback);
  } else runner.on(c.event, callback);
  try {
    if (c.runStreamed) {
      const result = await trackedRunStreamed(runner, agent, PUBLIC, {}, { interaction: outer });
      for await (const _event of result);
      await result.completed;
    } else await trackedRun(runner, agent, PUBLIC, {}, { interaction: outer });
    await pending;
    // Agents dispatches tracing callbacks asynchronously, independently of model completion.
    await new Promise<void>((resolve) => setImmediate(resolve));
    expect(fired).toBe(true);
  } finally {
    outer.end();
    target.end();
    inner?.end();
  }
  const targetOwns = c.join && !c.nested;
  expect([outerClient, targetClient].map((client) => client.response().llm_call_count)).toEqual(
    targetOwns ? [3, 1] : c.nested ? [3, 0] : [4, 0],
  );
  if (c.nested) expect(nestedClient.response().llm_call_count).toBe(1);
  const destination = c.nested ? nestedClient : targetOwns ? targetClient : outerClient;
  const wrong = targetOwns ? outerClient : targetClient;
  expect(JSON.stringify(wrong.events)).not.toContain(PRIVATE);
  expect(JSON.stringify(destination.events).includes(PRIVATE)).toBe(
    c.nested ? true : targetOwns ? c.targetCapture : c.outerCapture,
  );
  expect(JSON.stringify(targetClient.events)).not.toContain(PUBLIC);
  expect(outerClient.named('ai_llm_response_received')).toHaveLength(
    targetOwns || c.nested ? 3 : 4,
  );
  expect(targetClient.named('ai_llm_response_received')).toHaveLength(targetOwns ? 1 : 0);
}

// All capture combinations, APIs, model/run streaming and span settings for each public event.
// Scheduling and awaiting rotate independently across the matrix; the smaller matrix below
// exercises every dispatch/scheduling sibling explicitly, including unwrapped provider spans.
let index = 0;
for (const agentListener of [false, true])
  for (const event of events)
    for (const responses of [false, true])
      for (const streamed of [false, true])
        for (const runStreamed of [false, true])
          for (const spans of [false, true])
            for (const outerCapture of [false, true])
              for (const targetCapture of [false, true])
                for (const join of [false, true]) {
                  const c: Case = {
                    agentListener,
                    event,
                    responses,
                    streamed,
                    runStreamed,
                    spans,
                    outerCapture,
                    targetCapture,
                    join,
                    schedule: schedules[index % schedules.length]!,
                    awaited: Math.floor(index++ / schedules.length) % 2 === 0,
                  };
                  it(`listener ${JSON.stringify(c)}`, () => scenario(c));
                }

for (const agentListener of [false, true])
  for (const event of events)
    for (const schedule of schedules)
      for (const awaited of [false, true])
        for (const join of [false, true])
          for (const wrapped of [false, true])
            for (const responses of [false, true])
              for (const streamed of [false, true]) {
                const c: Case = {
                  agentListener,
                  event,
                  schedule,
                  awaited,
                  join,
                  wrapped,
                  responses,
                  streamed,
                  runStreamed: index % 2 === 0,
                  spans: Math.floor(index++ / 2) % 2 === 0,
                  outerCapture: true,
                  targetCapture: false,
                };
                it(`dispatch ${JSON.stringify(c)}`, () => scenario(c));
              }

for (const agentListener of [false, true])
  for (const responses of [false, true])
    for (const streamed of [false, true])
      for (const nested of [false, true]) {
        const c: Case = {
          agentListener,
          event: 'agent_start',
          responses,
          streamed,
          nested,
          runStreamed: streamed,
          spans: true,
          outerCapture: false,
          targetCapture: true,
          join: true,
          schedule: 'promise',
          awaited: true,
          tracing: false,
        };
        it(`nested/tracing-off ${JSON.stringify(c)}`, () => scenario(c));
      }
