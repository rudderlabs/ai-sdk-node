import { createAnthropic } from '@ai-sdk/anthropic';
import { startMockLlmServer, type MockLlmServer } from '@internal/testkit';
import { Agent } from '@mastra/core/agent';
import { Mastra } from '@mastra/core/mastra';
import {
  EntityType,
  SpanType,
  TracingEventType,
  type TracingEvent,
} from '@mastra/core/observability';
import { createTool } from '@mastra/core/tools';
import { createStep, createWorkflow } from '@mastra/core/workflows';
import type { InputProcessor } from '@mastra/core/processors';
import { Observability } from '@mastra/observability';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { z } from 'zod';
import {
  aiInteraction,
  currentInteraction,
  clearPrices,
  registerPrice,
  startInteraction,
} from '../src/index.ts';
import { RudderStackExporter, type RudderStackExporterOptions } from '../src/mastra/index.ts';
import fixture from '../spec/fixtures/mastra-v0.4.json' with { type: 'json' };
import { setup } from './helpers.ts';

let llm: MockLlmServer;
beforeAll(async () => {
  llm = await startMockLlmServer();
});
afterAll(() => llm.close());

function scriptDelegation() {
  llm.script('anthropic.messages', {
    json: {
      id: 'msg_delegate',
      type: 'message',
      role: 'assistant',
      model: 'claude-haiku-4-5',
      content: [
        {
          type: 'tool_use',
          id: 'tool_delegate',
          name: 'agent-researcher',
          input: { prompt: 'Hello' },
        },
      ],
      stop_reason: 'tool_use',
      usage: { input_tokens: 10, output_tokens: 5 },
    },
  });
}

function runtime(
  options: RudderStackExporterOptions = {},
  model = 'claude-haiku-4-5',
  failTool = false,
  behavior: {
    inputProcessors?: InputProcessor[];
    toolDelayMs?: number;
    toolGate?: () => Promise<void>;
    afterAnswer?: () => void;
    gatewayCost?: string;
    fallbackModel?: string;
  } = {},
) {
  for (const priced of [model, behavior.fallbackModel])
    if (priced)
      registerPrice(priced, {
        provider: 'anthropic',
        inputPerMtok: 1,
        outputPerMtok: 5,
        cachedInputPerMtok: 0.1,
        cacheWritePerMtok: 1.25,
        cacheWrite1hPerMtok: 2,
      });
  const exporter = new RudderStackExporter(options);
  const observed: Array<{ event: TracingEvent; interactionId: string | undefined }> = [];
  const original = exporter.exportTracingEvent.bind(exporter);
  vi.spyOn(exporter, 'exportTracingEvent').mockImplementation(async (event) => {
    observed.push({ event, interactionId: currentInteraction()?.id });
    await original(event);
  });
  const lookupOrder = createTool({
    id: 'lookup_order',
    description: 'Look up the status of an order',
    inputSchema: z.object({ orderId: z.string() }),
    execute: async ({ orderId }) => {
      await behavior.toolGate?.();
      if (behavior.toolDelayMs)
        await new Promise((resolve) => setTimeout(resolve, behavior.toolDelayMs));
      if (failTool) throw new Error('Tool failed for private@example.com');
      return { orderId, status: 'shipped', eta: 'in 2 days' };
    },
  });
  const provider = createAnthropic({ apiKey: 'test', baseURL: `${llm.anthropicBaseUrl}/v1` });
  const languageModel = provider(model);
  if (behavior.gatewayCost !== undefined) {
    const doGenerate = languageModel.doGenerate.bind(languageModel);
    languageModel.doGenerate = async (options) => {
      const result = await doGenerate(options);
      return {
        ...result,
        providerMetadata: { ...result.providerMetadata, gateway: { cost: behavior.gatewayCost! } },
      };
    };
    const doStream = languageModel.doStream.bind(languageModel);
    languageModel.doStream = async (options) => {
      const result = await doStream(options);
      return {
        ...result,
        stream: result.stream.pipeThrough(
          new TransformStream({
            transform(part, controller) {
              controller.enqueue(
                part.type === 'finish'
                  ? {
                      ...part,
                      providerMetadata: {
                        ...part.providerMetadata,
                        gateway: { cost: behavior.gatewayCost! },
                      },
                    }
                  : part,
              );
            },
          }),
        ),
      };
    };
  }
  const child = new Agent({
    id: 'researcher',
    name: 'Researcher',
    instructions: 'Answer briefly.',
    model: provider(model),
  });
  const agent = new Agent({
    id: 'support',
    name: 'Support',
    instructions: 'Use lookup_order for order questions.',
    tools: { lookup_order: lookupOrder },
    model: behavior.fallbackModel
      ? [
          { model: languageModel, maxRetries: 0 },
          { model: provider(behavior.fallbackModel), maxRetries: 0 },
        ]
      : languageModel,
    ...(behavior.inputProcessors ? { inputProcessors: behavior.inputProcessors } : {}),
  });
  const parent = new Agent({
    id: 'parent',
    name: 'Parent',
    instructions: 'Delegate to Researcher.',
    model: provider(model),
    agents: { researcher: child },
  });
  const workflow = createWorkflow({
    id: 'support-workflow',
    inputSchema: z.object({ question: z.string() }),
    outputSchema: z.object({ text: z.string() }),
  })
    .then(
      createStep({
        id: 'ask',
        inputSchema: z.object({ question: z.string() }),
        outputSchema: z.object({ text: z.string() }),
        execute: async ({ inputData, tracingContext, mastra }) => {
          const result = await mastra.getAgent('agent').generate(inputData.question, {
            ...(tracingContext ? { tracingContext } : {}),
            tracingOptions: { nestUnderParent: true },
          });
          behavior.afterAnswer?.();
          return { text: result.text };
        },
      }),
    )
    .commit();
  const observability = new Observability({
    sensitiveDataFilter: false,
    configs: { rudderstack: { serviceName: 'test', exporters: [exporter] } },
  });
  const mastra = new Mastra({
    agents: { agent, parent, child },
    workflows: { workflow },
    observability,
    logger: false,
  });
  return {
    exporter,
    observed,
    observability,
    agent: mastra.getAgent('agent'),
    parent: mastra.getAgent('parent'),
    workflow: mastra.getWorkflow('workflow'),
  };
}

