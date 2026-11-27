// Restoring from a pause snapshot: identity and scope are the snapshot's, while the client, message
// context and disconnect check resolve as for a new run (the restoring options, then the ambient
// aiContext), as in Python and Go. Work still bound to the pre-restore object follows the restored run.
import Analytics from '@rudderstack/rudder-sdk-node';
import OpenAI from 'openai';
import { startMockDataPlane, startMockLlmServer } from '@internal/testkit';
import { expect, it } from 'vitest';
import {
  aiContext,
  aiInteraction,
  aiTask,
  configure,
  currentContext,
  currentInteraction,
  startInteraction,
  trackAction,
  type Interaction,
  type PausedInteraction,
  type StartInteractionOptions,
} from '../src/index.ts';
import { withAiContext } from '../src/middleware/index.ts';
import { wrapOpenAI } from '../src/openai/index.ts';
import { checkedClient, setup } from './helpers.ts';

const apis = ['startInteraction', 'aiInteraction', 'aiTask'] as const;
type Api = (typeof apis)[number];
const snapshots = {
  json: (s: PausedInteraction) => JSON.parse(JSON.stringify(s)) as PausedInteraction,
  object: (s: PausedInteraction) => s,
};
const call = { provider: 'openai', model: 'm', inputTokens: 2, outputTokens: 1 };
const privateCall = {
  ...call,
  inputMessages: [{ role: 'user', parts: [{ type: 'text', content: 'owner-private-request' }] }],
};

/** Restores through `api`, runs `work` in the restored run and ends it. */
async function restore(
  api: Api,
  options: StartInteractionOptions,
  work: (i: Interaction) => unknown,
): Promise<void> {
  if (api === 'startInteraction') {
    const restored = startInteraction(options);
    await restored.run(() => work(restored));
    restored.end();
  } else if (api === 'aiInteraction') await aiInteraction(options, work);
  else await aiTask('continued', { ...options, flush: false }, work);
}

const work = (i: Interaction) => i.recordCall(privateCall);

it.each(
  apis.flatMap((api) =>
    (['options', 'aiContext', 'both'] as const).flatMap((source) =>
      (['json', 'object'] as const).map((form) => [api, source, form] as const),
    ),
  ),
)(
  '%s restoration keeps the supplied session and app context (%s, %s snapshot)',
  async (api, source, form) => {
    const a = setup({ emitLlmCalls: true });
    const supplied = Object.freeze({ sessionId: 1700000000000, app: 'owner-app' });
    const original = startInteraction({ userId: 'owner', conversationId: 'c', context: supplied });
    const resume = snapshots[form](original.pause()!);
    a.events.length = 0;
    // Options supplied at restore win over the ambient context.
    const ambient =
      source === 'options' ? undefined : source === 'both' ? { app: 'ambient-app' } : supplied;
    const options = { resume, ...(source === 'aiContext' ? {} : { context: supplied }) };
    await aiContext({ userId: 'restore-caller', context: ambient }, () =>
      restore(api, options, work),
    );
    for (const name of ['ai_response_received', 'ai_llm_response_received']) {
      const event = a.one(name);
      expect(event.context, name).toMatchObject(supplied);
      // Identity stays the snapshot's.
      expect(event.userId, name).toBe('owner');
    }
  },
);

it.each(
  apis.flatMap((api) =>
    (['options', 'aiContext', 'both'] as const).flatMap((source) =>
      [true, false].map((global) => [api, source, global] as const),
    ),
  ),
)(
  '%s restoration reports to the supplied owner client (%s, global client=%s)',
  async (api, source, global) => {
    const foreign = setup({ global, emitLlmCalls: true, captureContent: true });
    const owner = checkedClient();
    const ambientOther = checkedClient();
    const original = aiContext({ analytics: owner }, () =>
      startInteraction({ userId: 'owner-user', accountId: 'owner-tenant', captureContent: true }),
    );
    const resume = JSON.parse(JSON.stringify(original.pause())) as PausedInteraction;
    owner.events.length = 0;
    // Explicit options win over the ambient client, which wins over the global one.
    const ambient = source === 'options' ? undefined : source === 'both' ? ambientOther : owner;
    const options = {
      resume,
      captureContent: true,
      ...(source === 'aiContext' ? {} : { analytics: owner }),
    };
    await aiContext({ analytics: ambient }, () => restore(api, options, work));
    expect(foreign.events).toHaveLength(0);
    expect(ambientOther.events).toHaveLength(0);
    for (const name of ['ai_response_received', 'ai_llm_response_received'])
      expect(owner.named(name), name).toHaveLength(1);
    expect(JSON.stringify(owner.named('ai_llm_response_received'))).toContain(
      'owner-private-request',
    );
  },
);

// Helpers in the restored run use its resolved defaults, as joins do.
it.each(apis.flatMap((api) => (['options', 'aiContext'] as const).map((s) => [api, s] as const)))(
  'helpers in a %s restoration use its resolved client and context (%s)',
  async (api, source) => {
    const foreign = setup();
    const owner = checkedClient();
    const supplied = { sessionId: 1700000000000, app: 'owner-app' };
    const original = startInteraction({ userId: 'owner-user', conversationId: 'c' });
    const resume = JSON.parse(JSON.stringify(original.pause())) as PausedInteraction;
    const values = { analytics: owner, context: supplied };
    const run = () =>
      restore(api, { resume, ...(source === 'options' ? values : {}) }, (i) => {
        expect(currentContext()?.analytics).toBe(owner);
        expect(currentContext()?.context).toEqual(supplied);
        trackAction({ interactionId: i.id, actionType: 'feedback_given' });
      });
    await (source === 'options' ? run() : aiContext(values, run));
    expect(foreign.named('ai_user_action')).toHaveLength(0);
    const action = owner.one('ai_user_action');
    expect(action.userId).toBe('owner-user');
    expect(action.context).toMatchObject(supplied);
  },
);

