// The full-queue check reads the client's own `queue` and `maxInternalQueueSize`; these fail if a
// supported @rudderstack/rudder-sdk-node release stops exposing them or stops dropping on them.
import { createRequire } from 'node:module';
import { afterEach, describe, expect, it, vi } from 'vitest';
import Lowest from 'rudder-sdk-node-3-0-16';
// Its own alias: CI's peer jobs swap @rudderstack/rudder-sdk-node for other versions.
import Highest from 'rudder-sdk-node-3-1-1';
import { span, startInteraction } from '../src/index.ts';
import { setup, unlimitedErrors } from './helpers.ts';

const require = createRequire(import.meta.url);
const NEVER = 2_000_000_000;

afterEach(() => {
  vi.useRealTimers();
});

describe.each([
  ['3.0.16', 'rudder-sdk-node-3-0-16', Lowest],
  ['3.1.1', 'rudder-sdk-node-3-1-1', Highest],
] as const)('real client %s', (version, pkg, Client) => {
  it('is the pinned release', () => {
    expect((require(`${pkg}/package.json`) as { version: string }).version).toBe(version);
  });

  it('reports each event its full queue refuses, and only those', () => {
    const client = new Client('KEY', {
      dataPlaneUrl: 'http://127.0.0.1:9',
      maxInternalQueueSize: 2,
      flushAt: NEVER,
      flushInterval: NEVER,
      retryCount: 0,
      logLevel: 'none',
      errorHandler: () => {},
    });
    const probe = client as unknown as { queue: unknown; maxInternalQueueSize: unknown };
    try {
      expect(Array.isArray(probe.queue)).toBe(true);
      expect(typeof probe.maxInternalQueueSize).toBe('number');
      expect(probe.maxInternalQueueSize).toBe(2);
      // The client flushes its first event at once, whatever flushAt says; that one leaves the queue.
      (client as unknown as { track(m: object): void }).track({ userId: 'u', event: 'prime' });
      expect((probe.queue as unknown[]).length).toBe(0);
      const { reports, onError } = unlimitedErrors();
      setup({ analytics: client, emitSpans: true, onError });
      for (let n = 0; n < 3; n++)
        startInteraction({ userId: 'u', promptText: 'hello' }).end({ responseText: 'answer' });
      span({ name: 's', operation: 'execute_tool' }, () => undefined);
      expect((probe.queue as unknown[]).length).toBe(2);
      // Six interaction events and one span past a queue of two: the first two are accepted.
      expect(reports.map((r) => r.info)).toEqual(
        Array(5).fill({ kind: 'limit_reached', where: 'track' }),
      );
    } finally {
      const timers = client as unknown as { flushTimer?: NodeJS.Timeout; timer?: NodeJS.Timeout };
      clearTimeout(timers.flushTimer);
      clearTimeout(timers.timer);
    }
  });
});
