import { createRequire } from 'node:module';
import {
  AgentTool,
  BaseLlm,
  type BaseLlmConnection,
  type BasePlugin,
  type Context,
  ForwardingArtifactService,
  FunctionTool,
  Gemini,
  InMemoryRunner,
  InMemorySessionService,
  LlmAgent,
  type LlmRequest,
  type LlmResponse,
  ParallelAgent,
  PluginManager,
  Runner,
  StreamingMode,
} from '@google/adk';
import { FinishReason, GoogleGenAI, type HttpOptions, type Part } from '@google/genai';
import { startMockLlmServer, type MockLlmServer } from '@internal/testkit';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { z } from 'zod';
import {
  aiInteraction,
  currentInteraction,
  registerPrice,
  startInteraction,
} from '../src/index.ts';
import { RudderStackAdkPlugin, type RudderStackAdkPluginOptions } from '../src/google-adk/index.ts';
import fixture from '../spec/fixtures/google-adk-v0.4.json' with { type: 'json' };
import { checkedClient, setup } from './helpers.ts';

const adkVersion = (
  createRequire(import.meta.url)('@google/adk/package.json') as { version: string }
).version;
// ADK 2.6 starts every AgentTool run in a fresh child session, so it never resumes at a sub-agent.
const adkResumesAgentToolSessions = Number(adkVersion.split('.')[1]) < 6;

let llm: MockLlmServer;
beforeAll(async () => {
  llm = await startMockLlmServer();
});
beforeEach(() => llm.reset());
afterAll(() => llm.close());
const MODEL = 'gemini-3.5-flash-lite';
class MockGemini extends Gemini {
  protected override getHttpOptions(): HttpOptions {
    return { ...super.getHttpOptions(), baseUrl: llm.googleBaseUrl, retryOptions: { attempts: 1 } };
  }
}
const response = (
  parts: Part[] = [{ text: 'Hello private@example.com' }],
  extra = {},
  finishReason = 'STOP',
) => ({
  candidates: [{ content: { role: 'model', parts }, finishReason, index: 0 }],
  modelVersion: MODEL,
  usageMetadata: {
    promptTokenCount: 40,
    toolUsePromptTokenCount: 5,
    candidatesTokenCount: 8,
    thoughtsTokenCount: 12,
    cachedContentTokenCount: 10,
    totalTokenCount: 65,
    ...extra,
  },
});
const toolPart = (
  name = 'lookup_order',
  args: Record<string, unknown> = { orderId: '1234' },
): Part => ({
  functionCall: { name, args },
});
function runtime(options: RudderStackAdkPluginOptions = {}, failTool = false) {
  registerPrice(MODEL, {
    provider: 'gcp.gemini',
    inputPerMtok: 0.3,
    outputPerMtok: 2.5,
    cachedInputPerMtok: 0.03,
  });
  const plugin = new RudderStackAdkPlugin(options);
  const model = new MockGemini({ model: MODEL, apiKey: 'test-key', vertexai: false });
  const tool = new FunctionTool({
    name: 'lookup_order',
    description: 'Look up an order',
    parameters: z.object({ orderId: z.string() }),
    execute: async ({ orderId }) => {
      if (failTool) throw new Error('private@example.com tool failed');
      return { orderId, status: 'shipped' };
    },
  });
  const agent = new LlmAgent({ name: 'support', instruction: 'Help users.', model, tools: [tool] });
  const sessionService = new InMemorySessionService();
  const runner = new Runner({ agent, appName: 'test', sessionService, plugins: [plugin] });
  return { plugin, model, agent, runner, sessionService };
}
async function run(
  r: { runner: Runner; sessionService: InMemorySessionService },
  prompt = 'Hello',
  stream = false,
  sessionId = 'chat',
) {
  await r.sessionService.getOrCreateSession({
    appName: r.runner.appName,
    userId: 'user_42',
    sessionId,
  });
  const events = [];
  for await (const event of r.runner.runAsync({
    userId: 'user_42',
    sessionId,
    newMessage: { role: 'user', parts: [{ text: prompt }] },
    runConfig: { streamingMode: stream ? StreamingMode.SSE : StreamingMode.NONE },
  }))
    events.push(event);
  return events;
}

it('keeps the tool-call ID in output_tool_calls, as the tool event sends it', async () => {
  class ToolModel extends BaseLlm {
    count = 0;
    constructor() {
      super({ model: 'gemini-test' });
    }
    connect(): Promise<BaseLlmConnection> {
      return Promise.reject(new Error('unused'));
    }
    override async *generateContentAsync(_request: LlmRequest): AsyncGenerator<LlmResponse> {
      yield {
        content: {
          role: 'model',
          parts:
            this.count++ === 0
              ? [
                  {
                    functionCall: {
                      id: 'adk_call_1',
                      name: 'lookup_order',
                      args: { orderId: '7' },
                    },
                  },
                ]
              : [{ text: 'shipped' }],
        },
        finishReason: FinishReason.STOP,
      };
    }
  }
  const a = setup({
    emitLlmCalls: true,
    captureContent: true,
    eventRules: {
      tools: { lookup_order: { event: 'looked_up' } },
    },
  });
  const tool = new FunctionTool({
    name: 'lookup_order',
    description: 'Lookup',
    parameters: z.object({ orderId: z.string() }),
    execute: () => 'shipped',
  });
  const agent = new LlmAgent({ name: 'support', model: new ToolModel(), tools: [tool] });
  const sessionService = new InMemorySessionService();
  const runner = new Runner({
    agent,
    appName: 'test',
    sessionService,
    plugins: [new RudderStackAdkPlugin()],
  });
  await run({ runner, sessionService }, 'Lookup 7');
  expect(a.one('looked_up').properties.tool_call_id).toBe('adk_call_1');
  expect(a.named('ai_llm_response_received')[0]?.properties.output_tool_calls).toEqual([
    { id: 'adk_call_1', name: 'lookup_order', arguments: { orderId: '7' } },
  ]);
});

function script(mode: string) {
  if (mode === 'error') {
    llm.script('google.generate', {
      status: 401,
      json: { error: { code: 401, status: 'UNAUTHENTICATED', message: 'private@example.com' } },
    });
  } else if (mode === 'stream') {
    llm.script('google.stream', {
      sse: [
        { data: response([{ text: 'Hello ' }], { candidatesTokenCount: 2 }, '') },
        { data: response([{ text: 'private@example.com' }]) },
      ],
    });
  } else if (mode.startsWith('tool')) {
    llm.script('google.generate', { json: response([toolPart()]) }, { json: response() });
  } else llm.script('google.generate', { json: response() });
}

