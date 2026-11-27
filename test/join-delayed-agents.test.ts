import { context } from '@opentelemetry/api';
import { AsyncLocalStorageContextManager } from '@opentelemetry/context-async-hooks';
import { BasicTracerProvider } from '@opentelemetry/sdk-trace-base';
import { afterAll, expect, it } from 'vitest';
import {
  createFunctionSpan,
  createAgentSpan,
  createCustomSpan,
  createGenerationSpan,
  createResponseSpan,
  setTraceProcessors,
  setTracingDisabled,
  withTrace,
  withFunctionSpan,
  withAgentSpan,
  withCustomSpan,
  withGenerationSpan,
  withResponseSpan,
} from '@openai/agents';
import * as sdk from '../src/index.ts';
import { integrationParent } from '../src/core/span.ts';
import {
  RudderStackAgentsTraceProcessor,
  registerOpenAIAgentsTracing,
} from '../src/openai-agents/index.ts';
import { wrapOpenAI } from '../src/openai/index.ts';
import { createSpanProcessor } from '../src/tracing/setup.ts';
import { setup } from './helpers.ts';
import type { GenAiSummary, SpanTrackMessage } from '../src/tracing/types.ts';
context.setGlobalContextManager(new AsyncLocalStorageContextManager().enable());
afterAll(() => context.disable());
const tick = () => new Promise<void>((r) => setImmediate(r));
const cases = (['generation', 'response'] as const).flatMap((type) =>
  [false, true].flatMap((fallback) =>
    (['simple', 'batch'] as const).flatMap((mode) =>
      [false, true].map((failed) => ({ type, fallback, mode, failed })),
    ),
  ),
);
it.each(cases)(
  'joined delayed Agents parent preserves adopted IDs type=$type fallback=$fallback mode=$mode failed=$failed',
  async ({ type, fallback, mode, failed }) => {
    const a = setup({ emitSpans: true });
    const target = sdk.startInteraction({ userId: 'target' });
    const processor = new RudderStackAgentsTraceProcessor();
    let release!: () => void;
    const held = new Promise<void>((r) => (release = r));
    setTracingDisabled(false);
    setTraceProcessors([
      {
        async onTraceStart() {},
        async onTraceEnd() {},
        async onSpanStart(s) {
          if (s.spanData.type === 'function') await held;
        },
        async onSpanEnd() {},
        async shutdown() {},
        async forceFlush() {},
      },
      processor,
    ]);
    const provider = new BasicTracerProvider({
      spanProcessors: [createSpanProcessor({ analytics: a, processor: mode })],
    });
    let expectedTrace = '';
    let expectedSpan = '';
    let childId = '';
    try {
      await sdk.aiInteraction({ userId: 'original' }, () => {
        return withTrace('delayed-join', () =>
          withFunctionSpan(
            async () => {
              const work = () =>
                provider.getTracer('joined-adoption').startActiveSpan(
                  'otel-model',
                  {
                    attributes: {
                      'gen_ai.operation.name': 'chat',
                      'gen_ai.provider.name': 'openai',
                    },
                  },
                  async (outer) => {
                    expectedTrace = outer.spanContext().traceId;
                    expectedSpan = outer.spanContext().spanId;
                    const body = async () => {
                      await tick();
                      const ctx = integrationParent(target);
                      expect(ctx?.otelReplaced).toBe(true);
                      const child = provider.getTracer('joined-adoption').startSpan('model tool', {
                        attributes: { 'gen_ai.operation.name': 'execute_tool' },
                      });
                      childId = child.spanContext().spanId;
                      child.end();
                      provider
                        .getTracer('joined-adoption')
                        .startSpan('otel-tool', {
                          attributes: {
                            'gen_ai.operation.name': 'execute_tool',
                            'gen_ai.tool.name': 'lookup',
                          },
                        })
                        .end();
                      if (fallback)
                        ctx!.integrationSpan!.setAttributes({
                          'gen_ai.provider.name': 'provider'.repeat(10_000),
                        });
                    };
                    if (type === 'generation')
                      await withGenerationSpan(
                        async (s) => {
                          await body();
                          if (failed) s.setError({ message: 'model failed' });
                        },
                        { data: { model: 'm' } },
                      );
                    else
                      await withResponseSpan(async (s) => {
                        await body();
                        if (failed) s.setError({ message: 'model failed' });
                      }, {});
                    await tick();
                    outer.end();
                  },
                );
              await sdk.joinInteraction({ interactionId: target.id }, work);
              release();
              await tick();
            },
            { data: { name: 'late-parent' } },
          ),
        );
      });
      await tick();
      target.end();
      await provider.forceFlush();
      const chat = a
        .named('ai_otel_span')
        .filter(
          (e) => (e.properties.gen_ai as GenAiSummary | undefined)?.operation_name === 'chat',
        );
      expect(chat).toHaveLength(1);
      const message = chat[0]! as unknown as SpanTrackMessage;
      const tool = a.named('ai_otel_span').find((e) => e.properties.span_name === 'otel-tool')!;
      expect(tool.properties.parent_span_id).toBe(message.properties.span_id);
      expect(tool.properties.trace_id).toBe(message.properties.trace_id);
      expect(message.properties.status_code).toBe(failed ? 'error' : 'ok');
      expect(message.properties.trace_id).toBe(expectedTrace);
      expect(message.properties.span_id).toBe(expectedSpan);
      expect(message.messageId).toBe(`${expectedTrace}-${expectedSpan}`);
      const child = a.named('ai_otel_span').find((event) => event.properties.span_id === childId)!;
      expect(child.properties).toMatchObject({
        trace_id: expectedTrace,
        parent_span_id: expectedSpan,
      });
    } finally {
      release();
      setTracingDisabled(true);
      setTraceProcessors([]);
      target.end();
      await processor.shutdown();
      await provider.shutdown();
    }
  },
);

