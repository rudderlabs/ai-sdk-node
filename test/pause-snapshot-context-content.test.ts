// SDK-6945, SDK-7019: what the shared pause-segments fixture cannot express about the message
// context and pending call content a JSON snapshot carries.
import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { withCallDetails } from '../src/core/interaction.ts';
import { beginWrapperSpan } from '../src/core/span.ts';
import {
  LIBRARY_NAME,
  startInteraction,
  VERSION,
  type Interaction,
  type LlmCall,
  type MessageContext,
  type PausedInteraction,
} from '../src/index.ts';
import { setup, type FakeAnalytics } from './helpers.ts';

const session = JSON.parse(
  readFileSync(new URL('../spec/fixtures/cookies-v3.json', import.meta.url), 'utf8'),
).values.find((v: { name: string }) => v.name === 'session_auto') as {
  raw: string;
  decoded: { id: number };
};
const cookies = { cookies: `rl_session=${session.raw}`, identityFromCookies: true };
const json = (s: PausedInteraction | undefined) =>
  JSON.parse(JSON.stringify(s)) as PausedInteraction;
const span: LlmCall = {
  provider: 'openai',
  model: 'gpt-4.1',
  integration: 'tracing',
  inputTokens: 10,
  startedAt: 100,
  endedAt: 110,
};
const messages = (text: string) => [{ role: 'user', parts: [{ type: 'text', content: text }] }];
const CONTENT_KEYS = ['input_messages', 'input_truncated', 'output_text', 'output_tool_calls'];

/** Pauses, recording `report` while the paused response is delivered: its call event waits. */
function pauseWithPending(a: FakeAnalytics, i: Interaction, report: () => void) {
  const track = a.track.bind(a);
  a.track = (message) => {
    track(message);
    if (message.event !== 'ai_response_received') return;
    a.track = track;
    report();
  };
  return i.pause();
}

/** The app part of an event's message context. */
const appContext = (message: { context: MessageContext } | undefined): MessageContext => {
  const { wrapperLibrary: _sdk, ...rest } = message?.context ?? {};
  return rest;
};

describe('snapshot message context', () => {
  it('never writes or restores the keys the SDK sets itself', () => {
    const a = setup();
    const i = startInteraction({
      userId: 'u',
      context: { app_key: 'a', library: { name: 'core' }, wrapperLibrary: { name: 'outer' } },
    });
    const s = json(i.pause());
    expect(s.context).toEqual({ app_key: 'a' });
    const old = {
      ...s,
      context: {
        app_key: 'a',
        library: { name: 'old-core' },
        wrapperLibrary: { name: LIBRARY_NAME, version: '0.1.0', specVersion: '0.1.0' },
      },
    };
    startInteraction({ resume: old }).end();
    const sent = a.named('ai_response_received').at(-1)!.context;
    expect(appContext({ context: sent })).toEqual({ app_key: 'a' });
    expect(sent.wrapperLibrary).toEqual({
      name: LIBRARY_NAME,
      version: VERSION,
      specVersion: expect.any(String),
      integration: 'manual',
    });
  });

  const cycle: Record<string, unknown> = { k: 'a' };
  cycle.self = cycle;
  it.each([
    ['a Date', { at: new Date(0) }, { at: '1970-01-01T00:00:00.000Z' }],
    ['a toJSON', { v: { toJSON: (key: string) => `json:${key}` } }, { v: 'json:v' }],
    ['undefined and functions', { u: undefined, f: () => 1, k: 'a' }, { k: 'a' }],
    ['a BigInt', { n: 1n, k: 'a' }, undefined],
    ['a cycle', cycle, undefined],
  ])('holds a context with %s as its events send it', (_name, context, want) => {
    const a = setup();
    const i = startInteraction({ userId: 'u', context });
    const snapshot = i.pause()!;
    const text = JSON.stringify(snapshot);
    expect(snapshot.context).toEqual(want);
    expect(appContext(a.one('ai_response_received'))).toEqual(want ?? {});
    startInteraction({ resume: JSON.parse(text) as PausedInteraction }).end();
    expect(appContext(a.named('ai_response_received').at(-1))).toEqual(want ?? {});
  });

  // `{"big":""}` is 10 bytes: one byte under the 32,768-byte bound is written, at it is left out.
  it.each([
    [32_767, true],
    [32_768, false],
  ])('writes a context of %i JSON bytes: %s', (bytes, written) => {
    setup();
    const context = { big: 'x'.repeat(bytes - 10) };
    expect(Buffer.byteLength(JSON.stringify(context))).toBe(bytes);
    const snapshot = startInteraction({ userId: 'u', context }).pause()!;
    expect(snapshot.context).toEqual(written ? context : undefined);
  });

  it('is a detached copy of the app context', () => {
    setup();
    const context: MessageContext = { app_key: 'a', nested: { page: 'p1' } };
    const i = startInteraction({ userId: 'u', context });
    const snapshot = i.pause()!;
    context.app_key = 'changed';
    (context.nested as Record<string, unknown>).page = 'changed';
    expect(snapshot.context).toEqual({ app_key: 'a', nested: { page: 'p1' } });
  });

  it('carries context and session through a second JSON restore', () => {
    const a = setup();
    const first = startInteraction({ userId: 'u', context: { app_key: 'a' }, ...cookies });
    const second = startInteraction({ resume: json(first.pause()), context: { request: 'r1' } });
    const s = json(second.pause());
    expect(s).toMatchObject({
      context: { app_key: 'a', request: 'r1' },
      session_id: session.decoded.id,
    });
    startInteraction({ resume: s }).end();
    expect(a.named('ai_response_received').map((e) => appContext(e))).toEqual([
      { app_key: 'a', sessionId: session.decoded.id },
      { app_key: 'a', request: 'r1', sessionId: session.decoded.id },
      { app_key: 'a', request: 'r1', sessionId: session.decoded.id },
    ]);
  });

  it('restores a snapshot without the keys exactly as before', () => {
    const a = setup({ emitLlmCalls: true, captureContent: true });
    const i = startInteraction({ userId: 'u', context: { app_key: 'a' }, ...cookies });
    const s = json(
      pauseWithPending(a, i, () => i.recordCall({ ...span, outputText: 'answer' })),
    ) as unknown as Record<string, unknown>;
    Reflect.deleteProperty(s, 'context');
    Reflect.deleteProperty(s, 'session_id');
    const pending = (s.pending_calls as Array<Record<string, unknown>>)[0]!;
    for (const key of CONTENT_KEYS) Reflect.deleteProperty(pending, key);
    const context = { request: 'r1' };
    const restored = startInteraction({
      resume: s as unknown as PausedInteraction,
      context,
      ...cookies,
    });
    // The restoring call's own context object, as before.
    expect(restored.spanMessageContext).toBe(context);
    restored.end();
    expect(appContext(a.named('ai_response_received').at(-1))).toEqual({ request: 'r1' });
    const event = a.one('ai_llm_response_received');
    expect(appContext(event)).toEqual({ request: 'r1' });
    for (const key of CONTENT_KEYS) expect(event.properties).not.toHaveProperty(key);
    expect(event.properties).toMatchObject({ input_tokens: 10 });
  });
});