describe('Google ADK real Runner conformance (Node-only fixture)', () => {
  for (const scenario of fixture.scenarios)
    it(scenario.name, async () => {
      const analytics = setup({
        captureContent: scenario.capture_content,
        emitLlmCalls: true,
        toolBreakdown: true,
        emitSpans: true,
      });
      const r = runtime({ client: analytics }, scenario.mode === 'tool_failure');
      script(scenario.mode);
      await run(r, scenario.prompt, scenario.mode === 'stream');
      expect(analytics.response()).toMatchObject(scenario.expected);
      expect(analytics.named('ai_response_received')).toHaveLength(1);
      expect(analytics.named('ai_otel_span')).toHaveLength(0);
      expect(analytics.integrations().every((i) => i === 'google-adk')).toBe(true);
      if (scenario.capture_content) {
        expect(analytics.one('ai_user_prompt_created').properties.prompt_text).toBe(
          scenario.prompt.replace('private@example.com', '[email]'),
        );
        expect(analytics.response().response_text).toBe('Hello [email]');
      } else {
        expect(analytics.response()).not.toHaveProperty('response_text');
        expect(
          analytics
            .named('ai_llm_response_received')
            .every((e) => !('input_messages' in e.properties)),
        ).toBe(true);
      }
      expect(JSON.stringify(analytics.events)).not.toContain('private@example.com');
      if (scenario.mode !== 'error') expect(analytics.response().total_cost_usd).toBeGreaterThan(0);
      else expect(analytics.response()).not.toHaveProperty('total_cost_usd');
      if (scenario.mode.startsWith('tool'))
        expect(analytics.response().tool_breakdown).toEqual([
          expect.objectContaining({
            tool_name: 'lookup_order',
            agent_name: 'support',
            call_count: 1,
            error_count: scenario.mode === 'tool_failure' ? 1 : 0,
          }),
        ]);
      if (scenario.mode === 'stream')
        expect(analytics.response().time_to_first_token_ms).toBeGreaterThanOrEqual(0);
    });
});

it('normalizes cache, thoughts and tool-use tokens and prices each call exactly once', async () => {
  const analytics = setup({ emitLlmCalls: true });
  const r = runtime();
  script('answer');
  await run(r);
  expect(analytics.response()).toMatchObject({
    total_input_tokens: 45,
    total_output_tokens: 20,
    total_cached_input_tokens: 10,
    total_reasoning_tokens: 12,
    total_tokens: 65,
  });
  expect(analytics.response().total_cost_usd).toBeCloseTo(
    (35 * 0.3 + 10 * 0.03 + 20 * 2.5) / 1e6,
    12,
  );
  expect(analytics.one('ai_llm_response_received').properties).toMatchObject({
    finish_reason: 'stop',
    agent_name: 'support',
  });
});

it('real SSE callbacks retain ALS, borrow the caller interaction and leave it open', async () => {
  const analytics = setup({ emitLlmCalls: true });
  const r = runtime();
  const observed: (string | undefined)[] = [];
  const original = r.plugin.beforeRunCallback.bind(r.plugin);
  vi.spyOn(r.plugin, 'beforeRunCallback').mockImplementation(async (p) => {
    observed.push(currentInteraction()?.id);
    return original(p);
  });
  const modelHook = r.plugin.afterModelCallback.bind(r.plugin);
  vi.spyOn(r.plugin, 'afterModelCallback').mockImplementation(async (p) => {
    observed.push(currentInteraction()?.id);
    return modelHook(p);
  });
  await aiInteraction({ userId: 'outer', conversationId: 'outer-chat' }, async (interaction) => {
    script('stream');
    await run(r, 'Hello', true);
    expect(observed.length).toBeGreaterThan(2);
    expect(observed.every((id) => id === interaction.id)).toBe(true);
    expect(interaction.ended).toBe(false);
    expect(analytics.named('ai_response_received')).toHaveLength(0);
  });
  expect(analytics.response()).toMatchObject({ conversation_id: 'outer-chat', llm_call_count: 1 });
  expect(analytics.one('ai_response_received').userId).toBe('outer');
});

it('supports an explicit interaction and option identity overrides', async () => {
  const analytics = setup();
  const interaction = startInteraction({ userId: 'explicit' });
  const r = runtime({ interaction });
  script('answer');
  await run(r);
  expect(interaction.ended).toBe(false);
  interaction.end();
  expect(analytics.one('ai_response_received').userId).toBe('explicit');
  const other = setup();
  const s = runtime({ userId: 'override', conversationId: 'override-chat' });
  script('answer');
  await run(s);
  expect(other.one('ai_response_received')).toMatchObject({
    userId: 'override',
    properties: { conversation_id: 'override-chat' },
  });
});

it('keeps two concurrent turns on one plugin separate', async () => {
  const analytics = setup({ emitLlmCalls: true });
  const r = runtime();
  llm.script(
    'google.generate',
    { json: response([{ text: 'A' }], { promptTokenCount: 10 }) },
    { json: response([{ text: 'B' }], { promptTokenCount: 20 }) },
  );
  await Promise.all([run(r, 'A', false, 'a'), run(r, 'B', false, 'b')]);
  const answers = analytics.named('ai_response_received');
  expect(answers).toHaveLength(2);
  expect(answers.map((e) => e.properties.conversation_id).sort()).toEqual(['a', 'b']);
  expect(answers.every((e) => e.properties.llm_call_count === 1)).toBe(true);
  expect(answers.map((e) => e.properties.total_input_tokens).sort()).toEqual([15, 25]);
});

it('attributes transfer_to_agent calls within the one turn', async () => {
  const analytics = setup({ toolBreakdown: true, emitLlmCalls: true });
  const r = runtime();
  const child = new LlmAgent({ name: 'researcher', description: 'Researches.', model: r.model });
  const parent = new LlmAgent({ name: 'parent', model: r.model, subAgents: [child] });
  r.runner = new Runner({
    agent: parent,
    appName: 'test',
    sessionService: r.sessionService,
    plugins: [r.plugin],
  });
  llm.script(
    'google.generate',
    {
      json: response([toolPart('transfer_to_agent', { agent_name: 'researcher' })]),
    },
    { json: response() },
  );
  await run(r);
  expect(analytics.response()).toMatchObject({ llm_call_count: 2, tool_call_count: 1 });
  expect(analytics.response().usage_breakdown).toEqual(
    expect.arrayContaining([
      expect.objectContaining({ agent_name: 'parent', call_count: 1 }),
      expect.objectContaining({ agent_name: 'researcher', call_count: 1 }),
    ]),
  );
  expect(analytics.response()).not.toHaveProperty('parent_interaction_id');
});

it('pairs parallel sub-agent model calls independently', async () => {
  const analytics = setup({ emitLlmCalls: true });
  const r = runtime();
  r.runner = new Runner({
    // eslint-disable-next-line @typescript-eslint/no-deprecated -- Test parallel sub-agents on the supported ADK release.
    agent: new ParallelAgent({
      name: 'parallel',
      subAgents: ['a', 'b'].map((name) => new LlmAgent({ name, model: r.model })),
    }),
    appName: 'test',
    sessionService: r.sessionService,
    plugins: [r.plugin],
  });
  llm.script('google.generate', { json: response() }, { json: response() });
  await run(r);
  expect(analytics.response()).toMatchObject({ llm_call_count: 2 });
  expect(analytics.response().usage_breakdown).toEqual(
    expect.arrayContaining([
      expect.objectContaining({ agent_name: 'a' }),
      expect.objectContaining({ agent_name: 'b' }),
    ]),
  );
});

