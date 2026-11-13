import { describe, expect, it } from 'vitest';
import { aiInteraction, configure, span, startInteraction } from '../src/index.ts';
import { wrapOpenAI } from '../src/openai/index.ts';
import { beginWrapperSpan } from '../src/core/span.ts';
import { withCallDetails } from '../src/core/interaction.ts';
import { setup } from './helpers.ts';

const response = {
  id: 'r1',
  model: 'gpt-4o-mini',
  choices: [{ finish_reason: 'stop', message: { content: 'hi a@example.com' } }],
  usage: { prompt_tokens: 10, completion_tokens: 5 },
};
const client = () =>
  wrapOpenAI({ chat: { completions: { create: async (_request: unknown) => response } } });
const request = {
  model: 'gpt-4o-mini',
  messages: [{ role: 'user', content: 'hello a@example.com' }],
};

describe('emitSpans', () => {
  it.each([false, true])(
    'independent of emitLlmCalls=%s; captures content once',
    async (emitLlmCalls) => {
      let masks = 0;
      const a = setup({
        emitSpans: true,
        emitLlmCalls,
        captureContent: true,
        redact: (s) => {
          masks++;
          return s;
        },
      });
      await aiInteraction({ userId: 'u' }, () => client().chat.completions.create(request));
      const s = a.one('ai_otel_span');
      expect(s.properties).toMatchObject({
        status_code: 'ok',
        parent_span_id: null,
        gen_ai: {
          operation_name: 'chat',
          provider_name: 'openai',
          input_tokens: 10,
          output_tokens: 5,
          finish_reasons: ['stop'],
        },
      });
      expect(JSON.stringify(s)).toContain('[email]');
      expect(JSON.stringify(s)).not.toContain('a@example.com');
      expect(s.context.wrapperLibrary).toMatchObject({ integration: 'tracing' });
      expect(a.named('ai_llm_response_received')).toHaveLength(emitLlmCalls ? 1 : 0);
      if (emitLlmCalls)
        expect(a.one('ai_llm_response_received').properties.span_id).toBe(s.properties.span_id);
      expect(masks).toBeGreaterThan(0);
    },
  );
  it('defaults off and manual callbacks remain synchronous', () => {
    const a = setup();
    expect(
      span({ name: 'lookup', operation: 'retrieval' }, (h) => {
        h.setAttributes({ x: 1 });
        h.end();
        return 42;
      }),
    ).toBe(42);
    expect(a.named('ai_otel_span')).toHaveLength(0);
  });
  it('nests manual and wrapper spans, ends once, and preserves errors', async () => {
    const a = setup({ emitSpans: true });
    const error = new Error('failed a@example.com');
    await aiInteraction({ userId: 'u' }, async () => {
      await span({ name: 'agent', operation: 'invoke_agent' }, async (parent) => {
        span({ name: 'lookup', operation: 'retrieval' }, (child) => {
          expect(child.traceId).toBe(parent.traceId);
          child.setAttributes({ count: 2 });
          child.end();
          child.end();
        });
        await client().chat.completions.create(request);
        expect(() =>
          span({ name: 'tool', operation: 'execute_tool' }, () => {
            throw error;
          }),
        ).toThrow(error);
      });
    });
    const spans = a.named('ai_otel_span');
    expect(spans).toHaveLength(4);
    const root = spans.find((s) => s.properties.span_name === 'agent')!;
    for (const s of spans.filter((s) => s !== root))
      expect(s.properties).toMatchObject({
        trace_id: root.properties.trace_id,
        parent_span_id: root.properties.span_id,
      });
    expect(spans.find((s) => s.properties.span_name === 'tool')!.properties.status_code).toBe(
      'error',
    );
  });
  it('emits at admission, preserves a pending join across JSON restore, and omits overflow joins', async () => {
    const a = setup({ emitSpans: true, emitLlmCalls: true, limits: { maxCallsPerInteraction: 1 } });
    const i = startInteraction({ userId: 'u' });
    await i.run(() => client().chat.completions.create(request));
    expect(a.named('ai_otel_span')).toHaveLength(1);
    const snapshot = JSON.parse(JSON.stringify(i.pause()));
    const next = startInteraction({ resume: snapshot });
    const other = wrapOpenAI({
      chat: { completions: { create: async (_request: unknown) => ({ ...response, id: 'r2' }) } },
    });
    await next.run(() => other.chat.completions.create(request));
    next.end();
    expect(a.named('ai_otel_span')).toHaveLength(2);
    expect(new Set(a.named('ai_otel_span').map((s) => s.properties.trace_id)).size).toBe(1);
    configure({ limits: null });
  });
});