const manualSpans = {
  function: () =>
    createFunctionSpan({ data: { name: 'joined-manual', input: 'joined-private-content' } }),
  agent: () => createAgentSpan({ data: { name: 'joined-manual' } }),
  custom: () =>
    createCustomSpan({
      data: { name: 'joined-manual', data: { secret: 'joined-private-content' } },
    }),
  generation: () =>
    createGenerationSpan({ data: { model: 'm', input: [{ content: 'joined-private-content' }] } }),
  response: () => createResponseSpan({ data: { _input: 'joined-private-content' } }),
};
it.each(
  Object.entries(manualSpans).flatMap(([type, create]) =>
    [false, true].map((delayed) => ({ type, create, delayed })),
  ),
)(
  'manual Agents start owns identity and capture through end-before-start: $type delayed=$delayed',
  async ({ create, delayed }) => {
    const a = setup({ emitSpans: true });
    const original = sdk.startInteraction({ userId: 'original', captureContent: true });
    const target = sdk.startInteraction({ userId: 'joined', captureContent: false });
    const processor = new RudderStackAgentsTraceProcessor();
    let release!: () => void;
    const held = new Promise<void>((r) => {
      release = r;
    });
    setTracingDisabled(false);
    setTraceProcessors([
      {
        async onTraceStart() {},
        async onTraceEnd() {},
        async onSpanStart() {
          if (delayed) await held;
        },
        async onSpanEnd() {},
        async shutdown() {},
        async forceFlush() {},
      },
      processor,
    ]);
    try {
      await original.run(() =>
        withTrace('manual-joined', async () => {
          const s = sdk.joinInteraction({ interactionId: target.id }, () => {
            const s = create();
            s.start();
            return s;
          });
          await tick();
          s.end();
          await tick();
          if (delayed) expect(a.named('ai_otel_span')).toHaveLength(0);
          release();
          await tick();
        }),
      );
      await tick();
      original.end();
      target.end();
      const p = a.one('ai_otel_span');
      expect(p.userId).toBe('joined');
      expect(p.properties.interaction_id).toBe(target.id);
      expect(JSON.stringify(a.events)).not.toContain('joined-private-content');
    } finally {
      release();
      setTracingDisabled(true);
      setTraceProcessors([]);
      original.end();
      target.end();
      await processor.shutdown();
    }
  },
);

it('unattributed Agents ends are bounded and cleared on trace end and shutdown', async () => {
  const a = setup({ emitSpans: true, limits: { maxMapEntries: 2 } });
  const processor = new RudderStackAgentsTraceProcessor();
  setTracingDisabled(false);
  setTraceProcessors([]);
  try {
    await sdk.aiInteraction({ userId: 'caller', captureContent: true }, () =>
      withTrace('unattributed', async (trace) => {
        for (let i = 0; i < 3; i++) {
          const s = createFunctionSpan({ data: { name: 'unknown', input: 'private' } });
          s.start();
          s.end();
          await processor.onSpanEnd(s);
        }
        expect(processor.pendingEndCount).toBe(2);
        expect(a.named('ai_otel_span')).toHaveLength(0);
        await processor.onTraceEnd(trace);
        expect(processor.pendingEndCount).toBe(0);
        const s = createFunctionSpan({ data: { name: 'unknown' } });
        s.start();
        s.end();
        await processor.onSpanEnd(s);
        expect(processor.pendingEndCount).toBe(0);
      }),
    );
    await withTrace('shutdown', async () => {
      const s = createFunctionSpan({ data: { name: 'unknown' } });
      s.start();
      s.end();
      await processor.onSpanEnd(s);
      expect(processor.pendingEndCount).toBe(1);
      await processor.shutdown();
      expect(processor.pendingEndCount).toBe(0);
    });
  } finally {
    setTracingDisabled(true);
    setTraceProcessors([]);
    await processor.shutdown();
    sdk.configure({ limits: null });
  }
});