describe('Mastra real Agent conformance (Node-only fixture)', () => {
  for (const scenario of fixture.scenarios) {
    it(scenario.name, async () => {
      const analytics = setup({
        captureContent: scenario.capture_content,
        toolBreakdown: true,
        emitLlmCalls: true,
      });
      const r = runtime(
        { client: analytics, userId: 'user_42', conversationId: 'mastra-chat' },
        scenario.model,
        scenario.mode === 'tool_failure',
      );
      try {
        if (scenario.mode === 'workflow') {
          const run = await r.workflow.createRun();
          await run.start({ inputData: { question: scenario.prompt } });
        } else if (scenario.mode === 'nested_agent') {
          scriptDelegation();
          await r.parent.generate(scenario.prompt, { maxSteps: 3 });
        } else if (scenario.mode === 'stream') {
          const result = await r.agent.stream(scenario.prompt);
          for await (const _ of result.fullStream) {
            /* consume the real stream */
          }
        } else {
          await r.agent.generate(scenario.prompt, { maxSteps: 3 });
        }
      } catch (error) {
        if (scenario.expected.response_status !== 'error') throw error;
      }
      await r.observability.flush();
      expect(analytics.response()).toMatchObject(scenario.expected);
      expect(analytics.named('ai_response_received')).toHaveLength(1);
      expect(analytics.named('ai_otel_span')).toHaveLength(0);
      expect(analytics.integrations().every((i) => i === 'mastra')).toBe(true);
      const steps = r.observed.filter(
        ({ event }) =>
          event.type === TracingEventType.SPAN_ENDED &&
          event.exportedSpan.type === SpanType.MODEL_STEP,
      );
      expect(analytics.response().llm_call_count).toBe(steps.length);
      if (scenario.capture_content) {
        expect(analytics.one('ai_user_prompt_created').properties.prompt_text).toBe(
          scenario.prompt.replace('private@example.com', '[email]'),
        );
        expect(analytics.response().response_text).toEqual(expect.any(String));
      } else {
        expect(JSON.stringify(analytics.events)).not.toContain('private@example.com');
        expect(analytics.response()).not.toHaveProperty('response_text');
        for (const e of analytics.named('ai_llm_response_received'))
          expect(e.properties).not.toHaveProperty('input_messages');
      }
      if (scenario.expected.response_status === 'success')
        expect(analytics.response().total_cost_usd).toBeGreaterThan(0);
      await r.exporter.shutdown();
    });
  }
});

it('captures ALS at root start and routes one streamed answer into the existing interaction', async () => {
  const analytics = setup({ emitLlmCalls: true });
  const r = runtime({ client: analytics });
  let id: string | undefined;
  await aiInteraction({ userId: 'outer', conversationId: 'outer-chat' }, async (interaction) => {
    id = interaction.id;
    const result = await r.agent.stream('Hello');
    for await (const _ of result.fullStream) {
      /* consume before returning */
    }
  });
  const roots = r.observed.filter(({ event }) => event.exportedSpan.isRootSpan);
  expect(roots.length).toBeGreaterThanOrEqual(2);
  expect(roots.every((e) => e.interactionId === id)).toBe(true);
  expect(analytics.response()).toMatchObject({
    interaction_id: id,
    conversation_id: 'outer-chat',
    llm_call_count: 1,
  });
  expect(analytics.one('ai_response_received').userId).toBe('outer');
  expect(analytics.response().time_to_first_token_ms).toBeGreaterThanOrEqual(0);
  await r.exporter.shutdown();
});

it('links an explicit interaction outside ALS without ending it', async () => {
  const analytics = setup();
  const interaction = startInteraction({ userId: 'explicit' });
  const r = runtime({ interaction, client: analytics });
  await r.agent.generate('Hello');
  expect(interaction.ended).toBe(false);
  expect(analytics.named('ai_response_received')).toHaveLength(0);
  interaction.end();
  expect(analytics.response()).toMatchObject({ interaction_id: interaction.id, llm_call_count: 1 });
  await r.exporter.shutdown();
});

