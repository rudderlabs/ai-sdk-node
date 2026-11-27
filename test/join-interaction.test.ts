import { describe, expect, it, vi } from 'vitest';
import { aiInteraction, configure, joinInteraction, span, startInteraction } from '../src/index.ts';
import * as sdk from '../src/index.ts';
import { rearmWarning } from '../src/core/debug.ts';
import { wrapOpenAI } from '../src/openai/index.ts';
import { state } from '../src/core/state.ts';
import { checkedClient, setup } from './helpers.ts';

const client = () =>
  wrapOpenAI({
    chat: {
      completions: {
        create: async (_request: unknown) => ({
          id: 'r1',
          model: 'm',
          choices: [{ finish_reason: 'stop', message: { content: 'hi' } }],
          usage: { prompt_tokens: 1, completion_tokens: 1 },
        }),
      },
    },
  });

it('keeps a synchronous fn synchronous and passes its result and errors through', async () => {
  setup();
  const failure = new Error('app');
  await aiInteraction({ userId: 'u' }, (i) => {
    expect(joinInteraction({ interactionId: i.id }, () => 42)).toBe(42);
    expect(() =>
      joinInteraction({ interactionId: i.id }, () => {
        throw failure;
      }),
    ).toThrow(failure);
    expect(joinInteraction({ interactionId: 'missing' }, () => 'unchanged')).toBe('unchanged');
    const onError = vi.fn();
    configure({ onError });
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    rearmWarning('join:unknown');
    expect(joinInteraction(null as never, () => 'bad input')).toBe('bad input');
    expect(joinInteraction({ interactionId: 42 } as never, () => 'bad id')).toBe('bad id');
    expect(onError).not.toHaveBeenCalled();
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('joinInteraction'));
    warn.mockRestore();
  });
});

it('joins work that an in-process worker runs outside the interaction, with its parent span', async () => {
  const a = setup({ emitSpans: true });
  // A worker loop started before any interaction: its jobs run in its own (empty) context.
  const jobs: Array<() => void> = [];
  const worker = setInterval(() => jobs.shift()?.(), 1);
  try {
    await aiInteraction({ userId: 'u' }, (i) =>
      span({ name: 'tool', operation: 'execute_tool' }, (h) => {
        const ids = { interactionId: i.id, parentSpanId: h.spanId };
        return new Promise<void>((resolve, reject) => {
          jobs.push(() => {
            if (state.interactionStore.getStore()) reject(new Error('context was not lost'));
            joinInteraction(ids, () =>
              client().chat.completions.create({ model: 'm', messages: [] }),
            ).then(() => resolve(), reject);
          });
        });
      }),
    );
  } finally {
    clearInterval(worker);
  }
  expect(a.named('ai_response_received')).toHaveLength(1);
  expect(a.one('ai_response_received').properties.llm_call_count).toBe(1);
  const [tool, chat] = ['tool', 'chat m'].map(
    (name) => a.named('ai_otel_span').find((e) => e.properties.span_name === name)!.properties,
  );
  expect(chat!.parent_span_id).toBe(tool!.span_id);
  expect(chat!.trace_id).toBe(tool!.trace_id);
});

it('never joins a paused interaction: it continues through its own resume', async () => {
  const a = setup();
  const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
  rearmWarning('join:unknown');
  const i = startInteraction({ userId: 'u' });
  i.pause();
  await state.interactionStore.exit(() =>
    joinInteraction({ interactionId: i.id }, () =>
      client().chat.completions.create({ model: 'm', messages: [] }),
    ),
  );
  expect(warn).toHaveBeenCalledWith(expect.stringContaining('joinInteraction'));
  // The call opened its own interaction instead of resuming the paused one.
  expect(
    a.named('ai_response_received').filter((e) => e.properties.interaction_id !== i.id),
  ).toHaveLength(1);
  warn.mockRestore();
  i.resume();
  i.end();
});

