import { SpanKind, SpanStatusCode, context, trace, type Attributes } from '@opentelemetry/api';
import { assertSpanEventsConform, spanSchemaErrors } from '@internal/testkit';
import { describe, expect, it } from 'vitest';
import { spanToTrackMessage } from '../../src/tracing/mapper.ts';
import type { OtlpTraceRequest } from '../../src/tracing/otlp.ts';
import type { SpanTrackMessage } from '../../src/tracing/types.ts';
import { setup } from '../helpers.ts';
import { VERSION } from '../../src/version.ts';
import { fixtureToSpan, otlpSpan, setupTracing, type FixtureSpan } from './helpers.ts';

const base: FixtureSpan = {
  traceId: '0af7651916cd43dd8448eb211c80319c',
  spanId: 'b7ad6b7169203331',
  name: 'chat gpt-5',
  kind: 'client',
  startTimeUnixNano: '1760000000123456789',
  endTimeUnixNano: '1760000001623999999',
  attributes: { 'gen_ai.operation.name': 'chat' },
};

describe('spanToTrackMessage', () => {
  it('builds the summary properties and identity for a root span', () => {
    const message = spanToTrackMessage(fixtureToSpan(base))!;
    expect(message).toMatchObject({
      event: 'ai_otel_span',
      anonymousId: base.traceId,
      messageId: `${base.traceId}-${base.spanId}`,
      context: {
        wrapperLibrary: { name: '@rudderstack/ai', version: VERSION, integration: 'tracing' },
      },
    });
    expect(message.userId).toBeUndefined();
    expect(message.timestamp.toISOString()).toBe('2025-10-09T08:53:21.623Z');
    expect(message.properties).toMatchObject({
      schema_version: '0.1',
      trace_id: base.traceId,
      span_id: base.spanId,
      parent_span_id: null,
      span_name: 'chat gpt-5',
      span_kind: 'client',
      start_time: '2025-10-09T08:53:20.123Z',
      end_time: '2025-10-09T08:53:21.623Z',
      duration_ms: 1500.543,
      status_code: 'unset',
      gen_ai: { operation_name: 'chat' },
      truncated: false,
    });
    expect(Object.keys(message.properties)).toEqual([
      'schema_version',
      'trace_id',
      'span_id',
      'parent_span_id',
      'span_name',
      'span_kind',
      'start_time',
      'end_time',
      'duration_ms',
      'status_code',
      'gen_ai',
      'truncated',
      'otlp',
    ]);
    assertSpanEventsConform([message]);
  });

  it('maps GenAI semconv attributes, preferring current names over legacy ones', () => {
    const message = spanToTrackMessage(
      fixtureToSpan({
        ...base,
        attributes: {
          'gen_ai.provider.name': 'openai',
          'gen_ai.system': 'legacy-system',
          'gen_ai.operation.name': 'chat',
          'gen_ai.request.model': 'gpt-5',
          'gen_ai.response.model': 'gpt-5-2026-08-01',
          'gen_ai.usage.input_tokens': 12,
          'gen_ai.usage.output_tokens': 34,
          'gen_ai.response.finish_reasons': ['stop'],
          'gen_ai.conversation.id': 'conv_1',
        },
      }),
    )!;
    expect(message.properties.gen_ai).toEqual({
      provider_name: 'openai',
      operation_name: 'chat',
      request_model: 'gpt-5',
      response_model: 'gpt-5-2026-08-01',
      input_tokens: 12,
      output_tokens: 34,
      finish_reasons: ['stop'],
      conversation_id: 'conv_1',
    });
  });

  it('falls back to legacy GenAI attributes and skips invalid values', () => {
    const message = spanToTrackMessage(
      fixtureToSpan({
        ...base,
        attributes: {
          'gen_ai.system': 'anthropic',
          'gen_ai.usage.prompt_tokens': 5,
          'gen_ai.usage.completion_tokens': 7,
          'gen_ai.response.finish_reasons': 'end_turn',
          'gen_ai.request.model': '',
          'gen_ai.usage.input_tokens': -1,
        },
      }),
    )!;
    expect(message.properties.gen_ai).toEqual({
      provider_name: 'anthropic',
      input_tokens: 5,
      output_tokens: 7,
      finish_reasons: ['end_turn'],
    });
  });

  it('omits gen_ai when no GenAI attribute is present', () => {
    const message = spanToTrackMessage(fixtureToSpan({ ...base, attributes: { foo: 'bar' } }))!;
    expect(message.properties).not.toHaveProperty('gen_ai');
    expect(spanSchemaErrors(message)).toEqual([]);
  });

  it('records parent, status, kind and session from real SDK spans', () => {
    const { tracer, messages } = setupTracing({ exportAllSpans: true });
    const parent = tracer.startSpan('parent', {
      kind: SpanKind.SERVER,
      attributes: { 'session.id': 's-1' },
    });
    const ctx = trace.setSpan(context.active(), parent);
    const child = tracer.startSpan('child', { attributes: { 'user.id': 'u-1' } }, ctx);
    child.setStatus({ code: SpanStatusCode.ERROR, message: 'boom' });
    child.end();
    parent.setStatus({ code: SpanStatusCode.OK });
    parent.end();

    const [c, p] = messages;
    expect(c!.properties).toMatchObject({
      parent_span_id: parent.spanContext().spanId,
      span_kind: 'internal',
      status_code: 'error',
    });
    expect(c!.properties).not.toHaveProperty('status_message');
    expect(otlpSpan(c!).status).toEqual({ code: SpanStatusCode.ERROR });
    expect(c!.userId).toBe('u-1');
    expect(c!.anonymousId).toBe(child.spanContext().traceId);
    expect(p!.properties).toMatchObject({
      span_kind: 'server',
      status_code: 'ok',
      session_id: 's-1',
    });
    expect(p!.anonymousId).toBe('s-1');
    assertSpanEventsConform(messages);
  });

  it('reads identity and session from resource attributes', () => {
    const { tracer, messages } = setupTracing(
      { exportAllSpans: true },
      { resource: { 'user.id': 42, 'session.id': 'res-session' } },
    );
    tracer.startSpan('s').end();
    expect(messages[0]).toMatchObject({ userId: '42', anonymousId: 'res-session' });
    expect(messages[0]!.properties.session_id).toBe('res-session');
  });

  it('uses a custom identity resolver and falls back when it throws or returns nothing', () => {
    const span = fixtureToSpan({ ...base, attributes: { 'user.id': 'attr-user' } });
    expect(
      spanToTrackMessage(span, { resolveIdentity: () => ({ userId: 'custom' }) }),
    ).toMatchObject({
      userId: 'custom',
      anonymousId: base.traceId,
    });
    expect(
      spanToTrackMessage(span, {
        resolveIdentity: () => {
          throw new Error('nope');
        },
      }),
    ).toMatchObject({ userId: 'attr-user' });
    expect(spanToTrackMessage(span, { resolveIdentity: () => undefined })).toMatchObject({
      userId: 'attr-user',
    });
  });

  it('merges extra properties without overriding reserved ones', () => {
    const span = fixtureToSpan(base);
    const staticExtra = spanToTrackMessage(span, {
      extraProperties: { env: 'prod', span_id: 'x' },
    })!;
    expect(staticExtra.properties).toMatchObject({ env: 'prod', span_id: base.spanId });
    const fnExtra = spanToTrackMessage(span, { extraProperties: (s) => ({ name_copy: s.name }) })!;
    expect(fnExtra.properties.name_copy).toBe('chat gpt-5');
    const throwing = spanToTrackMessage(span, {
      extraProperties: () => {
        throw new Error('bad');
      },
    })!;
    expect(throwing.properties).toHaveProperty('otlp');
  });

  it('honours a custom event name', () => {
    expect(spanToTrackMessage(fixtureToSpan(base), { eventName: 'llm_span' })!.event).toBe(
      'llm_span',
    );
  });

  it('clamps negative durations to zero', () => {
    const message = spanToTrackMessage(
      fixtureToSpan({ ...base, endTimeUnixNano: '1760000000000000000' }),
    )!;
    expect(message.properties.duration_ms).toBe(0);
  });
});

