import { createRequire } from 'node:module';
import { expect, it } from 'vitest';
import type * as AgentsTypes from '@openai/agents';

// An ordinary CommonJS dependency initializes Agents before the ESM integration.
const cjs = createRequire(import.meta.url)('@openai/agents') as typeof AgentsTypes;
cjs.setTraceProcessors([]);
cjs.setTracingDisabled(false);
const agents = await import('@openai/agents');
const sdk = await import('../src/index.ts');
const { setup, checkedClient } = await import('./helpers.ts');
const { wrapOpenAI } = await import('../src/openai/index.ts');
const { RudderStackAgentsTraceProcessor } = await import('../src/openai-agents/index.ts');
const tick = () => new Promise<void>((r) => setImmediate(r));
const privateInput = 'dual-package-private-before-restore';
const enclosers = {
  function: (body: () => Promise<void>) =>
    agents.withFunctionSpan(body, { data: { name: 'physical-parent', input: privateInput } }),
  agent: (body: () => Promise<void>) =>
    agents.withAgentSpan(body, { data: { name: 'physical-parent' } }),
  custom: (body: () => Promise<void>) =>
    agents.withCustomSpan(body, {
      data: { name: 'physical-parent', data: { text: privateInput } },
    }),
  generation: (body: () => Promise<void>) =>
    agents.withGenerationSpan(body, {
      data: { model: 'm', input: [{ role: 'user', content: privateInput }] },
    }),
  response: (body: () => Promise<void>) =>
    agents.withResponseSpan(async (s) => {
      s.spanData._input = privateInput;
      await body();
    }),
  task: (body: () => Promise<void>) =>
    agents.withTaskSpan(body, { data: { name: 'physical-parent' } }),
  turn: (body: () => Promise<void>) =>
    agents.withTurnSpan(body, { data: { turn: 1, agent_name: 'physical-parent' } }),
  handoff: (body: () => Promise<void>) =>
    agents.withHandoffSpan(body, { data: { from_agent: 'old', to_agent: 'physical-parent' } }),
  guardrail: (body: () => Promise<void>) =>
    agents.withGuardrailSpan(body, { data: { name: 'physical-parent', triggered: false } }),
  transcription: (body: () => Promise<void>) =>
    agents.withTranscriptionSpan(body, {
      data: { input: { data: privateInput, format: 'pcm' }, model: 'm' },
    }),
  speech: (body: () => Promise<void>) =>
    agents.withSpeechSpan(body, {
      data: { input: privateInput, output: { data: '', format: 'pcm' }, model: 'm' },
    }),
  speech_group: (body: () => Promise<void>) =>
    agents.withSpeechGroupSpan(body, { data: { input: privateInput } }),
  mcp_tools: (body: () => Promise<void>) =>
    agents.withMCPListToolsSpan(body, { data: { server: 's', result: [] } }),
};
const call = () =>
  wrapOpenAI({
    chat: {
      completions: {
        create: async (_params: unknown) => ({
          id: 'dual-logical-call',
          model: 'm',
          choices: [{ finish_reason: 'stop', message: { content: 'ok' } }],
          usage: { prompt_tokens: 2, completion_tokens: 1 },
        }),
      },
    },
  }).chat.completions.create({ model: 'm', messages: [] });