it('J1 an explicit parent wins over an older active OpenAI Agents function tool span', async () => {
  const { setTraceProcessors, setTracingDisabled, withFunctionSpan, withTrace } =
    await import('@openai/agents');
  const { registerOpenAIAgentsTracing } = await import('../src/openai-agents/index.ts');
  const a = setup({ emitSpans: true });
  setTracingDisabled(false);
  setTraceProcessors([registerOpenAIAgentsTracing()]);
  try {
    await aiInteraction({ userId: 'u' }, async (i) => {
      let parentSpanId = '';
      span({ name: 'p', operation: 'retrieval' }, (h) => {
        parentSpanId = h.spanId;
      });
      await withTrace('run', () =>
        withFunctionSpan(
          () =>
            joinInteraction({ interactionId: i.id, parentSpanId }, () =>
              client().chat.completions.create({ model: 'm', messages: [] }),
            ),
          { data: { name: 'lookup' } },
        ),
      );
    });
  } finally {
    setTracingDisabled(true);
  }
  const byName = Object.fromEntries(
    a.named('ai_otel_span').map((e) => [e.properties.span_name, e.properties]),
  );
  expect(byName['chat m']!.parent_span_id).toBe(byName.p!.span_id);
});

it.each(['interactionId', 'parentSpanId'] as const)(
  'J2 a throwing %s getter warns without onError and never loses a resolved interaction',
  async (key) => {
    const a = setup({ emitSpans: true });
    const onError = vi.fn();
    configure({ onError });
    rearmWarning('join:unknown');
    rearmWarning('join:parent');
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    await aiInteraction({ userId: 'a' }, async (joined) => {
      const options = {
        get interactionId(): string {
          if (key === 'interactionId') throw new Error('getter');
          return joined.id;
        },
        get parentSpanId(): string {
          throw new Error('getter');
        },
      };
      await aiInteraction({ userId: 'b' }, () =>
        joinInteraction(options, () =>
          client().chat.completions.create({ model: 'm', messages: [] }),
        ),
      );
    });
    const [b, joinedAnswer] = a.named('ai_response_received');
    // A bad ID falls back to the current interaction (b); a bad parent keeps the joined one.
    expect(joinedAnswer!.properties.llm_call_count).toBe(key === 'parentSpanId' ? 1 : 0);
    expect(b!.properties.llm_call_count).toBe(key === 'parentSpanId' ? 0 : 1);
    expect(onError).not.toHaveBeenCalled();
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('joinInteraction'));
    warn.mockRestore();
  },
);

it('J7 an OpenAI Agents span started inside a join counts there and keeps its trace parent', async () => {
  const { RudderStackAgentsTraceProcessor } = await import('../src/openai-agents/index.ts');
  const a = setup({ emitSpans: true });
  const processor = new RudderStackAgentsTraceProcessor();
  const sdk = (spanId: string, parentId: string | null, type: string) =>
    ({
      spanId,
      parentId,
      traceId: 'sdk-trace',
      startedAt: new Date().toISOString(),
      endedAt: null,
      error: null,
      spanData: { type, name: spanId },
    }) as unknown as Parameters<typeof processor.onSpanStart>[0];
  let bId = '';
  await aiInteraction({ userId: 'b' }, async (b) => {
    bId = b.id;
    await aiInteraction({ userId: 'a' }, async () => {
      await processor.onSpanStart(sdk('run-a', null, 'agent'));
      await joinInteraction({ interactionId: b.id }, () =>
        processor.onSpanStart(sdk('child', 'run-a', 'function')),
      );
      await processor.onSpanEnd(sdk('child', 'run-a', 'function'));
      await processor.onSpanEnd(sdk('run-a', null, 'agent'));
      await processor.onTraceEnd({ traceId: 'sdk-trace' });
    });
  });
  const byName = Object.fromEntries(
    a.named('ai_otel_span').map((e) => [e.properties.span_name, e.properties]),
  );
  expect(byName.child!.interaction_id).toBe(bId);
  expect(byName['run-a']!.interaction_id).not.toBe(bId);
  expect(byName.child!.parent_span_id).toBe(byName['run-a']!.span_id);
});