it.each([
  ['token limit', response([], {}, 'MAX_TOKENS'), 'length'],
  ['safety finish', response([], {}, 'SAFETY'), 'content_filter'],
  [
    'prompt block',
    { promptFeedback: { blockReason: 'SAFETY' }, usageMetadata: { promptTokenCount: 5 } },
    'content_filter',
  ],
])('keeps a parallel STOP separate from a sibling %s', async (_, reply, finish) => {
  const analytics = setup({ emitLlmCalls: true });
  const r = runtime();
  const firstResponse = Promise.withResolvers<void>();
  const secondResponse = Promise.withResolvers<void>();
  const limited = new LlmAgent({
    name: 'limited',
    model: r.model,
    afterModelCallback: [
      async () => {
        firstResponse.resolve();
        await secondResponse.promise;
        return undefined;
      },
    ],
  });
  const stopped = new LlmAgent({
    name: 'stopped',
    model: r.model,
    beforeModelCallback: [
      async () => {
        await firstResponse.promise;
        return undefined;
      },
    ],
    afterModelCallback: [
      () => {
        secondResponse.resolve();
        return undefined;
      },
    ],
  });
  r.runner = new Runner({
    // eslint-disable-next-line @typescript-eslint/no-deprecated -- Test parallel sub-agents on the supported ADK release.
    agent: new ParallelAgent({ name: 'parallel', subAgents: [limited, stopped] }),
    appName: 'test',
    sessionService: r.sessionService,
    plugins: [r.plugin],
  });
  llm.script('google.generate', { json: reply }, { json: response() });
  await run(r);
  expect(llm.requests).toHaveLength(2);
  const calls = analytics.named('ai_llm_response_received').map(({ properties: call }) => ({
    agent_name: call.agent_name,
    finish_reason: call.finish_reason,
    error_type: call.error_type,
  }));
  expect(calls).toEqual([
    { agent_name: 'limited', finish_reason: finish, error_type: undefined },
    { agent_name: 'stopped', finish_reason: 'stop', error_type: undefined },
  ]);
  expect(analytics.response()).toMatchObject({ llm_call_count: 2, response_status: 'success' });
  expect(analytics.response()).not.toHaveProperty('error_type');
});

it('uses the Gemini backend to label real Vertex AI calls', async () => {
  const analytics = setup({ emitLlmCalls: true });
  const r = runtime();
  class VertexGemini extends MockGemini {
    override get apiClient(): GoogleGenAI {
      return new GoogleGenAI({
        vertexai: true,
        apiKey: 'test-key',
        httpOptions: this.getHttpOptions(),
      });
    }
  }
  const vertex = new VertexGemini({
    model: MODEL,
    vertexai: true,
    apiKey: 'test-key',
    project: 'test-project',
    location: 'global',
  });
  r.agent.model = vertex;
  registerPrice(MODEL, { provider: 'gcp.vertex_ai', inputPerMtok: 0.3, outputPerMtok: 2.5 });
  script('answer');
  await run(r);
  expect(analytics.response()).toMatchObject({
    primary_provider: 'gcp.vertex_ai',
    llm_call_count: 1,
  });
  expect(analytics.one('ai_llm_response_received').properties.provider).toBe('gcp.vertex_ai');
});

it('records run and agent errors through the core classifier without another answer', async () => {
  const analytics = setup();
  const r = runtime();
  const before = vi.fn(async () => {
    throw new Error('private@example.com application failure');
  });
  r.runner = new Runner({
    agent: new LlmAgent({ name: 'broken', model: r.model, beforeAgentCallback: [before] }),
    appName: 'test',
    sessionService: r.sessionService,
    plugins: [r.plugin],
  });
  await expect(run(r)).rejects.toThrow('application failure');
  expect(analytics.response()).toMatchObject({
    response_status: 'error',
    error_type: 'app_error',
    llm_call_count: 0,
  });
  expect(JSON.stringify(analytics.events)).not.toContain('private@example.com');
});

it('applies custom masking and fails closed if masking throws', async () => {
  const analytics = setup({
    captureContent: true,
    emitLlmCalls: true,
    redact: (text) => text.replaceAll('Hello', 'Hi'),
  });
  const r = runtime();
  script('answer');
  await run(r, 'Hello private@example.com');
  expect(JSON.stringify(analytics.events)).not.toContain('Hello');
  expect(JSON.stringify(analytics.events)).not.toContain('private@example.com');
  expect(analytics.one('ai_llm_response_received').properties.input_messages).toEqual(
    expect.arrayContaining([
      expect.objectContaining({ role: 'user', parts: [{ type: 'text', content: 'Hi [email]' }] }),
    ]),
  );
  const other = setup({
    captureContent: true,
    redact: () => {
      throw new Error('mask failed');
    },
  });
  const s = runtime();
  script('answer');
  await run(s, 'private@example.com');
  expect(JSON.stringify(other.events)).not.toContain('private@example.com');
});

it('supports InMemoryRunner and multiple turns in the same session', async () => {
  const analytics = setup();
  const r = runtime();
  const runner = new InMemoryRunner({ agent: r.agent, plugins: [r.plugin] });
  const session = await runner.sessionService.createSession({
    appName: runner.appName,
    userId: 'u',
  });
  for (let n = 0; n < 2; n++) {
    script('answer');
    for await (const _ of runner.runAsync({
      userId: 'u',
      sessionId: session.id,
      newMessage: { role: 'user', parts: [{ text: 'Hello' }] },
    }));
  }
  expect(analytics.named('ai_response_received')).toHaveLength(2);
  expect(
    new Set(analytics.named('ai_response_received').map((e) => e.properties.interaction_id)).size,
  ).toBe(2);
});

it('tracking failures never short-circuit or throw from plugin hooks', async () => {
  setup({ onError: () => {} });
  const plugin = new RudderStackAdkPlugin(
    new Proxy(
      {},
      {
        get: () => {
          throw new Error('tracking failed');
        },
      },
    ),
  );
  const r = runtime();
  r.runner = new Runner({
    agent: r.agent,
    appName: 'test',
    sessionService: r.sessionService,
    plugins: [plugin],
  });
  script('answer');
  const events = await run(r);
  expect(
    events.some((e) => e.content?.parts?.some((p) => p.text === 'Hello private@example.com')),
  ).toBe(true);
  const params = new Proxy(
    {},
    {
      get: () => {
        throw new Error('bad context');
      },
    },
  );
  // Parameter destructuring is supplied by ADK; failures in the hook bodies must stay contained.
  expect(
    await plugin.beforeModelCallback({ callbackContext: params } as Parameters<
      BasePlugin['beforeModelCallback']
    >[0]),
  ).toBeUndefined();
});