it('uses metadata identity and session, with explicit options taking precedence', async () => {
  const analytics = setup();
  const r = runtime({ userId: 'explicit', context: { sessionId: 456 } });
  await r.agent.generate('Hello', {
    tracingOptions: {
      metadata: { userId: 'metadata', sessionId: 123, conversationId: 'metadata-chat' },
    },
  });
  expect(analytics.one('ai_response_received')).toMatchObject({
    userId: 'explicit',
    context: { sessionId: 456 },
    properties: { conversation_id: 'metadata-chat' },
  });
  await r.exporter.shutdown();
  const other = runtime();
  await other.agent.generate('Hello', {
    tracingOptions: {
      metadata: { userId: 'metadata', sessionId: 123, conversationId: 'metadata-chat' },
    },
  });
  expect(analytics.named('ai_response_received').at(-1)).toMatchObject({
    userId: 'metadata',
    context: { sessionId: 123 },
  });
  await other.exporter.shutdown();
});

it('does not double-count when events are replayed, including without MODEL_INFERENCE', async () => {
  const first = setup();
  const r = runtime();
  await r.agent.generate('Where is order 1234?');
  const expected = first.response();
  const analytics = setup({ emitSpans: true });
  const exporter = new RudderStackExporter();
  for (const { event } of r.observed) {
    if (event.exportedSpan.type === SpanType.MODEL_INFERENCE) continue;
    await exporter.exportTracingEvent(event);
    await exporter.exportTracingEvent(event);
  }
  expect(analytics.response()).toMatchObject({
    llm_call_count: expected.llm_call_count,
    total_input_tokens: expected.total_input_tokens,
    total_output_tokens: expected.total_output_tokens,
    tool_call_count: 1,
  });
  expect(analytics.named('ai_otel_span')).toHaveLength(0);
  await exporter.shutdown();
  await r.exporter.shutdown();
});

it('attributes nested agent calls to the child within one parent answer', async () => {
  const analytics = setup({ toolBreakdown: true });
  const r = runtime();
  scriptDelegation();
  await r.parent.generate('Ask Researcher to say hello.', { maxSteps: 3 });
  expect(analytics.response()).toMatchObject({ llm_call_count: 3, tool_call_count: 1 });
  expect(analytics.response().usage_breakdown).toEqual(
    expect.arrayContaining([
      expect.objectContaining({ agent_name: 'Parent', call_count: 2 }),
      expect.objectContaining({ agent_name: 'Researcher', call_count: 1 }),
    ]),
  );
  await r.exporter.shutdown();
});

it('captures and redacts per-call text using the shared content pipeline', async () => {
  const analytics = setup({
    captureContent: true,
    emitLlmCalls: true,
    redact: (text) => text.replaceAll('shipped', 'sent'),
  });
  const r = runtime();
  await r.agent.generate('Where is order 1234? Email private@example.com');
  const calls = analytics.named('ai_llm_response_received');
  expect(calls).toHaveLength(2);
  expect(JSON.stringify(analytics.events)).not.toContain('private@example.com');
  expect(JSON.stringify(analytics.events)).not.toContain('shipped');
  expect(calls[0]!.properties.input_messages).toEqual(
    expect.arrayContaining([
      expect.objectContaining({
        role: 'user',
        parts: [{ type: 'text', content: 'Where is order 1234? Email [email]' }],
      }),
    ]),
  );
  expect(calls[0]!.properties.output_tool_calls).toEqual([
    { id: expect.stringMatching(/^toolu_/), name: 'lookup_order', arguments: { orderId: '1234' } },
  ]);
  await r.exporter.shutdown();
});

type Mode = 'generate' | 'stream';
async function ask(agent: ReturnType<typeof runtime>['agent'], mode: Mode): Promise<void> {
  if (mode === 'generate') {
    await agent.generate('Hello');
    return;
  }
  const result = await agent.stream('Hello');
  for await (const _ of result.fullStream) {
    /* consume */
  }
}

const rateLimited = {
  status: 429,
  headers: { 'retry-after': '0' },
  json: {
    type: 'error',
    error: { type: 'rate_limit_error', message: 'Rate limit reached (mock)' },
  },
};

/** Mastra 1.85+ keeps a retried request in its step as another MODEL_INFERENCE; 1.84 and earlier open a step per retry. */
function attemptsShareStep(observed: Array<{ event: TracingEvent }>): boolean {
  const steps = observed
    .filter(
      ({ event }) =>
        event.type === TracingEventType.SPAN_STARTED &&
        event.exportedSpan.type === SpanType.MODEL_INFERENCE,
    )
    .map(({ event }) => event.exportedSpan.parentSpanId);
  return new Set(steps).size < steps.length;
}

const callsOf = (analytics: ReturnType<typeof setup>) =>
  analytics.named('ai_llm_response_received').map((e) => e.properties);