it.each(['direct', 'newer SDK span', 'no SDK call'] as const)(
  'OTel model span inside a joined synthetic parent: %s',
  async (caseName) => {
    const { context } = await import('@opentelemetry/api');
    const { AsyncLocalStorageContextManager } = await import('@opentelemetry/context-async-hooks');
    const { BasicTracerProvider } = await import('@opentelemetry/sdk-trace-base');
    const { createSpanProcessor } = await import('../src/tracing/setup.ts');
    context.setGlobalContextManager(new AsyncLocalStorageContextManager().enable());
    const a = setup({ emitSpans: true });
    const provider = new BasicTracerProvider({
      spanProcessors: [createSpanProcessor({ analytics: a })],
    });
    try {
      await aiInteraction({ userId: 'u' }, (i) =>
        joinInteraction({ interactionId: i.id, parentSpanId: '1234567890abcdef' }, () =>
          provider.getTracer('app').startActiveSpan(
            'outer',
            {
              attributes: { 'gen_ai.operation.name': 'chat', 'gen_ai.provider.name': 'openai' },
            },
            async (outer) => {
              const call = () => client().chat.completions.create({ model: 'm', messages: [] });
              if (caseName === 'direct') {
                await call();
                await call();
              } else if (caseName === 'newer SDK span') {
                await span({ name: 'tool', operation: 'execute_tool' }, call);
              }
              outer.end();
              await provider.forceFlush();
              const emitted = a.named('ai_otel_span').map((e) => e.properties);
              if (caseName === 'direct') {
                expect(emitted).toHaveLength(2);
                expect(emitted[0]!.span_id).toBe(outer.spanContext().spanId);
                expect(emitted[1]!.parent_span_id).toBe(outer.spanContext().spanId);
                expect(emitted[1]!.span_id).not.toBe(outer.spanContext().spanId);
                expect(emitted.some((s) => s.span_name === 'outer')).toBe(false);
              } else {
                expect(emitted.filter((s) => s.span_name === 'outer')).toHaveLength(1);
                if (caseName === 'newer SDK span') {
                  const tool = emitted.find((s) => s.span_name === 'tool')!;
                  expect(emitted.find((s) => s.span_name === 'chat m')!.parent_span_id).toBe(
                    tool.span_id,
                  );
                } else expect(emitted).toHaveLength(1);
              }
            },
          ),
        ),
      );
    } finally {
      await provider.shutdown();
      context.disable();
    }
  },
);

it.each(
  (['pause', 'end'] as const).flatMap((action) =>
    (['getter', 'throwing getter', 'warning', 'resolver'] as const).map((source) => ({
      action,
      source,
    })),
  ),
)('rechecks the joined interaction after $source can $action it', async ({ action, source }) => {
  const a = setup({ emitSpans: true });
  const target = startInteraction({ userId: 'target' });
  let callbacks = 0;
  const invalidate = () => {
    if (callbacks++ === 0) target[action]();
  };
  const resolver = () => {
    invalidate();
    return undefined;
  };
  const warn = vi.spyOn(console, 'warn').mockImplementation(() => {
    if (source === 'warning') invalidate();
  });
  rearmWarning('join:unknown');
  rearmWarning('join:parent');
  const options = Object.freeze({
    interactionId: target.id,
    get parentSpanId() {
      if (source === 'getter' || source === 'throwing getter') invalidate();
      if (source === 'throwing getter') throw new Error('private-getter-message');
      return source === 'warning' ? 'bad' : '1234567890abcdef';
    },
  });
  try {
    if (source === 'resolver') state.integrationSpanResolvers.add(resolver);
    await aiInteraction({ userId: 'outer' }, () =>
      joinInteraction(options, () =>
        client().chat.completions.create({ model: 'm', messages: [] }),
      ),
    );
    expect(
      a
        .named('ai_response_received')
        .filter((e) => e.userId === 'outer')
        .map((e) => e.properties.llm_call_count),
    ).toEqual([1]);
    expect(
      a
        .named('ai_response_received')
        .filter((e) => e.userId === 'target')
        .reduce((n, e) => n + Number(e.properties.llm_call_count), 0),
    ).toBe(0);
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('no open, unpaused interaction'));
    expect(warn.mock.calls.flat().join(' ')).not.toContain('private-getter-message');
    if (action === 'pause') expect(target.paused).toBe(true);
  } finally {
    state.integrationSpanResolvers.delete(resolver);
    warn.mockRestore();
    target.resume();
    target.end();
  }
});