describe('AgentTool child runs', () => {
  const ask = (name = 'researcher') => ({ json: response([toolPart(name, { request: 'Hi' })]) });
  const say = (text: string) => ({ json: response([{ text }]) });
  function withChild(r: ReturnType<typeof runtime>, child: LlmAgent) {
    r.agent.tools = [new AgentTool({ agent: child })];
    return child;
  }

  it("reads AgentTool's agent on the pinned ADK", () => {
    const child = new LlmAgent({ name: 'researcher' });
    // Child runs are found through AgentTool's `agent` field, private in ADK's types. If an ADK
    // bump breaks this, child runs go uncounted again: find another route before bumping.
    expect((new AgentTool({ agent: child }) as unknown as { agent: unknown }).agent).toBe(child);
    expect(child.beforeAgentCallback).toEqual([]);
    // A child run is matched to its AgentTool call through the tool context AgentTool wraps in
    // its Runner's artifact service, another field ADK's types mark private.
    const toolContext = {} as Context;
    const service = new ForwardingArtifactService(toolContext);
    expect((service as unknown as { toolContext: unknown }).toolContext).toBe(toolContext);
  });

  it('records a tool normally when an AgentTool-shaped tool hides its agent', async () => {
    const analytics = setup({ toolBreakdown: true });
    const r = runtime();
    Object.defineProperties(r.agent.tools[0]!, {
      [Symbol.for('google.adk.agentTool')]: { value: true },
      agent: {
        get: () => {
          throw new Error('hidden');
        },
      },
    });
    script('tool');
    await run(r);
    expect(analytics.response()).toMatchObject({ llm_call_count: 2, tool_call_count: 1 });
    expect(analytics.response().tool_breakdown).toEqual([
      expect.objectContaining({ tool_name: 'lookup_order', error_count: 0 }),
    ]);
  });

  it('counts the child run in the parent answer', async () => {
    const analytics = setup({ toolBreakdown: true, emitLlmCalls: true, captureContent: true });
    const r = runtime();
    const own = vi.fn(() => undefined);
    const child = withChild(
      r,
      new LlmAgent({ name: 'researcher', model: r.model, beforeAgentCallback: own }),
    );
    llm.script('google.generate', ask(), say('child notes'), say('final answer'));
    await run(r);
    expect(llm.requests).toHaveLength(3);
    expect(own).toHaveBeenCalledTimes(1);
    expect(analytics.named('ai_response_received')).toHaveLength(1);
    expect(analytics.response()).toMatchObject({
      llm_call_count: 3,
      tool_call_count: 1,
      total_tokens: 195,
      response_status: 'success',
      response_text: 'final answer',
    });
    expect(analytics.response().usage_breakdown).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ agent_name: 'support', call_count: 2 }),
        expect.objectContaining({ agent_name: 'researcher', call_count: 1 }),
      ]),
    );
    expect(analytics.response().tool_breakdown).toEqual([
      expect.objectContaining({ tool_name: 'researcher', agent_name: 'support', error_count: 0 }),
    ]);
    expect(analytics.named('ai_llm_response_received').map((e) => e.properties.agent_name)).toEqual(
      ['support', 'researcher', 'support'],
    );
    // Another turn, through another plugin's Runner, reuses the one callback added after the
    // agent's own.
    const other = runtime();
    other.agent.tools = r.agent.tools;
    llm.script('google.generate', ask(), say('child notes'), say('final answer'));
    await run(other);
    expect(analytics.named('ai_response_received')[1]!.properties.llm_call_count).toBe(3);
    expect(own).toHaveBeenCalledTimes(2);
    expect(child.beforeAgentCallback).toHaveLength(2);
    expect(child.beforeAgentCallback[0]).toBe(own);
  });

  it("counts the child's tools under the child agent and the AgentTool", async () => {
    const analytics = setup({ toolBreakdown: true });
    const r = runtime();
    const lookup = r.agent.tools[0]!;
    withChild(r, new LlmAgent({ name: 'researcher', model: r.model, tools: [lookup] }));
    llm.script(
      'google.generate',
      ask(),
      { json: response([toolPart()]) },
      say('child notes'),
      say('final answer'),
    );
    await run(r);
    expect(analytics.response()).toMatchObject({ llm_call_count: 4, tool_call_count: 2 });
    expect(analytics.response().tool_breakdown).toEqual([
      expect.objectContaining({
        tool_name: 'lookup_order',
        agent_name: 'researcher',
        parent_tool: 'researcher',
        call_count: 1,
      }),
      expect.objectContaining({ tool_name: 'researcher', agent_name: 'support', call_count: 1 }),
    ]);
  });

  it('names the AgentTool as parent_tool for a child tool ADK cannot find', async () => {
    const analytics = setup({ toolBreakdown: true });
    const r = runtime();
    withChild(r, new LlmAgent({ name: 'researcher', model: r.model }));
    llm.script(
      'google.generate',
      ask(),
      { json: response([toolPart('missing_tool', {})]) },
      say('child notes'),
      say('final answer'),
    );
    // ADK reports an unknown tool through the tool-error hook only.
    await run(r).catch(() => undefined);
    expect(analytics.response().tool_breakdown).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          tool_name: 'missing_tool',
          agent_name: 'researcher',
          parent_tool: 'researcher',
          error_count: 1,
        }),
      ]),
    );
  });

  it('counts a nested AgentTool run in the same answer', async () => {
    const analytics = setup({ toolBreakdown: true });
    const r = runtime();
    const grandchild = new LlmAgent({ name: 'archivist', model: r.model });
    withChild(
      r,
      new LlmAgent({
        name: 'researcher',
        model: r.model,
        tools: [new AgentTool({ agent: grandchild })],
      }),
    );
    llm.script(
      'google.generate',
      ask(),
      ask('archivist'),
      say('archive'),
      say('child notes'),
      say('final answer'),
    );
    await run(r);
    expect(analytics.named('ai_response_received')).toHaveLength(1);
    expect(analytics.response()).toMatchObject({ llm_call_count: 5, tool_call_count: 2 });
    expect(analytics.response().tool_breakdown).toEqual([
      expect.objectContaining({
        tool_name: 'archivist',
        agent_name: 'researcher',
        parent_tool: 'researcher',
      }),
      expect.objectContaining({ tool_name: 'researcher', agent_name: 'support' }),
    ]);
  });

  it('marks the AgentTool call failed when a child model call fails; the answer follows the parent', async () => {
    const analytics = setup({ toolBreakdown: true, emitLlmCalls: true });
    const r = runtime();
    withChild(r, new LlmAgent({ name: 'researcher', model: r.model }));
    llm.script(
      'google.generate',
      ask(),
      {
        status: 400,
        json: { error: { code: 400, status: 'INVALID_ARGUMENT', message: 'Bad request' } },
      },
      say('final answer'),
    );
    await run(r);
    expect(analytics.response()).toMatchObject({
      llm_call_count: 3,
      response_status: 'success',
    });
    expect(analytics.response()).not.toHaveProperty('error_type');
    expect(analytics.response().tool_breakdown).toEqual([
      expect.objectContaining({
        tool_name: 'researcher',
        error_count: 1,
        error_types: { invalid_request: 1 },
      }),
    ]);
    const failed = analytics
      .named('ai_llm_response_received')
      .filter((e) => e.properties.agent_name === 'researcher');
    expect(failed).toHaveLength(1);
    expect(failed[0]!.properties.error_type).toBe('invalid_request');
  });

  it('counts the child run when the parent streams and when the caller owns the interaction', async () => {
    const analytics = setup({ emitLlmCalls: true });
    const r = runtime();
    withChild(r, new LlmAgent({ name: 'researcher', model: r.model }));
    llm.script(
      'google.stream',
      { sse: [{ data: response([toolPart('researcher', { request: 'Hi' })]) }] },
      { sse: [{ data: response([{ text: 'final answer' }]) }] },
    );
    llm.script('google.generate', say('child notes'));
    await aiInteraction({ userId: 'outer' }, async () => {
      await run(r, 'Hello', true);
    });
    expect(analytics.named('ai_response_received')).toHaveLength(1);
    expect(analytics.response()).toMatchObject({ llm_call_count: 3, tool_call_count: 1 });
  });

  it('keeps overlapping turns of two plugins on one user, session and child agent apart', async () => {
    const analytics = setup();
    // Answers from the request, so the two turns can interleave freely.
    class ScriptedLlm extends BaseLlm {
      async *generateContentAsync(req: LlmRequest): AsyncGenerator<LlmResponse, void> {
        await new Promise((resolve) => setTimeout(resolve, 5));
        const answered = req.contents.some((c) => c.parts?.some((p) => p.functionResponse));
        const delegate = req.config?.labels?.adk_agent_name === 'support' && !answered;
        const tokens = req.contents.some((c) => c.parts?.some((p) => p.text === 'B')) ? 20 : 10;
        yield {
          content: {
            role: 'model',
            parts: delegate ? [toolPart('researcher', { request: 'Hi' })] : [{ text: 'ok' }],
          },
          finishReason: FinishReason.STOP,
          usageMetadata: { promptTokenCount: tokens, totalTokenCount: tokens },
        };
      }
      connect(): Promise<BaseLlmConnection> {
        return Promise.reject(new Error('unused'));
      }
    }
    const model = new ScriptedLlm({ model: MODEL });
    const child = new LlmAgent({ name: 'researcher', model });
    const [r, other] = [runtime(), runtime()];
    for (const each of [r, other]) {
      each.agent.model = model;
      withChild(each, child);
    }
    await Promise.all([run(r, 'A'), run(other, 'B')]);
    const answers = analytics.named('ai_response_received');
    expect(answers).toHaveLength(2);
    expect(answers.every((e) => e.properties.llm_call_count === 3)).toBe(true);
    // The child request carries the AgentTool argument, not the user's text, so it counts 10.
    expect(answers.map((e) => e.properties.total_input_tokens).sort()).toEqual([30, 50]);
  });

  it("leaves the child uncounted when its callbacks can't take one more", async () => {
    const analytics = setup({ toolBreakdown: true });
    const r = runtime();
    const own = vi.fn(() => undefined);
    const child = withChild(
      r,
      new LlmAgent({
        name: 'researcher',
        model: r.model,
        beforeAgentCallback: Object.freeze([own]) as unknown as typeof own,
      }),
    );
    llm.script('google.generate', ask(), say('child notes'), say('final answer'));
    await run(r);
    expect(own).toHaveBeenCalledTimes(1);
    expect(child.beforeAgentCallback).toEqual([own]);
    expect(analytics.response()).toMatchObject({ llm_call_count: 2, tool_call_count: 1 });
  });

  it('counts a FunctionTool Runner that forwards its tool context when only that Runner is instrumented', async () => {
    const analytics = setup({ captureContent: true });
    const r = runtime();
    r.agent.tools = [
      new FunctionTool({
        name: 'researcher',
        description: 'Researches.',
        parameters: z.object({ request: z.string() }),
        execute: async ({ request }, toolContext) => {
          expect(toolContext).toBeDefined();
          const sessionService = new InMemorySessionService();
          const runner = new Runner({
            agent: new LlmAgent({ name: 'researcher', model: r.model }),
            appName: 'inner',
            sessionService,
            artifactService: new ForwardingArtifactService(toolContext!),
            plugins: [r.plugin],
          });
          const events = await run({ runner, sessionService }, request);
          return events.flatMap((event) => event.content?.parts ?? []);
        },
      }),
    ];
    const runner = new Runner({
      agent: r.agent,
      appName: 'test',
      sessionService: r.sessionService,
    });
    llm.script('google.generate', ask(), say('child notes'), say('final answer'));
    await run({ runner, sessionService: r.sessionService });
    expect(llm.requests).toHaveLength(3);
    expect(analytics.named('ai_response_received')).toHaveLength(1);
    expect(analytics.response()).toMatchObject({
      llm_call_count: 1,
      response_status: 'success',
      response_text: 'child notes',
    });
  });

  it('counts a beforeToolCallback Runner that forwards an AgentTool context without running the tool', async () => {
    const analytics = setup({ captureContent: true, toolBreakdown: true });
    const r = runtime();
    withChild(r, new LlmAgent({ name: 'researcher', model: r.model }));
    const toolRun = vi.spyOn(r.agent.tools[0]! as AgentTool, 'runAsync');
    const beforeTool = vi.fn(async ({ context }: { context: Context }) => {
      const sessionService = new InMemorySessionService();
      const runner = new Runner({
        agent: new LlmAgent({ name: 'callback_agent', model: r.model }),
        appName: 'callback',
        sessionService,
        artifactService: new ForwardingArtifactService(context),
        plugins: [new RudderStackAdkPlugin()],
      });
      await run({ runner, sessionService });
      return { result: 'callback notes' };
    });
    r.agent.beforeToolCallback = beforeTool;
    llm.script('google.generate', ask(), say('callback answer'), say('final answer'));
    await run(r);
    expect(beforeTool).toHaveBeenCalledTimes(1);
    expect(toolRun).not.toHaveBeenCalled();
    expect(llm.requests).toHaveLength(3);
    expect(analytics.named('ai_response_received').map((event) => event.properties)).toEqual([
      expect.objectContaining({
        llm_call_count: 1,
        response_status: 'success',
        response_text: 'callback answer',
      }),
      expect.objectContaining({
        llm_call_count: 2,
        tool_call_count: 1,
        response_status: 'success',
        response_text: 'final answer',
        tool_breakdown: [expect.objectContaining({ tool_name: 'researcher', error_count: 0 })],
      }),
    ]);
  });

  it('counts a beforeToolCallback Runner that reuses the AgentTool agent with a separate analytics client without running the tool', async () => {
    const analytics = setup({ captureContent: true, toolBreakdown: true });
    const callbackAnalytics = checkedClient();
    const r = runtime();
    const child = withChild(r, new LlmAgent({ name: 'researcher', model: r.model }));
    const toolRun = vi.spyOn(r.agent.tools[0]! as AgentTool, 'runAsync');
    const beforeTool = vi.fn(async ({ context }: { context: Context }) => {
      const sessionService = new InMemorySessionService();
      const runner = new Runner({
        agent: child,
        appName: 'callback',
        sessionService,
        artifactService: new ForwardingArtifactService(context),
        plugins: [new RudderStackAdkPlugin({ client: callbackAnalytics })],
      });
      await run({ runner, sessionService });
      return { result: 'callback notes' };
    });
    r.agent.beforeToolCallback = beforeTool;
    llm.script('google.generate', ask(), say('callback answer'), say('final answer'));
    await run(r);
    expect(beforeTool).toHaveBeenCalledTimes(1);
    expect(toolRun).not.toHaveBeenCalled();
    expect(llm.requests).toHaveLength(3);
    expect(callbackAnalytics.named('ai_response_received')).toHaveLength(1);
    expect(callbackAnalytics.response()).toMatchObject({
      llm_call_count: 1,
      response_status: 'success',
      response_text: 'callback answer',
    });
    expect(analytics.named('ai_response_received')).toHaveLength(1);
    expect(analytics.response()).toMatchObject({
      llm_call_count: 2,
      tool_call_count: 1,
      response_status: 'success',
      response_text: 'final answer',
      tool_breakdown: [expect.objectContaining({ tool_name: 'researcher', error_count: 0 })],
    });
  });

  it.each([false, true])(
    'counts an afterToolCallback Runner that forwards an AgentTool context (tool fails: %s)',
    async (failTool) => {
      const analytics = setup({ captureContent: true, toolBreakdown: true });
      const r = runtime();
      withChild(r, new LlmAgent({ name: 'researcher', model: r.model }));
      if (failTool)
        vi.spyOn(r.agent.tools[0]! as AgentTool, 'runAsync').mockRejectedValue(
          new Error('tool failed'),
        );
      const onToolError = vi.spyOn(r.plugin, 'onToolErrorCallback');
      const afterTool = vi.fn(async ({ context }: { context: Context }) => {
        const sessionService = new InMemorySessionService();
        const runner = new Runner({
          agent: new LlmAgent({ name: 'callback_agent', model: r.model }),
          appName: 'callback',
          sessionService,
          artifactService: new ForwardingArtifactService(context),
          plugins: [r.plugin],
        });
        await run({ runner, sessionService });
        return undefined;
      });
      r.agent.afterToolCallback = afterTool;
      llm.script(
        'google.generate',
        ask(),
        ...(!failTool ? [say('child notes')] : []),
        say('callback answer'),
        say('final answer'),
      );
      await run(r);
      expect(afterTool).toHaveBeenCalledTimes(1);
      expect(onToolError).toHaveBeenCalledTimes(failTool ? 1 : 0);
      expect(llm.requests).toHaveLength(failTool ? 3 : 4);
      expect(analytics.named('ai_response_received').map((event) => event.properties)).toEqual([
        expect.objectContaining({
          llm_call_count: 1,
          response_status: 'success',
          response_text: 'callback answer',
        }),
        expect.objectContaining({
          llm_call_count: failTool ? 2 : 3,
          tool_call_count: 1,
          response_status: 'success',
          response_text: 'final answer',
          tool_breakdown: [
            expect.objectContaining({ tool_name: 'researcher', error_count: failTool ? 1 : 0 }),
          ],
        }),
      ]);
    },
  );

  const cached = (r: ReturnType<typeof runtime>) => {
    r.agent.beforeModelCallback = ({ request }) =>
      request.contents.some((c) => c.parts?.some((p) => p.functionResponse))
        ? { content: { role: 'model', parts: [{ text: 'cached final answer' }] } }
        : undefined;
  };

  it.each([
    [
      'failed',
      {
        status: 400,
        json: { error: { code: 400, status: 'INVALID_ARGUMENT', message: 'Bad request' } },
      },
      1,
    ],
    ['cut off', { json: response([{ text: 'cut' }], {}, 'MAX_TOKENS') }, 0],
    ['filtered', { json: response([{ text: 'no' }], {}, 'SAFETY') }, 0],
  ])(
    'keeps the answer successful when the caller answers from a cache after a %s child call',
    async (_, reply, errors) => {
      const analytics = setup({ toolBreakdown: true });
      const r = runtime();
      withChild(r, new LlmAgent({ name: 'researcher', model: r.model }));
      cached(r);
      llm.script('google.generate', ask(), reply);
      await run(r);
      expect(analytics.response()).toMatchObject({ llm_call_count: 2, response_status: 'success' });
      expect(analytics.response().tool_breakdown).toEqual([
        expect.objectContaining({ tool_name: 'researcher', error_count: errors }),
      ]);
    },
  );

  it('keeps a failed call recorded after the child run as the latest call', async () => {
    const analytics = setup();
    const r = runtime();
    const child = withChild(r, new LlmAgent({ name: 'researcher', model: r.model }));
    cached(r);
    llm.script('google.generate', ask(), say('child notes'));
    await aiInteraction({ userId: 'outer' }, async (interaction) => {
      // An app call outside ADK, after the child's last call and before the AgentTool returns.
      child.afterAgentCallback.push(() => {
        interaction.recordCall({ integration: 'openai', model: 'gpt-x', errorType: 'rate_limit' });
        return undefined;
      });
      await run(r);
    });
    expect(analytics.response()).toMatchObject({
      llm_call_count: 3,
      response_status: 'error',
      error_type: 'rate_limit',
    });
  });

  it.runIf(adkResumesAgentToolSessions)(
    'counts a later AgentTool run that ADK resumes at a sub-agent',
    async () => {
      const analytics = setup();
      const r = runtime();
      const archivist = new LlmAgent({
        name: 'archivist',
        description: 'Archives',
        model: r.model,
      });
      withChild(r, new LlmAgent({ name: 'researcher', model: r.model, subAgents: [archivist] }));
      llm.script(
        'google.generate',
        ask(),
        { json: response([toolPart('transfer_to_agent', { agent_name: 'archivist' })]) },
        say('archive'),
        say('final answer'),
      );
      await run(r);
      llm.script('google.generate', ask(), say('archive again'), say('final answer'));
      await run(r);
      const [first, second] = analytics.named('ai_response_received').map((e) => e.properties);
      expect(first).toMatchObject({ llm_call_count: 4 });
      expect(second).toMatchObject({ llm_call_count: 3 });
      // The second AgentTool run starts at the archivist, not the researcher.
      expect(second!.usage_breakdown).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ agent_name: 'archivist', call_count: 1 }),
        ]),
      );
      expect(second!.usage_breakdown).not.toEqual(
        expect.arrayContaining([expect.objectContaining({ agent_name: 'researcher' })]),
      );
    },
  );

  it('joins the child run once ADK forwards plugins to the AgentTool Runner', async () => {
    const analytics = setup({ emitLlmCalls: true });
    const r = runtime();
    withChild(r, new LlmAgent({ name: 'researcher', model: r.model }));
    // Simulates ADK passing the caller's plugins to AgentTool's Runner, as Python ADK does.
    const original = PluginManager.prototype.runBeforeRunCallback;
    const forward = vi
      .spyOn(PluginManager.prototype, 'runBeforeRunCallback')
      .mockImplementation(function (this: PluginManager, params) {
        if (!this.getPlugin('rudderstack')) this.registerPlugin(r.plugin);
        return original.call(this, params);
      });
    try {
      llm.script('google.generate', ask(), say('child notes'), say('final answer'));
      await run(r);
    } finally {
      forward.mockRestore();
    }
    expect(analytics.named('ai_response_received')).toHaveLength(1);
    expect(analytics.response()).toMatchObject({ llm_call_count: 3, tool_call_count: 1 });
    expect(analytics.named('ai_llm_response_received')).toHaveLength(3);
  });

  it('leaves the child agent alone outside an AgentTool call', async () => {
    const analytics = setup();
    const r = runtime();
    const child = withChild(r, new LlmAgent({ name: 'researcher', model: r.model }));
    llm.script('google.generate', ask(), say('child notes'), say('final answer'));
    await run(r);
    // The same agent as the root of another Runner: no plugin is added there and nothing is sent.
    const other = new InMemoryRunner({ agent: child, appName: 'other' });
    llm.script('google.generate', say('alone'));
    const session = await other.sessionService.createSession({ appName: 'other', userId: 'u' });
    const events = [];
    for await (const event of other.runAsync({
      userId: 'u',
      sessionId: session.id,
      newMessage: { role: 'user', parts: [{ text: 'Hi' }] },
    }))
      events.push(event);
    expect(events.some((e) => e.content?.parts?.some((p) => p.text === 'alone'))).toBe(true);
    expect(analytics.named('ai_response_received')).toHaveLength(1);
    // As the root of a Runner that has the plugin, the child is counted once.
    const own = new Runner({
      agent: child,
      appName: 'own',
      sessionService: r.sessionService,
      plugins: [r.plugin],
    });
    llm.script('google.generate', say('alone'));
    await run({ runner: own, sessionService: r.sessionService }, 'Hi', false, 'own');
    expect(analytics.named('ai_response_received')).toHaveLength(2);
    expect(analytics.named('ai_response_received')[1]!.properties.llm_call_count).toBe(1);
  });
});

