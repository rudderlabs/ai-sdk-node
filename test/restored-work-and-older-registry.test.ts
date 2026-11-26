import { RunnableLambda } from '@langchain/core/runnables';
import { afterEach, describe, expect, it } from 'vitest';
import {
  aiContext,
  aiTask,
  configure,
  currentContext,
  flush,
  startInteraction,
  type PausedInteraction,
} from '../src/index.ts';
import { interactionOwners, state } from '../src/core/state.ts';
import { RudderStackCallbackHandler } from '../src/langchain/index.ts';
import { wrapOpenAI } from '../src/openai/index.ts';
import { setup } from './helpers.ts';

const json = (value: unknown): PausedInteraction =>
  JSON.parse(JSON.stringify(value)) as PausedInteraction;
const tick = () => new Promise<void>((r) => setImmediate(r));

describe('a wrapped call in flight across a pause and restore', () => {
  const create = (gate: Promise<void>, stream: boolean) =>
    wrapOpenAI({
      chat: {
        completions: {
          create: async () => {
            await gate;
            if (!stream)
              return {
                id: 'r1',
                model: 'm',
                choices: [{ message: { content: 'hi' }, finish_reason: 'stop' }],
                usage: { prompt_tokens: 3, completion_tokens: 2 },
              };
            return (async function* () {
              yield { id: 'r1', model: 'm', choices: [{ delta: { content: 'hi' } }] };
              yield {
                id: 'r1',
                model: 'm',
                choices: [{ delta: {}, finish_reason: 'stop' }],
                usage: { prompt_tokens: 3, completion_tokens: 2 },
              };
            })();
          },
        },
      },
    });

  it.each([
    { mode: 'json', stream: false },
    { mode: 'json', stream: true },
    { mode: 'inproc', stream: false },
    { mode: 'inproc', stream: true },
  ])('emits its span and leaves nothing pending: %j', async ({ mode, stream }) => {
    const a = setup({ emitLlmCalls: true, emitSpans: true, captureContent: true });
    let release!: () => void;
    const client = create(new Promise<void>((r) => (release = r)), stream);
    const orig = startInteraction({ userId: 'u' });
    const pending = orig.run(async () => {
      const res = await (
        client.chat.completions as unknown as {
          create: (body: unknown) => Promise<unknown>;
        }
      ).create({
        model: 'm',
        messages: [{ role: 'user', content: 'q' }],
        ...(stream ? { stream: true } : {}),
      });
      if (stream) {
        let chunks = 0;
        for await (const _ of res as AsyncIterable<unknown>) chunks += _ === undefined ? 0 : 1;
        expect(chunks).toBe(2);
      }
    });
    await tick();
    const snap = orig.pause();
    const restored =
      mode === 'json' ? startInteraction({ resume: json(snap) }) : (orig.resume(), orig);
    release();
    await pending;
    await flush();
    restored.end();
    await flush();
    expect(a.events.filter((e) => e.event === 'ai_otel_span')).toHaveLength(1);
    expect(state.pendingWrapperSpans.size).toBe(0);
  });
});

describe('aiTask in work queued before a restore acts as the system', () => {
  const run = async (mode: 'json' | 'inproc' | 'none', extra?: 'context') => {
    const a = setup();
    let go!: () => void;
    const gate = new Promise<void>((r) => (go = r));
    const orig = startInteraction({ userId: 'restored-user', anonymousId: 'anon' });
    const seen: Array<{ userId: string | undefined; anonymousId: string | undefined }> = [];
    const body = async () => {
      await aiTask('t', {}, async () => {
        seen.push({ userId: currentContext()?.userId, anonymousId: currentContext()?.anonymousId });
      });
    };
    const work = orig.run(async () => {
      await gate;
      await (extra === 'context' ? aiContext({ userId: 'ctx-user' }, body) : body());
    });
    await tick();
    let end = orig;
    if (mode !== 'none') {
      const snap = orig.pause();
      end = mode === 'json' ? startInteraction({ resume: json(snap) }) : (orig.resume(), orig);
    }
    go();
    await work;
    end.end();
    await flush();
    const answers = a.events
      .filter((e) => e.event === 'ai_response_received')
      .map((e) => `${e.userId ?? 'null'}:${String(e.properties.trigger)}`);
    return { seen, answers };
  };

  it.each(['json', 'inproc', 'none'] as const)('mode %s', async (mode) => {
    const { seen, answers } = await run(mode);
    expect(seen).toEqual([{ userId: undefined, anonymousId: undefined }]);
    expect(answers).toContain('null:system');
    expect(answers).not.toContain('restored-user:system');
  });

  it('keeps the task anonymous when aiContext wraps it, before and after a restore', async () => {
    for (const mode of ['none', 'json'] as const) {
      const { seen } = await run(mode, 'context');
      expect(seen).toEqual([{ userId: undefined, anonymousId: undefined }]);
    }
  });
});

describe('an older SDK copy created the shared registry first', () => {
  interface Reg {
    pause?: unknown;
    slotOf?: unknown;
  }
  const reg = interactionOwners as unknown as Reg;
  afterEach(() => {
    delete reg.pause;
    delete reg.slotOf;
  });
  const without = (missing: Array<'pause' | 'slotOf'>) => {
    for (const key of missing)
      Object.defineProperty(reg, key, { value: undefined, configurable: true });
  };

  it.each([['pause'], ['slotOf'], ['pause', 'slotOf']] as const)(
    'pause() still returns a snapshot and resume works without %s',
    (...missing) => {
      setup();
      without([...missing]);
      const i = startInteraction({ userId: 'u' });
      const snap = i.pause();
      expect(snap).toBeDefined();
      expect(i.pause()).toBeDefined();
      i.resume();
      const restored = startInteraction({ resume: json(snap) });
      expect(restored.id).toBe(i.id);
      restored.end();
      i.end();
    },
  );

  it.each([['pause'], ['slotOf'], ['pause', 'slotOf']] as const)(
    'a handler-owned LangChain run delivers its events without %s',
    async (...missing) => {
      const a = setup({ emitLlmCalls: true });
      const errors: string[] = [];
      configure({ onError: (_e: unknown, info) => errors.push(String(info?.where)) });
      without([...missing]);
      const handler = new RudderStackCallbackHandler();
      await RunnableLambda.from(async () => 'x').invoke('hi', {
        callbacks: [handler],
        runName: 'r',
      });
      await flush();
      expect(a.events.map((e) => e.event)).toEqual([
        'ai_user_prompt_created',
        'ai_response_received',
      ]);
      expect(errors).toEqual([]);
    },
  );
});