it.each(['open', 'resumed', 'restored'] as const)(
  'joined scope uses target defaults for helpers and children: %s',
  async (phase) => {
    const a = setup();
    const callerAnalytics = checkedClient();
    // Restoring keeps the snapshot's identity; client and message context resolve as for a new run.
    const restoreAnalytics = checkedClient();
    const identity = {
      userId: 'joined',
      anonymousId: 'joined-anon',
      accountId: 'joined-account',
      conversationId: 'joined-conv',
      surface: 'web' as const,
      feature: 'joined-feature',
      agentVersion: 'joined-version',
      variant: 'joined-variant',
    };
    let target = sdk.aiContext(
      { ...identity, analytics: a, context: { sessionId: 'joined-session', app: 'joined-app' } },
      () => sdk.startInteraction({ emitPrompt: false }),
    );
    if (phase !== 'open') {
      const snapshot = target.pause();
      if (phase === 'resumed') target.resume();
      else
        target = sdk.aiContext(
          {
            userId: 'restore-caller',
            analytics: restoreAnalytics,
            context: { sessionId: 'restore-session', app: 'restore-app' },
          },
          () =>
            sdk.startInteraction({
              resume: JSON.parse(JSON.stringify(snapshot)),
              emitPrompt: false,
            }),
        );
    }
    const owner = phase === 'restored' ? restoreAnalytics : a;
    const ownerContext =
      phase === 'restored'
        ? { sessionId: 'restore-session', app: 'restore-app' }
        : { sessionId: 'joined-session', app: 'joined-app' };
    await sdk.aiContext(
      {
        userId: 'caller',
        analytics: callerAnalytics,
        anonymousId: 'caller-anon',
        accountId: 'caller-account',
        conversationId: 'caller-conv',
        surface: 'mobile',
        feature: 'caller-feature',
        agentVersion: 'caller-version',
        variant: 'caller-variant',
        context: { sessionId: 'caller-session', app: 'caller-app' },
      },
      async () => {
        await sdk.joinInteraction({ interactionId: target.id }, async () => {
          await Promise.resolve();
          expect(sdk.currentContext()).toMatchObject(identity);
          expect(sdk.currentContext()?.analytics).toBe(owner);
          expect(sdk.currentContext()?.context).toEqual(ownerContext);
          sdk.trackAction({ interactionId: target.id, actionType: 'feedback_given' });
          sdk.trackScore({
            interactionId: target.id,
            evaluationName: 'quality',
            scoreValue: 1,
            evaluator: 'human',
          });
          sdk.trackClassification({
            interactionId: target.id,
            intent: 'help',
            outcome: 'resolved',
          });
          const child = sdk.startInteraction({ emitPrompt: false });
          expect(child.userId).toBe('joined');
          expect(child.anonymousId).toBe('joined-anon');
          expect(child.conversationId).toBe('joined-conv');
          child.end();
        });
        expect(sdk.currentContext()?.userId).toBe('caller');
      },
    );
    target.end();
    const action = owner.one('ai_user_action');
    expect(action.userId).toBe('joined');
    expect(action.properties).toMatchObject({
      conversation_id: 'joined-conv',
      account_id: 'joined-account',
    });
    expect(action.context).toMatchObject(ownerContext);
    expect(callerAnalytics.events).toHaveLength(0);
    if (owner !== a) expect(a.named('ai_user_action')).toHaveLength(0);
    for (const name of ['ai_interaction_scored', 'ai_interaction_classified']) {
      const event = owner.one(name);
      expect(event.userId).toBe('joined');
      expect(event.properties).toMatchObject({
        conversation_id: 'joined-conv',
        account_id: 'joined-account',
        feature: 'joined-feature',
        surface: 'web',
        agent_version: 'joined-version',
        variant: 'joined-variant',
      });
      expect(event.context).toMatchObject(ownerContext);
    }
  },
);

