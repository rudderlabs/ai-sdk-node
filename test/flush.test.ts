import { startMockDataPlane } from '@internal/testkit';
import Analytics from '@rudderstack/rudder-sdk-node';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { rememberClient } from '../src/core/emit.ts';
import { onBeforeExit } from '../src/core/exit.ts';
import { state } from '../src/core/state.ts';
import {
  aiInteraction,
  aiTask,
  configure,
  flush,
  RudderStackAiError,
  shutdown,
  startInteraction,
  type ErrorInfo,
} from '../src/index.ts';
import { captureWarnings, checkedClient, errorReports, setup } from './helpers.ts';

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  // flush() reaches every client the SDK has seen: forget this test's (a hung one would stall the next).
  state.clients.clear();
});

const reports = errorReports;

/** A client like rudder-sdk-node <= 3.0.14: each flush() sends one batch of `flushAt` events. */
function oldClient(flushAt = 2) {
  const sent: unknown[] = [];
  const client = Object.assign(checkedClient(), {
    queue: [] as unknown[],
    flushAt,
    flush: vi.fn(async () => {
      await new Promise((resolve) => setTimeout(resolve, 1));
      sent.push(...client.queue.splice(0, flushAt));
    }),
  });
  const track = client.track.bind(client);
  client.track = (message) => {
    track(message);
    client.queue.push(message);
  };
  return { client, sent };
}

describe('flush()', () => {
  it('drains a client that sends one batch per flush until its queue is empty', async () => {
    const { client, sent } = oldClient(2);
    setup({ analytics: client });
    for (let i = 0; i < 5; i++) await aiInteraction({ userId: 'u' }, () => undefined);
    expect(client.queue.length).toBeGreaterThan(2);
    await expect(flush()).resolves.toBe(true);
    expect(client.queue).toEqual([]);
    expect(sent).toHaveLength(client.events.length);
  });

  it('gives up at one deadline for everything and reports flush_timeout', async () => {
    const { calls, onError } = reports();
    const hung = Object.assign(checkedClient(), { flush: () => new Promise<void>(() => {}) });
    setup({ analytics: hung, onError });
    await aiInteraction({ userId: 'u' }, () => undefined);
    const started = performance.now();
    await expect(flush({ timeoutMs: 50 })).resolves.toBe(false);
    expect(performance.now() - started).toBeLessThan(1000);
    expect(calls).toEqual([{ kind: 'flush_timeout', where: 'flush' }]);
  });
});

describe('shutdown()', () => {
  it('ends open interactions as incomplete with end_reason shutdown, then flushes', async () => {
    const { client } = oldClient(1);
    setup({ analytics: client });
    const open = startInteraction({ userId: 'u' });
    open.recordCall({ provider: 'openai', model: 'gpt-4o-mini', inputTokens: 4 });
    await expect(shutdown()).resolves.toBe(true);
    expect(open.ended).toBe(true);
    expect(client.response()).toMatchObject({
      response_status: 'incomplete',
      end_reason: 'shutdown',
      total_input_tokens: 4,
    });
    expect(client.queue).toEqual([]);
    // Idempotent: nothing left to end, still flushes.
    await expect(shutdown({ timeoutMs: 100 })).resolves.toBe(true);
    expect(client.named('ai_response_received')).toHaveLength(1);
  });

  it('stops new classifications and evaluations, but interactions are still tracked', async () => {
    let classified = 0;
    let evaluated = 0;
    const analytics = setup({
      classifier: {
        classify: () => {
          classified++;
          return { intent: 'x', outcome: 'resolved' };
        },
      },
      evaluator: () => {
        evaluated++;
        return [{ evaluationName: 'e', scoreValue: 1, evaluator: 'code' }];
      },
    });
    await shutdown();
    await aiInteraction({ userId: 'u', promptText: 'hi' }, (i) => i.end({ responseText: 'ok' }));
    await expect(flush()).resolves.toBe(true);
    expect(analytics.named('ai_response_received')).toHaveLength(1);
    expect([classified, evaluated]).toEqual([0, 0]);
  });

  it('never closes the client', async () => {
    const client = Object.assign(checkedClient(), { flush: vi.fn(), close: vi.fn() });
    setup({ analytics: client });
    await shutdown();
    expect(client.close).not.toHaveBeenCalled();
  });
});

