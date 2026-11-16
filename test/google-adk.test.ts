import {
  AgentTool,
  type BasePlugin,
  FunctionTool,
  Gemini,
  InMemoryRunner,
  InMemorySessionService,
  LlmAgent,
  ParallelAgent,
  Runner,
  StreamingMode,
} from '@google/adk';
import { GoogleGenAI, type HttpOptions, type Part } from '@google/genai';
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
import { setup } from './helpers.ts';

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

it('omits AgentTool child calls (known limitation) while keeping one parent answer', async () => {
  const analytics = setup({ toolBreakdown: true });
  const r = runtime();
  const child = new LlmAgent({ name: 'researcher', description: 'Research', model: r.model });
  r.agent.tools = [new AgentTool({ agent: child })];
  llm.script(
    'google.generate',
    {
      json: response([toolPart('researcher', { request: 'Hello' })]),
    },
    { json: response() },
    { json: response() },
  );
  await run(r);
  expect(llm.requests).toHaveLength(3);
  // ADK doesn't forward plugins to AgentTool's internal Runner, so the child's call is not
  // counted. Update this when ADK forwards them.
  expect(analytics.response()).toMatchObject({ llm_call_count: 2, tool_call_count: 1 });
  expect(analytics.named('ai_response_received')).toHaveLength(1);
  expect(analytics.response().tool_breakdown).toEqual([
    expect.objectContaining({ tool_name: 'researcher', agent_name: 'support' }),
  ]);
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