it.each(['restored', 'multi-restored', 'ended'] as const)(
  'queued scope follows JSON continuations and their terminal state: %s',
  async (phase) => {
    const a = setup();
    const caller = checkedClient();
    let target = sdk.aiContext(
      {
        userId: 'joined',
        conversationId: 'joined-conv',
        feature: 'joined-feature',
        analytics: a,
        context: { sessionId: 'old-session', app: 'old-app' },
      },
      () => sdk.startInteraction({ emitPrompt: false }),
    );
    const gate = Promise.withResolvers<void>();
    const queued = sdk.aiContext(
      {
        userId: 'caller',
        analytics: caller,
        context: { sessionId: 'caller-session', app: 'caller-app' },
      },
      () =>
        target.run(async () => {
          await gate.promise;
          expect(sdk.currentInteraction()).toBe(target);
          expect(sdk.currentContext()).toMatchObject({
            userId: 'joined',
            conversationId: 'joined-conv',
            feature: 'joined-feature',
          });
          // The snapshot carries the target's message context, never the caller's.
          expect(sdk.currentContext()?.context).toEqual({
            sessionId: 'old-session',
            app: 'old-app',
          });
          sdk.trackAction({ interactionId: target.id, actionType: 'feedback_given' });
          sdk.trackScore({
            interactionId: target.id,
            evaluationName: 'quality',
            scoreValue: 1,
            evaluator: 'human',
          });
          sdk.trackClassification({
            interactionId: target.id,
            intent: 'help',
            outcome: 'resolved',
          });
          sdk.aiContext({ feature: 'fresh' }, () => {
            expect(sdk.currentInteraction()).toBe(target);
            expect(sdk.currentContext()?.feature).toBe('fresh');
            const child = sdk.startInteraction({ emitPrompt: false });
            expect(child.userId).toBe('joined');
            expect(child.spanMessageContext).toEqual({ sessionId: 'old-session', app: 'old-app' });
            expect(child.feature).toBe('fresh');
            child.end();
          });
          expect(sdk.currentContext()?.feature).toBe('joined-feature');
          if (phase === 'ended') {
            const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
            try {
              await client().chat.completions.create({ model: 'm', messages: [] });
            } finally {
              warn.mockRestore();
            }
            expect(sdk.currentInteraction()).toBe(target);
            expect(target.ended).toBe(true);
            const answers = a.named('ai_response_received');
            expect(answers.reduce((n, e) => n + Number(e.properties.llm_call_count), 0)).toBe(1);
            expect(
              answers.filter((e) => e.properties.interaction_id === target.id).at(-1)!.properties
                .llm_call_count,
            ).toBe(0);
          }
        }),
    );
    for (let n = 0; n < (phase === 'multi-restored' ? 3 : 1); n++) {
      const snapshot = target.pause();
      target = sdk.startInteraction({
        resume: JSON.parse(JSON.stringify(snapshot)),
        emitPrompt: false,
      });
    }
    if (phase === 'ended') target.end();
    gate.resolve();
    await queued;
    target.end();
    expect(caller.events).toHaveLength(0);
    for (const event of ['ai_user_action', 'ai_interaction_scored', 'ai_interaction_classified']) {
      const message = a.one(event);
      expect(message.userId).toBe('joined');
      expect(message.context.sessionId).toBe('old-session');
      expect(message.context.app).toBe('old-app');
      expect(JSON.stringify(message.context)).not.toContain('caller-');
    }
  },
);