it.each([
  ['generate', 'mock-rate-limit', 'rate_limit', 3],
  ['stream', 'mock-rate-limit', 'rate_limit', 3],
  ['stream', 'mock-stream-error', 'api_error', 3],
  ['generate', 'mock-bad-request', 'invalid_request', 1],
] as const)(
  'classifies real provider failures (%s, %s)',
  async (mode, model, errorType, callCount) => {
    const analytics = setup({ emitLlmCalls: true });
    const r = runtime({}, model);
    const requests = llm.requests.length;
    try {
      await ask(r.agent, mode);
    } catch {
      /* reported through Mastra spans */
    }
    expect(analytics.response()).toMatchObject({
      response_status: 'error',
      error_type: errorType,
      llm_call_count: callCount,
    });
    expect(llm.requests.length - requests).toBe(callCount);
    const calls = callsOf(analytics);
    expect(calls.at(-1)).toMatchObject({ error_type: errorType });
    // Before 1.85 Mastra ends a retried request's step as finish `retry`, without its error.
    const ownError = attemptsShareStep(r.observed) ? errorType : 'api_error';
    for (const call of calls.slice(0, -1)) expect(call.error_type).toBe(ownError);
    for (const call of calls) expect(call.input_tokens ?? 0).toBe(0);
    await r.exporter.shutdown();
  },
);

it.each(['generate', 'stream'] as const)(
  'counts a retried request and the one that answered, with usage and cost on the answer (%s)',
  async (mode) => {
    const analytics = setup({ emitLlmCalls: true });
    const r = runtime({}, undefined, false, { gatewayCost: '0.0075' });
    llm.script('anthropic.messages', rateLimited);
    const requests = llm.requests.length;
    await ask(r.agent, mode);
    expect(llm.requests.length - requests).toBe(2);
    const [retried, answer] = callsOf(analytics);
    const shared = attemptsShareStep(r.observed);
    expect(retried!.error_type).toBe(shared ? 'rate_limit' : 'api_error');
    expect(retried!.input_tokens ?? 0).toBe(0);
    expect(retried).not.toHaveProperty('cost_usd');
    expect(answer).not.toHaveProperty('error_type');
    expect(answer).toMatchObject({ model: 'claude-haiku-4-5' });
    expect(answer!.input_tokens).toBeGreaterThan(0);
    // Mastra reports a gateway total only when every step has a cost; before 1.85 the retried
    // step has none, so the registered price applies.
    if (shared) expect(answer!.cost_usd).toBe(0.0075);
    else expect(answer!.cost_usd).toBeGreaterThan(0);
    expect(analytics.response()).toMatchObject({
      response_status: 'success',
      llm_call_count: 2,
      total_input_tokens: answer!.input_tokens,
      total_output_tokens: answer!.output_tokens,
      total_cost_usd: answer!.cost_usd,
    });
    await r.exporter.shutdown();
  },
);

it('counts each fallback-model attempt under its own model, also when events are replayed', async () => {
  const analytics = setup({ emitLlmCalls: true });
  const r = runtime({}, 'mock-rate-limit', false, { fallbackModel: 'claude-haiku-4-5' });
  const requests = llm.requests.length;
  await r.agent.generate('Hello');
  const sent = llm.requests.length - requests;
  expect(sent).toBeGreaterThan(1);
  const calls = callsOf(analytics);
  expect(calls.map((c) => c.model)).toEqual([
    ...Array<string>(sent - 1).fill('mock-rate-limit'),
    'claude-haiku-4-5',
  ]);
  for (const call of calls.slice(0, -1)) {
    expect(call.error_type).toBe('rate_limit');
    expect(call.input_tokens ?? 0).toBe(0);
    expect(call).not.toHaveProperty('cost_usd');
  }
  const answer = calls.at(-1)!;
  expect(answer).not.toHaveProperty('error_type');
  expect(answer.input_tokens).toBeGreaterThan(0);
  expect(answer.cost_usd).toBeGreaterThan(0);
  const expected = {
    response_status: 'success',
    llm_call_count: sent,
    total_input_tokens: answer.input_tokens,
    total_output_tokens: answer.output_tokens,
    total_cost_usd: answer.cost_usd,
  };
  expect(analytics.response()).toMatchObject(expected);
  await r.exporter.shutdown();

  // setup() clears registered prices, so the replays check counts and tokens.
  delete (expected as Partial<typeof expected>).total_cost_usd;
  const events = r.observed.map(({ event }) => event);
  const inference = (e: TracingEvent) => e.exportedSpan.type === SpanType.MODEL_INFERENCE;
  const startOf = (e: TracingEvent) =>
    events.find(
      (s) => s.exportedSpan.id === e.exportedSpan.id && s.type === TracingEventType.SPAN_STARTED,
    )!;
  const lastEnded = new Map<string | undefined, TracingEvent>();
  const replays = {
    'each event twice': events.flatMap((e) => [e, e]),
    'an ended inference again before the next': events.flatMap((e) =>
      inference(e) && e.type === TracingEventType.SPAN_ENDED ? [e, startOf(e), e] : [e],
    ),
    'an ended inference again after the next started': events.flatMap((e) => {
      if (!inference(e)) return [e];
      const step = e.exportedSpan.parentSpanId;
      if (e.type === TracingEventType.SPAN_ENDED) lastEnded.set(step, e);
      const earlier = e.type === TracingEventType.SPAN_STARTED ? lastEnded.get(step) : undefined;
      return earlier ? [e, startOf(earlier), earlier] : [e];
    }),
    'without inference starts': events.filter(
      (e) => !inference(e) || e.type !== TracingEventType.SPAN_STARTED,
    ),
  };
  for (const [name, replay] of Object.entries(replays)) {
    const replayed = setup();
    const exporter = new RudderStackExporter();
    for (const event of replay) await exporter.exportTracingEvent(event);
    expect(replayed.response(), name).toMatchObject(expected);
    await exporter.shutdown();
  }
});