const enclosingSpans = {
  function: (body: () => Promise<void>) =>
    withFunctionSpan(body, {
      data: { name: 'original-parent', input: 'original-private-content' },
    }),
  agent: (body: () => Promise<void>) => withAgentSpan(body, { data: { name: 'original-parent' } }),
  custom: (body: () => Promise<void>) =>
    withCustomSpan(body, {
      data: { name: 'original-parent', data: { secret: 'original-private-content' } },
    }),
  generation: (body: () => Promise<void>) =>
    withGenerationSpan(body, {
      data: { model: 'm', input: [{ content: 'original-private-content' }] },
    }),
  response: (body: () => Promise<void>) =>
    withResponseSpan(body, { data: { _input: 'original-private-content' } }),
};
it.each(
  Object.entries(enclosingSpans).flatMap(([type, enclose]) =>
    ['registered', 'prior-agent'].flatMap((mode) =>
      [false, true].map((delayed) => ({ type, enclose, mode, delayed })),
    ),
  ),
)(
  'lazy Agents parent retains its start owner: $type mode=$mode delayed=$delayed',
  async ({ type, enclose, mode, delayed }) => {
    const a = setup({ emitSpans: true });
    const original = sdk.startInteraction({ userId: 'original', captureContent: false });
    const target = sdk.startInteraction({ userId: 'target', captureContent: true });
    const processor =
      mode === 'registered' ? registerOpenAIAgentsTracing() : new RudderStackAgentsTraceProcessor();
    let release!: () => void;
    const held = new Promise<void>((r) => {
      release = r;
    });
    setTracingDisabled(false);
    setTraceProcessors([
      {
        async onTraceStart() {},
        async onTraceEnd() {},
        async onSpanStart(s) {
          if (
            delayed &&
            s.spanData.type === type &&
            !(s.spanData.type === 'agent' && s.spanData.name === 'root')
          )
            await held;
        },
        async onSpanEnd() {},
        async shutdown() {},
        async forceFlush() {},
      },
      processor,
    ]);
    const client = wrapOpenAI({
      chat: {
        completions: {
          create: async (_request: unknown) => ({
            id: 'lazy-response',
            model: 'm',
            choices: [{ finish_reason: 'stop', message: { content: 'ok' } }],
            usage: { prompt_tokens: 2, completion_tokens: 1 },
          }),
        },
      },
    });
    try {
      const body = () =>
        enclose(async () => {
          await tick();
          await sdk.joinInteraction({ interactionId: target.id }, () =>
            client.chat.completions.create({ model: 'm', messages: [] }),
          );
          release();
          await tick();
        });
      await original.run(() =>
        withTrace('lazy-original', () =>
          mode === 'prior-agent'
            ? withAgentSpan(
                async () => {
                  await tick();
                  await body();
                },
                { data: { name: 'root' } },
              )
            : body(),
        ),
      );
      await tick();
      original.end();
      target.end();
      const name = type === 'generation' || type === 'response' ? type : 'original-parent';
      const parent = a.named('ai_otel_span').find((e) => e.properties.span_name === name)!;
      expect(parent.userId).toBe('original');
      expect(parent.properties.interaction_id).toBe(original.id);
      expect(JSON.stringify(a.events)).not.toContain('original-private-content');
      expect(
        a.named('ai_response_received').find((e) => e.userId === 'target')?.properties
          .llm_call_count,
      ).toBe(1);
    } finally {
      release();
      setTracingDisabled(true);
      setTraceProcessors([]);
      original.end();
      target.end();
      await processor.shutdown();
    }
  },
);

it.each(
  Object.entries(enclosingSpans).flatMap(([type, enclose]) =>
    [false, true].map((delayed) => ({ type, enclose, delayed })),
  ),
)(
  'explicit child interaction overrides an inherited Agents join: $type delayed=$delayed',
  async ({ enclose, delayed }) => {
    const a = setup({ emitSpans: true });
    const target = sdk.startInteraction({ userId: 'target', captureContent: true });
    const child = sdk.startInteraction({ userId: 'child', captureContent: false });
    const processor = new RudderStackAgentsTraceProcessor();
    let release!: () => void;
    const held = new Promise<void>((r) => {
      release = r;
    });
    setTracingDisabled(false);
    setTraceProcessors([
      {
        async onTraceStart() {},
        async onTraceEnd() {},
        async onSpanStart() {
          if (delayed) await held;
        },
        async onSpanEnd() {},
        async shutdown() {},
        async forceFlush() {},
      },
      processor,
    ]);
    try {
      await sdk.joinInteraction({ interactionId: target.id }, () =>
        child.run(() =>
          withTrace('explicit-child', async () => {
            await enclose(async () => {
              release();
              await tick();
            });
            await tick();
          }),
        ),
      );
      await tick();
      child.end();
      target.end();
      const span = a.one('ai_otel_span');
      expect(span.userId).toBe('child');
      expect(span.properties.interaction_id).toBe(child.id);
      expect(JSON.stringify(a.events)).not.toContain('original-private-content');
    } finally {
      release();
      setTracingDisabled(true);
      setTraceProcessors([]);
      child.end();
      target.end();
      await processor.shutdown();
    }
  },
);

it.each(
  Object.entries(enclosingSpans).flatMap(([type, enclose]) =>
    ['registered', 'prior-agent'].flatMap((mode) =>
      [false, true].flatMap((delayed) =>
        ['joined', 'explicit-child'].map((scope) => ({ type, enclose, mode, delayed, scope })),
      ),
    ),
  ),
)(
  'delayed Agents parent preserves wrapper adoption: $type mode=$mode delayed=$delayed scope=$scope',
  async ({ type, enclose, mode, delayed, scope }) => {
    const a = setup({ emitSpans: true, emitLlmCalls: true });
    const caller = sdk.startInteraction({ userId: 'caller', captureContent: true });
    const child = sdk.startInteraction({ userId: 'child', captureContent: false });
    const processor =
      mode === 'registered' ? registerOpenAIAgentsTracing() : new RudderStackAgentsTraceProcessor();
    let release!: () => void;
    const held = new Promise<void>((r) => {
      release = r;
    });
    setTracingDisabled(false);
    setTraceProcessors([
      {
        async onTraceStart() {},
        async onTraceEnd() {},
        async onSpanStart(s) {
          if (
            delayed &&
            s.spanData.type === type &&
            !(s.spanData.type === 'agent' && s.spanData.name === 'child-root')
          )
            await held;
        },
        async onSpanEnd() {},
        async shutdown() {},
        async forceFlush() {},
      },
      processor,
    ]);
    const client = wrapOpenAI({
      chat: {
        completions: {
          create: async (_request: unknown) => ({
            id: 'child-response',
            model: 'm',
            choices: [{ finish_reason: 'stop', message: { content: 'private-child-output' } }],
            usage: { prompt_tokens: 2, completion_tokens: 1 },
          }),
        },
      },
    });
    const work = () =>
      withTrace('child-delayed', async () => {
        const body = () =>
          enclose(async () => {
            await tick();
            await client.chat.completions.create({
              model: 'm',
              messages: [{ role: 'user', content: 'private-child-input' }],
            });
            release();
            await tick();
          });
        if (mode === 'prior-agent')
          await withAgentSpan(
            async () => {
              await tick();
              await body();
            },
            { data: { name: 'child-root' } },
          );
        else await body();
      });
    try {
      if (scope === 'explicit-child')
        await sdk.joinInteraction({ interactionId: caller.id }, () => child.run(work));
      else await sdk.joinInteraction({ interactionId: child.id }, work);
      await tick();
      child.end();
      caller.end();
      const chats = a
        .named('ai_otel_span')
        .filter(
          (e) => (e.properties.gen_ai as GenAiSummary | undefined)?.operation_name === 'chat',
        );
      expect(chats).toHaveLength(1);
      expect(chats[0]!.userId).toBe('child');
      if (type !== 'generation' && type !== 'response') {
        const parent = a
          .named('ai_otel_span')
          .find((e) => e.properties.span_name === 'original-parent')!;
        expect(chats[0]!.properties.parent_span_id).toBe(parent.properties.span_id);
        expect(chats[0]!.properties.trace_id).toBe(parent.properties.trace_id);
      }
      expect(JSON.stringify(a.events)).not.toContain('private-child');
      expect(JSON.stringify(a.events)).not.toContain('original-private-content');
      expect(
        a.named('ai_response_received').find((e) => e.userId === 'child')!.properties
          .llm_call_count,
      ).toBe(1);
      expect(
        a.named('ai_response_received').find((e) => e.userId === 'caller')!.properties
          .llm_call_count,
      ).toBe(0);
    } finally {
      release();
      setTracingDisabled(true);
      setTraceProcessors([]);
      child.end();
      caller.end();
      await processor.shutdown();
    }
  },
);