it('records one call per SSE model request across a real tool loop', async () => {
  const analytics = setup({ emitLlmCalls: true, toolBreakdown: true });
  const r = runtime();
  llm.script(
    'google.stream',
    { sse: [{ data: response([toolPart()]) }] },
    {
      sse: [
        { data: response([{ text: 'Hello ' }], { candidatesTokenCount: 2 }, '') },
        { data: response([{ text: 'there' }]) },
      ],
    },
  );
  await run(r, 'Order 1234', true);
  expect(analytics.response()).toMatchObject({
    llm_call_count: 2,
    tool_call_count: 1,
    total_input_tokens: 90,
    total_output_tokens: 40,
  });
  expect(analytics.named('ai_llm_response_received')).toHaveLength(2);
  expect(analytics.named('ai_llm_response_received')[0]!.properties.finish_reason).toBe(
    'tool_calls',
  );
  expect(
    analytics
      .named('ai_llm_response_received')
      .every((e) => typeof e.properties.time_to_first_token_ms === 'number'),
  ).toBe(true);
});

it.each([
  ['MAX_TOKENS', 'length', 'incomplete'],
  ['SAFETY', 'content_filter', 'error'],
] as const)(
  'normalizes %s through the shared Google finish-reason rules',
  async (reason, finish, status) => {
    const analytics = setup({ emitLlmCalls: true });
    const r = runtime();
    llm.script('google.generate', { json: response([{ text: 'Limited answer' }], {}, reason) });
    await run(r);
    expect(analytics.one('ai_llm_response_received').properties.finish_reason).toBe(finish);
    expect(analytics.response()).toMatchObject({ finish_reason: finish, response_status: status });
  },
);