it.each(
  Object.entries(enclosers).flatMap(([type, enclose]) =>
    ['full', 'messages', 'tools'].flatMap((feature) =>
      [false, true].flatMap((delayed) =>
        [false, true].flatMap((oldCapture) =>
          ['queued', 'fresh'].flatMap((scope) =>
            ['start-first', 'end-first'].map((order) => ({
              type,
              enclose,
              delayed,
              oldCapture,
              scope,
              order,
              feature,
            })),
          ),
        ),
      ),
    ),
  ),
)(
  'CommonJS provider ESM integration $type feature=$feature delayed=$delayed capture=$oldCapture scope=$scope order=$order',
  async ({ type, enclose, delayed, oldCapture, scope, order, feature }) => {
    const a = setup({ emitSpans: true, emitLlmCalls: true });
    const physicalAnalytics = checkedClient();
    const logicalAnalytics = checkedClient();
    const capture = (on: boolean) =>
      feature === 'full'
        ? on
        : {
            spans: { messages: feature === 'messages' && on, toolCalls: feature === 'tools' && on },
          };
    const capturesType =
      feature === 'full' || (type === 'function' ? feature === 'tools' : feature === 'messages');
    const original = sdk.startInteraction({
      userId: 'physical',
      analytics: physicalAnalytics,
      captureContent: capture(oldCapture),
      context: { sessionId: 'physical-session', app: 'physical-app' },
    });
    let target = original;
    const processor = new RudderStackAgentsTraceProcessor();
    const gate = Promise.withResolvers<void>();
    let forwarded = 0;
    let physicalConstructor = '';
    agents.setTracingDisabled(false);
    agents.setTraceProcessors([
      {
        async onTraceStart() {},
        async onTraceEnd() {},
        async onSpanStart(s) {
          physicalConstructor = s instanceof cjs.Span ? 'CommonJS' : 'other';
          if (delayed) await gate.promise;
          forwarded++;
        },
        async onSpanEnd() {},
        async shutdown() {},
        async forceFlush() {},
      },
      processor,
    ]);
    try {
      await original.run(() =>
        agents.withTrace('dual-package-continuation', () =>
          enclose(async () => {
            await tick();
            for (let n = 0; n < 3; n++)
              target = sdk.startInteraction({
                resume: JSON.parse(JSON.stringify(target.pause())),
                analytics: logicalAnalytics,
                captureContent: capture(!oldCapture),
              });
            if (scope === 'fresh') await target.run(call);
            else await call();
            if (order === 'start-first') {
              gate.resolve();
              await tick();
            }
          }),
        ),
      );
      await tick();
      gate.resolve();
      await tick();
      target.end();
      const events = [...a.events, ...physicalAnalytics.events, ...logicalAnalytics.events];
      const spans = events.filter((e) => e.event === 'ai_otel_span');
      const parent = spans.find(
        (e) =>
          e.properties.span_name ===
          (['function', 'agent', 'custom', 'task', 'handoff', 'guardrail'].includes(type)
            ? 'physical-parent'
            : type),
      )!;
      expect(processor.pendingEndCount).toBe(0);
      expect(logicalAnalytics.named('ai_response_received').at(-1)!.properties.llm_call_count).toBe(
        1,
      );
      expect(physicalConstructor).toBe('CommonJS');
      expect(forwarded).toBe(1);
      expect(parent).toBeDefined();
      expect.soft(physicalAnalytics.events).toContain(parent);
      expect.soft(parent.context.sessionId).toBe('physical-session');
      expect.soft(parent.context.app).toBe('physical-app');
      if (!oldCapture || !capturesType)
        expect.soft(JSON.stringify(parent)).not.toContain(privateInput);
      // A normally observed, still-open response is cancelled at pause before completion
      // attributes are copied. Its post-creation _input is absent on both head and base.
      else if (
        ['function', 'generation', 'speech', 'speech_group', 'transcription'].includes(type) ||
        (type === 'response' && delayed)
      )
        expect.soft(JSON.stringify(parent)).toContain(privateInput);
    } finally {
      gate.resolve();
      await tick();
      agents.setTracingDisabled(true);
      agents.setTraceProcessors([]);
      target.end();
      await processor.shutdown();
    }
  },
);

it('restores provider and both span prototypes only after the last processor shuts down', async () => {
  const provider = agents.getGlobalTraceProvider();
  const factory = Reflect.get(provider, 'createSpan');
  const factoryDescriptor = Object.getOwnPropertyDescriptor(provider, 'createSpan');
  const esmStart = Reflect.get(agents.Span.prototype, 'start');
  const commonjsStart = Reflect.get(cjs.Span.prototype, 'start');
  const first = new RudderStackAgentsTraceProcessor();
  const second = new RudderStackAgentsTraceProcessor();
  agents.setTracingDisabled(false);
  try {
    await agents.withTrace('hook-teardown', async () => {
      const span = agents.createFunctionSpan({ data: { name: 'cleanup' } });
      expect(span).toBeInstanceOf(cjs.Span);
      span.start();
      span.end();
    });
    expect(provider.createSpan).not.toBe(factory);
    expect(cjs.Span.prototype.start).not.toBe(commonjsStart);
    await first.shutdown();
    await first.shutdown();
    expect(provider.createSpan).not.toBe(factory);
    expect(cjs.Span.prototype.start).not.toBe(commonjsStart);
    await second.shutdown();
    expect(provider.createSpan).toBe(factory);
    expect(Object.getOwnPropertyDescriptor(provider, 'createSpan')).toEqual(factoryDescriptor);
    expect(agents.Span.prototype.start).toBe(esmStart);
    expect(cjs.Span.prototype.start).toBe(commonjsStart);
  } finally {
    agents.setTracingDisabled(true);
    agents.setTraceProcessors([]);
    await first.shutdown();
    await second.shutdown();
  }
});

