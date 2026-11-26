// One provider call made inside a tracked OpenAI Agents run is recorded once, by the interaction
// that owns it: the run's, even inside joinInteraction (a plain run started there belongs to the
// join); an interaction the app activates inside the run (with or without a join around it) owns it
// instead, and a join entered inside that one wins over it. The owner's client and capture policy
// apply, and no path records the call through both the wrapped client and the Agents integration. Reproduces the python#123 final review's Node
// finding (a wrapped provider in a tracked run's model, inside a join) against the real runner.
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
  type TracingProcessor,
} from '@openai/agents';
import { startMockLlmServer, type MockLlmServer } from '@internal/testkit';
import OpenAI from 'openai';
import { afterAll, beforeAll, expect, it } from 'vitest';
import * as sdk from '../src/index.ts';
import type { CaptureContent, Interaction } from '../src/index.ts';
import { wrapOpenAI } from '../src/openai/index.ts';
import {
  registerOpenAIAgentsTracing,
  trackedRun,
  trackedRunStreamed,
} from '../src/openai-agents/index.ts';
import { checkedClient, setup, type Emitted, type FakeAnalytics } from './helpers.ts';

const PRIVATE = 'private-outer-request';
const OUTER_TURNS = ['outer-1', 'outer-2'];

let llm: MockLlmServer;
beforeAll(async () => {
  llm = await startMockLlmServer();
});
afterAll(() => llm.close());

type Api = 'responses' | 'chat';
/**
 * Scopes around the provider call, outermost first: `join` enters joinInteraction(target),
 * `child` activates a capture-off interaction with its own client (interaction.run).
 */
type Scopes = [] | ['join'] | ['child'] | ['join', 'child'] | ['child', 'join'];
interface Case {
  api: Api;
  streamed: boolean;
  emitSpans: boolean;
  scopes: Scopes;
  /** Where the call is made: the run's own model, or a nested (untracked) run in a tool. */
  placement?: 'model' | 'nested-run';
  /** The OpenAI client is wrapped (default); unwrapped, only the Agents integration sees the call. */
  wrapped?: boolean;
  /** The provider call fails (HTTP 500). */
  failure?: boolean;
  /** Another trace processor ahead of RudderStack's holds every span start until the run ends. */
  delayed?: boolean;
  outerCapture?: CaptureContent;
  olderCopy?: boolean;
}

interface Outcome {
  outer: Interaction;
  target: Interaction;
  child: Interaction;
  clients: { outer: FakeAnalytics; target: FakeAnalytics; child: FakeAnalytics };
}

const response = (id: string, output: ModelResponse['output']): ModelResponse => ({
  usage: new Usage({ requests: 1, inputTokens: 3, outputTokens: 1 }),
  responseId: id,
  output,
});