it('counts a request a signal interrupts as cancelled, with its own input, then its replacement', async () => {
  const analytics = setup({ emitLlmCalls: true, captureContent: true });
  const r = runtime();
  llm.script('anthropic.messages', { hang: true });
  const requests = llm.requests.length;
  const target = { resourceId: 'signal-user', threadId: 'signal-thread' };
  const result = await r.agent.stream('Hello', {
    memory: { resource: target.resourceId, thread: target.threadId },
  });
  const consumed = (async () => {
    for await (const _ of result.fullStream) {
      /* consume */
    }
  })();
  await vi.waitFor(() => expect(llm.requests.length - requests).toBe(1));
  r.agent.sendSignal(
    { type: 'user-message', contents: 'Also say goodbye' },
    { runId: result.runId, ...target },
  );
  await consumed;
  expect(llm.requests.length - requests).toBe(2);
  const [interrupted, answer] = callsOf(analytics);
  expect(interrupted).toMatchObject({ error_type: 'cancelled', model: 'claude-haiku-4-5' });
  expect(interrupted).not.toHaveProperty('finish_reason');
  expect(interrupted!.input_tokens ?? 0).toBe(0);
  expect(JSON.stringify(interrupted!.input_messages)).toContain('Hello');
  expect(JSON.stringify(interrupted!.input_messages)).not.toContain('Also say goodbye');
  expect(JSON.stringify(answer!.input_messages)).toContain('Also say goodbye');
  expect(answer).not.toHaveProperty('error_type');
  expect(analytics.response()).toMatchObject({
    response_status: 'success',
    llm_call_count: 2,
    total_input_tokens: answer!.input_tokens,
  });
  await r.exporter.shutdown();
});

it.each([
  ['no text', []],
  [
    'text',
    [
      {
        event: 'content_block_start',
        data: { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } },
      },
      {
        event: 'content_block_delta',
        data: { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'Par' } },
      },
    ],
  ],
])(
  'times the first token from the request that answered, after a failed attempt streamed %s',
  async (_name, text) => {
    const analytics = setup({ emitLlmCalls: true });
    const r = runtime();
    llm.script('anthropic.messages', {
      sse: [
        {
          event: 'message_start',
          data: {
            type: 'message_start',
            message: {
              id: 'msg_partial',
              type: 'message',
              role: 'assistant',
              model: 'claude-haiku-4-5',
              content: [],
              stop_reason: null,
              usage: { input_tokens: 10, output_tokens: 1 },
            },
          },
        },
        ...text,
        {
          event: 'error',
          data: {
            type: 'error',
            error: { type: 'overloaded_error', message: 'Overloaded (mock)' },
          },
        },
      ],
    });
    const requests = llm.requests.length;
    await ask(r.agent, 'stream');
    expect(llm.requests.length - requests).toBe(2);
    expect(analytics.response()).toMatchObject({ response_status: 'success', llm_call_count: 2 });
    // Mastra waits 3 s before the retry. Before 1.85 each retry has its own step, which times
    // its own first chunk, as on main.
    if (attemptsShareStep(r.observed))
      expect(analytics.response().time_to_first_token_ms).toBeGreaterThanOrEqual(3000);
    await r.exporter.shutdown();
  },
);

it('does not count a retry Mastra makes without sending the request', async () => {
  const analytics = setup({ emitLlmCalls: true });
  const r = runtime();
  const requests = llm.requests.length;
  // The provider refuses the file part before sending; Mastra retries without it.
  await r.agent.generate([
    {
      role: 'user',
      content: [
        { type: 'text', text: 'Read this archive' },
        { type: 'file', data: new Uint8Array([80, 75, 3, 4]), mediaType: 'application/zip' },
      ],
    },
  ]);
  expect(llm.requests.length - requests).toBe(1);
  // Before 1.85 the dropped attempt has its own step, ended as `retry` with nothing to show it
  // was never sent.
  expect(analytics.response()).toMatchObject({
    response_status: 'success',
    llm_call_count: attemptsShareStep(r.observed) ? 1 : 2,
  });
  await r.exporter.shutdown();
});

