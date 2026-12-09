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
  it('never restores library, and nests an outer wrapperLibrary as in process', () => {
    const a = setup();
    const context = {
      app_key: 'a',
      library: { name: 'core' },
      wrapperLibrary: { name: 'outer-sdk' },
    };
    const i = startInteraction({ userId: 'u', context });
    const s = json(i.pause());
    expect(s.context).toEqual({ app_key: 'a', wrapperLibrary: { name: 'outer-sdk' } });
    const old = { ...s, context: { ...s.context, library: { name: 'old-core' } } };
    startInteraction({ resume: old }).end();
    const [inProcess, restored] = a.named('ai_response_received').map((e) => e.context);
    expect(restored!.library).toBeUndefined();
    expect(restored!.wrapperLibrary).toEqual({
      name: LIBRARY_NAME,
      version: VERSION,
      specVersion: expect.any(String),
      integration: 'manual',
      wrapperLibrary: { name: 'outer-sdk' },
    });
    expect(restored!.wrapperLibrary).toEqual(inProcess!.wrapperLibrary);
  });

  it('runs no app code on a repeated pause, and takes a fresh form after a resume', () => {
    setup();
    let version = 1;
    let armed: (() => void) | undefined;
    let calls = 0;
    const i = startInteraction({
      userId: 'u',
      context: {
        nested: {
          toJSON() {
            calls++;
            armed?.();
            return { v: version };
          },
        },
      },
    });
    const first = json(i.pause());
    expect(first.context).toEqual({ nested: { v: 1 } });
    const seen = calls;
    armed = () => i.resume();
    version = 2;
    const second = json(i.pause());
    expect(calls).toBe(seen);
    expect(i.paused).toBe(true);
    expect(second.context).toEqual({ nested: { v: 1 } });
    armed = undefined;
    i.resume();
    expect(json(i.pause()).context).toEqual({ nested: { v: 2 } });
  });

  it('holds the form events send: a spread copy, not the instance toJSON', () => {
    const a = setup();
    class Ctx {
      own = 'field';
      toJSON() {
        return { from: 'toJSON' };
      }
    }
    const i = startInteraction({ userId: 'u', context: new Ctx() as unknown as MessageContext });
    const s = json(i.pause());
    expect(appContext(a.one('ai_response_received'))).toEqual({ own: 'field' });
    expect(s.context).toEqual({ own: 'field' });
    startInteraction({ resume: s }).end();
    expect(appContext(a.named('ai_response_received').at(-1))).toEqual({ own: 'field' });
  });

  it('shares nothing with the snapshot object after a restore', () => {
    const a = setup({ emitLlmCalls: true, captureContent: true });
    const i = startInteraction({ userId: 'u', context: { app_key: 'a', nested: { n: 1 } } });
    const s = json(
      pauseWithPending(a, i, () => i.recordCall({ ...span, inputMessages: messages('hi') })),
    );
    const restored = startInteraction({ resume: s });
    s.context!.app_key = 'changed';
    (s.context!.nested as Record<string, unknown>).n = 2;
    (s.pending_calls![0]!.input_messages as Array<{ role: string }>)[0]!.role = 'changed';
    restored.end();
    expect(appContext(a.named('ai_response_received').at(-1))).toEqual({
      app_key: 'a',
      nested: { n: 1 },
    });
    expect(a.one('ai_llm_response_received').properties.input_messages).toEqual(messages('hi'));
  });

  it('keeps the restoring context live over the snapshot keys', () => {
    const a = setup();
    const first = startInteraction({
      userId: 'u',
      context: { shared: 's0', snap: 'x' },
      ...cookies,
    });
    const live: Record<string, unknown> = { shared: 'l0' };
    let reads = 0;
    Object.defineProperty(live, 'getter', {
      enumerable: true,
      get: () => ++reads,
    });
    const i = startInteraction({ resume: json(first.pause()), context: live });
    expect(i.spanMessageContext).toMatchObject({ shared: 'l0', snap: 'x' });
    reads = 0;
    i.pause();
    live.shared = 'l1';
    live.added = 'new';
    i.resume();
    i.pause();
    delete live.shared;
    live.snap = 'live-snap';
    i.resume();
    i.end();
    const sent = a
      .named('ai_response_received')
      .slice(1)
      .map((e) => e.context);
    const sid = session.decoded.id;
    expect(sent.map((c) => ({ ...c, wrapperLibrary: undefined, getter: undefined }))).toEqual(
      [
        { shared: 'l0', snap: 'x', sessionId: sid },
        { shared: 'l1', snap: 'x', added: 'new', sessionId: sid },
        { shared: 's0', snap: 'live-snap', added: 'new', sessionId: sid },
      ].map((c) => ({ ...c, wrapperLibrary: undefined, getter: undefined })),
    );
    // The getter runs afresh for each event, so every event sends a new value.
    const reads_ = sent.map((c) => c.getter as number);
    expect(new Set(reads_).size).toBe(3);
    expect(reads_).toEqual([...reads_].sort((x, y) => x - y));
  });

  const cycle: Record<string, unknown> = { k: 'a' };
  cycle.self = cycle;
  it.each([
    ['a Date', { at: new Date(0) }, { at: '1970-01-01T00:00:00.000Z' }],
    ['a toJSON', { v: { toJSON: (key: string) => `json:${key}` } }, { v: 'json:v' }],
    ['undefined and functions', { u: undefined, f: () => 1, k: 'a' }, { k: 'a' }],
    ['a BigInt', { n: 1n, k: 'a' }, { k: 'a' }],
    ['a cycle', cycle, { k: 'a' }],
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

  it.each([
    ['undefined', undefined],
    ['a function', () => 1],
    ['a symbol', Symbol('s')],
  ])('writes no session_id when the app sets sessionId to %s', (_name, value) => {
    const a = setup();
    const i = startInteraction({ userId: 'u', context: { sessionId: value }, ...cookies });
    const s = json(i.pause());
    expect(s).not.toHaveProperty('session_id');
    startInteraction({ resume: s }).end();
    const [inProcess, restored] = a.named('ai_response_received').map((e) => e.context);
    expect(inProcess).not.toHaveProperty('sessionId');
    expect(restored).not.toHaveProperty('sessionId');
  });

  it('still writes session_id when the app sets a JSON sessionId', () => {
    setup();
    const s = json(
      startInteraction({ userId: 'u', context: { sessionId: 42 }, ...cookies }).pause(),
    );
    expect(s.session_id).toBe(session.decoded.id);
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

describe('snapshot fitted content', () => {
  it('stores the content as the call event sends it, in process and restored', () => {
    const a = setup({ emitLlmCalls: true, captureContent: true });
    const i = startInteraction({ userId: 'u' });
    const big = Array.from({ length: 30 }, (_, n) => ({
      role: n === 0 ? 'system' : 'user',
      parts: [{ type: 'text', content: `${String(n)}:${'x'.repeat(20_000)}` }],
    }));
    const s = json(
      pauseWithPending(a, i, () => i.recordCall({ ...span, inputMessages: big, outputText: 'ok' })),
    );
    const stored = s.pending_calls![0]!;
    expect(JSON.stringify(stored.input_messages).length).toBeLessThan(32_768);
    expect(stored.input_truncated).toBe(true);
    const restored = startInteraction({ resume: s });
    restored.end();
    // In process: the same interaction's own event.
    i.end();
    const [inProcess, afterRestore] = a.named('ai_llm_response_received').map((e) => e.properties);
    expect(JSON.stringify(afterRestore!.input_messages)).toBe(
      JSON.stringify(stored.input_messages),
    );
    expect(afterRestore!.output_text).toBe('ok');
    expect(inProcess).toBeDefined();
    expect(JSON.stringify(inProcess!.input_messages)).toBe(JSON.stringify(stored.input_messages));
  });
});

describe('snapshot content shape', () => {
  const base = { provider: 'openai', model: 'm', call_count: 1, input_tokens: 3 };
  const snap = (key: string, records: Array<Record<string, unknown>>) =>
    ({
      interaction_id: 'bad',
      conversation_id: 'c',
      user_id: 'u',
      trigger: 'user',
      pause_count: 1,
      total_paused_ms: 0,
      paused_at: Date.now(),
      [key]: records,
    }) as unknown as PausedInteraction;
  it('ignores content keys on pending_tools records', () => {
    setup();
    const i = startInteraction({ userId: 'u' });
    i.recordToolCall(1, [{ id: 'tool', name: 'lookup' }]);
    const s = json(i.pause());
    expect(s.pending_tools).toHaveLength(1);
    s.pending_tools![0]!.output_text = 5;
    expect(startInteraction({ resume: s }).id).toBe(s.interaction_id);
  });
  it.each([
    ['a message without parts', { input_messages: [{ role: 'user' }] }],
    ['a part that is not an object', { input_messages: [{ role: 'user', parts: ['x'] }] }],
    ['a tool call with a non-string name', { output_tool_calls: [{ name: 5 }] }],
  ])('rejects %s', (_name, content) => {
    setup();
    const s = snap('pending_calls', [{ ...base, call_event_pending: true, ...content }]);
    expect(startInteraction({ resume: s }).id).not.toBe('bad');
  });
});

describe('restoring context merge', () => {
  const restoreOf = (live: MessageContext) => {
    const first = startInteraction({ userId: 'u', context: { snap: 1 } });
    return startInteraction({ resume: json(first.pause()), context: live });
  };

  it('never throws on a throwing getter in the restoring context', () => {
    const a = setup();
    const live = {
      r: 1,
      get boom(): number {
        throw new Error('boom');
      },
    } as MessageContext;
    const r = restoreOf(live);
    expect(r.run(() => 1)).toBe(1);
    expect(() => r.pause()).not.toThrow();
    r.resume();
    expect(() => r.end()).not.toThrow();
    expect(a.named('ai_response_received').length).toBeGreaterThan(0);
    expect(a.named('ai_response_received').at(-1)).toBeDefined();
  });

  it('sends every event when a snapshot with a context and a session meets a throwing getter', () => {
    const a = setup();
    const first = startInteraction({ userId: 'u', context: { snap: 1 }, ...cookies });
    const s = json(first.pause());
    expect(s.session_id).toBeDefined();
    expect(s.context).toBeDefined();
    const live = {
      r: 1,
      get boom(): number {
        throw new Error('boom');
      },
    } as MessageContext;
    const r = startInteraction({ resume: s, context: live });
    r.run(() => 1);
    r.pause();
    r.resume();
    r.end();
    // the first run's pause, then the restored run's pause and end
    expect(a.named('ai_response_received').length).toBe(3);
  });

  it('reads an app getter no more often than a run that was never restored', () => {
    setup();
    const counted = () => {
      const n = { count: 0 };
      const context = {
        get k() {
          n.count++;
          return 1;
        },
      } as MessageContext;
      return { n, context };
    };
    const measure = (i: Interaction, n: { count: number }) => {
      const out: number[] = [];
      const step = (fn: () => void) => {
        const before = n.count;
        fn();
        out.push(n.count - before);
      };
      step(() => i.run(() => 1));
      step(() => i.pause());
      step(() => i.pause());
      step(() => i.pause());
      step(() => {
        i.resume();
        i.end();
      });
      return out;
    };
    const base = counted();
    const baseline = measure(startInteraction({ userId: 'u', context: base.context }), base.n);
    const live = counted();
    const first = startInteraction({ userId: 'u', context: { snap: 1 } });
    const got = measure(
      startInteraction({ resume: json(first.pause()), context: live.context }),
      live.n,
    );
    expect(got[0]).toBe(baseline[0]);
    expect(got[2]).toBe(baseline[2]);
    expect(got[3]).toBe(baseline[3]);
    expect(got[1]).toBeLessThanOrEqual((baseline[1] ?? 0) + 1);
    expect(got[4]).toBeLessThanOrEqual((baseline[4] ?? 0) + 1);
  });

  it('leaves out only a context value with no JSON form and keeps the session', () => {
    const a = setup();
    const i = startInteraction({
      userId: 'u',
      context: { big: 1n, k: 'a' } as unknown as MessageContext,
      ...cookies,
    });
    const s = json(i.pause());
    expect(s).toMatchObject({ context: { k: 'a' }, session_id: session.decoded.id });
    startInteraction({ resume: s }).end();
    const [inProcess, restored] = a.named('ai_response_received').map((e) => appContext(e));
    expect(inProcess).toEqual({ k: 'a', sessionId: session.decoded.id });
    expect(restored).toEqual(inProcess);
  });

  it('writes no session_id when the context toJSON leaves the session out', () => {
    const a = setup();
    const i = startInteraction({
      userId: 'u',
      context: {
        toJSON(this: MessageContext) {
          // The SDK's own wrapperLibrary stays, so the event still conforms to the spec.
          return { app_key: 'a', wrapperLibrary: this.wrapperLibrary };
        },
      } as unknown as MessageContext,
      ...cookies,
    });
    const s = json(i.pause());
    expect(s).not.toHaveProperty('session_id');
    startInteraction({ resume: s }).end();
    const [inProcess, restored] = a.named('ai_response_received').map((e) => e.context);
    expect(inProcess).not.toHaveProperty('sessionId');
    expect(restored).not.toHaveProperty('sessionId');
    expect(appContext({ context: restored! })).toEqual(appContext({ context: inProcess! }));
  });

  it('keeps a sessionId the context toJSON sets itself next to a cookie session', () => {
    const a = setup();
    const i = startInteraction({
      userId: 'u',
      context: {
        toJSON(this: MessageContext) {
          return { app_key: 'a', sessionId: 'app-session', wrapperLibrary: this.wrapperLibrary };
        },
      } as unknown as MessageContext,
      ...cookies,
    });
    const s = json(i.pause());
    startInteraction({ resume: s }).end();
    const [inProcess, restored] = a.named('ai_response_received').map((e) => e.context);
    expect(inProcess).toHaveProperty('sessionId', 'app-session');
    expect(restored).toHaveProperty('sessionId', 'app-session');
  });

  it('still returns the snapshot when a context getter throws', () => {
    const a = setup();
    const i = startInteraction({
      userId: 'u',
      context: {
        a: 1,
        get boom(): number {
          throw new Error('boom');
        },
      },
    });
    const s = i.pause();
    expect(s).toBeDefined();
    expect(json(s)).not.toHaveProperty('context');
    expect(a.named('ai_response_received').length).toBe(1);
  });
});