// The shared registry can hold an interaction of another, older SDK copy loaded in this process
// (Denis's review: base and PR builds in one process). Such a copy's interaction lacks runJoined and
// possibly other newer members; joinInteraction feature-detects them and never throws.
describe('an interaction of another SDK copy, reached through the shared registry', () => {
  /** An interaction as an older copy built it: the named members are missing from its class. */
  const olderCopy = (i: sdk.Interaction, missing: string[]) => {
    for (const key of missing) Object.defineProperty(i, key, { value: undefined });
    // Reached through the registry both copies share, as joinInteraction looks it up.
    expect(
      [state.openInteractions.get(i.id), ...state.pausedInteractions.values()].some(
        (ref) => ref?.deref() === i,
      ),
    ).toBe(true);
    return i;
  };
  let responses = 0;
  /** A wrapped client whose every call has its own response ID. */
  const distinct = () =>
    wrapOpenAI({
      chat: {
        completions: {
          create: async (_request: unknown) => ({
            id: `copy-${++responses}`,
            model: 'm',
            choices: [{ finish_reason: 'stop', message: { content: 'hi' } }],
            usage: { prompt_tokens: 1, completion_tokens: 1 },
          }),
        },
      },
    });
  const answers = (a: ReturnType<typeof setup>) =>
    Object.fromEntries(
      a.named('ai_response_received').map((e) => [e.userId, e.properties.llm_call_count]),
    );

  it.each(['sync', 'async', 'throw', 'reject'])(
    'without runJoined, runs a %s callback exactly once and preserves its outcome',
    async (kind) => {
      setup();
      const target = olderCopy(startInteraction({ userId: 'older-copy' }), ['runJoined']);
      const failure = new Error('app');
      const fn = vi.fn(() => {
        if (kind === 'throw') throw failure;
        if (kind === 'reject') return Promise.reject(failure);
        return kind === 'async' ? Promise.resolve(42) : 42;
      });
      try {
        if (kind === 'throw')
          expect(() => joinInteraction({ interactionId: target.id }, fn)).toThrow(failure);
        else if (kind === 'reject')
          await expect(joinInteraction({ interactionId: target.id }, fn)).rejects.toBe(failure);
        else if (kind === 'async')
          await expect(joinInteraction({ interactionId: target.id }, fn)).resolves.toBe(42);
        else expect(joinInteraction({ interactionId: target.id }, fn)).toBe(42);
        expect(fn).toHaveBeenCalledTimes(1);
      } finally {
        target.end();
      }
    },
  );

  it.each([false, true])(
    'without runJoined, joins through that copy’s run and keeps the enclosing activation (emitSpans=%s)',
    async (emitSpans) => {
      const a = setup({ emitSpans });
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
      const target = olderCopy(startInteraction({ userId: 'older-copy' }), ['runJoined']);
      try {
        await aiInteraction({ userId: 'caller' }, async () => {
          const activation = state.activationStore.getStore();
          const result = await joinInteraction({ interactionId: target.id }, async () => {
            // A join is not an activation, even through the other copy's run.
            expect(state.activationStore.getStore()).toBe(activation);
            expect(state.joinStore.getStore()?.interaction).toBe(target);
            expect(sdk.currentInteraction()).toBe(target);
            return client().chat.completions.create({ model: 'm', messages: [] });
          });
          expect(result.id).toBe('r1');
        });
        target.end();
        expect(answers(a)).toEqual({ caller: 0, 'older-copy': 1 });
        expect(warn).not.toHaveBeenCalled();
      } finally {
        warn.mockRestore();
      }
    },
  );

  it('without runJoined or run, warns at most once a minute and runs fn in the current context', async () => {
    const a = setup();
    const onError = vi.fn();
    configure({ onError });
    rearmWarning('join:copy');
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const target = olderCopy(startInteraction({ userId: 'older-copy' }), ['runJoined', 'run']);
    const failure = new Error('app');
    try {
      await aiInteraction({ userId: 'caller' }, async (caller) => {
        for (let n = 0; n < 3; n++)
          await joinInteraction({ interactionId: target.id }, () => {
            expect(sdk.currentInteraction()).toBe(caller);
            return distinct().chat.completions.create({ model: 'm', messages: [] });
          });
        expect(joinInteraction({ interactionId: target.id }, () => 42)).toBe(42);
        expect(() =>
          joinInteraction({ interactionId: target.id }, () => {
            throw failure;
          }),
        ).toThrow(failure);
      });
      target.end();
      expect(answers(a)).toEqual({ caller: 3, 'older-copy': 0 });
      expect(warn).toHaveBeenCalledTimes(1);
      expect(warn).toHaveBeenCalledWith(expect.stringContaining('another copy of @rudderstack/ai'));
      expect(onError).not.toHaveBeenCalled();
    } finally {
      warn.mockRestore();
    }
  });

  it.each(
    ['before fn', 'after fn returns', 'after fn throws', 'never calling fn', 'getter'].flatMap(
      (when) => (['runJoined', 'run'] as const).map((method) => ({ when, method })),
    ),
  )('a $method join path that fails $when never throws and runs fn once', ({ when, method }) => {
    setup();
    rearmWarning('join:copy');
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const target = startInteraction({ userId: 'older-copy' });
    const hostile = new Error('join path');
    if (method === 'run') Object.defineProperty(target, 'runJoined', { value: undefined });
    Object.defineProperty(target, method, {
      get() {
        if (when === 'getter') throw hostile;
        return <T>(fn: () => T): T => {
          if (when === 'before fn') throw hostile;
          if (when === 'never calling fn') return undefined as T;
          try {
            fn();
          } catch {
            // The other copy swallows fn's error and fails on its own.
          }
          throw hostile;
        };
      },
    });
    // Without a run of its own either, a hostile runJoined getter leaves fn to the current context.
    if (when === 'getter' && method === 'runJoined')
      Object.defineProperty(target, 'run', { value: undefined });
    const failure = new Error('app');
    let calls = 0;
    try {
      if (when === 'after fn throws')
        expect(() =>
          joinInteraction({ interactionId: target.id }, () => {
            calls += 1;
            throw failure;
          }),
        ).toThrow(failure);
      else
        expect(
          joinInteraction({ interactionId: target.id }, () => {
            calls += 1;
            return 'value';
          }),
        ).toBe('value');
      expect(calls).toBe(1);
      if (when === 'after fn returns' || when === 'after fn throws')
        expect(warn).not.toHaveBeenCalled();
      else expect(warn).toHaveBeenCalledWith(expect.stringContaining('another copy'));
    } finally {
      warn.mockRestore();
      target.end();
    }
  });

  it('without a paused flag, a paused interaction of that copy is found through the paused registry', () => {
    setup();
    rearmWarning('join:unknown');
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const target = startInteraction({ userId: 'older-copy' });
    target.pause();
    olderCopy(target, ['paused', 'runJoined']);
    try {
      expect([...state.pausedInteractions.values()].some((ref) => ref.deref() === target)).toBe(
        true,
      );
      joinInteraction({ interactionId: target.id }, () =>
        expect(sdk.currentInteraction()).toBeUndefined(),
      );
      expect(warn).toHaveBeenCalledWith(expect.stringContaining('no open, unpaused interaction'));
    } finally {
      warn.mockRestore();
      target.resume();
      target.end();
    }
  });

  it('without an SDK trace, ignores parentSpanId with a warning and still joins', async () => {
    const a = setup({ emitSpans: true });
    rearmWarning('join:parent');
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const target = olderCopy(startInteraction({ userId: 'older-copy' }), [
      'runJoined',
      'sdkTraceId',
    ]);
    try {
      await joinInteraction({ interactionId: target.id, parentSpanId: '1234567890abcdef' }, () =>
        client().chat.completions.create({ model: 'm', messages: [] }),
      );
      target.end();
      expect(answers(a)).toEqual({ 'older-copy': 1 });
      expect(warn).toHaveBeenCalledWith(expect.stringContaining('cannot parent spans'));
      expect(
        a.named('ai_otel_span').every((e) => e.properties.parent_span_id !== '1234567890abcdef'),
      ).toBe(true);
    } finally {
      warn.mockRestore();
    }
  });
});