it('captures the content of a request that answers once', async () => {
  setup({ emitLlmCalls: true, captureContent: true });
  let serialized = 0;
  const input = [{ toJSON: () => (serialized++, { role: 'user', content: 'Hello' }) }];
  const startTime = new Date();
  const span = (id: string, type: SpanType, parentSpanId?: string, extra: object = {}) =>
    ({
      id,
      traceId: 'capture-once',
      name: id,
      type,
      parentSpanId,
      startTime,
      ...extra,
    }) as unknown as TracingEvent['exportedSpan'];
  const ended = { endTime: startTime, attributes: { usage: { inputTokens: 2, outputTokens: 1 } } };
  const { SPAN_STARTED: start, SPAN_ENDED: end } = TracingEventType;
  const events: Array<[TracingEventType, TracingEvent['exportedSpan']]> = [
    [start, span('root', SpanType.AGENT_RUN)],
    [start, span('generation', SpanType.MODEL_GENERATION, 'root')],
    [start, span('step', SpanType.MODEL_STEP, 'generation', { input })],
    [start, span('inference', SpanType.MODEL_INFERENCE, 'step', { input })],
    [end, span('inference', SpanType.MODEL_INFERENCE, 'step', { input, ...ended })],
    [end, span('step', SpanType.MODEL_STEP, 'generation', { input, ...ended })],
    [end, span('generation', SpanType.MODEL_GENERATION, 'root', { endTime: startTime })],
    [end, span('root', SpanType.AGENT_RUN, undefined, { endTime: startTime })],
  ];
  const exporter = new RudderStackExporter();
  for (const [type, exportedSpan] of events)
    await exporter.exportTracingEvent({ type, exportedSpan });
  expect(serialized).toBe(1);
  await exporter.shutdown();
});

it('records cache and reasoning usage and MCP/provider tools from real observability spans', async () => {
  const analytics = setup({ toolBreakdown: true, emitLlmCalls: true });
  const r = runtime();
  const instance = r.observability.getDefaultInstance()!;
  const root = instance.startSpan({
    type: SpanType.AGENT_RUN,
    name: 'custom-agent',
    entityType: EntityType.AGENT,
    entityName: 'Custom',
    metadata: { userId: 'u' },
  });
  const generation = root.createChildSpan({
    type: SpanType.MODEL_GENERATION,
    name: 'generation',
    attributes: { model: 'claude-haiku-4-5', provider: 'anthropic.messages', streaming: false },
  });
  const step = generation.createChildSpan({ type: SpanType.MODEL_STEP, name: 'step' });
  step.end({
    attributes: {
      usage: {
        inputTokens: 100,
        outputTokens: 20,
        inputDetails: { cacheRead: 30, cacheWrite5m: 10, cacheWrite1h: 5 },
        outputDetails: { reasoning: 7 },
      },
      finishReason: 'stop',
    },
  });
  const mcp = root.createChildSpan({
    type: SpanType.MCP_TOOL_CALL,
    name: 'mcp-tool',
    entityName: 'lookup',
    attributes: { mcpServer: 'orders', success: true },
  });
  mcp.end();
  const provider = mcp.createChildSpan({
    type: SpanType.PROVIDER_TOOL_CALL,
    name: 'provider-tool',
    entityName: 'search',
    attributes: { success: false },
  });
  provider.end();
  generation.end();
  root.end({ output: { text: 'Hello' } });
  expect(analytics.response()).toMatchObject({
    llm_call_count: 1,
    total_input_tokens: 100,
    total_output_tokens: 20,
    total_cached_input_tokens: 30,
    total_cache_write_tokens: 15,
    total_reasoning_tokens: 7,
    total_cost_usd: 0.0001805,
    tool_call_count: 2,
    tool_breakdown: [
      expect.objectContaining({ tool_name: 'lookup', mcp_server: 'orders', error_count: 0 }),
      expect.objectContaining({ tool_name: 'search', parent_tool: 'lookup', error_count: 1 }),
    ],
  });
  expect(analytics.named('ai_llm_response_received')[0]!.properties).not.toHaveProperty(
    'time_to_first_token_ms',
  );
  await r.exporter.shutdown();
});

it('cancels a real streaming run when the caller aborts', async () => {
  const analytics = setup();
  const r = runtime({}, 'mock-hang');
  const controller = new AbortController();
  const abort = setTimeout(() => controller.abort(), 50);
  const result = await r.agent.stream('Hello', { abortSignal: controller.signal });
  try {
    for await (const chunk of result.fullStream) {
      if (chunk.type === 'text-delta') controller.abort();
    }
  } catch {
    /* cancellation may reject the consumer */
  }
  clearTimeout(abort);
  await r.observability.flush();
  expect(analytics.response()).toMatchObject({
    response_status: 'cancelled',
    error_type: 'cancelled',
  });
  await r.exporter.shutdown();
});

it('tags zero-call root errors and masks content when a redaction hook fails', async () => {
  const analytics = setup({
    captureContent: true,
    redact: () => {
      throw new Error('mask failed');
    },
  });
  const r = runtime();
  const root = r.observability
    .getDefaultInstance()!
    .startSpan({ type: SpanType.AGENT_RUN, name: 'run', input: 'private@example.com' });
  root.error({ error: new Error('private@example.com'), endSpan: true });
  expect(analytics.response()).toMatchObject({
    response_status: 'error',
    error_type: 'app_error',
    llm_call_count: 0,
  });
  expect(analytics.integrations().every((i) => i === 'mastra')).toBe(true);
  expect(JSON.stringify(analytics.events)).not.toContain('private@example.com');
  await r.exporter.shutdown();
});