describe('Traceloop association properties', () => {
  const TL = 'traceloop.association.properties';
  const identity = (attributes: Attributes, resource: Attributes = {}) => {
    const m = spanToTrackMessage(fixtureToSpan({ ...base, attributes, resource }))!;
    return [m.userId, m.anonymousId];
  };

  it('fall back after the OpenTelemetry identity keys, span before resource', () => {
    expect(identity({ [`${TL}.user_id`]: 'tl-u', [`${TL}.session_id`]: 'tl-s' })).toEqual([
      'tl-u',
      'tl-s',
    ]);
    expect(identity({}, { [`${TL}.user_id`]: 'r-u', [`${TL}.session_id`]: 'r-s' })).toEqual([
      'r-u',
      'r-s',
    ]);
    expect(
      identity({
        'user.id': 'u',
        'session.id': 's',
        [`${TL}.user_id`]: 'tl-u',
        [`${TL}.session_id`]: 'tl-s',
      }),
    ).toEqual(['u', 's']);
    expect(identity({ 'rudderstack.anonymous_id': 'a', [`${TL}.session_id`]: 'tl-s' })[1]).toBe(
      'a',
    );
    expect(identity({ 'session.id': 's' }, { [`${TL}.session_id`]: 'r-s' })[1]).toBe('s');
  });
});

