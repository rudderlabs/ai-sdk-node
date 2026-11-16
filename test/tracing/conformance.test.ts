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
import { RudderStackSpanExporter } from '../../src/tracing/exporter.ts';
import { spanToTrackMessage } from '../../src/tracing/mapper.ts';
import { createSpanProcessor } from '../../src/tracing/setup.ts';
import type { RudderStackTracingOptions, SpanTrackMessage } from '../../src/tracing/types.ts';
import { fixtureToSpan, type FixtureSpan } from './helpers.ts';

const FIXTURE = new URL('../../spec/fixtures/tracing-conformance-v0.1.json', import.meta.url);

interface Case {
  name: string;
  /** JSON-serialisable options (no functions). */
  options: Omit<RudderStackTracingOptions, 'analytics' | 'filter' | 'resolveIdentity'>;
  /** The span; a case with `spans` exports those in one batch through the exporter instead. */
  span?: FixtureSpan;
  spans?: FixtureSpan[];
  /** `throw_on_span_id`: the client's track() throws for that span's message. */
  client?: { throw_on_span_id: string };
  /**
   * `exact`: compare the whole message except context. `truncation`: the cut point depends on the
   * SDK-specific context size, so compare only identity, `truncated` and the size bound.
   */
  compare: 'exact' | 'truncation';
  /** `aiContext` values active when the span starts; the span processor's `onStart` applies them. */
  aiContext?: { userId?: string; anonymousId?: string; conversationId?: string };
  /** Interaction active when the span starts (created inside `aiContext`). */
  interaction?: { interactionId: string; conversationId: string; traceId?: string };
  /** The span processor's `linkTraceId` option. */
  linkTraceId?: boolean;
  /** The interaction's trace id after the span started; `null`: none. */
  expectedInteractionTraceId?: string | null;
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
    name: 'SDK wrapper span source uses tracing integration',
    options: {},
    compare: 'exact',
    span: span({
      attributes: {
        'gen_ai.operation.name': 'chat',
        'rudderstack.span_source': 'wrapper',
        'rudderstack.interaction_id': INTERACTION_ID,
      },
    }),
  },
  {
    name: 'SDK manual span source with nesting and error',
    options: { captureContent: true },
    compare: 'exact',
    span: span({
      name: 'lookup',
      kind: 'internal',
      parentSpanId: '0000000000000001',
      attributes: {
        'gen_ai.operation.name': 'retrieval',
        'rudderstack.span_source': 'manual',
        'rudderstack.interaction_id': INTERACTION_ID,
      },
      status: { code: 'error', message: 'failed a@example.com' },
    }),
  },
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
    // Pydantic AI's default include_content=True writes prompts and answers under its own keys.
    name: 'Pydantic AI content keys stripped by default',
    options: {},
    compare: 'exact',
    span: span({
      name: 'invoke_agent support',
      attributes: {
        'gen_ai.operation.name': 'invoke_agent',
        'gen_ai.agent.name': 'support',
        'pydantic_ai.all_messages':
          '[{"role":"user","parts":[{"type":"text","content":"Where is my order?"}]}]',
        final_result: 'On its way',
        all_messages_events: '[{"content":"Where is my order?","role":"user"}]',
        tool_arguments: '{"orderId":"123"}',
        tool_response: 'shipped',
        'pydantic_ai.tool.deferral.metadata': '{"reason":"needs approval for order 123"}',
        'pydantic_ai.decision.questions':
          '{"refund":{"type":"boolean","text":"Refund order 123?"}}',
        'pydantic_ai.decision.answers': '{"refund":{"value":true}}',
        'pydantic_ai.decision.state': 'Customer asked about order 123',
        'pydantic_ai.decision.route_questions': '{"route":"Which team handles order 123?"}',
        'pydantic_ai.new_message_index': 1,
      },
    }),
  },
  {
    name: 'Pydantic AI content keys kept with captureContent',
    options: { captureContent: true },
    compare: 'exact',
    span: span({
      name: 'invoke_agent support',
      attributes: {
        'gen_ai.operation.name': 'invoke_agent',
        'pydantic_ai.all_messages':
          '[{"role":"user","parts":[{"type":"text","content":"Mail me at jane@example.com"}]}]',
        final_result: 'Sent to jane@example.com',
      },
    }),
  },
  {
    // Request parameters, settings and tool definitions carry instructions; prompt and inputs are
    // generic names, content only on Pydantic AI's own spans (image prompts, embedding inputs).
    name: 'Pydantic AI request keys and scoped prompt and inputs stripped by default',
    options: {},
    compare: 'exact',
    span: span({
      scope: { name: 'pydantic-ai', version: '2.68.0' },
      attributes: {
        'gen_ai.operation.name': 'chat',
        'gen_ai.request.model': 'gpt-5',
        model_request_parameters: '{"instructions":"Only discuss order 123"}',
        model_settings: '{"instructions":"Greet Jane first"}',
        embedding_settings: '{"google_title":"Order 123 receipt"}',
        'gen_ai.tool.definitions': '[{"name":"lookup","description":"Find order 123"}]',
        prompt: 'A receipt for order 123',
        inputs: '["Where is order 123?"]',
      },
    }),
  },
  {
    name: 'prompt and inputs kept on spans from other instrumentation scopes',
    options: {},
    compare: 'exact',
    span: span({
      attributes: {
        'gen_ai.operation.name': 'chat',
        'gen_ai.request.model': 'gpt-5',
        prompt: 'template-v2',
        inputs: 'form-a',
      },
    }),
  },
  {
    // Mirascope ops spans carry messages, outputs and call arguments, plus native error text.
    name: 'Mirascope content keys and scoped error.message stripped by default',
    options: {},
    compare: 'exact',
    span: span({
      scope: { name: 'mirascope.llm', version: '2.8.2' },
      status: { code: 'error', message: 'Order 123 lookup failed for jane@example.com' },
      attributes: {
        'gen_ai.operation.name': 'chat',
        'gen_ai.request.model': 'gpt-5',
        'mirascope.response.messages': '[{"role":"user","content":"Where is order 123?"}]',
        'mirascope.response.content': '[{"type":"text","text":"On its way"}]',
        'mirascope.trace.arg_values': '{"order":"123"}',
        'mirascope.trace.output': 'On its way',
        'mirascope.annotation.reasoning': 'Customer sounded upset about order 123',
        'mirascope.response.model_id': 'gpt-5',
        'error.message': 'Order 123 lookup failed for jane@example.com',
      },
    }),
  },
  {
    name: 'Mirascope error.message masked with captureContent',
    options: { captureContent: true },
    compare: 'exact',
    span: span({
      scope: { name: 'mirascope.llm', version: '2.8.2' },
      attributes: {
        'gen_ai.operation.name': 'chat',
        'error.message': 'Lookup failed for jane@example.com',
      },
    }),
  },
  {
    name: 'error.message kept on spans from other instrumentation scopes',
    options: {},
    compare: 'exact',
    span: span({
      attributes: {
        'gen_ai.operation.name': 'chat',
        'gen_ai.request.model': 'gpt-5',
        'error.message': 'rate limited',
      },
    }),
  },
  {
    // Eve agent spans carry the user's message as the session title and the channel input.
    name: 'Eve content keys stripped by default',
    options: {},
    compare: 'exact',
    span: span({
      scope: { name: 'eve.agent', version: '1.0.0' },
      attributes: {
        'gen_ai.operation.name': 'chat',
        'gen_ai.request.model': 'claude-haiku-4-5',
        'agent.session.title': 'Refund order 123 for jane@example.com',
        'agent.channel.delivery.input': '{"text":"Refund order 123"}',
        'ai.response.tool_calls': '[{"toolName":"refund","input":{"order":"123"}}]',
        'agent.channel.name': 'slack',
      },
    }),
  },
  {
    name: 'agent.session.title kept on spans from other instrumentation scopes',
    options: {},
    compare: 'exact',
    span: span({
      attributes: {
        'gen_ai.operation.name': 'chat',
        'gen_ai.request.model': 'gpt-5',
        'agent.session.title': 'nightly-batch',
      },
    }),
  },
  {
    // AI SDK v7 GenAI spans record tool descriptions and JSON schemas when inputs are recorded.
    name: 'AI SDK v7 gen_ai.tool.definitions stripped by default',
    options: {},
    compare: 'exact',
    span: span({
      scope: { name: 'ai', version: '7.0.154' },
      attributes: {
        'gen_ai.operation.name': 'chat',
        'gen_ai.request.model': 'claude-haiku-4-5',
        'gen_ai.provider.name': 'anthropic',
        'gen_ai.tool.definitions': [
          '{"type":"function","name":"refund","description":"Refund an order for the signed-in customer","parameters":{"type":"object","properties":{"orderId":{"type":"string"}}}}',
        ],
      },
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
    linkTraceId: true,
    expectedInteractionTraceId: TRACE,
    span: span({
      attributes: { 'gen_ai.operation.name': 'chat', 'gen_ai.request.model': 'gpt-5' },
    }),
  },
  {
    name: 'interaction_join_sets_no_trace_id_by_default',
    options: {},
    compare: 'exact',
    interaction: { interactionId: INTERACTION_ID, conversationId: 'conv_interaction' },
    expectedInteractionTraceId: null,
    span: span({ attributes: { 'gen_ai.operation.name': 'chat' } }),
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
    linkTraceId: true,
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
    linkTraceId: true,
    expectedInteractionTraceId: TRACE,
    expectedExportedByDefault: false,
    span: span({
      name: 'GET /orders',
      kind: 'server',
      attributes: { 'http.request.method': 'GET' },
    }),
  },
  {
    name: 'content_masked_with_capture',
    options: { captureContent: true },
    compare: 'exact',
    span: span({
      attributes: {
        'gen_ai.operation.name': 'chat',
        'gen_ai.input.messages':
          '[{"role":"user","parts":[{"type":"text","content":"I am jane.doe@example.com, card 4111 1111 1111 1111"}]}]',
        'gen_ai.request.model': 'gpt-5',
      },
      events: [
        {
          name: 'gen_ai.user.message',
          timeUnixNano: '1760000000100000000',
          attributes: { content: 'reach me at jane.doe@example.com' },
        },
      ],
    }),
  },
  {
    name: 'request_headers_never_exported',
    options: {},
    compare: 'exact',
    span: span({
      attributes: {
        'gen_ai.operation.name': 'chat',
        'ai.request.headers.authorization': 'Bearer gw-0123456789abcdef0123',
        'ai.request.headers.x-tenant': 'acme',
      },
    }),
  },
  {
    name: 'request_headers_never_exported_with_capture',
    options: { captureContent: true },
    compare: 'exact',
    span: span({
      attributes: {
        'gen_ai.operation.name': 'chat',
        'ai.request.headers.authorization': 'Bearer gw-0123456789abcdef0123',
      },
    }),
  },
  {
    name: 'http_client_details_never_exported',
    options: { exportAllSpans: true, captureContent: true },
    compare: 'exact',
    span: span({
      name: 'GET /chat',
      kind: 'server',
      attributes: {
        'http.request.method': 'GET',
        'http.route': '/chat',
        'http.request.header.authorization': ['Bearer abc'],
        'http.response.header.set-cookie': ['sid=1'],
        'client.address': '203.0.113.7',
        'network.peer.address': '203.0.113.7',
        'user_agent.original': 'Mozilla/5.0',
        'url.full': 'https://app.example.com/chat?email=jane%40example.com',
        'url.path': '/chat',
        'url.query': 'email=jane%40example.com',
        'http.url': 'https://app.example.com/chat?x=1',
        'http.target': '/chat?x=1',
        'http.user_agent': 'Mozilla/5.0',
        'http.client_ip': '203.0.113.7',
        'net.peer.ip': '203.0.113.7',
      },
    }),
  },
  {
    name: 'traceloop_entity_io_is_content',
    options: {},
    compare: 'exact',
    span: span({
      attributes: {
        'traceloop.span.kind': 'workflow',
        'gen_ai.operation.name': 'chat',
        'traceloop.entity.input': '{"question":"where is my refund?"}',
        'traceloop.entity.output': '{"answer":"on its way"}',
      },
    }),
  },
  {
    name: 'provider_metadata_is_content',
    options: {},
    compare: 'exact',
    span: span({
      attributes: {
        'gen_ai.operation.name': 'chat',
        'ai.response.providerMetadata':
          '{"google":{"groundingMetadata":{"webSearchQueries":["x"]}}}',
      },
    }),
  },
  {
    name: 'failing_track_keeps_the_batch',
    options: {},
    compare: 'exact',
    client: { throw_on_span_id: '00000000000000b1' },
    spans: [
      span({ spanId: '00000000000000b1', attributes: { 'gen_ai.operation.name': 'chat' } }),
      span({ spanId: '00000000000000b2', attributes: { 'gen_ai.operation.name': 'chat' } }),
    ],
  },
  {
    name: 'error_text_stripped_by_default',
    options: {},
    compare: 'exact',
    span: {
      traceId: '4bf92f3577b34da6a3ce929d0e0e4736',
      spanId: '00f067aa0ba902b7',
      name: 'chat gpt-5',
      kind: 'client',
      startTimeUnixNano: '1760000000000000000',
      endTimeUnixNano: '1760000002500250001',
      resource: {
        'service.name': 'chat-api',
        'telemetry.sdk.language': 'fixture',
      },
      scope: {
        name: 'fixture-instrumentation',
        version: '1.0.0',
      },
      attributes: {
        'gen_ai.operation.name': 'chat',
      },
      events: [
        {
          name: 'exception',
          timeUnixNano: '1760000000100000000',
          attributes: {
            'exception.type': 'PromptError',
            'exception.message':
              'Could not answer prompt: email jane.doe@example.com, card 4111 1111 1111 1111',
            'exception.stacktrace':
              'PromptError: prompt for jane.doe@example.com\n  at chat (card 4111 1111 1111 1111)',
            'exception.escaped': true,
          },
        },
      ],
      status: {
        code: 'error',
        message: 'Failed prompt: email jane.doe@example.com, card 4111 1111 1111 1111',
      },
    },
  },
  {
    name: 'error_text_kept_with_capture',
    options: {
      captureContent: true,
    },
    compare: 'exact',
    span: {
      traceId: '4bf92f3577b34da6a3ce929d0e0e4736',
      spanId: '00f067aa0ba902b7',
      name: 'chat gpt-5',
      kind: 'client',
      startTimeUnixNano: '1760000000000000000',
      endTimeUnixNano: '1760000002500250001',
      resource: {
        'service.name': 'chat-api',
        'telemetry.sdk.language': 'fixture',
      },
      scope: {
        name: 'fixture-instrumentation',
        version: '1.0.0',
      },
      attributes: {
        'gen_ai.operation.name': 'chat',
      },
      events: [
        {
          name: 'exception',
          timeUnixNano: '1760000000100000000',
          attributes: {
            'exception.type': 'PromptError',
            'exception.message':
              'Could not answer prompt: email jane.doe@example.com, card 4111 1111 1111 1111',
            'exception.stacktrace':
              'PromptError: prompt for jane.doe@example.com\n  at chat (card 4111 1111 1111 1111)',
            'exception.escaped': true,
          },
        },
      ],
      status: {
        code: 'error',
        message: 'Failed prompt: email jane.doe@example.com, card 4111 1111 1111 1111',
      },
    },
  },
  {
    name: 'content_keys_stripped_from_resource_scope_and_links',
    options: {},
    compare: 'exact',
    span: {
      traceId: '4bf92f3577b34da6a3ce929d0e0e4736',
      spanId: '00f067aa0ba902b7',
      name: 'chat gpt-5',
      kind: 'client',
      startTimeUnixNano: '1760000000000000000',
      endTimeUnixNano: '1760000002500250001',
      resource: {
        'service.name': 'chat-api',
        'gen_ai.input.messages':
          '[{"role":"user","parts":[{"type":"text","content":"I am jane.doe@example.com, card 4111 1111 1111 1111"}]}]',
        'input.value': 'reach me at jane.doe@example.com',
        'ai.request.headers.authorization': 'Bearer gw-0123456789abcdef0123',
        'http.request.header.authorization': 'Bearer request-secret',
        'http.response.header.set-cookie': 'sid=response-secret',
      },
      scope: {
        name: 'fixture-instrumentation',
        version: '1.0.0',
        attributes: {
          'scope.component': 'chat-instrumentation',
          'gen_ai.input.messages':
            '[{"role":"user","parts":[{"type":"text","content":"I am jane.doe@example.com, card 4111 1111 1111 1111"}]}]',
          'input.value': 'reach me at jane.doe@example.com',
          'ai.request.headers.authorization': 'Bearer gw-0123456789abcdef0123',
          'http.request.header.authorization': 'Bearer request-secret',
          'http.response.header.set-cookie': 'sid=response-secret',
        },
      },
      attributes: {
        'gen_ai.operation.name': 'chat',
      },
      links: [
        {
          traceId: '11111111111111111111111111111111',
          spanId: '2222222222222222',
          attributes: {
            'link.relationship': 'retry',
            'gen_ai.input.messages':
              '[{"role":"user","parts":[{"type":"text","content":"I am jane.doe@example.com, card 4111 1111 1111 1111"}]}]',
            'input.value': 'reach me at jane.doe@example.com',
            'ai.request.headers.authorization': 'Bearer gw-0123456789abcdef0123',
            'http.request.header.authorization': 'Bearer request-secret',
            'http.response.header.set-cookie': 'sid=response-secret',
          },
        },
      ],
    },
  },
  {
    name: 'content_keys_in_resource_scope_and_links_with_capture',
    options: {
      captureContent: true,
    },
    compare: 'exact',
    span: {
      traceId: '4bf92f3577b34da6a3ce929d0e0e4736',
      spanId: '00f067aa0ba902b7',
      name: 'chat gpt-5',
      kind: 'client',
      startTimeUnixNano: '1760000000000000000',
      endTimeUnixNano: '1760000002500250001',
      resource: {
        'service.name': 'chat-api',
        'gen_ai.input.messages':
          '[{"role":"user","parts":[{"type":"text","content":"I am jane.doe@example.com, card 4111 1111 1111 1111"}]}]',
        'input.value': 'reach me at jane.doe@example.com',
        'ai.request.headers.authorization': 'Bearer gw-0123456789abcdef0123',
        'http.request.header.authorization': 'Bearer request-secret',
        'http.response.header.set-cookie': 'sid=response-secret',
      },
      scope: {
        name: 'fixture-instrumentation',
        version: '1.0.0',
        attributes: {
          'scope.component': 'chat-instrumentation',
          'gen_ai.input.messages':
            '[{"role":"user","parts":[{"type":"text","content":"I am jane.doe@example.com, card 4111 1111 1111 1111"}]}]',
          'input.value': 'reach me at jane.doe@example.com',
          'ai.request.headers.authorization': 'Bearer gw-0123456789abcdef0123',
          'http.request.header.authorization': 'Bearer request-secret',
          'http.response.header.set-cookie': 'sid=response-secret',
        },
      },
      attributes: {
        'gen_ai.operation.name': 'chat',
      },
      links: [
        {
          traceId: '11111111111111111111111111111111',
          spanId: '2222222222222222',
          attributes: {
            'link.relationship': 'retry',
            'gen_ai.input.messages':
              '[{"role":"user","parts":[{"type":"text","content":"I am jane.doe@example.com, card 4111 1111 1111 1111"}]}]',
            'input.value': 'reach me at jane.doe@example.com',
            'ai.request.headers.authorization': 'Bearer gw-0123456789abcdef0123',
            'http.request.header.authorization': 'Bearer request-secret',
            'http.response.header.set-cookie': 'sid=response-secret',
          },
        },
      ],
    },
  },

  {
    name: 'structured_content_masked_with_capture',
    options: { captureContent: true },
    compare: 'exact',
    span: span({
      attributes: {
        'gen_ai.operation.name': 'chat',
        'input.value': {
          text: 'jane@example.com',
          nested: { items: [7, true, null, { text: 'card 4111 1111 1111 1111' }] },
        },
      },
      events: [
        {
          name: 'gen_ai.user.message',
          timeUnixNano: '1760000000100000000',
          attributes: {
            content: ['jane@example.com', 7, false, null, { nested: ['ops@example.com'] }],
          },
        },
      ],
    }),
  },
  {
    name: 'structured_content_masked_in_resource_scope_and_links',
    options: { captureContent: true },
    compare: 'exact',
    span: span({
      attributes: {
        'gen_ai.operation.name': 'chat',
        'input.value': ['jane@example.com', { nested: { text: 'ops@example.com' } }, 7],
      },
      resource: {
        'service.name': 'chat-api',
        'input.value': { text: 'jane@example.com' },
      },
      scope: {
        name: 'fixture-instrumentation',
        version: '1.0.0',
        attributes: { 'input.value': [7, { text: 'jane@example.com' }] },
      },
      links: [
        {
          traceId: '11111111111111111111111111111111',
          spanId: '2222222222222222',
          attributes: { 'input.value': { nested: ['jane@example.com', false] } },
        },
      ],
    }),
  },
  ...[false, true].map((captureContent): Case => ({
    name: `traceloop_tool_capture_${captureContent}`,
    options: { captureContent },
    compare: 'exact',
    expectedExportedByDefault: true,
    span: span({
      name: 'lookup_order.tool',
      kind: 'internal',
      attributes: {
        'traceloop.span.kind': 'tool',
        'traceloop.entity.name': 'lookup_order',
        'traceloop.entity.input': '{"email":"ann@example.com"}',
        'traceloop.entity.output': '{"email":"ann@example.com","status":"shipped"}',
      },
    }),
  })),
  {
    name: 'semantic_kernel_singular_finish_summary',
    options: {},
    compare: 'exact',
    span: span({
      attributes: {
        'gen_ai.operation.name': 'chat',
        'gen_ai.response.finish_reason': 'FinishReason.STOP',
      },
    }),
  },
];

/** The fixture span after the span processor's `onStart` ran under the case's AI context. */
function startedSpan(c: Case): { span: ReadableSpan; interactionTraceId: string | undefined } {
  const readable = fixtureToSpan({ ...c.span!, attributes: { ...c.span!.attributes } });
  if (!c.aiContext && !c.interaction) return { span: readable, interactionTraceId: undefined };
  const attributes = readable.attributes as Record<string, unknown>;
  const span = {
    ...readable,
    setAttribute(key: string, value: unknown) {
      attributes[key] = value;
      return span;
    },
  } as unknown as Span;
  const processor = createSpanProcessor({
    analytics: { track() {} },
    processor: 'simple',
    linkTraceId: c.linkTraceId === true,
  });
  let interaction: Interaction | undefined;
  aiContext(c.aiContext ?? {}, () => {
    interaction = c.interaction && new Interaction(c.interaction);
    if (interaction) interaction.run(() => processor.onStart(span, ROOT_CONTEXT));
    else processor.onStart(span, ROOT_CONTEXT);
  });
  return { span: readable, interactionTraceId: interaction?.traceId };
}

const wire = (message: Parameters<typeof toWireEvent>[0]) => {
  const { context: _context, type: _type, ...rest } = toWireEvent(message);
  return rest;
};

/** A `spans` case: the messages the client received from one export of every span. */
function exportBatch(c: Case) {
  const received: Record<string, unknown>[] = [];
  const exporter = new RudderStackSpanExporter({
    ...c.options,
    analytics: {
      track(message: SpanTrackMessage) {
        if (message.properties.span_id === c.client?.throw_on_span_id)
          throw new Error('track failed');
        received.push(wire(message));
      },
    },
  });
  let code: number | undefined;
  exporter.export(c.spans!.map(fixtureToSpan), (result) => (code = result.code));
  return { received, code };
}

function build(c: Case) {
  if (c.spans) return exportBatch(c).received as unknown as ReturnType<typeof wire>;
  const message = spanToTrackMessage(startedSpan(c).span, c.options);
  return message ? wire(message) : null;
}

/** OTLP attributes are maps; their KeyValue array order is not part of the wire contract. */
function normalizeAttributeOrder(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(normalizeAttributeOrder);
  if (value === null || typeof value !== 'object') return value;
  return Object.fromEntries(
    Object.entries(value).map(([key, child]) => [
      key,
      key === 'attributes' && Array.isArray(child)
        ? [...child].sort((a, b) => a.key.localeCompare(b.key)).map(normalizeAttributeOrder)
        : normalizeAttributeOrder(child),
    ]),
  );
}

describe('cross-language conformance fixture', () => {
  if (process.env.UPDATE_FIXTURES || !existsSync(FIXTURE)) {
    const fixture = {
      description:
        "Span inputs and the exact ai_otel_span message (minus context.wrapperLibrary and the type key the RudderStack client adds) both SDKs must produce. Cases with aiContext/interaction run the span processor (created with linkTraceId when the case sets it) onStart under that AI context (and interaction) first; expectedInteractionTraceId is the interaction trace id afterwards (null: none); expectedExportedByDefault is whether the default AI-span filter exports the started span. Generated by ai-sdk-node test/tracing/conformance.test.ts. With captureContent, every string inside content attributes and attributes of content events is recursively masked as spec/fixtures/redaction-v0.1.json specifies (any withheld nested string removes the whole attribute); ai.request.headers.*, http.request.header.* and http.response.header.* attributes and the client address, user agent and URL attributes (client.address, http.client_ip, net.peer.ip, network.peer.address, user_agent.original, http.user_agent, url.full, url.path, url.query, http.url, http.target) are never exported. A case with `spans` (instead of `span`) exports them in one batch through the exporter; `client.throw_on_span_id` makes the client's track() throw for that span's message; `expected` is then the list of messages the client received (the export result is FAILED). Attribute maps in span inputs accept JSON values, including nested objects and mixed arrays (objects encode as OTLP kvlistValue). Span inputs optionally include scope.attributes (an attribute map) and links (an array of {traceId, spanId, attributes}, with attributes an attribute map).",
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
      if (c.spans) {
        expect(actual).toEqual(c.expected);
        expect(exportBatch(c).code).toBe(c.client ? 1 : 0);
        return;
      }
      if (c.expectedInteractionTraceId !== undefined)
        expect(startedSpan(c).interactionTraceId).toBe(c.expectedInteractionTraceId ?? undefined);
      if (c.expectedExportedByDefault !== undefined)
        expect(isAiSpan(startedSpan(c).span)).toBe(c.expectedExportedByDefault);
      if (c.compare === 'exact') {
        expect(normalizeAttributeOrder(actual)).toEqual(normalizeAttributeOrder(c.expected));
      } else {
        expect(actual.properties!.truncated).toBe(true);
        expect(actual.messageId).toBe(c.expected.messageId);
        expect(
          Buffer.byteLength(JSON.stringify(spanToTrackMessage(fixtureToSpan(c.span!), c.options))),
        ).toBeLessThanOrEqual(c.options.maxEventBytes!);
      }
      // A custom event name is outside the schema's `event` const.
      if (!c.options.eventName)
        assertSpanEventsConform([spanToTrackMessage(startedSpan(c).span, c.options)!]);
    });
  }
});