it('shutdown cancels unfinished owned runs, flushes the client and ignores late ends', async () => {
  const analytics = setup();
  const flush = vi.fn(async () => {});
  Object.assign(analytics, { flush });
  const r = runtime({ client: analytics });
  await r.agent.generate('Hello');
  analytics.events.length = 0;
  const exporter = new RudderStackExporter({ client: analytics });
  const started = r.observed.filter(({ event }) => event.type === TracingEventType.SPAN_STARTED);
  const root = started.find(({ event }) => event.exportedSpan.type === SpanType.AGENT_RUN)!.event;
  const step = started.find(({ event }) => event.exportedSpan.type === SpanType.MODEL_STEP)!.event;
  await exporter.exportTracingEvent(root);
  await exporter.exportTracingEvent(step);
  await exporter.shutdown();
  expect(flush).toHaveBeenCalledOnce();
  expect(analytics.response()).toMatchObject({
    response_status: 'cancelled',
    error_type: 'cancelled',
    llm_call_count: 1,
  });
  for (const { event } of r.observed) await exporter.exportTracingEvent(event);
  expect(analytics.named('ai_response_received')).toHaveLength(1);
  await r.exporter.shutdown();
});

it('flush leaves runs in flight open, so a concurrent run still completes', async () => {
  const analytics = setup();
  const flush = vi.fn(async () => {});
  Object.assign(analytics, { flush });
  const r = runtime({ client: analytics });
  await r.agent.generate('Hello');
  analytics.events.length = 0;
  const exporter = new RudderStackExporter({ client: analytics });
  const started = r.observed.filter(({ event }) => event.type === TracingEventType.SPAN_STARTED);
  const root = started.find(({ event }) => event.exportedSpan.type === SpanType.AGENT_RUN)!.event;
  await exporter.exportTracingEvent(root);
  await exporter.flush();
  expect(flush).toHaveBeenCalledOnce();
  expect(analytics.named('ai_response_received')).toHaveLength(0);
  for (const { event } of r.observed) if (event !== root) await exporter.exportTracingEvent(event);
  expect(analytics.named('ai_response_received')).toHaveLength(1);
  expect(analytics.response()).toMatchObject({ response_status: 'success', llm_call_count: 1 });
  await exporter.shutdown();
  await r.exporter.shutdown();
});

function scriptAnswer(stopReason = 'end_turn', id = 'msg_review') {
  llm.script('anthropic.messages', {
    json: {
      id,
      type: 'message',
      role: 'assistant',
      model: 'claude-haiku-4-5',
      content: [{ type: 'text', text: 'Partial answer' }],
      stop_reason: stopReason,
      usage: { input_tokens: 100, output_tokens: 20 },
    },
  });
}

it('keeps token-limited Agent responses billed without a failed call', async () => {
  const analytics = setup({ emitLlmCalls: true });
  const r = runtime();
  scriptAnswer('max_tokens');
  await r.agent.generate('Hello');
  expect(analytics.response()).toMatchObject({
    response_status: 'incomplete',
    error_type: 'length',
    finish_reason: 'length',
    total_cost_usd: 0.0002,
  });
  expect(analytics.response().usage_breakdown).toEqual([
    expect.objectContaining({ error_count: 0 }),
  ]);
  expect(analytics.one('ai_llm_response_received').properties).not.toHaveProperty('error_type');
  await r.exporter.shutdown();
});

it.each([
  ['single call with rates', 'Hello', true, false, 1, 0.0075],
  ['single call without rates', 'Hello', false, false, 1, 0.0075],
  ['tool loop', 'Where is order 1234?', true, false, 2, 0.015],
  ['stream without rates', 'Hello', false, true, 1, 0.0075],
] as const)(
  'uses the gateway-reported cost from a real Agent generation (%s)',
  async (_name, prompt, rates, streaming, calls, cost) => {
    const analytics = setup({ emitLlmCalls: true });
    const r = runtime({}, undefined, false, { gatewayCost: '0.0075' });
    if (!rates) clearPrices();
    if (streaming) {
      const result = await r.agent.stream(prompt);
      for await (const _ of result.fullStream) {
        /* consume */
      }
    } else {
      await r.agent.generate(prompt);
    }
    expect(analytics.response()).toMatchObject({ total_cost_usd: cost, llm_call_count: calls });
    expect(
      analytics
        .named('ai_llm_response_received')
        .reduce((total, call) => total + Number(call.properties.cost_usd), 0),
    ).toBe(cost);
    await r.exporter.shutdown();
  },
);

it('forwards the provider response ID from a real Agent generation', async () => {
  const analytics = setup({ emitLlmCalls: true });
  const r = runtime();
  scriptAnswer('end_turn', 'msg_provider_correlation');
  await r.agent.generate('Hello');
  expect(analytics.one('ai_llm_response_received').properties.response_id).toBe(
    'msg_provider_correlation',
  );

  await r.exporter.shutdown();
});

it('maps an Agent input tripwire without errorInfo to guardrail_trip', async () => {
  const analytics = setup();
  const r = runtime({}, undefined, false, {
    inputProcessors: [{ id: 'block', processInput: ({ abort }) => abort('Blocked') }],
  });
  const requests = llm.requests.length;
  await r.agent.generate('Hello');
  expect(llm.requests.length).toBe(requests);
  const root = r.observed.find(
    ({ event }) =>
      event.type === TracingEventType.SPAN_ENDED && event.exportedSpan.type === SpanType.AGENT_RUN,
  )!.event.exportedSpan;
  expect(root.outcome).toBe('blocked');
  expect(root.errorInfo).toBeUndefined();
  expect(analytics.response()).toMatchObject({
    response_status: 'error',
    error_type: 'guardrail_trip',
    llm_call_count: 0,
  });
  await r.exporter.shutdown();
});