it.each(
  Object.entries(enclosingSpans).flatMap(([type, enclose]) =>
    [false, true].flatMap((overlap) =>
      ['constructor', 'registered'].flatMap((mode) =>
        ['run', 'join', 'explicit-child'].map((scope) => ({ type, enclose, overlap, mode, scope })),
      ),
    ),
  ),
)(
  'delayed first Agents wrapper after overlapping empty trace $type overlap=$overlap mode=$mode scope=$scope',
  async ({ type, enclose, overlap, mode, scope }) => {
    const a = setup({ emitSpans: true, emitLlmCalls: true });
    const original = sdk.startInteraction({ userId: 'original' });
    const caller = sdk.startInteraction({ userId: 'caller' });
    const processor =
      mode === 'registered' ? registerOpenAIAgentsTracing() : new RudderStackAgentsTraceProcessor();
    let release!: () => void;
    let proceed!: () => void;
    let entered!: () => void;
    const held = new Promise<void>((r) => {
      release = r;
    });
    const ready = new Promise<void>((r) => {
      entered = r;
    });
    const go = new Promise<void>((r) => {
      proceed = r;
    });
    setTracingDisabled(false);
    setTraceProcessors([
      {
        async onTraceStart() {},
        async onTraceEnd() {},
        async onSpanStart() {
          await held;
        },
        async onSpanEnd() {},
        async shutdown() {},
        async forceFlush() {},
      },
      processor,
    ]);
    const call = () =>
      wrapOpenAI({
        chat: {
          completions: {
            create: async (_request: unknown) => ({
              id: 'concurrent-response',
              model: 'm',
              choices: [{ finish_reason: 'stop', message: { content: 'ok' } }],
              usage: { prompt_tokens: 2, completion_tokens: 1 },
            }),
          },
        },
      }).chat.completions.create({ model: 'm', messages: [] });
    try {
      const body = () =>
        withTrace('waiting-trace', async () => {
          entered();
          await go;
          await enclose(async () => {
            await tick();
            await call();
            release();
            await tick();
          });
        });
      const running =
        scope === 'join'
          ? sdk.joinInteraction({ interactionId: original.id }, body)
          : scope === 'explicit-child'
            ? sdk.joinInteraction({ interactionId: caller.id }, () => original.run(body))
            : original.run(body);
      await ready;
      if (overlap) await withTrace('empty-overlapping-trace', async () => {});
      proceed();
      await running;
      await tick();
      original.end();
      const chats = a
        .named('ai_otel_span')
        .filter(
          (e) => (e.properties.gen_ai as GenAiSummary | undefined)?.operation_name === 'chat',
        );
      expect(chats).toHaveLength(1);
      if (type !== 'generation' && type !== 'response') {
        const parent = a
          .named('ai_otel_span')
          .find((e) => e.properties.span_name === 'original-parent')!;
        expect(chats[0]!.properties.parent_span_id).toBe(parent.properties.span_id);
        expect(chats[0]!.properties.trace_id).toBe(parent.properties.trace_id);
      }
    } finally {
      proceed();
      release();
      setTracingDisabled(true);
      setTraceProcessors([]);
      original.end();
      caller.end();
      await processor.shutdown();
    }
  },
);

it.each(['trace end', 'shutdown'] as const)(
  'pending Agents ends are cleared after emitSpans is disabled: %s',
  async (exit) => {
    const a = setup({ emitSpans: true });
    const processor = new RudderStackAgentsTraceProcessor();
    setTracingDisabled(false);
    setTraceProcessors([]);
    try {
      await withTrace('disabled-cleanup', async (trace) => {
        const s = createFunctionSpan({ data: { name: 'unknown', input: 'private' } });
        s.start();
        s.end();
        await processor.onSpanEnd(s);
        expect(processor.pendingEndCount).toBe(1);
        sdk.configure({ emitSpans: false });
        if (exit === 'trace end') await processor.onTraceEnd(trace);
        else await processor.shutdown();
        expect(processor.pendingEndCount).toBe(0);
        expect(a.named('ai_otel_span')).toHaveLength(0);
      });
    } finally {
      sdk.configure({ emitSpans: true });
      setTracingDisabled(true);
      setTraceProcessors([]);
      await processor.shutdown();
    }
  },
);