describe('review fixes', () => {
  it('records an SSE request once with the usage of its last non-partial response', async () => {
    const analytics = setup({ emitLlmCalls: true, toolBreakdown: true });
    const r = runtime();
    llm.script(
      'google.stream',
      {
        sse: [
          {
            data: response(
              [{ text: 'Checking ' }],
              { promptTokenCount: 30, candidatesTokenCount: 1, thoughtsTokenCount: 0 },
              '',
            ),
          },
          { data: response([toolPart()]) },
        ],
      },
      { sse: [{ data: response([{ text: 'Shipped' }]) }] },
    );
    await run(r, 'Order 1234', true);
    expect(analytics.response()).toMatchObject({
      llm_call_count: 2,
      tool_call_count: 1,
      total_input_tokens: 90,
      total_output_tokens: 40,
    });
    const calls = analytics.named('ai_llm_response_received');
    expect(calls).toHaveLength(2);
    expect(calls[0]!.properties.finish_reason).toBe('tool_calls');
  });

  it('hints a run failure to a borrowed interaction', async () => {
    const analytics = setup();
    const r = runtime();
    const before = vi.fn(async () => {
      throw new Error('application failure');
    });
    r.runner = new Runner({
      agent: new LlmAgent({ name: 'broken', model: r.model, beforeAgentCallback: [before] }),
      appName: 'test',
      sessionService: r.sessionService,
      plugins: [r.plugin],
    });
    await aiInteraction({ userId: 'outer' }, async () => {
      await run(r).catch(() => undefined);
    });
    expect(analytics.response()).toMatchObject({
      response_status: 'error',
      error_type: 'app_error',
    });
  });

  it.each([
    ['unary', false, 'google.generate'],
    ['SSE', true, 'google.stream'],
  ] as const)(
    'keeps %s callback replacements separate from step exceptions',
    async (_, stream, route) => {
      for (const finishReason of ['MAX_TOKENS', 'SAFETY', undefined] as const) {
        const analytics = setup({ emitLlmCalls: true });
        const r = runtime();
        const errorCode = finishReason ?? 'SAFETY';
        const replacement = (finishReason
          ? { finishReason, errorCode }
          : { errorCode }) as unknown as LlmResponse;
        r.agent.afterModelCallback = [
          ({ response: raw }) => (raw.partial ? undefined : replacement),
        ];
        const reply = response();
        llm.script(route, stream ? { sse: [{ data: reply }] } : { json: reply });
        const events = await run(r, 'Hello', stream);
        expect(events).toContainEqual(expect.objectContaining({ errorCode }));
        expect(analytics.one('ai_llm_response_received').properties.error_type).toBeUndefined();
        expect(analytics.response()).toMatchObject({
          response_status: 'success',
          llm_call_count: 1,
        });
      }
    },
  );

  it("fails the answer when the agent's afterModelCallback throws after a recorded response", async () => {
    const analytics = setup({ emitLlmCalls: true });
    const r = runtime();
    const after = vi.fn(async () => {
      throw new Error('after model failure');
    });
    r.runner = new Runner({
      agent: new LlmAgent({ name: 'support', model: r.model, afterModelCallback: [after] }),
      appName: 'test',
      sessionService: r.sessionService,
      plugins: [r.plugin],
    });
    script('answer');
    await run(r).catch(() => undefined);
    expect(after).toHaveBeenCalled();
    expect(analytics.response()).toMatchObject({
      response_status: 'error',
      error_type: 'app_error',
      llm_call_count: 1,
    });
    expect(analytics.one('ai_llm_response_received').properties.error_type).toBeUndefined();
  });

  it('keeps a streamed MAX_TOKENS response billed and the answer incomplete', async () => {
    const analytics = setup({ emitLlmCalls: true });
    const r = runtime();
    llm.script('google.stream', {
      sse: [
        { data: response([{ text: 'Cut ' }], { candidatesTokenCount: 2 }, '') },
        { data: response([{ text: 'off' }], {}, 'MAX_TOKENS') },
      ],
    });
    await run(r, 'Hello', true);
    const call = analytics.one('ai_llm_response_received').properties;
    expect(call.finish_reason).toBe('length');
    expect(call.error_type).toBeUndefined();
    expect(typeof call.cost_usd).toBe('number');
    expect(analytics.response()).toMatchObject({
      response_status: 'incomplete',
      llm_call_count: 1,
    });
  });

  it.each([
    ['text', { content: { role: 'model', parts: [{ text: 'cached answer' }] } }],
    ['token limit', { errorCode: 'MAX_TOKENS' }],
    ['prompt block', { errorCode: 'SAFETY' }],
  ] satisfies [string, LlmResponse][])('records no call for a cached %s', async (_, reply) => {
    const analytics = setup({ emitLlmCalls: true });
    const r = runtime();
    const cached = vi.fn(async () => reply);
    r.runner = new Runner({
      agent: new LlmAgent({ name: 'support', model: r.model, beforeModelCallback: [cached] }),
      appName: 'test',
      sessionService: r.sessionService,
      plugins: [r.plugin],
    });
    await run(r);
    expect(cached).toHaveBeenCalledOnce();
    expect(llm.requests).toHaveLength(0);
    expect(analytics.named('ai_llm_response_received')).toHaveLength(0);
    expect(analytics.response()).toMatchObject({ response_status: 'success', llm_call_count: 0 });
  });

  it('treats an UNKNOWN_ERROR response as a failure and a prompt block as content_filter', async () => {
    const analytics = setup({ emitLlmCalls: true });
    const r = runtime();
    llm.script('google.generate', {
      json: { modelVersion: MODEL, usageMetadata: { promptTokenCount: 5 } },
    });
    await run(r);
    const failed = analytics.one('ai_llm_response_received').properties;
    expect(failed.finish_reason).not.toBe('content_filter');
    expect(failed.error_type).toBe('api_error');
    expect(analytics.response()).toMatchObject({ response_status: 'error' });

    const blocked = setup({ emitLlmCalls: true });
    llm.script('google.generate', {
      json: {
        modelVersion: MODEL,
        promptFeedback: { blockReason: 'SAFETY' },
        usageMetadata: { promptTokenCount: 5 },
      },
    });
    await run(runtime(), 'Hello', false, 'chat-2');
    expect(blocked.one('ai_llm_response_received').properties.finish_reason).toBe('content_filter');
  });

  it('does not count a tool result with a null error field as a failure', async () => {
    const analytics = setup({ toolBreakdown: true });
    const r = runtime();
    r.agent.tools = [
      new FunctionTool({
        name: 'lookup_order',
        description: 'Look up an order',
        parameters: z.object({ orderId: z.string() }),
        execute: async () => ({ data: 'ok', error: null }),
      }),
    ];
    script('tool');
    await run(r, 'Order 1234');
    expect(analytics.response().tool_breakdown).toEqual([
      expect.objectContaining({ tool_name: 'lookup_order', error_count: 0 }),
    ]);
  });
});