it('normalizes Mastra content-filter while keeping the completed call billed', async () => {
  const analytics = setup({ emitLlmCalls: true });
  const r = runtime();
  scriptAnswer('refusal');
  await r.agent.generate('Hello');
  expect(analytics.response()).toMatchObject({
    response_status: 'error',
    error_type: 'content_filter',
    finish_reason: 'content_filter',
    total_cost_usd: 0.0002,
  });
  expect(analytics.response().usage_breakdown).toEqual([
    expect.objectContaining({ error_count: 0 }),
  ]);
  await r.exporter.shutdown();
});

it('hints a borrowed workflow cancellation after a successful model call', async () => {
  const analytics = setup();
  const interaction = startInteraction({ userId: 'borrowed' });
  const r = runtime({ interaction }, undefined, false, {
    afterAnswer: () => {
      throw new DOMException('Cancelled', 'AbortError');
    },
  });
  const run = await r.workflow.createRun();
  await run.start({ inputData: { question: 'Hello' } });
  expect(interaction.ended).toBe(false);
  interaction.end();
  expect(analytics.response()).toMatchObject({
    response_status: 'cancelled',
    error_type: 'cancelled',
    llm_call_count: 1,
  });
  await r.exporter.shutdown();
});

it('hints a borrowed zero-call workflow application failure', async () => {
  const analytics = setup();
  const interaction = startInteraction({ userId: 'borrowed' });
  const r = runtime({ interaction }, undefined, false, {
    inputProcessors: [
      {
        id: 'fail',
        processInput: () => {
          throw new Error('Application failed');
        },
      },
    ],
  });
  const run = await r.workflow.createRun();
  await run.start({ inputData: { question: 'Hello' } });
  expect(interaction.ended).toBe(false);
  interaction.end();
  expect(analytics.response()).toMatchObject({
    response_status: 'error',
    error_type: 'app_error',
    llm_call_count: 0,
  });
  await r.exporter.shutdown();
});

it.each(['flush', 'shutdown'] as const)(
  're-registers the request client after mid-run flush for %s',
  async (finish) => {
    const analytics = setup({ global: false });
    const flush = vi.fn(async () => {});
    Object.assign(analytics, { flush });
    const interaction = startInteraction({ userId: 'request', analytics });
    const r = runtime({ interaction });
    const exportEvent = RudderStackExporter.prototype.exportTracingEvent.bind(r.exporter);
    let flushed = false;
    vi.spyOn(r.exporter, 'exportTracingEvent').mockImplementation(async (event) => {
      await exportEvent(event);
      if (
        !flushed &&
        event.type === TracingEventType.SPAN_STARTED &&
        event.exportedSpan.type === SpanType.AGENT_RUN
      ) {
        flushed = true;
        await r.exporter.flush();
      }
    });
    await r.agent.generate('Hello');
    interaction.end();
    expect(flush).toHaveBeenCalledOnce();
    await r.exporter[finish]();
    expect(flush).toHaveBeenCalledTimes(2);
    expect(analytics.response()).toMatchObject({ response_status: 'success', llm_call_count: 1 });
  },
);

it('shutdown records unfinished real tools as cancelled and ignores late ends', async () => {
  const analytics = setup({ toolBreakdown: true });
  let release!: () => void;
  let entered!: () => void;
  const started = new Promise<void>((resolve) => {
    entered = resolve;
  });
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  const r = runtime({}, undefined, false, {
    toolGate: () => {
      entered();
      return gate;
    },
  });
  const running = r.agent.generate('Where is order 1234?');
  await started;
  await r.exporter.flush();
  await r.exporter.shutdown();
  expect(analytics.response()).toMatchObject({
    response_status: 'cancelled',
    tool_call_count: 1,
    tool_breakdown: [
      expect.objectContaining({ tool_name: 'lookup_order', agent_name: 'Support', error_count: 1 }),
    ],
  });
  release();
  await running;
  expect(analytics.named('ai_response_received')).toHaveLength(1);
});

it('measures Agent call latency at inference end before slow tools complete', async () => {
  const analytics = setup({ emitLlmCalls: true });
  const r = runtime({}, undefined, false, { toolDelayMs: 100 });
  await r.agent.generate('Where is order 1234?');
  const inference = r.observed.find(
    ({ event }) =>
      event.type === TracingEventType.SPAN_ENDED &&
      event.exportedSpan.type === SpanType.MODEL_INFERENCE,
  )!.event.exportedSpan;
  const step = r.observed.find(
    ({ event }) =>
      event.type === TracingEventType.SPAN_ENDED &&
      event.exportedSpan.id === inference.parentSpanId,
  )!.event.exportedSpan;
  expect(step.endTime!.getTime() - inference.endTime!.getTime()).toBeGreaterThanOrEqual(90);
  expect(analytics.named('ai_llm_response_received')[0]!.properties.latency_ms).toBe(
    inference.endTime!.getTime() - inference.startTime.getTime(),
  );
  await r.exporter.shutdown();
});
