import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  aiContext,
  aiInteraction,
  aiTask,
  configure,
  flush,
  Interaction,
  startInteraction,
  type ErrorInfo,
} from '../src/index.ts';
import { reportError, RudderStackAiError, safe } from '../src/core/debug.ts';
import { buildInterceptor, type InterceptorSpec } from '../src/internal/intercept.ts';
import { captureWarnings, setup } from './helpers.ts';

const SECRET = 'sk-live-0123456789abcdef';

afterEach(() => {
  vi.restoreAllMocks();
  vi.useRealTimers();
});

describe('onError', () => {
  it('gets the error with its kind and where, at most once per kind per minute', () => {
    vi.useFakeTimers();
    const calls: Array<[unknown, ErrorInfo]> = [];
    setup({ onError: (error, info) => calls.push([error, info]) });
    const boom = new Error(SECRET);
    reportError('internal', 'test', boom);
    reportError('internal', 'test', new Error('second'));
    reportError('user_callback', 'redact', boom);
    expect(calls).toEqual([
      [boom, { kind: 'internal', where: 'test' }],
      [boom, { kind: 'user_callback', where: 'redact' }],
    ]);
    vi.advanceTimersByTime(60_000);
    reportError('internal', 'again', boom);
    expect(calls.at(-1)?.[1]).toEqual({ kind: 'internal', where: 'again' });
  });

  it('ignores a hook that throws', async () => {
    setup({
      onError: () => {
        throw new Error('hook down');
      },
    });
    const warnings = await captureWarnings(() => reportError('internal', 'test', new Error('x')));
    expect(warnings).toEqual([]);
  });

  it('warns once per kind by default, never with the error message', async () => {
    setup();
    const warnings = await captureWarnings(() => {
      reportError('internal', 'end', new TypeError(SECRET));
      reportError('internal', 'end', new TypeError(SECRET));
      reportError('user_callback', 'redact', new Error(SECRET));
      reportError('limit_reached', 'maxOpenInteractions', new RudderStackAiError('cap of 1'));
    });
    expect(warnings).toHaveLength(3);
    expect(warnings.join('\n')).not.toContain(SECRET);
    expect(warnings[0]).toContain('end failed (TypeError) [internal]');
    expect(warnings[2]).toContain('cap of 1 [limit_reached]');
  });

  it('rejects a non-function hook', () => {
    expect(() => configure({ onError: 'x' as never })).toThrow(TypeError);
  });

  it('safe() reports what it swallowed as internal', () => {
    const calls: ErrorInfo[] = [];
    setup({ onError: (_e, info) => calls.push(info) });
    expect(
      safe(() => {
        throw new Error('x');
      }, 'somewhere'),
    ).toBeUndefined();
    expect(calls).toEqual([{ kind: 'internal', where: 'somewhere' }]);
  });
});

describe('the public API never throws into host code', () => {
  it('constructs an interaction from a BigInt or cyclic surface without the surface', () => {
    const analytics = setup();
    const cyclic: Record<string, unknown> = {};
    cyclic.self = cyclic;
    for (const surface of [10n, cyclic]) {
      const interaction = new Interaction({ surface: surface as never, userId: 'u' });
      expect(interaction.surface).toBeUndefined();
      interaction.end();
    }
    expect(analytics.named('ai_response_received')).toHaveLength(2);
  });

  it('ends with a BigInt status or throwing extra properties and still sends the answer', () => {
    const analytics = setup();
    startInteraction({ userId: 'u' }).end({ status: 10n as never });
    const extras = Object.defineProperty({}, 'boom', {
      enumerable: true,
      get() {
        throw new Error(SECRET);
      },
    });
    startInteraction({ userId: 'u' }).end({ extraProperties: extras });
    const answers = analytics.named('ai_response_received');
    expect(answers.map((e) => e.properties.response_status)).toEqual(['success', 'success']);
  });

  it('drops a call with a non-string model instead of throwing', () => {
    const calls: ErrorInfo[] = [];
    const analytics = setup({ onError: (_e, info) => calls.push(info) });
    const interaction = startInteraction({ userId: 'u' });
    expect(() =>
      interaction.recordCall({ provider: 'openai', model: 42 as never, inputTokens: 1 }),
    ).not.toThrow();
    expect(() => interaction.recordToolCall(1, [{ id: 'a', name: 42 as never }])).not.toThrow();
    expect(() => interaction.recordToolResult('a', null as never)).not.toThrow();
    interaction.end();
    expect(analytics.response().response_status).toBe('success');
  });

  it('rethrows the user error even when ending the interaction fails', async () => {
    setup();
    vi.spyOn(Interaction.prototype, 'end').mockImplementation(() => {
      throw new Error('sdk bug');
    });
    const mine = new Error('mine');
    await expect(
      aiInteraction({ userId: 'u' }, () => {
        throw mine;
      }),
    ).rejects.toBe(mine);
    await expect(aiInteraction({ userId: 'u' }, () => 'ok')).resolves.toBe('ok');
  });

  it('rethrows the source error from a bound stream even when ending fails', async () => {
    setup();
    const mine = new Error('mine');
    async function* source(): AsyncGenerator<string> {
      yield 'a';
      throw mine;
    }
    const interaction = startInteraction({ userId: 'u' });
    vi.spyOn(interaction, 'end').mockImplementation(() => {
      throw new Error('sdk bug');
    });
    const read = async (): Promise<void> => {
      for await (const _ of interaction.bind(source())) {
        // drain
      }
    };
    await expect(read()).rejects.toBe(mine);
    const done = startInteraction({ userId: 'u' });
    vi.spyOn(done, 'end').mockImplementation(() => {
      throw new Error('sdk bug');
    });
    const chunks: string[] = [];
    for await (const chunk of done.bind(
      (async function* () {
        yield 'x';
      })(),
    ))
      chunks.push(chunk);
    expect(chunks).toEqual(['x']);
  });

  it('never prints a classifier or evaluator error message', async () => {
    const analytics = setup({
      captureContent: true,
      classifier: {
        classify: () => {
          throw new Error(SECRET);
        },
      },
      evaluator: () => {
        throw new Error(SECRET);
      },
    });
    const warnings = await captureWarnings(async () => {
      await aiInteraction({ userId: 'u', promptText: 'hi' }, (i) => {
        i.recordCall({ provider: 'openai', model: 'gpt-4o-mini' });
      });
      await flush({ timeoutMs: 1000 });
    });
    expect(analytics.named('ai_response_received')).toHaveLength(1);
    expect(warnings.join('\n')).toContain('failed (Error) [user_callback]');
    expect(warnings.join('\n')).not.toContain(SECRET);
  });

  it('reports a redact hook that throws as user_callback', async () => {
    const calls: ErrorInfo[] = [];
    setup({
      captureContent: true,
      onError: (_e, info) => calls.push(info),
      redact: () => {
        throw new Error(SECRET);
      },
    });
    await aiInteraction({ userId: 'u', promptText: 'hi' }, () => undefined);
    expect(calls).toContainEqual({ kind: 'user_callback', where: 'redact' });
  });

  it('runs the aiContext callback even when the context cannot be read', () => {
    setup();
    const bad = Object.defineProperty({}, 'userId', {
      enumerable: true,
      get() {
        throw new Error(SECRET);
      },
    });
    expect(aiContext(bad, () => 'ran')).toBe('ran');
  });

  it('returns the aiTask result even when its auto-flush fails', async () => {
    setup();
    vi.spyOn(Interaction.prototype, 'classification').mockRejectedValue(new Error('sdk bug'));
    await expect(aiTask('job', {}, () => 'done')).resolves.toBe('done');
    const mine = new Error('mine');
    await expect(
      aiTask('job', {}, () => {
        throw mine;
      }),
    ).rejects.toBe(mine);
  });
});