it.each(Object.entries(manualSpans))(
  'delayed Agents start retains its original scope across JSON restore: %s',
  async (_type, create) => {
    const a = setup({ emitSpans: true });
    const original = sdk.startInteraction({
      userId: 'joined',
      captureContent: false,
      context: { sessionId: 'started-session', app: 'started-app' },
    });
    let target = original;
    const processor = new RudderStackAgentsTraceProcessor();
    let release!: () => void;
    const held = new Promise<void>((r) => {
      release = r;
    });
    setTracingDisabled(false);
    setTraceProcessors([
      {
        async onTraceStart() {},
        async onTraceEnd() {},
        async onSpanStart() {
          await held;
        },
        async onSpanEnd() {},
        async shutdown() {},
        async forceFlush() {},
      },
      processor,
    ]);
    try {
      await original.run(() =>
        withTrace('restore-delayed-start', async () => {
          const s = sdk.joinInteraction({ interactionId: original.id }, () => {
            const s = create();
            s.start();
            return s;
          });
          await tick();
          const snapshot = original.pause();
          target = sdk.startInteraction({
            resume: JSON.parse(JSON.stringify(snapshot)),
            captureContent: true,
          });
          release();
          await tick();
          s.end();
          await tick();
        }),
      );
      await tick();
      target.end();
      const message = a.one('ai_otel_span');
      expect(message.context.sessionId).toBe('started-session');
      expect(message.context.app).toBe('started-app');
      expect(JSON.stringify(a.named('ai_otel_span'))).not.toContain('joined-private-content');
    } finally {
      release();
      setTracingDisabled(true);
      setTraceProcessors([]);
      target.end();
      await processor.shutdown();
    }
  },
);

const oldPrivate = 'physical-start-private';
const newPrivate = 'logical-invocation-private';
const restoreSpanCreators = {
  function: () => createFunctionSpan({ data: { name: 'physical-parent', input: oldPrivate } }),
  agent: () => createAgentSpan({ data: { name: 'physical-parent' } }),
  custom: () => createCustomSpan({ data: { name: 'physical-parent', data: { text: oldPrivate } } }),
  generation: () =>
    createGenerationSpan({ data: { model: 'm', input: [{ content: oldPrivate }] } }),
  response: () => {
    const s = createResponseSpan();
    s.spanData._input = oldPrivate;
    return s;
  },
};
const restoreSpanEnclosers = {
  function: (body: () => Promise<void>) =>
    withFunctionSpan(body, { data: { name: 'physical-parent', input: oldPrivate } }),
  agent: (body: () => Promise<void>) => withAgentSpan(body, { data: { name: 'physical-parent' } }),
  custom: (body: () => Promise<void>) =>
    withCustomSpan(body, { data: { name: 'physical-parent', data: { text: oldPrivate } } }),
  generation: (body: () => Promise<void>) =>
    withGenerationSpan(body, { data: { model: 'm', input: [{ content: oldPrivate }] } }),
  response: (body: () => Promise<void>) =>
    withResponseSpan(async (s) => {
      s.spanData._input = oldPrivate;
      await body();
    }),
};
const restoredWrapperCall = () =>
  wrapOpenAI({
    chat: {
      completions: {
        create: async (_params: unknown) => ({
          id: 'logical-call',
          model: 'm',
          choices: [{ finish_reason: 'stop', message: { content: 'ok' } }],
          usage: { prompt_tokens: 2, completion_tokens: 1 },
        }),
      },
    },
  }).chat.completions.create({ model: 'm', messages: [{ role: 'user', content: newPrivate }] });

it.each(
  Object.entries(restoreSpanCreators).flatMap(([type, create]) =>
    [false, true].flatMap((oldCapture) =>
      ['start-first', 'end-first', 'trace-first'].flatMap((order) =>
        ['run', 'join'].map((scope) => ({ type, create, oldCapture, order, scope })),
      ),
    ),
  ),
)(
  'physical start capture across repeated restore $type capture=$oldCapture order=$order scope=$scope',
  async ({ type, create, oldCapture, order, scope }) => {
    const a = setup({ emitSpans: true });
    const original = sdk.startInteraction({
      userId: 'physical',
      captureContent: oldCapture,
      context: { sessionId: 'physical-session', app: 'physical-app' },
    });
    let target = original;
    const processor = new RudderStackAgentsTraceProcessor();
    const gate = Promise.withResolvers<void>();
    let forwarded = 0;
    setTracingDisabled(false);
    setTraceProcessors([
      {
        async onTraceStart() {},
        async onTraceEnd() {},
        async onSpanStart() {
          await gate.promise;
          forwarded++;
        },
        async onSpanEnd() {},
        async shutdown() {},
        async forceFlush() {},
      },
      processor,
    ]);
    try {
      const body = () =>
        withTrace('physical-lifecycle', async () => {
          const s = create();
          s.start();
          await tick();
          for (let n = 0; n < 3; n++)
            target = sdk.startInteraction({
              resume: JSON.parse(JSON.stringify(target.pause())),
              captureContent: !oldCapture,
              context: { sessionId: `logical-session-${n}`, app: 'logical-app' },
            });
          if (order !== 'start-first') {
            s.end();
            await tick();
          }
          if (order !== 'trace-first') {
            gate.resolve();
            await tick();
          }
          if (order === 'start-first') {
            s.end();
            await tick();
          }
        });
      await (scope === 'join' && sdk.joinInteraction
        ? sdk.joinInteraction({ interactionId: original.id }, body)
        : original.run(body));
      await tick();
      gate.resolve();
      await tick();
      target.end();
      const message = a.one('ai_otel_span');
      expect(message.userId).toBe('physical');
      expect(message.context.sessionId).toBe('physical-session');
      expect(message.context.app).toBe('physical-app');
      if (!oldCapture) expect(JSON.stringify(message)).not.toContain(oldPrivate);
      else if (type === 'function' || type === 'generation' || type === 'response')
        expect(JSON.stringify(message)).toContain(oldPrivate);
      expect(forwarded).toBe(1);
      expect(processor.pendingEndCount).toBe(0);
      expect(processor.sizes).toEqual({ spans: 0, traces: 0 });
    } finally {
      gate.resolve();
      await tick();
      setTracingDisabled(true);
      setTraceProcessors([]);
      target.end();
      await processor.shutdown();
    }
  },
);