describe('content capture', () => {
  const contentSpan: FixtureSpan = {
    ...base,
    attributes: {
      'gen_ai.operation.name': 'chat',
      'gen_ai.input.messages': '[{"role":"user","parts":[{"type":"text","content":"hi"}]}]',
      'gen_ai.output.messages': '[]',
      'gen_ai.system_instructions': '[]',
      'gen_ai.prompt.0.content': 'hi',
      'gen_ai.completion.0.content': 'hello',
      'input.value': 'x',
      'llm.input_messages.0.message.content': 'x',
      'ai.prompt.messages': '[]',
      'ai.response.text': 'hello',
      'ai.toolCall.args': '{}',
      'gen_ai.request.model': 'gpt-5',
    },
    events: [
      {
        name: 'gen_ai.user.message',
        timeUnixNano: '1760000000200000000',
        attributes: { content: 'hi' },
      },
      { name: 'gen_ai.choice', timeUnixNano: '1760000000300000000' },
      {
        name: 'ai.stream.firstChunk',
        timeUnixNano: '1760000000400000000',
        attributes: { 'ai.response.msToFirstChunk': 12, 'ai.response.text': 'he' },
      },
    ],
  };

  it('strips content attributes and events by default', () => {
    const message = spanToTrackMessage(fixtureToSpan(contentSpan))!;
    const span = otlpSpan(message);
    expect(span.attributes.map((a) => a.key)).toEqual([
      'gen_ai.operation.name',
      'gen_ai.request.model',
    ]);
    expect(span.events).toEqual([
      {
        timeUnixNano: '1760000000400000000',
        name: 'ai.stream.firstChunk',
        attributes: [{ key: 'ai.response.msToFirstChunk', value: { intValue: '12' } }],
      },
    ]);
  });

  it('keeps everything with captureContent', () => {
    const message = spanToTrackMessage(fixtureToSpan(contentSpan), { captureContent: true })!;
    const span = otlpSpan(message);
    expect(span.attributes).toHaveLength(12);
    expect(span.events).toHaveLength(3);
  });

  const sensitive: FixtureSpan = {
    ...base,
    attributes: {
      'gen_ai.operation.name': 'chat',
      'gen_ai.input.messages':
        '[{"role":"user","parts":[{"type":"text","content":"mail jane.doe@example.com, card 4111 1111 1111 1111"}]}]',
      'llm.input_messages.0.message.content': 'call +1 415 555 0123',
      'ai.prompt.tools': ['jane@example.com', 'plain'],
      'ai.request.headers.authorization': 'Bearer abcdef0123456789ABCDEF',
      'ai.request.headers.x-trace': 'abc',
      'ai.response.providerMetadata': '{"citations":["jane@example.com"]}',
      'gen_ai.request.model': 'jane@example.com',
    },
    events: [
      {
        name: 'gen_ai.user.message',
        timeUnixNano: '1760000000200000000',
        attributes: { content: 'ops@example.com', role: 'user' },
      },
      {
        name: 'ai.stream.firstChunk',
        timeUnixNano: '1760000000400000000',
        attributes: { 'ai.response.text': 'ops@example.com', other: 'ops@example.com' },
      },
    ],
  };
  const attrs = (message: SpanTrackMessage) =>
    Object.fromEntries(otlpSpan(message).attributes.map((a) => [a.key, a.value]));

  it('masks captured content with the configured pipeline, never other attributes', () => {
    setup({ global: false });
    const message = spanToTrackMessage(fixtureToSpan(sensitive), { captureContent: true })!;
    expect(attrs(message)).toEqual({
      'gen_ai.operation.name': { stringValue: 'chat' },
      'gen_ai.input.messages': {
        stringValue:
          '[{"role":"user","parts":[{"type":"text","content":"mail [email], card [card]"}]}]',
      },
      'llm.input_messages.0.message.content': { stringValue: 'call [phone]' },
      'ai.prompt.tools': {
        arrayValue: { values: [{ stringValue: '[email]' }, { stringValue: 'plain' }] },
      },
      'ai.response.providerMetadata': { stringValue: '{"citations":["[email]"]}' },
      'gen_ai.request.model': { stringValue: 'jane@example.com' },
    });
    expect(otlpSpan(message).events.map((e) => e.attributes)).toEqual([
      [
        { key: 'content', value: { stringValue: '[email]' } },
        { key: 'role', value: { stringValue: 'user' } },
      ],
      [
        { key: 'ai.response.text', value: { stringValue: '[email]' } },
        { key: 'other', value: { stringValue: 'ops@example.com' } },
      ],
    ]);
  });

  it('removes a value the masking pipeline withholds, and keeps it raw with redact: false', () => {
    setup({
      global: false,
      redact: () => {
        throw new Error('boom');
      },
    });
    let message = spanToTrackMessage(fixtureToSpan(sensitive), { captureContent: true })!;
    expect(Object.keys(attrs(message))).toEqual(['gen_ai.operation.name', 'gen_ai.request.model']);
    setup({ global: false, redact: false });
    message = spanToTrackMessage(fixtureToSpan(sensitive), { captureContent: true })!;
    expect(attrs(message)['llm.input_messages.0.message.content']).toEqual({
      stringValue: 'call +1 415 555 0123',
    });
    setup({ global: false });
    const long = { ...sensitive, attributes: { 'input.value': 'a'.repeat(32_001) }, events: [] };
    expect(attrs(spanToTrackMessage(fixtureToSpan(long), { captureContent: true })!)).toEqual({});
  });

  it('never exports ai.request.headers.*, and treats providerMetadata as content', () => {
    setup({ global: false });
    for (const captureContent of [false, true]) {
      const keys = Object.keys(
        attrs(spanToTrackMessage(fixtureToSpan(sensitive), { captureContent })!),
      );
      expect(keys.filter((k) => k.startsWith('ai.request.headers'))).toEqual([]);
      expect(keys.includes('ai.response.providerMetadata')).toBe(captureContent);
    }
  });

  it.each([false, true])(
    'applies captureContent=%s to status and exception text',
    (captureContent) => {
      setup({ global: false });
      const { tracer, messages } = setupTracing({ captureContent });
      const span = tracer.startSpan('chat', { attributes: { 'gen_ai.operation.name': 'chat' } });
      span.setStatus({ code: SpanStatusCode.ERROR, message: 'failed for jane@example.com' });
      span.addEvent('exception', {
        'exception.type': 'PromptError',
        'exception.message': 'prompt from jane@example.com',
        'exception.stacktrace': 'PromptError at jane@example.com',
        'exception.escaped': true,
        'app.detail': 'jane@example.com',
      });
      span.end();
      const message = messages[0]!;
      const encoded = otlpSpan(message);
      const attributes = Object.fromEntries(
        encoded.events[0]!.attributes.map((a) => [a.key, a.value]),
      );
      expect(message.properties.status_code).toBe('error');
      expect(encoded.status.code).toBe(SpanStatusCode.ERROR);
      expect(attributes['exception.type']).toEqual({ stringValue: 'PromptError' });
      expect(attributes['exception.escaped']).toEqual({ boolValue: true });
      expect(attributes['app.detail']).toEqual({ stringValue: 'jane@example.com' });
      if (captureContent) {
        expect(message.properties.status_message).toBe('failed for [email]');
        expect(encoded.status.message).toBe('failed for [email]');
        expect(attributes['exception.message']).toEqual({ stringValue: 'prompt from [email]' });
        expect(attributes['exception.stacktrace']).toEqual({
          stringValue: 'PromptError at [email]',
        });
      } else {
        expect(message.properties).not.toHaveProperty('status_message');
        expect(encoded.status).not.toHaveProperty('message');
        expect(attributes).not.toHaveProperty('exception.message');
        expect(attributes).not.toHaveProperty('exception.stacktrace');
      }
    },
  );

  describe.each([false, true])('exception attributes with captureContent=%s', (captureContent) => {
    it.each(['span', 'resource', 'scope', 'link', 'operation.error', 'request.failed'])(
      'protects error text on %s',
      (location) => {
        setup({ global: false });
        const attributes = {
          'exception.type': 'PromptError',
          'exception.message': 'prompt from jane@example.com',
          'exception.stacktrace': 'PromptError at jane@example.com',
        };
        const span = fixtureToSpan({
          ...base,
          attributes: location === 'span' ? attributes : (base.attributes ?? {}),
          resource: location === 'resource' ? attributes : {},
          scope: { name: 'test', attributes: location === 'scope' ? attributes : {} },
          links:
            location === 'link' ? [{ traceId: base.traceId, spanId: base.spanId, attributes }] : [],
          events: location.includes('.')
            ? [{ name: location, timeUnixNano: base.startTimeUnixNano, attributes }]
            : [],
        });
        const message = spanToTrackMessage(span, { captureContent })!;
        const resource = (message.properties.otlp as OtlpTraceRequest).resourceSpans[0];
        const encoded = otlpSpan(message);
        const locations: Record<string, typeof encoded.attributes> = {
          span: encoded.attributes,
          resource: resource.resource.attributes,
          scope: resource.scopeSpans[0].scope.attributes ?? [],
          link: encoded.links[0]?.attributes ?? [],
          'operation.error': encoded.events[0]?.attributes ?? [],
          'request.failed': encoded.events[0]?.attributes ?? [],
        };
        expect(Object.fromEntries(locations[location]!.map((a) => [a.key, a.value]))).toEqual({
          'exception.type': { stringValue: 'PromptError' },
          ...(captureContent
            ? {
                'exception.message': { stringValue: 'prompt from [email]' },
                'exception.stacktrace': { stringValue: 'PromptError at [email]' },
              }
            : {}),
        });
        expect(JSON.stringify(message)).not.toContain('jane@example.com');
        expect(attributes).toEqual({
          'exception.type': 'PromptError',
          'exception.message': 'prompt from jane@example.com',
          'exception.stacktrace': 'PromptError at jane@example.com',
        });
      },
    );
  });

  it('withholds error text and content in every location when redaction fails', () => {
    setup({
      global: false,
      redact: () => {
        throw new Error('redaction failed');
      },
    });
    const attributes = {
      'exception.message': 'jane@example.com',
      'exception.stacktrace': 'jane@example.com',
      'gen_ai.input.messages': 'jane@example.com',
      'ai.prompt.tools': ['jane@example.com', 'plain'],
      'app.prompt': 'jane@example.com',
      'url.full': 'https://example.com/private',
    };
    const span = fixtureToSpan({
      ...base,
      attributes,
      resource: attributes,
      scope: { name: 'test', attributes },
      links: [{ traceId: base.traceId, spanId: base.spanId, attributes }],
      status: { code: 'error', message: 'jane@example.com' },
      events: [
        {
          name: 'exception',
          timeUnixNano: base.startTimeUnixNano,
          attributes: {
            'exception.type': 'PromptError',
            'exception.message': 'jane@example.com',
            'exception.stacktrace': 'jane@example.com',
          },
        },
      ],
    });
    const original = structuredClone({
      attributes: span.attributes,
      links: span.links,
      status: span.status,
    });
    const message = spanToTrackMessage(span, { captureContent: true })!;
    const resource = (message.properties.otlp as OtlpTraceRequest).resourceSpans[0];
    const encoded = otlpSpan(message);
    const kept = [{ key: 'app.prompt', value: { stringValue: 'jane@example.com' } }];
    for (const location of [
      encoded.attributes,
      resource.resource.attributes,
      resource.scopeSpans[0].scope.attributes,
      encoded.links[0]!.attributes,
    ])
      expect(location).toEqual(kept);
    expect(message.properties).not.toHaveProperty('status_message');
    expect(encoded.status).toEqual({ code: SpanStatusCode.ERROR });
    expect(encoded.events[0]!.attributes).toEqual([
      { key: 'exception.type', value: { stringValue: 'PromptError' } },
    ]);
    expect({ attributes: span.attributes, links: span.links, status: span.status }).toEqual(
      original,
    );
  });
});