const remoteSpanData = {
  function: () =>
    agents.createFunctionSpan({ data: { name: 'remote', input: privateInput } }).spanData,
  agent: () => agents.createAgentSpan({ data: { name: 'remote' } }).spanData,
  custom: () =>
    agents.createCustomSpan({ data: { name: 'remote', data: { text: privateInput } } }).spanData,
  generation: () =>
    agents.createGenerationSpan({ data: { model: 'm', input: [{ content: privateInput }] } })
      .spanData,
  response: () => {
    const span = agents.createResponseSpan();
    span.spanData._input = privateInput;
    return span.spanData;
  },
};
it.each(
  Object.entries(remoteSpanData).flatMap(([type, data]) =>
    ['start-first', 'end-first'].flatMap((order) =>
      ['trace-end', 'shutdown'].map((cleanup) => ({ type, data, order, cleanup })),
    ),
  ),
)(
  'unknown replay fails closed: $type order=$order cleanup=$cleanup',
  async ({ data, order, cleanup }) => {
    const a = setup({ emitSpans: true });
    const foreign = sdk.startInteraction({ userId: 'unrelated-tenant', captureContent: true });
    const processor = new RudderStackAgentsTraceProcessor();
    agents.setTracingDisabled(false);
    agents.setTraceProcessors([processor]);
    try {
      await foreign.run(() =>
        agents.withTrace('replay', async () => {
          const span = new agents.Span<AgentsTypes.SpanData>(
            {
              traceId: 'trace_remote',
              spanId: 'span_remote',
              data: data(),
              startedAt: new Date(Date.now() - 10).toISOString(),
              endedAt: new Date().toISOString(),
            },
            processor,
          );
          // The public replay API bypasses start(), so this object has no trustworthy owner.
          if (order === 'start-first') await agents.dispatchSpan(span);
          else {
            await agents.dispatchSpanEnd(span);
            await agents.dispatchSpanStart(span);
          }
          expect(processor.pendingEndCount).toBe(1);
          expect(a.named('ai_otel_span')).toHaveLength(0);
          if (cleanup === 'trace-end') await processor.onTraceEnd({ traceId: span.traceId });
          else await processor.shutdown();
          expect(processor.pendingEndCount).toBe(0);
        }),
      );
      expect(JSON.stringify(a.events)).not.toContain(privateInput);
    } finally {
      agents.setTracingDisabled(true);
      agents.setTraceProcessors([]);
      foreign.end();
      await processor.shutdown();
    }
  },
);

it.each(
  Object.entries(enclosers).flatMap(([type, enclose]) =>
    ['removed', 'retained'].map((lifecycle) => ({ type, enclose, lifecycle })),
  ),
)(
  'late callbacks respect processor lifecycle: $type $lifecycle',
  async ({ type, enclose, lifecycle }) => {
    const a = setup({ emitSpans: true });
    const owner = sdk.startInteraction({ userId: 'owner', captureContent: false });
    const processor = new RudderStackAgentsTraceProcessor();
    const gate = Promise.withResolvers<void>();
    const delay = {
      async onTraceStart() {},
      async onTraceEnd() {},
      async onSpanStart() {
        await gate.promise;
      },
      async onSpanEnd() {},
      async shutdown() {},
      async forceFlush() {},
    };
    agents.setTracingDisabled(false);
    agents.setTraceProcessors([delay, processor]);
    try {
      await owner.run(() =>
        agents.withTrace('late-lifecycle', () =>
          enclose(async () => {
            await tick();
            if (lifecycle === 'retained') {
              await call();
              agents.setTraceProcessors([delay, processor]);
            } else await processor.shutdown();
            gate.resolve();
            await tick();
          }),
        ),
      );
      await tick();
      const name = ['function', 'agent', 'custom', 'task', 'handoff', 'guardrail'].includes(type)
        ? 'physical-parent'
        : type;
      expect(a.named('ai_otel_span').filter((e) => e.properties.span_name === name)).toHaveLength(
        lifecycle === 'retained' ? 1 : 0,
      );
      expect(processor.pendingEndCount).toBe(0);
      expect(processor.sizes).toEqual({ spans: 0, traces: 0 });
    } finally {
      gate.resolve();
      agents.setTracingDisabled(true);
      agents.setTraceProcessors([]);
      owner.end();
      await processor.shutdown();
    }
  },
);