/** Clients whose own flush() fails, the three ways a RudderStack client can report it. */
function failingClients() {
  const error = new Error('data plane rejected the batch with Basic SECRET_WRITE_KEY');
  const rejects = Object.assign(checkedClient(), { flush: () => Promise.reject(error) });
  const callsBack = Object.assign(checkedClient(), {
    flush: (cb?: (e?: unknown) => void) => cb?.(error),
  });
  // A callback-style client that only fails through the promise it returns.
  const promiseOnly = Object.assign(checkedClient(), {
    flush: (_cb?: (e?: unknown) => void) => Promise.reject(error),
  });
  return { error, clients: { rejects, callsBack, promiseOnly } };
}

describe("the client's own flush errors", () => {
  const received = () => {
    const seen: [unknown, ErrorInfo][] = [];
    return { seen, onError: (e: unknown, info: ErrorInfo) => seen.push([e, info]) };
  };

  for (const call of ['flush', 'shutdown'] as const) {
    it(`${call}() passes the error, unchanged, to onError as flush_failed and resolves false`, async () => {
      const { error, clients } = failingClients();
      for (const client of Object.values(clients)) {
        state.clients.clear();
        state.shuttingDown = false;
        const { seen, onError } = received();
        setup({ analytics: client, onError });
        await expect((call === 'flush' ? flush : shutdown)({ timeoutMs: 1000 })).resolves.toBe(
          false,
        );
        expect(seen).toEqual([[error, { kind: 'flush_failed', where: 'flush' }]]);
        expect(seen[0]![0]).toBe(error);
      }
    });
  }

  it('reports both flush_timeout and flush_failed when one client fails and another hangs', async () => {
    for (const call of [flush, shutdown]) {
      // fresh clients each time: a client already seen is not remembered again
      const { error, clients } = failingClients();
      const hung = Object.assign(checkedClient(), { flush: () => new Promise<void>(() => {}) });
      state.clients.clear();
      state.shuttingDown = false;
      const { seen, onError } = received();
      setup({ analytics: clients.rejects, onError });
      rememberClient(hung);
      await expect(call({ timeoutMs: 50 })).resolves.toBe(false);
      expect(seen.map(([, info]) => info)).toEqual([
        { kind: 'flush_timeout', where: 'flush' },
        { kind: 'flush_failed', where: 'flush' },
      ]);
      expect(seen[1]![0]).toBe(error);
    }
  });

  it('passes on an error that arrives after the deadline, once', async () => {
    const error = new Error('late');
    const late = () =>
      Object.assign(checkedClient(), {
        flush: () => new Promise<void>((_resolve, reject) => setTimeout(() => reject(error), 100)),
      });
    const { seen, onError } = received();
    state.clients.clear();
    setup({ analytics: late(), onError });
    await expect(flush({ timeoutMs: 20 })).resolves.toBe(false);
    expect(seen.map(([, info]) => info)).toEqual([{ kind: 'flush_timeout', where: 'flush' }]);
    await new Promise((resolve) => setTimeout(resolve, 150));
    expect(seen).toEqual([
      [expect.any(RudderStackAiError), { kind: 'flush_timeout', where: 'flush' }],
      [error, { kind: 'flush_failed', where: 'flush' }],
    ]);
    expect(seen[1]![0]).toBe(error);

    const task = received();
    setup({ global: false, onError: task.onError });
    await expect(
      aiTask('t', { analytics: late(), flush: { timeoutMs: 20 } }, () => 'ok'),
    ).resolves.toBe('ok');
    expect(task.seen.map(([, info]) => info)).toEqual([{ kind: 'flush_timeout', where: 'aiTask' }]);
    await new Promise((resolve) => setTimeout(resolve, 150));
    expect(task.seen.map(([, info]) => info)).toEqual([
      { kind: 'flush_timeout', where: 'aiTask' },
      { kind: 'flush_failed', where: 'aiTask' },
    ]);
    expect(task.seen[1]![0]).toBe(error);
  });

  it('aiTask passes the error on as flush_failed and still returns its result', async () => {
    const { error, clients } = failingClients();
    for (const client of Object.values(clients)) {
      const { seen, onError } = received();
      setup({ global: false, onError });
      await expect(aiTask('t', { analytics: client }, () => 'ok')).resolves.toBe('ok');
      expect(seen).toEqual([[error, { kind: 'flush_failed', where: 'aiTask' }]]);
      expect(seen[0]![0]).toBe(error);
    }
  });

  it('warns once without onError, naming the error type, never its message', async () => {
    const { clients } = failingClients();
    setup({ analytics: clients.rejects, onError: null });
    let result: boolean | undefined;
    const warnings = await captureWarnings(async () => {
      result = await flush({ timeoutMs: 1000 });
    });
    expect(result).toBe(false);
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toContain('flush failed (Error) [flush_failed]');
    expect(warnings[0]).not.toContain('SECRET_WRITE_KEY');
  });

  it('a flush that succeeds reports nothing and resolves true', async () => {
    const { seen, onError } = received();
    setup({ analytics: oldClient(1).client, onError });
    await expect(flush()).resolves.toBe(true);
    expect(seen).toEqual([]);
  });
});