it.each(
  Object.entries(restoreSpanEnclosers).flatMap(([type, enclose]) =>
    [false, true].flatMap((delayed) =>
      ['queued', 'fresh'].flatMap((scope) =>
        [1, 3].flatMap((restores) =>
          ['start-first', 'end-first'].map((order) => ({
            type,
            enclose,
            delayed,
            scope,
            restores,
            order,
          })),
        ),
      ),
    ),
  ),
)(
  'lazy resolution preserves physical input $type delayed=$delayed scope=$scope restores=$restores order=$order',
  async ({ type, enclose, delayed, scope, restores, order }) => {
    const a = setup({ emitSpans: true, emitLlmCalls: true });
    const original = sdk.startInteraction({
      userId: 'physical',
      captureContent: false,
      context: { sessionId: 'physical-session', app: 'physical-app' },
    });
    let target = original;
    const processor = new RudderStackAgentsTraceProcessor();
    const gate = Promise.withResolvers<void>();
    let forwarded = 0;
    setTracingDisabled(false);
    setTraceProcessors([
      {
        async onTraceStart() {},
        async onTraceEnd() {},
        async onSpanStart() {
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
        withTrace('lazy-continuation', () =>
          enclose(async () => {
            await tick();
            for (let n = 0; n < restores; n++)
              target = sdk.startInteraction({
                resume: JSON.parse(JSON.stringify(target.pause())),
                captureContent: true,
              });
            if (scope === 'fresh') await target.run(restoredWrapperCall);
            else await restoredWrapperCall();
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
      const parent = a
        .named('ai_otel_span')
        .find(
          (e) =>
            e.properties.span_name ===
            (type === 'generation' || type === 'response' ? type : 'physical-parent'),
        )!;
      expect(forwarded).toBe(1);
      expect(parent).toBeDefined();
      expect.soft(JSON.stringify(parent)).not.toContain(oldPrivate);
      expect.soft(parent.context.sessionId).toBe('physical-session');
      expect.soft(parent.context.app).toBe('physical-app');
      expect(processor.pendingEndCount).toBe(0);
      expect(a.named('ai_response_received').at(-1)!.properties.llm_call_count).toBe(1);
      expect(processor.sizes).toEqual({ spans: 0, traces: 0 });
    } finally {
      gate.resolve();
      await tick();
      setTracingDisabled(true);
      setTraceProcessors([]);
      target.end();
      await processor.shutdown();
    }
  },
);

it.each(
  Object.entries(restoreSpanEnclosers).flatMap(([type, enclose]) =>
    [false, true].flatMap((delayed) =>
      [false, true].flatMap((oldCapture) =>
        ['queued', 'fresh'].flatMap((scope) =>
          [1, 3].map((restores) => ({ type, enclose, delayed, oldCapture, scope, restores })),
        ),
      ),
    ),
  ),
)(
  'external restore keeps physical input $type delayed=$delayed oldCapture=$oldCapture scope=$scope restores=$restores',
  async ({ type, enclose, delayed, oldCapture, scope, restores }) => {
    const a = setup({ emitSpans: true, emitLlmCalls: true });
    const original = sdk.startInteraction({
      userId: 'physical',
      captureContent: oldCapture,
      context: { sessionId: 'physical-session', app: 'physical-app' },
    });
    let target = original;
    const processor = new RudderStackAgentsTraceProcessor();
    const gate = Promise.withResolvers<void>();
    const ready = Promise.withResolvers<void>();
    const continued = Promise.withResolvers<void>();
    let forwarded = 0;
    setTracingDisabled(false);
    setTraceProcessors([
      {
        async onTraceStart() {},
        async onTraceEnd() {},
        async onSpanStart() {
          if (delayed) await gate.promise;
          forwarded++;
        },
        async onSpanEnd() {},
        async shutdown() {},
        async forceFlush() {},
      },
      processor,
    ]);
    let work: Promise<unknown> | undefined;
    try {
      work = original.run(() =>
        withTrace('external-restore', () =>
          enclose(async () => {
            await tick();
            ready.resolve();
            await continued.promise;
            if (scope === 'fresh') await target.run(restoredWrapperCall);
            else await restoredWrapperCall();
            gate.resolve();
            await tick();
          }),
        ),
      );
      await ready.promise;
      // This is the caller's async context, outside the trace's own scope.
      for (let n = 0; n < restores; n++)
        target = sdk.startInteraction({
          resume: JSON.parse(JSON.stringify(target.pause())),
          captureContent: !oldCapture,
          context: { sessionId: 'restored-session', app: 'restored-app' },
        });
      continued.resolve();
      await work;
      await tick();
      gate.resolve();
      await tick();
      target.end();
      const parent = a
        .named('ai_otel_span')
        .find(
          (e) =>
            e.properties.span_name ===
            (type === 'generation' || type === 'response' ? type : 'physical-parent'),
        )!;
      expect(forwarded).toBe(1);
      expect(parent).toBeDefined();
      if (!oldCapture) expect.soft(JSON.stringify(parent)).not.toContain(oldPrivate);
      else if (['function', 'generation'].includes(type) || (type === 'response' && delayed))
        expect.soft(JSON.stringify(parent)).toContain(oldPrivate);
      expect.soft(parent.context.sessionId).toBe('physical-session');
      expect.soft(parent.context.app).toBe('physical-app');
      expect(processor.pendingEndCount).toBe(0);
      expect(a.named('ai_response_received').at(-1)!.properties.llm_call_count).toBe(1);
      expect(processor.sizes).toEqual({ spans: 0, traces: 0 });
    } finally {
      gate.resolve();
      continued.resolve();
      await work;
      await tick();
      setTracingDisabled(true);
      setTraceProcessors([]);
      target.end();
      await processor.shutdown();
    }
  },
);

it.each(
  Object.entries(restoreSpanCreators).flatMap(([type, create]) =>
    [false, true].flatMap((createJoined) =>
      [false, true].map((startJoined) => ({ type, create, createJoined, startJoined })),
    ),
  ),
)(
  'Agents ownership follows start rather than creation: $type createJoined=$createJoined startJoined=$startJoined',
  async ({ create, createJoined, startJoined }) => {
    const a = setup({ emitSpans: true });
    const caller = sdk.startInteraction({ userId: 'caller', captureContent: true });
    const target = sdk.startInteraction({ userId: 'target', captureContent: false });
    const processor = new RudderStackAgentsTraceProcessor();
    const gate = Promise.withResolvers<void>();
    setTracingDisabled(false);
    setTraceProcessors([
      {
        async onTraceStart() {},
        async onTraceEnd() {},
        async onSpanStart() {
          await gate.promise;
        },
        async onSpanEnd() {},
        async shutdown() {},
        async forceFlush() {},
      },
      processor,
    ]);
    try {
      await caller.run(() =>
        withTrace('start-scope', async () => {
          const span = createJoined
            ? sdk.joinInteraction({ interactionId: target.id }, () => create())
            : create();
          if (startJoined) sdk.joinInteraction({ interactionId: target.id }, () => span.start());
          else span.start();
          await tick();
          span.end();
          await tick();
          gate.resolve();
          await tick();
        }),
      );
      await tick();
      const message = a.one('ai_otel_span');
      expect(message.userId).toBe(startJoined ? 'target' : 'caller');
      expect(message.properties.interaction_id).toBe(startJoined ? target.id : caller.id);
      if (startJoined) expect(JSON.stringify(message)).not.toContain(oldPrivate);
      expect(processor.pendingEndCount).toBe(0);
    } finally {
      gate.resolve();
      setTracingDisabled(true);
      setTraceProcessors([]);
      caller.end();
      target.end();
      await processor.shutdown();
    }
  },
);

it.each(
  Object.entries(restoreSpanEnclosers).flatMap(([type, enclose]) =>
    [false, true].flatMap((delayed) =>
      [false, true].flatMap((oldCapture) =>
        ['before', 'after'].flatMap((start) =>
          [false, true].flatMap((nested) =>
            ['external', 'foreign'].flatMap((restoreContext) =>
              ['boolean', 'messages'].map((policy) => ({
                type,
                enclose,
                delayed,
                oldCapture,
                start,
                nested,
                restoreContext,
                policy,
              })),
            ),
          ),
        ),
      ),
    ),
  ),
)(
  'restore provenance sibling $type delayed=$delayed oldCapture=$oldCapture start=$start nested=$nested context=$restoreContext policy=$policy',
  async ({ type, enclose, delayed, oldCapture, start, nested, restoreContext, policy }) => {
    const a = setup({ emitSpans: true, emitLlmCalls: true });
    const capture = (on: boolean) =>
      policy === 'boolean' ? on : { default: true, spans: { messages: on, toolCalls: false } };
    const original = sdk.startInteraction({
      userId: 'physical',
      captureContent: capture(oldCapture),
      context: { sessionId: 'physical-session', app: 'physical-app' },
    });
    const foreign = sdk.startInteraction({
      userId: 'foreign',
      captureContent: true,
      context: { sessionId: 'foreign-session', app: 'foreign-app' },
    });
    let target = original;
    const processor = new RudderStackAgentsTraceProcessor();
    const gate = Promise.withResolvers<void>();
    const ready = Promise.withResolvers<void>();
    const continued = Promise.withResolvers<void>();
    let forwarded = 0;
    setTracingDisabled(false);
    setTraceProcessors([
      {
        async onTraceStart() {},
        async onTraceEnd() {},
        async onSpanStart() {
          if (delayed) await gate.promise;
          forwarded++;
        },
        async onSpanEnd() {},
        async shutdown() {},
        async forceFlush() {},
      },
      processor,
    ]);
    const restore = () => {
      target = sdk.startInteraction({
        resume: JSON.parse(JSON.stringify(target.pause())),
        captureContent: capture(!oldCapture),
        context: { sessionId: 'restored-session', app: 'restored-app' },
      });
    };
    const body = async () => {
      await tick();
      ready.resolve();
      await continued.promise;
      await restoredWrapperCall();
      gate.resolve();
      await tick();
    };
    const invocation = () =>
      nested
        ? withAgentSpan(() => enclose(body), { data: { name: 'outer-agent' } })
        : enclose(body);
    let work: Promise<unknown> | undefined;
    try {
      if (start === 'before') work = original.run(() => withTrace('external-restore', invocation));
      else ready.resolve();
      await ready.promise;
      if (restoreContext === 'foreign')
        await foreign.run(() => withTrace('foreign-restore', async () => restore()));
      else restore();
      continued.resolve();
      if (start === 'after') work = target.run(() => withTrace('after-restore', invocation));
      await work;
      await tick();
      gate.resolve();
      await tick();
      target.end();
      foreign.end();
      const parent = a
        .named('ai_otel_span')
        .find(
          (e) =>
            e.properties.span_name ===
            (type === 'generation' || type === 'response' ? type : 'physical-parent'),
        )!;
      expect(forwarded).toBe(nested ? 2 : 1);
      expect(parent).toBeDefined();
      const expectedCapture =
        type === 'function' && policy === 'messages'
          ? false
          : start === 'before'
            ? oldCapture
            : !oldCapture;
      if (!expectedCapture) expect.soft(JSON.stringify(parent)).not.toContain(oldPrivate);
      else if (
        ['function', 'generation'].includes(type) ||
        (type === 'response' && (delayed || start === 'after'))
      )
        expect.soft(JSON.stringify(parent)).toContain(oldPrivate);
      expect
        .soft(parent.context.sessionId)
        .toBe(start === 'before' ? 'physical-session' : target.spanMessageContext?.sessionId);
      expect
        .soft(parent.context.app)
        .toBe(start === 'before' ? 'physical-app' : target.spanMessageContext?.app);
      expect(processor.pendingEndCount).toBe(0);
      expect(
        a
          .named('ai_response_received')
          .filter((e) => e.userId === 'physical')
          .at(-1)!.properties.llm_call_count,
      ).toBe(1);
      expect(processor.sizes).toEqual({ spans: 0, traces: 0 });
    } finally {
      gate.resolve();
      continued.resolve();
      await work;
      await tick();
      setTracingDisabled(true);
      setTraceProcessors([]);
      target.end();
      foreign.end();
      await processor.shutdown();
    }
  },
);

it.each(
  Object.entries(restoreSpanEnclosers).flatMap(([type, enclose]) =>
    [false, true].flatMap((delayed) =>
      [false, true].flatMap((oldCapture) =>
        ['queued', 'fresh'].flatMap((scope) =>
          [false, true].map((evict) => ({ type, enclose, delayed, oldCapture, scope, evict })),
        ),
      ),
    ),
  ),
)(
  'reservation eviction preserves physical input $type delayed=$delayed oldCapture=$oldCapture scope=$scope evict=$evict',
  async ({ type, enclose, delayed, oldCapture, scope, evict }) => {
    const a = setup({ emitSpans: true, emitLlmCalls: true, limits: { maxMapEntries: 8 } });
    const original = sdk.startInteraction({
      userId: 'physical',
      captureContent: oldCapture,
      context: { sessionId: 'physical-session', app: 'physical-app' },
    });
    let target = original;
    const foreign = sdk.startInteraction({ userId: 'foreign' });
    const processor = new RudderStackAgentsTraceProcessor();
    const gate = Promise.withResolvers<void>();
    const ready = Promise.withResolvers<void>();
    const continued = Promise.withResolvers<void>();
    let forwarded = 0;
    setTracingDisabled(false);
    setTraceProcessors([
      {
        async onTraceStart() {},
        async onTraceEnd() {},
        async onSpanStart(s) {
          if (!('name' in s.spanData) || s.spanData.name !== 'filler') {
            if (delayed) await gate.promise;
            forwarded++;
          }
        },
        async onSpanEnd() {},
        async shutdown() {},
        async forceFlush() {},
      },
      processor,
    ]);
    let work: Promise<unknown> | undefined;
    try {
      work = original.run(() =>
        withTrace('external-restore', () =>
          enclose(async () => {
            await tick();
            target = sdk.startInteraction({
              resume: JSON.parse(JSON.stringify(original.pause())),
              captureContent: !oldCapture,
            });
            ready.resolve();
            await continued.promise;
            if (scope === 'fresh') await target.run(restoredWrapperCall);
            else await restoredWrapperCall();
            gate.resolve();
            await tick();
          }),
        ),
      );
      await ready.promise;
      if (evict)
        await foreign.run(() =>
          withTrace('filler-trace', async () => {
            for (let n = 0; n < 9; n++) {
              await withFunctionSpan(async () => {}, { data: { name: 'filler' } });
              await tick();
            }
          }),
        );
      continued.resolve();
      await work;
      await tick();
      gate.resolve();
      await tick();
      target.end();
      const parent = a
        .named('ai_otel_span')
        .find(
          (e) =>
            e.properties.span_name ===
            (type === 'generation' || type === 'response' ? type : 'physical-parent'),
        )!;
      expect(forwarded).toBe(1);
      expect(parent).toBeDefined();
      if (!oldCapture) expect.soft(JSON.stringify(parent)).not.toContain(oldPrivate);
      else if (['function', 'generation'].includes(type) || (type === 'response' && delayed))
        expect.soft(JSON.stringify(parent)).toContain(oldPrivate);
      expect.soft(parent.context.sessionId).toBe('physical-session');
      expect.soft(parent.context.app).toBe('physical-app');
      expect(processor.pendingEndCount).toBe(0);
      expect(processor.reservedIds).toBeLessThanOrEqual(8);
      expect(processor.sizes).toEqual({ spans: 0, traces: 0 });
    } finally {
      gate.resolve();
      continued.resolve();
      await work;
      await tick();
      setTracingDisabled(true);
      setTraceProcessors([]);
      target.end();
      foreign.end();
      await processor.shutdown();
      sdk.configure({ limits: null });
    }
  },
);