describe('snapshot pending call content', () => {
  it('carries input_truncated through a JSON restore', () => {
    const a = setup({ emitLlmCalls: true, captureContent: true });
    const i = startInteraction({ userId: 'u' });
    const s = json(
      pauseWithPending(a, i, () =>
        i.recordCall({ ...span, inputMessages: messages('x'.repeat(32_001)) }),
      ),
    );
    expect(s.pending_calls).toHaveLength(1);
    const pending = s.pending_calls![0]!;
    expect(pending).toMatchObject({ call_event_pending: true, input_truncated: true });
    // Small messages: the flag the event sends is the snapshot's, not the event fit's.
    pending.input_messages = messages('short');
    startInteraction({ resume: s }).end();
    expect(a.one('ai_llm_response_received').properties).toMatchObject({
      input_messages: messages('short'),
      input_truncated: true,
    });
  });

  it('is not masked again on restore', () => {
    let masked = 0;
    const a = setup({
      emitLlmCalls: true,
      captureContent: true,
      redact: (text) => {
        masked++;
        return text;
      },
    });
    const i = startInteraction({ userId: 'u' });
    const s = json(pauseWithPending(a, i, () => i.recordCall({ ...span, outputText: 'answer' })));
    expect(s.pending_calls![0]).toMatchObject({ output_text: 'answer' });
    masked = 0;
    startInteraction({ resume: s }).end();
    expect(a.one('ai_llm_response_received').properties).toMatchObject({ output_text: 'answer' });
    expect(masked).toBe(0);
  });

  it('writes no content for a call whose event was already sent', () => {
    const a = setup({ emitLlmCalls: true, captureContent: true });
    const i = startInteraction({ userId: 'u' });
    i.recordCall({ ...span, outputText: 'before the pause' });
    // A wrapper call with known usage sends its event at once, even during delivery.
    const s = json(
      pauseWithPending(a, i, () =>
        i.recordCall({ ...span, integration: 'openai', outputText: 'during delivery' }),
      ),
    );
    expect(a.named('ai_llm_response_received').map((e) => e.properties.output_text)).toEqual([
      'before the pause',
      'during delivery',
    ]);
    expect(s.pending_calls).toHaveLength(1);
    expect(s.pending_calls![0]).toMatchObject({ call_event_emitted: true });
    expect(JSON.stringify(s)).not.toContain('before the pause');
    expect(JSON.stringify(s)).not.toContain('during delivery');
  });

  it('writes no content once a restored pending call event is sent', () => {
    const a = setup({ emitLlmCalls: true, captureContent: true });
    const i = startInteraction({ userId: 'u' });
    const s = json(pauseWithPending(a, i, () => i.recordCall({ ...span, outputText: 'answer' })));
    expect(s.pending_calls![0]).toMatchObject({ output_text: 'answer' });
    const restored = startInteraction({ resume: s });
    const again = json(restored.pause());
    expect(a.named('ai_llm_response_received').map((e) => e.properties.output_text)).toEqual([
      'answer',
    ]);
    expect(JSON.stringify(again)).not.toContain('answer');
  });

  it('writes no span-only content', () => {
    const a = setup({
      emitLlmCalls: true,
      emitSpans: true,
      captureContent: { spans: { messages: true } },
    });
    const i = startInteraction({ userId: 'u' });
    const s = json(
      pauseWithPending(a, i, () =>
        withCallDetails(
          { wrapperSpan: beginWrapperSpan(i, Date.now(), { provider: 'openai', model: 'm' }) },
          () =>
            // From a span, so its call event waits for a twin.
            i.recordCall({
              ...span,
              inputMessages: messages('span secret'),
              outputText: 'span answer',
            }),
        ),
      ),
    );
    // The span carried the content, so the call held it.
    expect(JSON.stringify(a.named('ai_otel_span'))).toContain('span secret');
    expect(s.pending_calls).toHaveLength(1);
    expect(s.pending_calls![0]).toMatchObject({ call_event_pending: true });
    for (const key of CONTENT_KEYS) expect(s.pending_calls![0]).not.toHaveProperty(key);
    expect(JSON.stringify(s)).not.toContain('span secret');
    expect(JSON.stringify(s)).not.toContain('span answer');
  });
});