async function scenario(c: Case): Promise<Outcome> {
  const outerClient = setup({ emitSpans: c.emitSpans, emitLlmCalls: true });
  const targetClient = checkedClient();
  const childClient = checkedClient();
  const processor = registerOpenAIAgentsTracing();
  let release = () => {};
  const held = new Promise<void>((r) => (release = r));
  const holder: TracingProcessor = {
    async onTraceStart() {},
    async onTraceEnd() {},
    async onSpanStart() {
      await held;
    },
    async onSpanEnd() {},
    async shutdown() {},
    async forceFlush() {},
  };
  setTracingDisabled(false);
  setTraceProcessors(c.delayed ? [holder, processor] : [processor]);
  const outer = sdk.startInteraction({
    userId: 'outer',
    captureContent: c.outerCapture ?? false,
  });
  // Captures everything through another tenant's client: work it wrongly took would show up there.
  const target = sdk.startInteraction({
    userId: 'joined',
    accountId: 'joined-tenant',
    captureContent: true,
    analytics: targetClient,
  });
  const child = sdk.startInteraction({
    userId: 'child',
    captureContent: false,
    analytics: childClient,
  });
  if (c.olderCopy) Object.defineProperty(child, 'hasResponse', { value: undefined });
  const scoped = <T>(fn: () => T): T =>
    [...c.scopes]
      .reverse()
      .reduce<() => T>(
        (inner, scope) =>
          scope === 'join'
            ? () => sdk.joinInteraction({ interactionId: target.id }, inner)
            : () => child.run(inner),
        fn,
      )();
  const openai = new OpenAI({ apiKey: 'test', baseURL: llm.openaiBaseUrl, maxRetries: 0 });
  const provider = new OpenAIProvider({
    openAIClient: c.wrapped === false ? openai : wrapOpenAI(openai),
    useResponses: c.api === 'responses',
  });
  const modelName = c.failure ? 'server-error' : 'gpt-test';
  const delegate = await provider.getModel(modelName);
  // An app model that runs the real provider model in the scopes (a callback library, a worker).
  const model: Model = {
    getResponse: (request: ModelRequest): Promise<ModelResponse> =>
      scoped(() => delegate.getResponse(request)),
    async *getStreamedResponse(request: ModelRequest): AsyncIterable<StreamEvent> {
      const iterator = delegate.getStreamedResponse(request)[Symbol.asyncIterator]();
      while (true) {
        const next = await scoped(() => iterator.next());
        if (next.done) return;
        yield next.value;
      }
    },
  };
  const nested = tool({
    name: 'delegate',
    description: 'Run a nested agent',
    parameters: { type: 'object', properties: {}, required: [], additionalProperties: false },
    execute: async () => {
      const runner = new Runner({ modelProvider: provider });
      const agent = new Agent({ name: 'nested-agent', model: modelName });
      return scoped(async () => {
        if (!c.streamed) return String((await runner.run(agent, PRIVATE)).finalOutput);
        const result = await runner.run(agent, PRIVATE, { stream: true });
        for await (const _event of result);
        await result.completed;
        return String(result.finalOutput);
      });
    },
  });
  const placement = c.placement ?? 'model';
  let turns = 0;
  // In the nested-run placement the outer run's own model is scripted: a tool call, then an answer.
  const scripted: Model = {
    getResponse: async () =>
      ++turns === 1
        ? response(OUTER_TURNS[0]!, [
            {
              type: 'function_call',
              callId: 'tool-1',
              name: 'delegate',
              arguments: '{}',
              status: 'completed',
            },
          ])
        : response(OUTER_TURNS[1]!, [
            {
              type: 'message',
              role: 'assistant',
              status: 'completed',
              content: [{ type: 'output_text', text: 'done' }],
            },
          ]),
    // eslint-disable-next-line require-yield -- the outer run is not streamed in that placement
    async *getStreamedResponse(): AsyncIterable<StreamEvent> {
      throw new Error('unused');
    },
  };
  const outerModel = placement === 'model' ? model : scripted;
  const agent = new Agent({
    name: 'outer-agent',
    model: outerModel,
    tools: placement === 'model' ? [] : [nested],
  });
  const runner = new Runner({ model: outerModel });
  try {
    await outer.run(async () => {
      try {
        if (c.streamed && placement === 'model') {
          const result = await trackedRunStreamed(runner, agent, PRIVATE);
          for await (const _event of result);
          await result.completed;
          expect(typeof result.finalOutput).toBe('string');
        } else expect(typeof (await trackedRun(runner, agent, PRIVATE)).finalOutput).toBe('string');
        expect(c.failure && placement === 'model').toBeFalsy();
      } catch (error) {
        // The run's own model failed: the app gets the provider error.
        if (!c.failure) throw error;
      }
    });
    release();
    for (let i = 0; i < 5; i++) await new Promise<void>((r) => setImmediate(r));
  } finally {
    release();
    child.end();
    target.end();
    outer.end();
    setTraceProcessors([]);
    setTracingDisabled(true);
    await processor.shutdown();
    await provider.close();
  }
  return {
    outer,
    target,
    child,
    clients: { outer: outerClient, target: targetClient, child: childClient },
  };
}

type Owner = 'outer' | 'target' | 'child';
/** The interaction that owns the provider call under the explicit-scope rule. */
const ownerOf = (scopes: Scopes, placement: Case['placement']): Owner => {
  const innermost = scopes.at(-1);
  // A join alone does not move the run's own model call; a plain run started under it, or a join
  // inside an activated interaction, belongs to the join.
  if (innermost === 'child') return 'child';
  if (
    innermost === 'join' &&
    (placement === 'nested-run' || (scopes as readonly string[]).includes('child'))
  )
    return 'target';
  return 'outer';
};

const isChat = (e: Emitted) =>
  e.event === 'ai_otel_span' &&
  (e.properties.gen_ai as { operation_name?: string } | undefined)?.operation_name === 'chat';
/** Events of the provider call, not of the scripted outer turns. */
const ofCall = (e: Emitted) =>
  !OUTER_TURNS.includes(
    (e.properties.response_id as string | undefined) ??
      (e.properties.gen_ai as { response_id?: string } | undefined)?.response_id ??
      '',
  );