const secret = 'private-original-explicit-parent';
const explicitParentCreators = {
  function: () => agents.createFunctionSpan({ data: { name: 'original-parent', input: secret } }),
  agent: () => agents.createAgentSpan({ data: { name: 'original-parent' } }),
  custom: () =>
    agents.createCustomSpan({ data: { name: 'original-parent', data: { text: secret } } }),
  generation: () =>
    agents.createGenerationSpan({
      data: { model: 'm', input: [{ role: 'user', content: secret }] },
    }),
  response: () => {
    const s = agents.createResponseSpan();
    s.spanData._input = secret;
    return s;
  },
  task: () => agents.createTaskSpan({ data: { name: 'original-parent' } }),
  turn: () => agents.createTurnSpan({ data: { turn: 1, agent_name: 'original-parent' } }),
  handoff: () =>
    agents.createHandoffSpan({ data: { from_agent: 'a', to_agent: 'original-parent' } }),
  guardrail: () =>
    agents.createGuardrailSpan({ data: { name: 'original-parent', triggered: false } }),
  transcription: () =>
    agents.createTranscriptionSpan({
      data: { input: { data: secret, format: 'pcm' }, model: 'm' },
    }),
  speech: () =>
    agents.createSpeechSpan({
      data: { input: secret, output: { data: '', format: 'pcm' }, model: 'm' },
    }),
  speech_group: () => agents.createSpeechGroupSpan({ data: { input: secret } }),
  mcp_tools: () => agents.createMCPListToolsSpan({ data: { server: 's', result: [] } }),
};
it.each(
  Object.entries(explicitParentCreators).flatMap(([type, create]) =>
    [false, true].flatMap((delayed) =>
      [false, true].flatMap((oldCapture) =>
        ['full', 'messages', 'tools'].flatMap((feature) =>
          ['start-first', 'end-first', 'trace-first'].flatMap((order) =>
            [false, true].map((restored) => ({
              type,
              create,
              delayed,
              oldCapture,
              feature,
              order,
              restored,
            })),
          ),
        ),
      ),
    ),
  ),
)(
  'authoritative start beats explicit child reservation $type delayed=$delayed capture=$oldCapture feature=$feature order=$order restored=$restored',
  async ({ type, create, delayed, oldCapture, feature, order, restored }) => {
    const globalAnalytics = setup({ emitSpans: true });
    const physical = checkedClient();
    const foreignAnalytics = checkedClient();
    const capture = (enabled: boolean) =>
      feature === 'full'
        ? enabled
        : {
            spans: {
              messages: feature === 'messages' && enabled,
              toolCalls: feature === 'tools' && enabled,
            },
          };
    const original = sdk.startInteraction({
      userId: 'original-owner',
      analytics: physical,
      captureContent: capture(oldCapture),
      context: { sessionId: 'original-session' },
    });
    let target = original;
    const foreign = sdk.startInteraction({
      userId: 'foreign-child',
      analytics: foreignAnalytics,
      captureContent: capture(!oldCapture),
      context: { sessionId: 'foreign-session' },
    });
    const p = new RudderStackAgentsTraceProcessor();
    const gate = Promise.withResolvers<void>();
    let parent: AgentsTypes.Span<AgentsTypes.SpanData> | undefined;
    agents.setTracingDisabled(false);
    agents.setTraceProcessors([
      {
        async onTraceStart() {},
        async onTraceEnd() {},
        async onSpanStart(s) {
          if (s === parent && delayed) await gate.promise;
        },
        async onSpanEnd() {},
        async shutdown() {},
        async forceFlush() {},
      },
      p,
    ]);
    try {
      await original.run(() =>
        agents.withTrace('explicit-parent', async () => {
          parent = create();
          parent.start();
          await tick();
          if (restored)
            for (let i = 0; i < 3; i++)
              target = sdk.startInteraction({
                resume: JSON.parse(JSON.stringify(target.pause())),
                captureContent: capture(!oldCapture),
              });
          await foreign.run(() =>
            agents.withFunctionSpan(
              async () => {
                await tick();
              },
              { data: { name: 'foreign-child-span' } },
              parent,
            ),
          );
          if (order === 'start-first') {
            gate.resolve();
            await tick();
          }
          parent.end();
          await tick();
          if (order === 'end-first') {
            gate.resolve();
            await tick();
          }
        }),
      );
      gate.resolve();
      await tick();
      target.end();
      original.end();
      foreign.end();
      const spans = [
        ...globalAnalytics.events,
        ...physical.events,
        ...foreignAnalytics.events,
      ].filter((e) => e.event === 'ai_otel_span');
      const name = ['function', 'agent', 'custom', 'task', 'handoff', 'guardrail'].includes(type)
        ? 'original-parent'
        : type;
      const message = spans.find((e) => e.properties.span_name === name)!;
      expect(message).toBeDefined();
      expect.soft(message.userId).toBe('original-owner');
      expect.soft(message.context.sessionId).toBe('original-session');
      expect.soft(physical.events.includes(message)).toBe(true);
      const capturesType =
        feature === 'full' || (type === 'function' ? feature === 'tools' : feature === 'messages');
      if (!oldCapture || !capturesType)
        expect.soft(JSON.stringify(message).includes(secret)).toBe(false);
    } finally {
      gate.resolve();
      agents.setTracingDisabled(true);
      agents.setTraceProcessors([]);
      target.end();
      original.end();
      foreign.end();
      await p.shutdown();
    }
  },
);