describe('provider wrappers (intercept)', () => {
  const spec = (over: Partial<InterceptorSpec> = {}): InterceptorSpec => ({
    provider: 'openai',
    integration: 'openai',
    analytics: undefined,
    onResponse: () => true,
    makeObserver: () => ({ onChunk: () => true, finish: () => undefined }),
    ...over,
  });

  it('sends the request untracked when SDK work before it throws', async () => {
    setup();
    vi.spyOn(Interaction.prototype, 'keepMessages').mockImplementation(() => {
      throw new Error('sdk bug');
    });
    const original = vi.fn(async () => 'answer');
    const create = buildInterceptor(spec())(original);
    await expect(
      aiInteraction({ userId: 'u' }, () => create({ model: 'm', messages: [] })),
    ).resolves.toBe('answer');
    expect(original).toHaveBeenCalledOnce();
  });

  it('rethrows the provider error when recording the failure throws', async () => {
    setup();
    vi.spyOn(Interaction.prototype, 'streamOpened').mockImplementation(() => () => {
      throw new Error('sdk bug');
    });
    const providerError = Object.assign(new Error('rate limited'), { status: 429 });
    const sync = buildInterceptor(spec())(() => {
      throw providerError;
    });
    const async = buildInterceptor(spec())(() => Promise.reject(providerError));
    await aiInteraction({ userId: 'u' }, async () => {
      expect(() => sync({ model: 'm', stream: true })).toThrow(providerError);
      await expect(async({ model: 'm', stream: true })).rejects.toBe(providerError);
    });
  });

  it('rethrows an unreadable provider error unchanged from a fallback request', async () => {
    setup();
    const providerError = Object.defineProperty({ status: 400 }, 'message', {
      get() {
        throw new Error('sdk bug');
      },
    });
    const apiPromise = () => {
      // eslint-disable-next-line @typescript-eslint/prefer-promise-reject-errors -- an unreadable provider error on purpose
      const responsePromise = Promise.reject(providerError);
      responsePromise.catch(() => undefined);
      return {
        responsePromise,
        // Lazy, as the SDKs' APIPromise: nothing runs until it is awaited.
        _thenUnwrap: (fn: (d: unknown) => unknown) => ({
          then: (ok?: (v: unknown) => unknown, ko?: (e: unknown) => unknown) =>
            responsePromise.then(fn).then(ok, ko),
        }),
      };
    };
    const create = buildInterceptor(
      spec({
        prepareStream: (params) => ({
          params: { ...params, extra: true },
          state: undefined,
          fallback: { params, state: undefined, accepted: () => undefined, names: ['extra'] },
        }),
      }),
    )(apiPromise);
    await aiInteraction({ userId: 'u' }, async () => {
      await expect(
        Promise.resolve(create({ model: 'm', stream: true }) as PromiseLike<unknown>),
      ).rejects.toBe(providerError);
    });
  });
});
