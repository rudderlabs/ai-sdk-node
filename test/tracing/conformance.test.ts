// Cross-language conformance: spec/fixtures/tracing-conformance-v0.1.json holds span inputs and the exact
// track message both the Node and Python SDKs must produce for them (ignoring
// `context.wrapperLibrary`, which names each SDK). Regenerate with UPDATE_FIXTURES=1 after an
// intentional change, and copy it byte for byte to the Python repo.
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { ROOT_CONTEXT } from '@opentelemetry/api';
import type { ReadableSpan, Span } from '@opentelemetry/sdk-trace-base';
import { assertSpanEventsConform, toWireEvent } from '@internal/testkit';
import { describe, expect, it } from 'vitest';
import { aiContext, Interaction } from '../../src/index.ts';
import { isAiSpan } from '../../src/tracing/filter.ts';
import { spanToTrackMessage } from '../../src/tracing/mapper.ts';
import { createSpanProcessor } from '../../src/tracing/setup.ts';
import type { RudderStackTracingOptions } from '../../src/tracing/types.ts';
import { fixtureToSpan, type FixtureSpan } from './helpers.ts';

const FIXTURE = new URL('../../spec/fixtures/tracing-conformance-v0.1.json', import.meta.url);

interface Case {
  name: string;
  /** JSON-serialisable options (no functions). */
  options: Omit<RudderStackTracingOptions, 'analytics' | 'filter' | 'resolveIdentity'>;
  span: FixtureSpan;
  /**
   * `exact`: compare the whole message except context. `truncation`: the cut point depends on the
   * SDK-specific context size, so compare only identity, `truncated` and the size bound.
   */
  compare: 'exact' | 'truncation';
  /** `aiContext` values active when the span starts; the span processor's `onStart` applies them. */
  aiContext?: { userId?: string; anonymousId?: string; conversationId?: string };
  /** Interaction active when the span starts (created inside `aiContext`). */
  interaction?: { interactionId: string; conversationId: string; traceId?: string };
  /** The interaction's trace id after the span started. */
  expectedInteractionTraceId?: string;
  /** Whether the default AI-span filter exports the started span (`options` may export all). */
  expectedExportedByDefault?: boolean;
}

const INTERACTION_ID = '7d1f0b6e-2c4a-4e8b-9f3d-5a6b7c8d9e0f';

const TRACE = '4bf92f3577b34da6a3ce929d0e0e4736';
const T0 = '1760000000000000000';
const span = (overrides: Partial<FixtureSpan>): FixtureSpan => ({
  traceId: TRACE,
  spanId: '00f067aa0ba902b7',
  name: 'chat gpt-5',
  kind: 'client',
  startTimeUnixNano: T0,
  endTimeUnixNano: '1760000002500250001',
  resource: { 'service.name': 'chat-api', 'telemetry.sdk.language': 'fixture' },
  scope: { name: 'fixture-instrumentation', version: '1.0.0' },
  ...overrides,
});