function expectOneOwner(c: Case, r: Outcome) {
  const owner = ownerOf(c.scopes, c.placement);
  const interactions = { outer: r.outer, target: r.target, child: r.child };
  const all = [r.clients.outer, r.clients.target, r.clients.child].flatMap((x) => x.events);
  const calls = Object.fromEntries(
    (Object.keys(interactions) as Owner[]).map((name) => [
      name,
      all.find(
        (e) =>
          e.event === 'ai_response_received' &&
          e.properties.interaction_id === interactions[name].id,
      )?.properties.llm_call_count,
    ]),
  );
  const outerTurns = c.placement === 'nested-run' ? OUTER_TURNS.length : 0;
  expect(calls).toEqual({
    outer: outerTurns + (owner === 'outer' ? 1 : 0),
    target: owner === 'target' ? 1 : 0,
    child: owner === 'child' ? 1 : 0,
  });
  // One per-call event for the provider call, from its owner only.
  const perCall = all.filter((e) => e.event === 'ai_llm_response_received' && ofCall(e));
  expect(perCall.map((e) => e.properties.interaction_id)).toEqual([interactions[owner].id]);
  if (c.failure) expect(perCall[0]?.properties.error_type).toBeDefined();
  // Every event goes through its own interaction's client.
  for (const name of Object.keys(interactions) as Owner[])
    expect(new Set(r.clients[name].events.map((e) => e.properties.interaction_id))).toEqual(
      new Set([interactions[name].id]),
    );
  // The private request reaches only an owner that captures content.
  const leaks = all.filter((e) => JSON.stringify(e).includes(PRIVATE));
  const captures = owner === 'target' || (owner === 'outer' && c.outerCapture !== undefined);
  if (!captures) expect(leaks.map((e) => e.event)).toEqual([]);
  for (const e of leaks) expect(e.properties.interaction_id).toBe(interactions[owner].id);
  if (c.emitSpans) {
    // One chat span for the provider call, in its owner's interaction and client.
    const chat = all.filter((e) => isChat(e) && ofCall(e));
    expect(chat.map((e) => e.properties.interaction_id)).toEqual([interactions[owner].id]);
  }
}

const SCOPES: Scopes[] = [[], ['join'], ['child'], ['join', 'child'], ['child', 'join']];
const matrix = (['responses', 'chat'] as const).flatMap((api) =>
  [false, true].flatMap((streamed) =>
    [false, true].flatMap((emitSpans) =>
      SCOPES.map((scopes) => ({ api, streamed, emitSpans, scopes })),
    ),
  ),
);

it.each(matrix)(
  'a wrapped provider call in the run’s own model counts once for its owner: $api, streamed=$streamed, spans=$emitSpans, scopes=$scopes',
  async (c) => {
    expectOneOwner(c, await scenario(c));
  },
);

it.each(matrix)(
  'a wrapped provider call in a nested run in a tool counts once for its owner: $api, streamed=$streamed, spans=$emitSpans, scopes=$scopes',
  async (c) => {
    const placed = { ...c, placement: 'nested-run' as const };
    expectOneOwner(placed, await scenario(placed));
  },
);

it.each(matrix)(
  'a failed wrapped provider call counts once for its owner: $api, streamed=$streamed, spans=$emitSpans, scopes=$scopes',
  async (c) => {
    const failed = { ...c, failure: true };
    expectOneOwner(failed, await scenario(failed));
  },
);

it.each(matrix.filter((c) => c.emitSpans))(
  'a wrapped provider call counts once for its owner when span callbacks are delayed: $api, streamed=$streamed, scopes=$scopes',
  async (c) => {
    const delayed = { ...c, delayed: true };
    expectOneOwner(delayed, await scenario(delayed));
  },
);

it.each(matrix.flatMap((c) => [false, true].map((failure) => ({ ...c, failure }))))(
  'an unwrapped provider call in the run’s own model counts once for its owner: $api, streamed=$streamed, spans=$emitSpans, scopes=$scopes, failure=$failure',
  async (c) => {
    const unwrapped = { ...c, wrapped: false };
    expectOneOwner(unwrapped, await scenario(unwrapped));
  },
);

it.each(
  (['responses', 'chat'] as const).flatMap((api) =>
    [false, true].flatMap((streamed) =>
      [
        { llmCalls: true, spans: false },
        { llmCalls: false, spans: true },
      ].map((outerCapture) => ({
        api,
        streamed,
        emitSpans: true,
        scopes: ['join'] as Scopes,
        outerCapture,
      })),
    ),
  ),
)(
  'the run’s per-feature capture flags apply to its call inside a join: $api, streamed=$streamed, capture=$outerCapture',
  async (c) => {
    const r = await scenario(c);
    expectOneOwner(c, r);
    const leaked = r.clients.outer.events.filter((e) => JSON.stringify(e).includes(PRIVATE));
    // Only the feature the run's policy turns on carries the run's input.
    expect(new Set(leaked.map((e) => e.event))).toEqual(
      new Set([c.outerCapture.llmCalls ? 'ai_llm_response_received' : 'ai_otel_span']),
    );
    // The joined interaction's client gets only that interaction's own prompt and answer.
    expect(r.clients.target.events.map((e) => e.event)).toEqual([
      'ai_user_prompt_created',
      'ai_response_received',
    ]);
  },
);

it.each(matrix)(
  'a failed wrapped provider call in a nested run counts once for its owner: $api, streamed=$streamed, spans=$emitSpans, scopes=$scopes',
  async (c) => {
    const failed = { ...c, failure: true, placement: 'nested-run' as const };
    expectOneOwner(failed, await scenario(failed));
  },
);

it.each(matrix.filter((c) => c.scopes.at(-1) === 'child'))(
  'an older SDK child without hasResponse retains its call and the run finalizes: $api, streamed=$streamed, spans=$emitSpans, scopes=$scopes',
  async (c) => {
    const older = { ...c, olderCopy: true };
    expectOneOwner(older, await scenario(older));
  },
);
