// Shared with the Python and Go SDKs: the RudderStack client's own log never shows an app value.
import Analytics from '@rudderstack/rudder-sdk-node';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { restBound } from '../src/core/emit.ts';
import { configure, startInteraction, trackAction } from '../src/index.ts';
import { setup } from './helpers.ts';

const SECRET = 'my order 8812 never arrived';
const methods = ['debug', 'warn', 'error', 'log', 'info', 'trace'] as const;
let sent: unknown[];

const oversized: Record<string, () => unknown> = {
  action_details: () => {
    trackAction({
      actionType: 'feedback_given',
      interactionId: 'i',
      conversationId: 'c',
      actionDetails: { notes: SECRET.repeat(1500) },
    });
  },
  context: () =>
    startInteraction({ userId: 'u', context: { traits: { bio: SECRET.repeat(1500) } } }).end(),
  'user ID': () => {
    trackAction({
      actionType: 'copied_response',
      interactionId: 'i',
      conversationId: 'c',
      userId: SECRET.repeat(1300),
    });
  },
  'prompt text and context': () =>
    startInteraction({
      userId: 'u',
      promptText: SECRET.repeat(1100),
      context: { traits: { plan: SECRET.repeat(120) } },
    }).end(),
};

// Trimmed and sent, or dropped: what each case's event comes to.
const outcomes: Record<string, [string, 'sent' | 'dropped']> = {
  action_details: ['ai_user_action', 'dropped'], // nothing in it the SDK may trim
  context: ['ai_response_received', 'sent'], // without the app's context
  'user ID': ['ai_user_action', 'dropped'],
  'prompt text and context': ['ai_user_prompt_created', 'sent'], // without prompt_text
};

beforeEach(() => {
  setup();
  const analytics = new Analytics('WRITE_KEY', {
    dataPlaneUrl: 'http://127.0.0.1:1',
    flushAt: 1000,
    flushInterval: 3_600_000,
  });
  const track = analytics.track.bind(analytics);
  sent = [];
  analytics.track = (message: Parameters<typeof track>[0]) => {
    sent.push(JSON.parse(JSON.stringify(message)));
    return track(message);
  };
  configure({ analytics, captureContent: true });
  vi.stubEnv('RUDDERSTACK_AI_DEBUG', '1');
  for (const method of methods) vi.spyOn(console, method).mockImplementation(() => undefined);
});
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
});

it.each(Object.entries(oversized))(
  'an oversized event never reaches the client log: %s',
  (name, run) => {
    run();
    const text = methods
      .flatMap((method) => vi.mocked(console[method]).mock.calls)
      .flat()
      .map((arg) => (typeof arg === 'string' ? arg : JSON.stringify(arg)))
      .join('\n');
    expect(text).not.toContain('8812');
    for (const message of sent)
      expect(Buffer.byteLength(JSON.stringify(message))).toBeLessThan(32 * 1024);
    const [event, outcome] = outcomes[name]!;
    if (outcome === 'sent')
      expect(sent.map((m) => (m as { event: string }).event)).toContain(event);
    else expect(text).toContain(`${event} was over 32 KiB after trimming; dropped it`);
  },
);

it('bounds a message at or above its serialized size', () => {
  const tricky = '<&>"\\\n\u0001 界🙂\ud800'.repeat(50);
  const messages = [
    {
      event: 'e',
      properties: {},
      context: { wrapperLibrary: { name: 'x' } },
      timestamp: new Date(),
    },
    {
      event: tricky,
      userId: tricky,
      anonymousId: tricky,
      properties: {},
      timestamp: new Date(),
      context: {
        traits: { [tricky]: [tricky, 1.2345678901234567e-308, -0, true, null, { n: tricky }] },
        nested: [[[tricky]]],
        wrapperLibrary: { name: 'x' },
      },
    },
  ];
  for (const message of messages)
    expect(restBound(message)).toBeGreaterThanOrEqual(
      Buffer.byteLength(JSON.stringify({ ...message, properties: {} })) - 2,
    );
});