describe('size limit', () => {
  it('truncates the longest attribute values until the event fits', () => {
    const big = 'é'.repeat(30_000); // 60 KB of 2-byte characters
    const message = spanToTrackMessage(
      fixtureToSpan({
        ...base,
        attributes: { 'gen_ai.operation.name': 'chat', note: big, small: 'ok' },
      }),
      { captureContent: true },
    )!;
    expect(message.properties.truncated).toBe(true);
    expect(Buffer.byteLength(JSON.stringify(message))).toBeLessThanOrEqual(32_000);
    const attrs = otlpSpan(message).attributes;
    const value = (key: string) =>
      (attrs.find((a) => a.key === key)!.value as { stringValue: string }).stringValue;
    const note = value('note');
    expect(note.endsWith('...[truncated]')).toBe(true);
    expect(note).not.toContain('�');
    expect(value('small')).toBe('ok');
    assertSpanEventsConform([message]);
  });

  it('respects a custom maxEventBytes', () => {
    const message = spanToTrackMessage(
      fixtureToSpan({
        ...base,
        attributes: { 'gen_ai.operation.name': 'chat', a: 'x'.repeat(5000), b: 'y'.repeat(3000) },
      }),
      { maxEventBytes: 4000 },
    )!;
    expect(Buffer.byteLength(JSON.stringify(message))).toBeLessThanOrEqual(4000);
    expect(message.properties.truncated).toBe(true);
  });

  it('drops the span when it cannot fit even after truncation', () => {
    const attributes = Object.fromEntries(
      Array.from({ length: 200 }, (_, i) => [`k${i}`, 'v'.repeat(300)]),
    );
    expect(
      spanToTrackMessage(fixtureToSpan({ ...base, attributes }), { maxEventBytes: 2000 }),
    ).toBeUndefined();
  });
});