it('a wrapper client does not override the owner client of a restored run', async () => {
  const foreign = setup({ emitLlmCalls: true });
  const owner = checkedClient();
  const adapter = checkedClient();
  const openai = wrapOpenAI(
    {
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
    },
    { analytics: adapter },
  );
  const original = aiContext({ analytics: owner }, () =>
    startInteraction({ userId: 'owner-user' }),
  );
  const resume = JSON.parse(JSON.stringify(original.pause())) as PausedInteraction;
  await aiContext({ analytics: owner }, () =>
    aiInteraction({ resume }, () => openai.chat.completions.create({ model: 'm', messages: [] })),
  );
  expect(foreign.events).toHaveLength(0);
  expect(adapter.events).toHaveLength(0);
  expect(owner.named('ai_llm_response_received')).toHaveLength(1);
  expect(owner.named('ai_response_received').at(-1)!.properties.llm_call_count).toBe(1);
});

it.each([false, true])(
  'a real client sends a restored owner request only to its owner write key (spans=%s)',
  async (emitSpans) => {
    setup({ emitSpans, emitLlmCalls: true });
    const ownerPlane = await startMockDataPlane();
    const foreignPlane = await startMockDataPlane();
    const llm = await startMockLlmServer();
    const opts = { flushAt: 100, flushInterval: 60_000 };
    const owner = new Analytics('owner-write-key', { dataPlaneUrl: ownerPlane.url, ...opts });
    const foreign = new Analytics('foreign-write-key', { dataPlaneUrl: foreignPlane.url, ...opts });
    const openai = wrapOpenAI(
      new OpenAI({ apiKey: 'test', baseURL: llm.openaiBaseUrl, maxRetries: 0 }),
    );
    configure({ analytics: foreign });
    try {
      const original = aiContext({ analytics: owner }, () =>
        startInteraction({ userId: 'owner-user', accountId: 'owner-tenant', captureContent: true }),
      );
      const resume = JSON.parse(JSON.stringify(original.pause())) as PausedInteraction;
      await owner.flush();
      ownerPlane.events.length = 0;
      await aiContext({ analytics: owner }, () =>
        aiInteraction({ resume, captureContent: true }, () =>
          openai.chat.completions.create({
            model: 'gpt-4o-mini',
            messages: [{ role: 'user', content: 'owner-private-request' }],
          }),
        ),
      );
      await Promise.all([owner.flush(), foreign.flush()]);
      expect(foreignPlane.events).toHaveLength(0);
      const delivered = ownerPlane.events.map((e) => e.event);
      expect(delivered.filter((e) => e === 'ai_response_received')).toHaveLength(1);
      expect(delivered.filter((e) => e === 'ai_llm_response_received')).toHaveLength(1);
      if (emitSpans) expect(delivered).toContain('ai_otel_span');
    } finally {
      configure({ analytics: null });
      await Promise.all([owner.flush(), foreign.flush()]);
      await Promise.all([ownerPlane.close(), foreignPlane.close(), llm.close()]);
    }
  },
);

it.each(['options', 'aiContext'] as const)(
  'work queued in the pre-restore scope follows the restored run with its resolved client and context: %s',
  async (source) => {
    const foreign = setup({ emitLlmCalls: true });
    const first = checkedClient();
    const owner = checkedClient();
    const restoredContext = { sessionId: 1700000000001, app: 'restored-app' };
    const original = aiContext(
      { userId: 'owner-user', analytics: first, context: { sessionId: 1, app: 'first-app' } },
      () => startInteraction({ emitPrompt: false }),
    );
    const gate = Promise.withResolvers<void>();
    const queued = original.run(async () => {
      await gate.promise;
      expect(currentInteraction()).toBe(restored);
      expect(currentContext()?.analytics).toBe(owner);
      expect(currentContext()?.context).toEqual(restoredContext);
      trackAction({ interactionId: original.id, actionType: 'feedback_given' });
      currentInteraction()!.recordCall(call);
    });
    const resume = JSON.parse(JSON.stringify(original.pause())) as PausedInteraction;
    const before = first.events.length;
    const restored =
      source === 'options'
        ? startInteraction({ resume, analytics: owner, context: restoredContext })
        : aiContext({ analytics: owner, context: restoredContext }, () =>
            startInteraction({ resume }),
          );
    gate.resolve();
    await queued;
    restored.end();
    expect(first.events).toHaveLength(before);
    expect(foreign.events).toHaveLength(0);
    for (const name of ['ai_user_action', 'ai_llm_response_received']) {
      const event = owner.one(name);
      expect(event.userId, name).toBe('owner-user');
      expect(event.context, name).toMatchObject(restoredContext);
    }
    expect(owner.named('ai_response_received').at(-1)!.properties.llm_call_count).toBe(1);
  },
);

it.each(apis)('%s restoration in a request reports its client disconnecting', async (api) => {
  const a = setup();
  const original = startInteraction({ userId: 'owner-user' });
  const resume = JSON.parse(JSON.stringify(original.pause())) as PausedInteraction;
  const abort = new AbortController();
  const handler = withAiContext((_request: Request) =>
    restore(api, { resume }, () => abort.abort()),
  );
  await handler(new Request('https://example.com/approve', { signal: abort.signal }));
  expect(a.named('ai_response_received').at(-1)!.properties.client_disconnected).toBe(true);
});