it.each([
  [403, 'PERMISSION_DENIED', 'error', 'auth_error'],
  [504, 'DEADLINE_EXCEEDED', 'timeout', 'timeout'],
] as const)(
  'records one LLM call for HTTP %i before any stream chunk',
  async (status, code, outcome, errorType) => {
    const analytics = setup({ emitLlmCalls: true });
    const r = runtime();
    llm.script('google.stream', {
      status,
      json: { error: { code: status, status: code, message: code } },
    });
    await run(r, 'Hello', true);
    expect(llm.requests).toHaveLength(1);
    expect(analytics.one('ai_llm_response_received').properties.error_type).toBe(errorType);
    expect(analytics.response()).toMatchObject({
      response_status: outcome,
      error_type: errorType,
      llm_call_count: 1,
    });
  },
);

it('does not invent an error when Gemini ends an empty stream', async () => {
  const analytics = setup({ emitLlmCalls: true });
  llm.script('google.stream', { sse: [] });
  await run(runtime(), 'Hello', true);
  expect(llm.requests).toHaveLength(1);
  expect(analytics.named('ai_llm_response_received')).toHaveLength(0);
  expect(analytics.response()).toMatchObject({ response_status: 'success', llm_call_count: 0 });
});

it('records a stream closed after its first partial event as a cancelled request', async () => {
  const analytics = setup({ emitLlmCalls: true });
  const r = runtime();
  llm.script('google.stream', {
    sse: [
      { data: response([{ text: 'Hello ' }], { candidatesTokenCount: 2 }, '') },
      { data: response([{ text: 'there' }]) },
    ],
  });
  await r.sessionService.getOrCreateSession({ appName: 'test', userId: 'user_42', sessionId: 'c' });
  for await (const event of r.runner.runAsync({
    userId: 'user_42',
    sessionId: 'c',
    newMessage: { role: 'user', parts: [{ text: 'Hello' }] },
    runConfig: { streamingMode: StreamingMode.SSE },
  }))
    if (event.partial) break;
  expect(analytics.response()).toMatchObject({
    response_status: 'cancelled',
    error_type: 'cancelled',
    llm_call_count: 1,
  });
  expect(analytics.one('ai_llm_response_received').properties.error_type).toBe('cancelled');
});