const CASES: Case[] = [
  {
    name: 'genai chat span with every summary field and identity',
    options: {},
    compare: 'exact',
    span: span({
      parentSpanId: '53995c3f42cd8ad8',
      attributes: {
        'gen_ai.provider.name': 'openai',
        'gen_ai.operation.name': 'chat',
        'gen_ai.request.model': 'gpt-5',
        'gen_ai.response.model': 'gpt-5-2026-08-01',
        'gen_ai.usage.input_tokens': 120,
        'gen_ai.usage.output_tokens': 48,
        'gen_ai.response.finish_reasons': ['stop'],
        'gen_ai.conversation.id': 'conv_42',
        'gen_ai.request.temperature': 0.25,
        'gen_ai.request.stream': true,
        'gen_ai.request.stop_sequences': ['\n\n', 'END'],
        'user.id': 'user_123',
        'session.id': 'session_9',
      },
      status: { code: 'ok' },
    }),
  },
  {
    name: 'root span without GenAI attributes, identity from the resource',
    options: { exportAllSpans: true },
    compare: 'exact',
    span: span({
      spanId: '53995c3f42cd8ad8',
      name: 'POST /chat',
      kind: 'server',
      attributes: { 'http.request.method': 'POST', 'http.response.status_code': 500 },
      resource: { 'service.name': 'chat-api', 'user.id': 'resource-user' },
      status: { code: 'error', message: 'upstream failed' },
    }),
  },
  {
    name: 'legacy GenAI attribute names',
    options: {},
    compare: 'exact',
    span: span({
      attributes: {
        'gen_ai.system': 'anthropic',
        'gen_ai.request.model': 'claude-sonnet-5',
        'gen_ai.usage.prompt_tokens': 10,
        'gen_ai.usage.completion_tokens': 20,
        'gen_ai.response.finish_reasons': 'end_turn',
      },
    }),
  },
  {
    name: 'content stripped by default (attributes and events)',
    options: {},
    compare: 'exact',
    span: span({
      attributes: {
        'gen_ai.operation.name': 'chat',
        'gen_ai.input.messages':
          '[{"role":"user","parts":[{"type":"text","content":"Where is my order?"}]}]',
        'gen_ai.output.messages':
          '[{"role":"assistant","parts":[{"type":"text","content":"On its way"}]}]',
        'gen_ai.system_instructions': '[{"type":"text","content":"Be brief"}]',
        'gen_ai.tool.call.arguments': '{"orderId":"123"}',
        'gen_ai.prompt.0.content': 'Where is my order?',
        'gen_ai.completion.0.content': 'On its way',
        'input.value': 'Where is my order?',
        'output.value': 'On its way',
        'llm.prompt_template.template': 'You are a support agent. {question}',
        'llm.input_messages.0.message.content': 'Where is my order?',
        'ai.prompt.messages': '[]',
        'ai.response.text': 'On its way',
        'gen_ai.request.model': 'gpt-5',
      },
      events: [
        {
          name: 'gen_ai.user.message',
          timeUnixNano: '1760000000100000000',
          attributes: { content: 'hi' },
        },
        { name: 'gen_ai.choice', timeUnixNano: '1760000000200000000', attributes: { index: 0 } },
        { name: 'gen_ai.client.inference.operation.details', timeUnixNano: '1760000000300000000' },
        {
          name: 'ai.stream.firstChunk',
          timeUnixNano: '1760000000400000000',
          attributes: { 'ai.response.msToFirstChunk': 42, 'ai.response.text': 'On' },
        },
      ],
    }),
  },
  {
    name: 'content kept with captureContent',
    options: { captureContent: true },
    compare: 'exact',
    span: span({
      attributes: {
        'gen_ai.operation.name': 'chat',
        'gen_ai.input.messages': '[{"role":"user","parts":[{"type":"text","content":"hi"}]}]',
      },
      events: [
        { name: 'gen_ai.choice', timeUnixNano: '1760000000200000000', attributes: { index: 0 } },
      ],
    }),
  },
  {
    name: 'extra properties and a custom event name',
    options: { eventName: 'llm_span', extraProperties: { env: 'prod', span_id: 'ignored' } },
    compare: 'exact',
    span: span({ attributes: { 'openinference.span.kind': 'LLM', 'llm.model_name': 'gpt-5' } }),
  },
  {
    name: 'attribute value types',
    options: { exportAllSpans: true },
    compare: 'exact',
    span: span({
      kind: 'internal',
      attributes: {
        str: 'text',
        int: 7,
        negative: -2,
        float: 1.5,
        bool: false,
        strings: ['a', 'b'],
        ints: [1, 2],
        floats: [0.5, 1.25],
        bools: [true, false],
        unicode: 'héllo ✓',
      },
    }),
  },
  {
    name: 'oversized attribute truncated to maxEventBytes',
    options: { captureContent: true, maxEventBytes: 4000 },
    compare: 'truncation',
    span: span({
      attributes: {
        'gen_ai.operation.name': 'chat',
        'gen_ai.input.messages': `${'x'.repeat(3000)}${'é'.repeat(2000)}`,
        'gen_ai.output.messages': 'y'.repeat(2500),
        short: 'kept',
      },
    }),
  },
  {
    name: 'identity_from_ai_context',
    options: {},
    compare: 'exact',
    aiContext: { userId: 'user_ctx', anonymousId: 'anon_ctx', conversationId: 'conv_ctx' },
    span: span({
      attributes: {
        'gen_ai.provider.name': 'anthropic',
        'gen_ai.operation.name': 'chat',
        'gen_ai.request.model': 'claude-sonnet-5',
      },
    }),
  },
  {
    name: 'identity_from_ai_context_never_overwrites_span_attributes',
    options: {},
    compare: 'exact',
    aiContext: { userId: 'user_ctx', anonymousId: 'anon_ctx', conversationId: 'conv_ctx' },
    span: span({
      attributes: {
        'gen_ai.operation.name': 'chat',
        'gen_ai.conversation.id': 'conv_span',
        'user.id': 'user_span',
        'session.id': 'session_span',
      },
    }),
  },
  {
    name: 'interaction_join',
    options: {},
    compare: 'exact',
    aiContext: { userId: 'user_ctx' },
    interaction: { interactionId: INTERACTION_ID, conversationId: 'conv_interaction' },
    expectedInteractionTraceId: TRACE,
    span: span({
      attributes: { 'gen_ai.operation.name': 'chat', 'gen_ai.request.model': 'gpt-5' },
    }),
  },
  {
    name: 'interaction_join_keeps_explicit_trace_id',
    options: {},
    compare: 'exact',
    interaction: {
      interactionId: INTERACTION_ID,
      conversationId: 'conv_interaction',
      traceId: 'caller-trace-id',
    },
    expectedInteractionTraceId: 'caller-trace-id',
    span: span({ attributes: { 'gen_ai.operation.name': 'chat' } }),
  },
  {
    name: 'traceloop_association_identity',
    options: {},
    compare: 'exact',
    span: span({
      attributes: {
        'gen_ai.operation.name': 'chat',
        'gen_ai.request.model': 'gpt-5',
        'traceloop.association.properties.user_id': 'user_traceloop',
      },
      resource: {
        'service.name': 'chat-api',
        'traceloop.association.properties.session_id': 'session_traceloop',
      },
    }),
  },
  {
    name: 'non_ai_span_in_ai_context',
    options: { exportAllSpans: true },
    compare: 'exact',
    aiContext: { userId: 'user_ctx', anonymousId: 'anon_ctx', conversationId: 'conv_ctx' },
    interaction: { interactionId: INTERACTION_ID, conversationId: 'conv_interaction' },
    expectedInteractionTraceId: TRACE,
    expectedExportedByDefault: false,
    span: span({
      name: 'GET /orders',
      kind: 'server',
      attributes: { 'http.request.method': 'GET' },
    }),
  },
];

