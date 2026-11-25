// Shared with the Python and Go SDKs: the same options, free text and an exception.
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { startInteraction, trackAction } from '../src/index.ts';
import { FakeAnalytics, setup } from './helpers.ts';

const methods = ['debug', 'warn', 'error', 'log', 'info', 'trace'] as const;
const options: Record<string, (bad: never) => unknown> = {
  'invalid surface': (bad) => startInteraction({ userId: 'u', surface: bad }).end(),
  'invalid confidence': (bad) => {
    startInteraction({ userId: 'u' }).setConfidence(bad);
  },
  'invalid status': (bad) => startInteraction({ userId: 'u' }).end({ status: bad }),
  'invalid pause reason': (bad) => {
    startInteraction({ userId: 'u' }).end({ status: 'paused', pauseReason: bad });
    startInteraction({ userId: 'u' }).pause({ reason: bad });
  },
  'invalid block reason': (bad) =>
    startInteraction({ userId: 'u' }).end({ status: 'blocked', blockReason: bad }),
  'non-standard action_type': (bad) => {
    // Its own client: a non-standard action_type is sent, outside the spec's conformance check.
    trackAction({
      analytics: new FakeAnalytics(),
      actionType: bad,
      interactionId: 'i',
      conversationId: 'c',
    });
  },
};

beforeEach(() => {
  setup();
  vi.stubEnv('RUDDERSTACK_AI_DEBUG', '1'); // repeats log at debug level
  for (const method of methods) vi.spyOn(console, method).mockImplementation(() => undefined);
});
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
});

it.each(Object.entries(options))('%s is logged by type only', (option, run) => {
  for (const bad of ['my order 8812 never arrived', new Error('card 4111 1111 1111 1111 declined')])
    run(bad as never);
  const calls = methods.flatMap((method) => vi.mocked(console[method]).mock.calls).flat();
  const text = calls.map(String).join('\n');
  expect(text).toContain(option);
  expect(text).not.toContain('8812');
  expect(text).not.toContain('4111');
});

it('drops an action whose action_type is not a string', () => {
  const analytics = new FakeAnalytics();
  trackAction({
    analytics,
    actionType: new Error('card 4111 declined') as never,
    interactionId: 'i',
    conversationId: 'c',
  });
  expect(analytics.events).toEqual([]);
  expect(vi.mocked(console.warn).mock.calls.flat().join()).toContain(
    'action_type of type Error is not a string',
  );
});