it.each(['completed', 'break', 'abort', 'error', 'unread', 'missing_terminal'] as const)(
  'emits exactly once for streaming %s',
  async (outcome) => {
    const a = setup({ emitSpans: true, emitLlmCalls: true, captureContent: true });
    const error = Object.assign(new Error('stream failed'), {
      name: outcome === 'abort' ? 'AbortError' : 'APIError',
    });
    const stream = (async function* () {
      yield { id: 'stream1', model: 'm', choices: [{ delta: { content: 'partial' } }] };
      if (outcome === 'error' || outcome === 'abort') throw error;
      if (outcome !== 'missing_terminal')
        yield {
          id: 'stream1',
          model: 'm',
          choices: [{ finish_reason: 'stop', delta: {} }],
          usage: { prompt_tokens: 2, completion_tokens: 1 },
        };
    })();
    const wrapped = wrapOpenAI({
      chat: { completions: { create: async (_params: unknown) => stream } },
    });
    const i = startInteraction({ userId: 'u' });
    await i.run(async () => {
      const result = await wrapped.chat.completions.create({ model: 'm', stream: true });
      if (outcome === 'unread') return;
      try {
        for await (const _ of result) {
          if (outcome === 'break') break;
        }
      } catch (err) {
        expect(err).toBe(error);
      }
    });
    i.end();
    // Reading after End must not replay a span or product event.
    if (outcome === 'unread') for await (const _ of stream);
    const s = a.one('ai_otel_span');
    expect(s.properties.status_code).toBe(outcome === 'completed' ? 'ok' : 'error');
    expect(a.one('ai_llm_response_received').properties.span_id).toBe(s.properties.span_id);
  },
);

it('emits spans for overflow calls while aggregate product calls omit joins', async () => {
  const a = setup({ emitSpans: true, emitLlmCalls: true, limits: { maxCallsPerInteraction: 1 } });
  let sequence = 0;
  const wrapped = wrapOpenAI({
    chat: {
      completions: { create: async (_params: unknown) => ({ ...response, id: `r${++sequence}` }) },
    },
  });
  await aiInteraction({ userId: 'u' }, async () => {
    for (let n = 0; n < 4; n++) await wrapped.chat.completions.create(request);
  });
  expect(a.named('ai_otel_span')).toHaveLength(4);
  const calls = a.named('ai_llm_response_received');
  expect(calls[0]!.properties.span_id).toBe(a.named('ai_otel_span')[0]!.properties.span_id);
  for (const c of calls.slice(1)) expect(c.properties).not.toHaveProperty('span_id');
  configure({ limits: null });
});

it('emits on late admission after pause, restores pending span IDs without replay', async () => {
  const a = setup({ emitSpans: true, emitLlmCalls: true });
  const i = startInteraction({ userId: 'u' });
  const wrapperSpan = beginWrapperSpan(i, Date.now());
  const track = a.track.bind(a);
  a.track = (message) => {
    track(message);
    if (message.properties?.response_status === 'paused')
      withCallDetails({ wrapperSpan }, () =>
        i.recordCall({
          provider: 'openai',
          model: 'm',
          responseId: 'late',
          inputTokens: 1,
          outputTokens: 2,
        }),
      );
  };
  i.pause();
  const s = a.one('ai_otel_span');
  const snapshot = JSON.parse(JSON.stringify(i.pause()));
  expect(snapshot.pending_calls[0].span_id).toBe(s.properties.span_id);
  const next = startInteraction({ resume: snapshot });
  next.end();
  expect(a.named('ai_otel_span')).toHaveLength(1);
  expect(a.one('ai_llm_response_received').properties.span_id).toBe(s.properties.span_id);
});

it('records rejected promises and thrown undefined, preserving rejection values', async () => {
  const a = setup({ emitSpans: true });
  await expect(
    // eslint-disable-next-line @typescript-eslint/prefer-promise-reject-errors -- verify arbitrary application rejection values survive unchanged
    span({ name: 'async', operation: 'retrieval' }, () => Promise.reject(undefined)),
  ).rejects.toBeUndefined();
  try {
    span({ name: 'sync', operation: 'execute_tool' }, () => {
      // eslint-disable-next-line @typescript-eslint/only-throw-error -- applications may throw any value
      throw undefined;
    });
  } catch (e) {
    expect(e).toBeUndefined();
  }
  expect(a.named('ai_otel_span').map((s) => s.properties.status_code)).toEqual(['error', 'error']);
});

it('inherits valid active OTel context, prefers SDK parents, and ignores invalid OTel IDs', async () => {
  const { trace } = await import('@opentelemetry/api');
  const { vi } = await import('vitest');
  const a = setup({ emitSpans: true });
  const external = { traceId: 'a'.repeat(32), spanId: 'b'.repeat(16), traceFlags: 1 };
  const parent = vi.spyOn(trace, 'getSpanContext').mockReturnValue(external);
  try {
    await aiInteraction({ userId: 'u' }, async () => {
      await span({ name: 'agent', operation: 'invoke_agent' }, async (h) => {
        await client().chat.completions.create(request);
        expect(a.one('ai_otel_span').properties.parent_span_id).toBe(h.spanId);
      });
    });
    expect(a.named('ai_otel_span').at(-1)!.properties).toMatchObject({
      trace_id: external.traceId,
      parent_span_id: external.spanId,
    });
    parent.mockReturnValue({ ...external, traceId: '0'.repeat(32) });
    span({ name: 'root', operation: 'retrieval' }, () => 1);
    expect(a.named('ai_otel_span').at(-1)!.properties.parent_span_id).toBeNull();
  } finally {
    parent.mockRestore();
  }
});