/** The fixture span after the span processor's `onStart` ran under the case's AI context. */
function startedSpan(c: Case): { span: ReadableSpan; interactionTraceId: string | undefined } {
  const readable = fixtureToSpan({ ...c.span, attributes: { ...c.span.attributes } });
  if (!c.aiContext && !c.interaction) return { span: readable, interactionTraceId: undefined };
  const attributes = readable.attributes as Record<string, unknown>;
  const span = {
    ...readable,
    setAttribute(key: string, value: unknown) {
      attributes[key] = value;
      return span;
    },
  } as unknown as Span;
  const processor = createSpanProcessor({ analytics: { track() {} }, processor: 'simple' });
  let interaction: Interaction | undefined;
  aiContext(c.aiContext ?? {}, () => {
    interaction = c.interaction && new Interaction(c.interaction);
    if (interaction) interaction.run(() => processor.onStart(span, ROOT_CONTEXT));
    else processor.onStart(span, ROOT_CONTEXT);
  });
  return { span: readable, interactionTraceId: interaction?.traceId };
}

function build(c: Case) {
  const message = spanToTrackMessage(startedSpan(c).span, c.options);
  if (!message) return null;
  const { context: _context, type: _type, ...rest } = toWireEvent(message);
  return rest;
}

describe('cross-language conformance fixture', () => {
  if (process.env.UPDATE_FIXTURES || !existsSync(FIXTURE)) {
    const fixture = {
      description:
        'Span inputs and the exact ai_otel_span message (minus context.wrapperLibrary and the type key the RudderStack client adds) both SDKs must produce. Cases with aiContext/interaction run the span processor onStart under that AI context (and interaction) first; expectedInteractionTraceId is the interaction trace id afterwards; expectedExportedByDefault is whether the default AI-span filter exports the started span. Generated by ai-sdk-node test/tracing/conformance.test.ts.',
      schema_version: '0.1',
      cases: CASES.map((c) => ({ ...c, expected: build(c) })),
    };
    writeFileSync(FIXTURE, `${JSON.stringify(fixture, null, 2)}\n`);
  }
  const fixture = JSON.parse(readFileSync(FIXTURE, 'utf8')) as {
    cases: (Case & { expected: Record<string, unknown> })[];
  };

  it('covers every case defined here', () => {
    expect(fixture.cases.map((c) => c.name)).toEqual(CASES.map((c) => c.name));
  });

  for (const c of fixture.cases) {
    it(c.name, () => {
      const actual = build(c)!;
      if (c.expectedInteractionTraceId !== undefined)
        expect(startedSpan(c).interactionTraceId).toBe(c.expectedInteractionTraceId);
      if (c.expectedExportedByDefault !== undefined)
        expect(isAiSpan(startedSpan(c).span)).toBe(c.expectedExportedByDefault);
      if (c.compare === 'exact') {
        expect(actual).toEqual(c.expected);
      } else {
        expect(actual.properties!.truncated).toBe(true);
        expect(actual.messageId).toBe(c.expected.messageId);
        expect(
          Buffer.byteLength(JSON.stringify(spanToTrackMessage(fixtureToSpan(c.span), c.options))),
        ).toBeLessThanOrEqual(c.options.maxEventBytes!);
      }
      // A custom event name is outside the schema's `event` const.
      if (!c.options.eventName)
        assertSpanEventsConform([spanToTrackMessage(startedSpan(c).span, c.options)!]);
    });
  }
});