describe('aiTask auto-flush', () => {
  it('waits at most 2 s in total by default, or the task timeoutMs', async () => {
    const hung = Object.assign(checkedClient(), { flush: () => new Promise<void>(() => {}) });
    setup({ analytics: hung });
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    let done = false;
    const task = aiTask('t', {}, () => 'ok').then((v) => {
      done = true;
      return v;
    });
    await vi.advanceTimersByTimeAsync(1999);
    expect(done).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    await expect(task).resolves.toBe('ok');
    let quick = false;
    const short = aiTask('t', { flush: { timeoutMs: 100 } }, () => 'ok').then(() => {
      quick = true;
    });
    await vi.advanceTimersByTimeAsync(100);
    await short;
    expect(quick).toBe(true);
  });

  it('reports flush_timeout when the flush runs out of time, and nothing when it finishes', async () => {
    const { calls, onError } = reports();
    const hung = Object.assign(checkedClient(), { flush: () => new Promise<void>(() => {}) });
    setup({ analytics: hung, onError });
    await expect(aiTask('t', { flush: { timeoutMs: 50 } }, () => 'ok')).resolves.toBe('ok');
    expect(calls).toEqual([{ kind: 'flush_timeout', where: 'aiTask' }]);
    calls.length = 0;
    setup({ analytics: oldClient(1).client, onError });
    await aiTask('t', {}, () => 'ok');
    expect(calls).toEqual([]);
  });
});

describe('flushOnExit', () => {
  it('flushes for at most 2 s on beforeExit, once per batch of new events', async () => {
    const { client } = oldClient(1);
    setup({ analytics: client, flushOnExit: true });
    await aiInteraction({ userId: 'u' }, () => undefined);
    expect(client.queue.length).toBeGreaterThan(0);
    await onBeforeExit();
    expect(client.queue).toEqual([]);
    client.flush.mockClear();
    await onBeforeExit(); // nothing new: the process may exit
    expect(client.flush).not.toHaveBeenCalled();
  });

  it('is registered once, on the first client, and is off with flushOnExit: false', async () => {
    expect(
      process.listeners('beforeExit').filter((l) => l.name === 'rudderstackAiExit'),
    ).toHaveLength(1);
    const { client } = oldClient(1);
    setup({ analytics: client, flushOnExit: false });
    await aiInteraction({ userId: 'u' }, () => undefined);
    await onBeforeExit();
    expect(client.flush).not.toHaveBeenCalled();
  });
});

describe('client version', () => {
  it('warns once, as client_outdated, about a client older than 3.0.15', () => {
    const { calls, onError } = reports();
    setup({ onError });
    state.outdatedClientReported = false;
    rememberClient(Object.assign(checkedClient(), { queue: [] }));
    rememberClient(Object.assign(checkedClient(), { queue: [] }));
    rememberClient(Object.assign(checkedClient(), { queue: [], queueBytes: 0 }));
    expect(calls).toEqual([{ kind: 'client_outdated', where: 'client' }]);
  });
});

describe('burst through @rudderstack/rudder-sdk-node', () => {
  it('tracks 1,300 interactions without re-serialising the queue per event, and flush() delivers all', async () => {
    const dataPlane = await startMockDataPlane();
    const analytics = new Analytics('WRITE_KEY', {
      dataPlaneUrl: dataPlane.url,
      flushAt: 200,
      flushInterval: 60_000,
    });
    try {
      configure({ analytics, captureContent: false });
      // Counts the work, not the time, which varies with the runner: 3.0.14 re-serialised its
      // whole queue on every event, about 1,300 JSON.stringify calls per event here (2.3 s to
      // 9 s), against about 6 now.
      const stringify = vi.spyOn(JSON, 'stringify');
      await Promise.all(
        Array.from({ length: 1300 }, (_, i) =>
          aiInteraction({ userId: `u${String(i)}` }, (interaction) => {
            interaction.recordCall({ provider: 'openai', model: 'gpt-4o-mini', inputTokens: 10 });
          }),
        ),
      );
      const calls = stringify.mock.calls.length;
      stringify.mockRestore();
      expect(calls).toBeLessThan(20 * 2600);
      await expect(flush({ timeoutMs: 20_000 })).resolves.toBe(true);
      expect(dataPlane.events).toHaveLength(2600);
    } finally {
      configure({ analytics: null });
      await dataPlane.close();
    }
  }, 30_000);
});