it('bypasses product-event sampling and contains transport errors', async () => {
  const a = setup({
    emitSpans: true,
    emitLlmCalls: true,
    sampleRates: { ai_otel_span: 0, ai_llm_response_received: 0 },
  });
  await aiInteraction({ userId: 'u' }, () => client().chat.completions.create(request));
  expect(a.named('ai_otel_span')).toHaveLength(1);
  expect(a.named('ai_llm_response_received')).toHaveLength(0);
  a.track = () => {
    throw new Error('transport failed');
  };
  configure({ onError: () => undefined });
  expect(span({ name: 'lookup', operation: 'retrieval' }, () => 42)).toBe(42);
});

it('preserves the shared fixture trace across restore without replaying an existing span', async () => {
  const { readFileSync } = await import('node:fs');
  const fixture = JSON.parse(
    readFileSync(
      new URL('../spec/fixtures/pause-pending-usage-v0.1.json', import.meta.url),
      'utf8',
    ),
  );
  const a = setup({ emitSpans: true });
  const i = startInteraction({ resume: fixture.snapshot });
  expect(a.named('ai_otel_span')).toHaveLength(0);
  i.run(() => span({ name: 'lookup', operation: 'retrieval' }, () => 1));
  expect(a.one('ai_otel_span').properties.trace_id).toBe(fixture.snapshot.sdk_trace_id);
  i.end();
  expect(a.named('ai_otel_span')).toHaveLength(1);
});

it('shares already masked content between product events and spans without applying the hook twice', async () => {
  const a = setup({
    emitSpans: true,
    emitLlmCalls: true,
    captureContent: true,
    redact: (s) => `${s}!`,
  });
  await aiInteraction({ userId: 'u' }, () => client().chat.completions.create(request));
  const call = a.one('ai_llm_response_received').properties;
  const serialized = JSON.stringify(a.one('ai_otel_span'));
  expect(call.output_text).toBe('hi [email]!');
  expect(serialized).toContain('hi [email]!');
  expect(serialized).not.toContain('hi [email]!!');
});

it('does not replay a span when the wrapper response is reported twice', async () => {
  const a = setup({ emitSpans: true, emitLlmCalls: true });
  await aiInteraction({ userId: 'u' }, async () => {
    await client().chat.completions.create(request);
    await client().chat.completions.create(request);
  });
  expect(a.named('ai_otel_span')).toHaveLength(1);
  expect(a.named('ai_llm_response_received')).toHaveLength(1);
});

it('keeps admission duplicate-safe when span transport reenters the interaction', async () => {
  const a = setup({ emitSpans: true, emitLlmCalls: true });
  const i = startInteraction({ userId: 'u' });
  const track = a.track.bind(a);
  a.track = (message) => {
    track(message);
    if (message.event === 'ai_otel_span')
      i.recordCall({
        provider: 'openai',
        model: 'gpt-4o-mini',
        responseId: 'r1',
        integration: 'openai',
        inputTokens: 10,
        outputTokens: 5,
      });
  };
  await i.run(() => client().chat.completions.create(request));
  i.end();
  expect(a.response().llm_call_count).toBe(1);
  expect(a.named('ai_llm_response_received')).toHaveLength(1);
  expect(a.named('ai_otel_span')).toHaveLength(1);
});

it('publishes the shared pause snapshot pending join without replay', async () => {
  const { readFileSync } = await import('node:fs');
  const snapshotFixture = JSON.parse(
    readFileSync(new URL('../spec/fixtures/pause-snapshot-v0.1.json', import.meta.url), 'utf8'),
  );
  const pendingFixture = JSON.parse(
    readFileSync(
      new URL('../spec/fixtures/pause-pending-usage-v0.1.json', import.meta.url),
      'utf8',
    ),
  );
  const a = setup({ emitSpans: true, emitLlmCalls: true });
  const extension = snapshotFixture.sdk_span_snapshot;
  const snapshot = {
    ...pendingFixture.snapshot,
    sdk_trace_id: extension.sdk_trace_id,
    pending_calls: [{ ...pendingFixture.snapshot.pending_calls[0], ...extension.pending_calls[0] }],
    pending_tools: [],
  };
  const i = startInteraction({ resume: JSON.parse(JSON.stringify(snapshot)) });
  i.end();
  expect(a.named('ai_otel_span')).toHaveLength(extension.expected_replayed_spans);
  expect(a.one('ai_llm_response_received').properties.span_id).toBe(
    extension.pending_calls[0].span_id,
  );
});

it('keeps framework content acquisition gated by product calls', () => {
  setup({ emitSpans: true, captureContent: true });
  const i = startInteraction({ userId: 'u' });
  expect(i.capturesCallContent).toBe(false);
  expect(i.capturesWrapperContent).toBe(true);
  i.end();
});