it.each([false, true])(
  'keeps the first manual span trace lazy without an explicit parent (spans=%s)',
  async (emitSpans) => {
    const { context, trace, TraceFlags } = await import('@opentelemetry/api');
    const { AsyncLocalStorageContextManager } = await import('@opentelemetry/context-async-hooks');
    context.setGlobalContextManager(new AsyncLocalStorageContextManager().enable());
    const a = setup({ emitSpans });
    const i = startInteraction({ userId: 'u' });
    const parent = {
      traceId: '1234567890abcdef1234567890abcdef',
      spanId: '1234567890abcdef',
      traceFlags: TraceFlags.SAMPLED,
    };
    try {
      context.with(trace.setSpanContext(context.active(), parent), () => {
        joinInteraction({ interactionId: i.id }, () => {
          expect(i.pause()?.sdk_trace_id).toBeUndefined();
          i.resume();
          span({ name: 'first', operation: 'retrieval' }, () => {});
        });
      });
      i.end();
      if (emitSpans) {
        const emitted = a.one('ai_otel_span').properties;
        expect(emitted.trace_id).toBe(parent.traceId);
        expect(emitted.parent_span_id).toBe(parent.spanId);
      }
    } finally {
      i.end();
      context.disable();
    }
  },
);

it.each(['', 'bad-parent', '0000000000000000', 'ABCDEF0123456789', null, 42])(
  'an ignored malformed parent preserves the first manual span OTel parent: %s',
  async (parentSpanId) => {
    const { context, trace, TraceFlags } = await import('@opentelemetry/api');
    const { AsyncLocalStorageContextManager } = await import('@opentelemetry/context-async-hooks');
    context.setGlobalContextManager(new AsyncLocalStorageContextManager().enable());
    const a = setup({ emitSpans: true });
    const i = startInteraction({ userId: 'u' });
    const parent = {
      traceId: '1234567890abcdef1234567890abcdef',
      spanId: '1234567890abcdef',
      traceFlags: TraceFlags.SAMPLED,
    };
    try {
      context.with(trace.setSpanContext(context.active(), parent), () => {
        joinInteraction({ interactionId: i.id, parentSpanId } as never, () => {
          span({ name: 'first', operation: 'retrieval' }, () => {});
        });
      });
      i.end();
      expect(a.one('ai_otel_span').properties).toMatchObject({
        trace_id: parent.traceId,
        parent_span_id: parent.spanId,
      });
    } finally {
      i.end();
      context.disable();
    }
  },
);
