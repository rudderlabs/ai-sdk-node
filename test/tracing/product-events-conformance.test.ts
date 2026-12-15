// Cross-language conformance for `productEvents`: spec/fixtures/tracing-product-events-v0.1.json holds
// an interaction, an ordered list of finished spans and wrapper-reported calls, and the exact
// product events both the Node and Python SDKs must emit. Regenerate with UPDATE_FIXTURES=1 after an
// intentional change, review the diff, and copy it byte for byte to the Python repo.
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { ROOT_CONTEXT, type Attributes } from '@opentelemetry/api';
import type { Span } from '@opentelemetry/sdk-trace-base';
import { describe, expect, it, vi } from 'vitest';
import {
  startInteraction,
  flush,
  type ClassifierOptions,
  type LlmCall,
  type ModelPrice,
  type StartInteractionOptions,
} from '../../src/index.ts';
import { createSpanProcessor } from '../../src/tracing/setup.ts';
import { setup } from '../helpers.ts';
import { fixtureToSpan, type FixtureSpan } from './helpers.ts';

type Json = Record<string, unknown>;

type Step =
  | { op: 'span'; span: FixtureSpan }
  | { op: 'span_start'; span: FixtureSpan }
  | { op: 'span_on_end'; span: FixtureSpan }
  | {
      op: 'wrapper_call';
      call: Omit<LlmCall, 'startedAt' | 'endedAt' | 'outputText'> & {
        startTimeUnixNano: string;
        endTimeUnixNano: string;
        toolCallIds?: string[];
      };
    }
  | { op: 'end'; responseText?: string }
  | { op: 'flush' | 'shutdown' | 'sdk_flush' }
  | { op: 'expect_recorded_calls'; count: number }
  | { op: 'advance_clock'; timeUnixNano: string };

interface Case {
  name: string;
  description: string;
  config: {
    captureContent?: boolean;
    /** Advance Date.now with span starts/ends for lifecycle decisions. */
    advanceClock?: boolean;
    /** Keep numeric per-call durations and original event timestamps relative to T0. */
    exactCallTiming?: boolean;
    emitLlmCalls?: boolean;
    /** Keep call_index only when the fixture includes it. */
    perCallContent?: boolean;
    toolBreakdown?: boolean;
    prices?: Record<string, ModelPrice>;
    /** `processor_only`: the client goes to the span processor only, not to `configure()`. */
    analytics?: 'processor_only';
    classifier?: {
      intents?: string[];
      outcomes?: string[];
      classify: { intent?: string; outcome?: string; intent_summary?: string };
      delay_ms?: number;
    };
  };
  interaction: StartInteractionOptions;
  steps: Step[];
}

const FIXTURE = new URL('../../spec/fixtures/tracing-product-events-v0.1.json', import.meta.url);
const T0 = 1760000000000000000n;
const TRACE = '4bf92f3577b34da6a3ce929d0e0e4736';
const INTERACTION_ID = 'int_fixture_1';
const ms = (n: number) => String(T0 + BigInt(n) * 1_000_000n);

const INTERACTION: StartInteractionOptions = {
  interactionId: INTERACTION_ID,
  conversationId: 'conv_fixture_1',
  userId: 'user_1',
  feature: 'support_bot',
  promptText: 'Where is my order 1234?',
};

let spanCounter = 0;
/** A finished span of the fixture interaction, `from`..`to` ms after T0. */
const span = (
  name: string,
  from: number,
  to: number,
  attributes: Attributes,
  // `parentSpanId: undefined` makes a root span.
  extra: { [K in keyof FixtureSpan]?: FixtureSpan[K] | undefined } = {},
): Step => ({
  op: 'span',
  span: JSON.parse(
    JSON.stringify({
      traceId: TRACE,
      spanId: (++spanCounter).toString(16).padStart(16, '0'),
      parentSpanId: '00000000000000aa',
      name,
      kind: 'client',
      startTimeUnixNano: ms(from),
      endTimeUnixNano: ms(to),
      attributes: { 'rudderstack.interaction_id': INTERACTION_ID, ...attributes },
      status: { code: 'ok' },
      resource: { 'service.name': 'chat-api' },
      scope: { name: 'fixture-instrumentation', version: '1.0.0' },
      ...extra,
    }),
  ) as FixtureSpan,
});

const openaiChat = (extra: Attributes = {}): Attributes => ({
  'gen_ai.operation.name': 'chat',
  'gen_ai.provider.name': 'openai',
  'gen_ai.request.model': 'gpt-5',
  'gen_ai.response.model': 'gpt-5-2026-08-01',
  'gen_ai.usage.input_tokens': 1200,
  'gen_ai.usage.output_tokens': 300,
  'gen_ai.response.finish_reasons': ['stop'],
  ...extra,
});

const output = (text: string) =>
  JSON.stringify([
    { role: 'assistant', parts: [{ type: 'text', content: text }], finish_reason: 'stop' },
  ]);

const PRICES: Record<string, ModelPrice> = {
  'gpt-5': { inputPerMtok: 1.25, outputPerMtok: 10, cachedInputPerMtok: 0.125, provider: 'openai' },
  'claude-sonnet-5': {
    inputPerMtok: 3,
    outputPerMtok: 15,
    cachedInputPerMtok: 0.3,
    cacheWritePerMtok: 3.75,
    provider: 'anthropic',
  },
};

const end: Step = { op: 'end' };

const CASES: Case[] = [
  {
    name: 'genai_single_call',
    description: 'One GenAI chat span: model, tokens, cached tokens, cost, finish reason.',
    config: { prices: PRICES },
    interaction: INTERACTION,
    steps: [
      span('chat gpt-5', 100, 1600, {
        ...openaiChat(),
        'gen_ai.response.id': 'chatcmpl-1',
        'gen_ai.usage.cache_read.input_tokens': 200,
      }),
      end,
    ],
  },
  {
    name: 'genai_agent_with_tool',
    description:
      'Agent run: two chat spans and one execute_tool span count; the invoke_agent span does not.',
    config: { prices: PRICES },
    interaction: INTERACTION,
    steps: [
      span(
        'chat gpt-5',
        100,
        900,
        openaiChat({
          'gen_ai.response.id': 'chatcmpl-1',
          'gen_ai.response.finish_reasons': ['tool_calls'],
          'gen_ai.usage.output_tokens': 40,
        }),
      ),
      span(
        'execute_tool lookup_order',
        910,
        950,
        {
          'gen_ai.operation.name': 'execute_tool',
          'gen_ai.tool.name': 'lookup_order',
          'gen_ai.tool.call.id': 'call_1',
        },
        { kind: 'internal' },
      ),
      span(
        'chat gpt-5',
        960,
        1800,
        openaiChat({ 'gen_ai.response.id': 'chatcmpl-2', 'gen_ai.usage.input_tokens': 1300 }),
      ),
      span(
        'invoke_agent support',
        90,
        1810,
        {
          'gen_ai.operation.name': 'invoke_agent',
          'gen_ai.provider.name': 'openai',
          'gen_ai.request.model': 'gpt-5',
          'gen_ai.usage.input_tokens': 2500,
          'gen_ai.usage.output_tokens': 340,
        },
        { kind: 'internal', parentSpanId: undefined },
      ),
      end,
    ],
  },
  {
    name: 'genai_error_rate_limit',
    description:
      'A chat span with status ERROR, http.response.status_code 429 and an exception event: rate_limit.',
    config: { prices: PRICES },
    interaction: INTERACTION,
    steps: [
      span(
        'chat gpt-5',
        100,
        300,
        {
          'gen_ai.operation.name': 'chat',
          'gen_ai.provider.name': 'openai',
          'gen_ai.request.model': 'gpt-5',
          'http.response.status_code': 429,
        },
        {
          status: { code: 'error', message: 'Too many requests' },
          events: [
            {
              name: 'exception',
              timeUnixNano: ms(299),
              attributes: { 'exception.type': 'AI_APICallError', 'exception.message': 'rate' },
            },
          ],
        },
      ),
      end,
    ],
  },
  {
    name: 'genai_error_type_timeout',
    description:
      'error.type alone (as @opentelemetry/instrumentation-openai sets it) maps to timeout.',
    config: {},
    interaction: INTERACTION,
    steps: [
      span(
        'chat gpt-5',
        100,
        300,
        {
          'gen_ai.operation.name': 'chat',
          'gen_ai.provider.name': 'openai',
          'gen_ai.request.model': 'gpt-5',
          'error.type': 'APIConnectionTimeoutError',
        },
        { status: { code: 'error' } },
      ),
      end,
    ],
  },
  {
    name: 'openinference_cancelled',
    description: 'An OpenInference LLM span that failed with an AbortError is a cancelled call.',
    config: { prices: PRICES },
    interaction: INTERACTION,
    steps: [
      span(
        'OpenAI Chat Completions',
        100,
        400,
        {
          'openinference.span.kind': 'LLM',
          'llm.provider': 'openai',
          'llm.system': 'openai',
          'llm.model_name': 'gpt-5',
          'llm.token_count.prompt': 50,
        },
        {
          kind: 'internal',
          status: { code: 'error', message: 'Request was aborted.' },
          events: [
            {
              name: 'exception',
              timeUnixNano: ms(399),
              attributes: { 'exception.type': 'APIUserAbortError' },
            },
          ],
        },
      ),
      end,
    ],
  },
  {
    name: 'genai_streaming_ttft',
    description:
      'gen_ai.response.time_to_first_chunk (seconds from the span start) sets time_to_first_token_ms.',
    config: {},
    interaction: INTERACTION,
    steps: [
      span(
        'chat gpt-5',
        100,
        1600,
        openaiChat({
          'gen_ai.request.stream': true,
          'gen_ai.response.time_to_first_chunk': 0.25,
        }),
      ),
      end,
    ],
  },
  {
    name: 'wrapper_and_span_same_response_id',
    description:
      'A wrapper call and a span with the same provider response id count once; so does their tool call id.',
    config: { prices: PRICES },
    interaction: INTERACTION,
    steps: [
      {
        op: 'wrapper_call',
        call: {
          integration: 'openai',
          provider: 'openai',
          model: 'gpt-5-2026-08-01',
          inputTokens: 1200,
          outputTokens: 300,
          responseId: 'chatcmpl-1',
          finishReason: 'tool_calls',
          startTimeUnixNano: ms(100),
          endTimeUnixNano: ms(1600),
          toolCallIds: ['call_1'],
        },
      },
      span(
        'chat gpt-5',
        110,
        1590,
        openaiChat({
          'gen_ai.response.id': 'chatcmpl-1',
          'gen_ai.response.finish_reasons': ['tool_calls'],
        }),
      ),
      span(
        'execute_tool lookup_order',
        1610,
        1650,
        { 'gen_ai.operation.name': 'execute_tool', 'gen_ai.tool.call.id': 'call_1' },
        { kind: 'internal' },
      ),
      end,
    ],
  },
  {
    name: 'wrapper_then_span_overlapping_without_response_id',
    description:
      'A span without a response id overlapping an earlier wrapper call of the same provider is that call.',
    config: { prices: PRICES },
    interaction: INTERACTION,
    steps: [
      {
        op: 'wrapper_call',
        call: {
          integration: 'vercel-ai-sdk',
          provider: 'anthropic',
          model: 'claude-sonnet-5',
          inputTokens: 900,
          outputTokens: 120,
          responseId: 'msg_1',
          finishReason: 'stop',
          startTimeUnixNano: ms(150),
          endTimeUnixNano: ms(1500),
        },
      },
      span('chat claude-sonnet-5', 100, 1550, {
        'gen_ai.operation.name': 'chat',
        'gen_ai.provider.name': 'anthropic',
        'gen_ai.request.model': 'claude-sonnet-5',
        'gen_ai.usage.input_tokens': 900,
        'gen_ai.usage.output_tokens': 120,
      }),
      end,
    ],
  },
  {
    name: 'span_then_wrapper_overlapping_without_response_id',
    description:
      'A wrapper outside the instrumentation reports after the span ended: still one call (tagged tracing).',
    config: { prices: PRICES },
    interaction: INTERACTION,
    steps: [
      span('chat claude-sonnet-5', 120, 1490, {
        'gen_ai.operation.name': 'chat',
        'gen_ai.provider.name': 'anthropic',
        'gen_ai.request.model': 'claude-sonnet-5',
        'gen_ai.response.model': 'claude-sonnet-5',
        'gen_ai.usage.input_tokens': 900,
        'gen_ai.usage.output_tokens': 120,
        'gen_ai.response.finish_reasons': ['stop'],
      }),
      {
        op: 'wrapper_call',
        call: {
          integration: 'anthropic',
          provider: 'anthropic',
          model: 'claude-sonnet-5',
          inputTokens: 900,
          outputTokens: 120,
          responseId: 'msg_1',
          finishReason: 'end_turn',
          startTimeUnixNano: ms(100),
          endTimeUnixNano: ms(1500),
        },
      },
      end,
    ],
  },
  {
    name: 'sequential_calls_not_merged',
    description:
      'A wrapper call and a later span of the same provider that do not overlap are two calls.',
    config: { prices: PRICES },
    interaction: INTERACTION,
    steps: [
      {
        op: 'wrapper_call',
        call: {
          integration: 'anthropic',
          provider: 'anthropic',
          model: 'claude-sonnet-5',
          inputTokens: 500,
          outputTokens: 50,
          responseId: 'msg_1',
          finishReason: 'tool_use',
          startTimeUnixNano: ms(100),
          endTimeUnixNano: ms(700),
        },
      },
      span('chat claude-sonnet-5', 800, 1500, {
        'gen_ai.operation.name': 'chat',
        'gen_ai.provider.name': 'anthropic',
        'gen_ai.request.model': 'claude-sonnet-5',
        'gen_ai.usage.input_tokens': 700,
        'gen_ai.usage.output_tokens': 90,
        'gen_ai.response.finish_reasons': ['stop'],
      }),
      end,
    ],
  },
  {
    name: 'span_after_interaction_end',
    description: 'A span that ends after its interaction ended is ignored.',
    config: {},
    interaction: INTERACTION,
    steps: [
      span('chat gpt-5', 100, 900, openaiChat({ 'gen_ai.response.id': 'chatcmpl-1' })),
      end,
      span('chat gpt-5', 950, 1900, openaiChat({ 'gen_ai.response.id': 'chatcmpl-2' })),
    ],
  },
  {
    name: 'unknown_interaction_id',
    description: 'A span naming an interaction that is not open in this process is ignored.',
    config: {},
    interaction: INTERACTION,
    steps: [
      span('chat gpt-5', 100, 900, {
        ...openaiChat(),
        'rudderstack.interaction_id': 'int_somewhere_else',
      }),
      end,
    ],
  },
  {
    name: 'non_llm_spans_ignored',
    description:
      'Agent, workflow, embedding, HTTP and chain spans inside the interaction are not model calls; only the chat span counts.',
    config: {},
    interaction: INTERACTION,
    steps: [
      span('invoke_agent support', 10, 2000, {
        'gen_ai.operation.name': 'invoke_agent',
        'gen_ai.provider.name': 'openai',
        'gen_ai.usage.input_tokens': 999,
      }),
      span('embeddings text-embedding-3-small', 20, 80, {
        'gen_ai.operation.name': 'embeddings',
        'gen_ai.provider.name': 'openai',
        'gen_ai.usage.input_tokens': 8,
      }),
      span('POST', 30, 90, { 'http.request.method': 'POST', 'http.response.status_code': 200 }),
      span('RunnableSequence', 40, 95, {
        'openinference.span.kind': 'CHAIN',
        'llm.token_count.prompt': 5,
      }),
      span('OpenAI Embeddings', 41, 96, {
        'openinference.span.kind': 'EMBEDDING',
        'llm.token_count.prompt': 5,
      }),
      span('openai.rerank', 42, 97, {
        'llm.request.type': 'rerank',
        'gen_ai.usage.prompt_tokens': 5,
      }),
      span('support.workflow', 43, 98, { 'traceloop.span.kind': 'workflow' }),
      span('chat gpt-5', 100, 900, openaiChat({ 'gen_ai.response.id': 'chatcmpl-1' })),
      end,
    ],
  },
  {
    name: 'content_capture_on',
    description:
      'With content capture on, response_text is the output text of the last successful LLM-call span (a failed final span still fails the answer).',
    config: { captureContent: true },
    interaction: INTERACTION,
    steps: [
      span(
        'chat gpt-5',
        100,
        900,
        openaiChat({
          'gen_ai.response.id': 'chatcmpl-1',
          'gen_ai.output.messages': output('Let me check that order.'),
        }),
      ),
      span(
        'chat gpt-5',
        1000,
        1900,
        openaiChat({
          'gen_ai.response.id': 'chatcmpl-2',
          'gen_ai.output.messages': output('Order 1234 ships tomorrow.'),
        }),
      ),
      span(
        'chat gpt-5',
        1950,
        2000,
        { 'gen_ai.operation.name': 'chat', 'gen_ai.provider.name': 'openai' },
        { status: { code: 'error' } },
      ),
      end,
    ],
  },
  {
    name: 'content_capture_off',
    description: 'With content capture off, no prompt_text and no response_text.',
    config: { captureContent: false },
    interaction: INTERACTION,
    steps: [
      span(
        'chat gpt-5',
        100,
        900,
        openaiChat({
          'gen_ai.response.id': 'chatcmpl-1',
          'gen_ai.output.messages': output('Order 1234 ships tomorrow.'),
        }),
      ),
      end,
    ],
  },
  {
    name: 'content_capture_end_text_wins',
    description: 'Response text passed to end() wins over span output text.',
    config: { captureContent: true },
    interaction: INTERACTION,
    steps: [
      span(
        'chat gpt-5',
        100,
        900,
        openaiChat({ 'gen_ai.output.messages': output('From the span.') }),
      ),
      { op: 'end', responseText: 'From the app.' },
    ],
  },
  {
    name: 'emit_llm_calls_on',
    description: 'With emitLlmCalls on, every LLM-call span also emits ai_llm_response_received.',
    config: { emitLlmCalls: true, prices: PRICES },
    interaction: INTERACTION,
    steps: [
      span('chat gpt-5', 100, 900, openaiChat({ 'gen_ai.response.id': 'chatcmpl-1' })),
      span('chat claude-sonnet-5', 1000, 1900, {
        'gen_ai.operation.name': 'chat',
        'gen_ai.provider.name': 'anthropic',
        'gen_ai.request.model': 'claude-sonnet-5',
        'gen_ai.usage.input_tokens': 2000,
        'gen_ai.usage.output_tokens': 100,
        'gen_ai.usage.cache_read.input_tokens': 1500,
        'gen_ai.usage.cache_creation.input_tokens': 300,
        'gen_ai.response.finish_reasons': ['end_turn'],
      }),
      end,
    ],
  },
  {
    name: 'openllmetry_legacy_request_type',
    description:
      'Older OpenLLMetry spans: llm.request.type chat, gen_ai.system, prompt/completion tokens, gen_ai.completion.0.*.',
    config: { captureContent: true, prices: PRICES },
    interaction: INTERACTION,
    steps: [
      span('openai.chat', 100, 900, {
        'llm.request.type': 'chat',
        'gen_ai.system': 'OpenAI',
        'gen_ai.request.model': 'gpt-5',
        'gen_ai.response.model': 'gpt-5-2026-08-01',
        'gen_ai.response.id': 'chatcmpl-9',
        'gen_ai.usage.prompt_tokens': 400,
        'gen_ai.usage.completion_tokens': 60,
        'gen_ai.usage.cache_read_input_tokens': 100,
        'gen_ai.completion.0.finish_reason': 'stop',
        'gen_ai.completion.0.role': 'assistant',
        'gen_ai.completion.0.content': 'Order 1234 ships tomorrow.',
      }),
      end,
    ],
  },
  {
    name: 'openinference_llm_and_tool',
    description:
      'OpenInference LLM span (cache tokens, contents text) and TOOL span; CHAIN parent ignored.',
    config: { captureContent: true, prices: PRICES },
    interaction: INTERACTION,
    steps: [
      span(
        'Anthropic Messages',
        100,
        900,
        {
          'openinference.span.kind': 'LLM',
          'llm.provider': 'anthropic',
          'llm.system': 'anthropic',
          'llm.model_name': 'claude-sonnet-5',
          'llm.token_count.prompt': 2000,
          'llm.token_count.completion': 80,
          'llm.token_count.prompt_details.cache_read': 1500,
          'llm.token_count.prompt_details.cache_write': 300,
          'llm.finish_reason': 'end_turn',
          'llm.output_messages.0.message.role': 'assistant',
          'llm.output_messages.0.message.contents.0.message_content.type': 'text',
          'llm.output_messages.0.message.contents.0.message_content.text': 'Order 1234 ',
          'llm.output_messages.0.message.contents.1.message_content.type': 'text',
          'llm.output_messages.0.message.contents.1.message_content.text': 'ships tomorrow.',
          'output.mime_type': 'application/json',
          'output.value': '{"id":"msg_1"}',
        },
        { kind: 'internal' },
      ),
      span(
        'lookup_order',
        910,
        950,
        {
          'openinference.span.kind': 'TOOL',
          'tool.name': 'lookup_order',
          'tool_call.id': 'toolu_1',
        },
        { kind: 'internal' },
      ),
      span(
        'AgentExecutor',
        50,
        1000,
        { 'openinference.span.kind': 'CHAIN' },
        { kind: 'internal', parentSpanId: undefined },
      ),
      end,
    ],
  },
  {
    name: 'tool_breakdown_from_tool_spans',
    description:
      'toolBreakdown on: tool spans name, time and settle the calls a wrapper counted by id; a failed span is an error; a call with no span stays unknown.',
    config: { prices: PRICES, toolBreakdown: true },
    interaction: INTERACTION,
    steps: [
      {
        op: 'wrapper_call',
        call: {
          integration: 'openai',
          provider: 'openai',
          model: 'gpt-5-2026-08-01',
          inputTokens: 1200,
          outputTokens: 300,
          responseId: 'chatcmpl-1',
          finishReason: 'tool_calls',
          startTimeUnixNano: ms(100),
          endTimeUnixNano: ms(1600),
          toolCallIds: ['call_1', 'call_2', 'call_3'],
        },
      },
      span(
        'execute_tool lookup_order',
        1610,
        1650,
        {
          'gen_ai.operation.name': 'execute_tool',
          'gen_ai.tool.name': 'lookup_order',
          'gen_ai.tool.call.id': 'call_1',
        },
        { kind: 'internal' },
      ),
      span(
        'execute_tool refund',
        1610,
        1630,
        {
          'gen_ai.operation.name': 'execute_tool',
          'gen_ai.tool.name': 'refund',
          'gen_ai.tool.call.id': 'call_2',
        },
        { kind: 'internal', status: { code: 'error', message: 'backend down' } },
      ),
      span(
        'lookup_order',
        1660,
        1670,
        { 'openinference.span.kind': 'TOOL', 'tool.name': 'lookup_order' },
        { kind: 'internal' },
      ),
      end,
    ],
  },
  {
    name: 'client_from_tracing_setup',
    description:
      'No configure() client: span-built product events go to the client the span processor was given.',
    config: { prices: PRICES, analytics: 'processor_only' },
    interaction: INTERACTION,
    steps: [span('chat gpt-5', 100, 1600, openaiChat({ 'gen_ai.response.id': 'chatcmpl-1' })), end],
  },
  {
    name: 'classification_waits_for_processor_flush',
    description:
      "The span processor's forceFlush waits for a pending classification, so it is sent before the flush returns.",
    config: {
      prices: PRICES,
      classifier: {
        intents: ['order_status', 'refund_request'],
        classify: { intent: 'order_status', outcome: 'resolved' },
        delay_ms: 50,
      },
    },
    interaction: INTERACTION,
    steps: [
      span('chat gpt-5', 100, 1600, openaiChat({ 'gen_ai.response.id': 'chatcmpl-1' })),
      end,
      { op: 'flush' },
    ],
  },
  {
    name: 'per_call_content_all_conventions',
    description:
      'With emitLlmCalls and captureContent, each LLM-call span sends call_index, input_messages, output_text and output_tool_calls read from gen_ai.*.messages, legacy gen_ai.prompt/completion.N and OpenInference llm.*_messages.N, masked.',
    config: { emitLlmCalls: true, captureContent: true, perCallContent: true, prices: PRICES },
    interaction: INTERACTION,
    steps: [
      span(
        'chat gpt-5',
        100,
        900,
        openaiChat({
          'gen_ai.response.id': 'chatcmpl-1',
          'gen_ai.system_instructions': JSON.stringify([{ type: 'text', content: 'Be brief.' }]),
          'gen_ai.input.messages': JSON.stringify([
            { role: 'user', parts: [{ type: 'text', content: 'Order 1234 for ann@example.com?' }] },
            {
              role: 'assistant',
              parts: [
                { type: 'tool_call', id: 'call_0', name: 'lookup_order', arguments: { id: '1' } },
              ],
            },
            {
              role: 'tool',
              parts: [{ type: 'tool_call_response', id: 'call_0', response: 'shipped' }],
            },
          ]),
          'gen_ai.output.messages': JSON.stringify([
            {
              role: 'assistant',
              parts: [
                { type: 'text', content: 'Checking.' },
                {
                  type: 'tool_call',
                  id: 'call_1',
                  name: 'get_tracking',
                  arguments: { id: '1234' },
                },
              ],
              finish_reason: 'tool_calls',
            },
          ]),
        }),
      ),
      span('chat gpt-5', 1000, 1900, {
        ...openaiChat({ 'gen_ai.response.id': 'chatcmpl-2' }),
        'gen_ai.prompt.0.role': 'system',
        'gen_ai.prompt.0.content': 'Be brief.',
        'gen_ai.prompt.1.role': 'user',
        'gen_ai.prompt.1.content': 'Thanks',
        'gen_ai.completion.0.role': 'assistant',
        'gen_ai.completion.0.content': 'You are welcome.',
      }),
      span('chat gpt-5', 2000, 2900, {
        ...openaiChat({ 'gen_ai.response.id': 'chatcmpl-3' }),
        'llm.input_messages.0.message.role': 'user',
        'llm.input_messages.0.message.content': 'Bye',
        'llm.output_messages.0.message.role': 'assistant',
        'llm.output_messages.0.message.tool_calls.0.tool_call.function.name': 'close_ticket',
        'llm.output_messages.0.message.tool_calls.0.tool_call.function.arguments': '{"id":"1234"}',
      }),
      end,
    ],
  },
  {
    name: 'per_call_content_data_uri_never_sent',
    description:
      'A data: URI image (OpenInference image.url, or a gen_ai uri part) is sent as a blob part with its media type and no bytes; blob parts lose their content; a https URL stays a uri part without its query string and fragment.',
    config: { emitLlmCalls: true, captureContent: true, perCallContent: true, prices: PRICES },
    interaction: INTERACTION,
    steps: [
      span('chat gpt-5', 100, 900, {
        ...openaiChat({ 'gen_ai.response.id': 'chatcmpl-1' }),
        'llm.input_messages.0.message.role': 'user',
        'llm.input_messages.0.message.contents.0.message_content.type': 'text',
        'llm.input_messages.0.message.contents.0.message_content.text': 'What is this?',
        'llm.input_messages.0.message.contents.1.message_content.type': 'image',
        'llm.input_messages.0.message.contents.1.message_content.image.image.url':
          'data:image/png;base64,SECRETIMAGEBYTES',
        'llm.input_messages.0.message.contents.2.message_content.type': 'image',
        'llm.input_messages.0.message.contents.2.message_content.image.image.url':
          'https://example.com/a.png?X-Amz-Signature=SECRETSIG#frag',
      }),
      span('chat gpt-5', 1000, 1900, {
        ...openaiChat({ 'gen_ai.response.id': 'chatcmpl-2' }),
        'gen_ai.input.messages': JSON.stringify([
          {
            role: 'user',
            parts: [
              { type: 'uri', modality: 'image', uri: 'data:image/jpeg;base64,SECRETURIBYTES' },
              { type: 'blob', modality: 'audio', mime_type: 'audio/wav', content: 'SECRETBLOB' },
            ],
          },
        ]),
      }),
      span('chat gpt-5', 2000, 2900, {
        ...openaiChat({ 'gen_ai.response.id': 'chatcmpl-3' }),
        'gen_ai.input.messages': JSON.stringify([
          {
            role: 'tool',
            parts: [
              {
                type: 'tool_call_response',
                id: 'call_1',
                response: {
                  image: {
                    type: 'image',
                    source_type: 'base64',
                    data: 'SECRETTOOLB64',
                    mime_type: 'image/png',
                  },
                  bytes: { 0: 83, 1: 69 },
                  note: 'ok',
                },
              },
            ],
          },
        ]),
      }),
      end,
    ],
  },
  {
    name: 'per_call_content_capture_off',
    description:
      'With emitLlmCalls but captureContent off, only call_index is added: none of the four content fields, whatever the span carries.',
    config: { emitLlmCalls: true, perCallContent: true, prices: PRICES },
    interaction: INTERACTION,
    steps: [
      span(
        'chat gpt-5',
        100,
        900,
        openaiChat({
          'gen_ai.response.id': 'chatcmpl-1',
          'gen_ai.input.messages': JSON.stringify([
            { role: 'user', parts: [{ type: 'text', content: 'Where is my order?' }] },
          ]),
          'gen_ai.output.messages': output('It shipped.'),
        }),
      ),
      end,
    ],
  },
  ...[
    { name: 'cache_write_new_key', attrs: { 'gen_ai.usage.cache_write.input_tokens': 300 } },
    {
      name: 'cache_write_prefers_new_key',
      attrs: {
        'gen_ai.usage.cache_write.input_tokens': 300,
        'gen_ai.usage.cache_creation.input_tokens': 900,
        'gen_ai.usage.cache_creation_input_tokens': 700,
      },
    },
    {
      name: 'cache_write_zero_wins',
      attrs: {
        'gen_ai.usage.cache_write.input_tokens': 0,
        'gen_ai.usage.cache_creation.input_tokens': 300,
      },
    },
    {
      name: 'cache_write_legacy_flat_key',
      attrs: { 'gen_ai.usage.cache_creation_input_tokens': 300 },
    },
  ].map(({ name, attrs }): Case => ({
    name,
    description:
      'SDK-6898: cache_write.input_tokens wins over both cache_creation keys, including zero; cache writes are priced once.',
    config: { emitLlmCalls: true, prices: PRICES },
    interaction: INTERACTION,
    steps: [
      span('chat claude-sonnet-5', 100, 900, {
        'gen_ai.operation.name': 'chat',
        'gen_ai.provider.name': 'anthropic',
        'gen_ai.request.model': 'claude-sonnet-5',
        'gen_ai.usage.input_tokens': 2000,
        'gen_ai.usage.output_tokens': 80,
        'gen_ai.usage.cache_read.input_tokens': 1500,
        ...attrs,
      }),
      end,
    ],
  })),
  ...[
    [
      'anthropic.messages',
      'anthropic',
      'claude-sonnet-5',
      '@ai-sdk/anthropic 4.0.89 src/anthropic-provider.ts: providerName defaults to anthropic.messages',
    ],
    [
      'openai.chat',
      'openai',
      'gpt-5',
      '@ai-sdk/openai 4.0.103 src/openai-provider.ts: createChatModel uses providerName.chat',
    ],
    [
      'openai.responses',
      'openai',
      'gpt-5',
      '@ai-sdk/openai 4.0.103 src/openai-provider.ts: createResponsesModel uses providerName.responses',
    ],
    [
      'google.generative-ai',
      'gcp.gemini',
      'gpt-5',
      'spec/fixtures/providers-v0.1.json aliases.google.generative-ai',
    ],
    ...[
      'aws.bedrock',
      'gcp.vertex_ai',
      'gcp.gemini',
      'azure.ai.openai',
      'azure.ai.inference',
      'custom.messages',
      'anthropic.unknown',
    ].map((p) => [
      p,
      p,
      'gpt-5',
      'Preserve semconv and unknown dotted names exactly; never split at a dot.',
    ]),
  ].map(([provider, canonical, model, source]): Case => ({
    name: `provider_${provider}`,
    description: `SDK-6898: ${provider} -> ${canonical}. Source: ${source}.`,
    config: {
      emitLlmCalls: true,
      prices: { [model!]: { inputPerMtok: 3, outputPerMtok: 15, provider: canonical! } },
    },
    interaction: INTERACTION,
    steps: [
      span('chat', 100, 900, {
        'gen_ai.operation.name': 'chat',
        'gen_ai.provider.name': provider!,
        'gen_ai.request.model': model!,
        'gen_ai.usage.input_tokens': 2000,
        'gen_ai.usage.output_tokens': 80,
      }),
      end,
    ],
  })),
  ...['STOP', 'length', 'ToOl_CaLlS', 'CONTENT_FILTER', 'CUSTOM']
    .flatMap((reason) => [reason, `fInIsHrEaSoN.${reason}`])
    .map((reason): Case => ({
      name: `singular_finish_${reason}`,
      description:
        'SDK-6898: singular finish_reason is used only when finish_reasons is absent; remove the enum prefix and lowercase the suffix, including unknown values.',
      config: { emitLlmCalls: true, prices: PRICES },
      interaction: INTERACTION,
      steps: [
        span('chat gpt-5', 100, 900, {
          ...openaiChat(),
          'gen_ai.response.finish_reasons': undefined,
          'gen_ai.response.finish_reason': reason,
        }),
        end,
      ],
    })),
  {
    name: 'finish_array_wins',
    description: 'SDK-6898: existing plural finish_reasons takes precedence and is unchanged.',
    config: { emitLlmCalls: true, prices: PRICES },
    interaction: INTERACTION,
    steps: [
      span(
        'chat',
        100,
        900,
        openaiChat({ 'gen_ai.response.finish_reason': 'FinishReason.LENGTH' }),
      ),
      end,
    ],
  },
  ...[false, true].map((captureContent): Case => ({
    name: `traceloop_tools_capture_${captureContent}`,
    description:
      'SDK-6898: traceloop.span.kind tool counts successful/failed executions with entity.name; entity.input/output follow captureContent.',
    config: { captureContent, toolBreakdown: true, prices: PRICES },
    interaction: INTERACTION,
    steps: [
      span('chat', 100, 900, openaiChat()),
      span(
        'lookup_order.tool',
        910,
        950,
        {
          'traceloop.span.kind': 'tool',
          'traceloop.entity.name': 'lookup_order',
          'traceloop.entity.input': '{"id":"1234"}',
          'traceloop.entity.output': '{"email":"ann@example.com","status":"shipped"}',
        },
        { kind: 'internal' },
      ),
      span(
        'refund.tool',
        960,
        980,
        { 'traceloop.span.kind': 'tool', 'traceloop.entity.name': 'refund' },
        { kind: 'internal', status: { code: 'error', message: 'backend down' } },
      ),
      end,
    ],
  })),
  ...[
    {
      name: 'mirascope_usage_json',
      attrs: {},
      usage:
        '{"input_tokens":2000,"output_tokens":80,"cache_read_tokens":1500,"cache_write_tokens":300,"reasoning_tokens":null,"total_tokens":2080}',
    },
    {
      name: 'mirascope_partial_genai',
      attrs: { 'gen_ai.usage.input_tokens': 1000, 'gen_ai.usage.cache_read.input_tokens': 500 },
      usage:
        '{"input_tokens":2000,"output_tokens":80,"cache_read_tokens":1500,"cache_write_tokens":300}',
    },
    {
      name: 'mirascope_genai_zero_wins',
      attrs: {
        'gen_ai.usage.input_tokens': 0,
        'gen_ai.usage.output_tokens': 0,
        'gen_ai.usage.cache_read.input_tokens': 0,
        'gen_ai.usage.cache_write.input_tokens': 0,
      },
      usage:
        '{"input_tokens":2000,"output_tokens":80,"cache_read_tokens":1500,"cache_write_tokens":300}',
    },
    {
      name: 'mirascope_legacy_genai_wins',
      attrs: {
        'gen_ai.usage.prompt_tokens': 2000,
        'gen_ai.usage.completion_tokens': 80,
        'gen_ai.usage.cache_read_input_tokens': 1500,
        'gen_ai.usage.cache_creation_input_tokens': 300,
      },
      usage:
        '{"input_tokens":9000,"output_tokens":9000,"cache_read_tokens":9000,"cache_write_tokens":9000}',
    },
    { name: 'mirascope_invalid_json', attrs: {}, usage: '{broken' },
    { name: 'mirascope_null_json', attrs: {}, usage: 'null' },
    { name: 'mirascope_array_json', attrs: {}, usage: '[2000,80]' },
    {
      name: 'mirascope_invalid_counts',
      attrs: {},
      usage:
        '{"input_tokens":-1,"output_tokens":1.5,"cache_read_tokens":"1500","cache_write_tokens":null}',
    },
    {
      name: 'mirascope_zero_counts',
      attrs: {},
      usage: '{"input_tokens":0,"output_tokens":0,"cache_read_tokens":0,"cache_write_tokens":0}',
    },
    {
      name: 'mirascope_64kib_boundary',
      attrs: {},
      usage: '{"input_tokens":2000,"output_tokens":80}'.padEnd(65536, ' '),
    },
    {
      name: 'mirascope_over_64kib',
      attrs: {},
      usage: '{"input_tokens":2000,"output_tokens":80}'.padEnd(65537, ' '),
    },
    {
      name: 'mirascope_multibyte_over_64kib',
      attrs: {},
      usage: JSON.stringify({ input_tokens: 2000, output_tokens: 80, padding: 'é'.repeat(32768) }),
    },
  ].map(({ name, attrs, usage }): Case => ({
    name,
    description:
      'SDK-6898 source: mirascope==2.8.2 mirascope/ops/_internal/instrumentation/llm/serialize.py serialize_mirascope_usage (lines 156-169): input_tokens, output_tokens, cache_read_tokens, cache_write_tokens, reasoning_tokens, total_tokens. Input includes cache (llm/providers/anthropic/_utils/decode.py:98-109). Map four counts independently only as fallback; ignore reasoning/total; accept nonnegative integers only, skip non-object/malformed JSON and UTF-8 strings over 65536 bytes.',
    config: { emitLlmCalls: true, prices: PRICES },
    interaction: INTERACTION,
    steps: [
      span('chat claude-sonnet-5', 100, 900, {
        'gen_ai.operation.name': 'chat',
        'gen_ai.provider.name': 'anthropic',
        'gen_ai.request.model': 'claude-sonnet-5',
        'mirascope.response.usage': usage,
        ...attrs,
      }),
      end,
    ],
  })),
  ...[false, true].map((parentFirst): Case => {
    const parent = span(
      'generate_content',
      100,
      900,
      {
        'gen_ai.operation.name': 'generate_content',
        'gen_ai.provider.name': 'anthropic',
        'gen_ai.request.model': 'claude-sonnet-5',
      },
      { parentSpanId: undefined, spanId: '0000000000006898' },
    );
    const child = span(
      'anthropic.messages.create',
      200,
      800,
      {
        'gen_ai.operation.name': 'chat',
        'gen_ai.provider.name': 'anthropic',
        'gen_ai.request.model': 'claude-sonnet-5',
        'gen_ai.response.model': 'claude-sonnet-5-20261101',
        'gen_ai.response.id': 'msg-adk-1',
        'gen_ai.usage.input_tokens': 1200,
        'gen_ai.usage.output_tokens': 80,
        'gen_ai.usage.cache_write.input_tokens': 300,
        'gen_ai.response.time_to_first_chunk': 0.1,
        'gen_ai.output.messages': output('Your order shipped.'),
      },
      { parentSpanId: '0000000000006898' },
    );
    return {
      name: `sdk6898_adk_nested_${parentFirst ? 'parent' : 'child'}_ends_first`,
      description:
        'ADK Go generate_content and its direct anthropic-go child describe one request. Keep only the child, including response ID, served model, cache writes, content and timing; arbitrary end order.',
      config: {
        advanceClock: true,
        emitLlmCalls: true,
        captureContent: true,
        perCallContent: true,
        prices: PRICES,
      },
      interaction: INTERACTION,
      steps: [
        { ...parent, op: 'span_start' } as Step,
        { ...child, op: 'span_start' } as Step,
        ...(parentFirst ? [parent, child] : [child, parent]),
        end,
      ],
    };
  }),
  ...[false, true].map((prepFirst): Case => {
    const steps: Step[] = [];
    for (const offset of [0, 1000]) {
      const prep = span(
        '_prepare_chat_with_tools',
        100 + offset,
        110 + offset,
        {
          'openinference.span.kind': 'LLM',
          'llm.model_name': 'gpt-5',
        },
        { parentSpanId: undefined },
      );
      const chat = span(
        'achat',
        120 + offset,
        900 + offset,
        {
          'openinference.span.kind': 'LLM',
          'llm.model_name': 'gpt-5',
          'llm.token_count.prompt': 100,
          'llm.token_count.completion': 20,
          'llm.output_messages.0.message.content': 'Your order shipped.',
        },
        { parentSpanId: undefined },
      );
      steps.push(...(prepFirst ? [prep, chat] : [chat, prep]));
    }
    return {
      name: `sdk6898_llamaindex_siblings_${prepFirst ? 'prep' : 'chat'}_ends_first`,
      description:
        'LlamaIndex 0.14.26 + OpenInference 4.7.6 root prep/achat siblings: two requests count twice. Prep lacks usage, response ID and output; usage sibling starts after prep, within the same interaction and trace. Either end order.',
      config: {
        advanceClock: true,
        exactCallTiming: true,
        emitLlmCalls: true,
        perCallContent: true,
      },
      interaction: INTERACTION,
      steps: [...steps, end],
    };
  }),
  {
    name: 'sdk6898_failed_openinference_without_usage',
    description:
      'A lone failed OpenInference LLM span with no usage remains counted with its error.',
    config: { advanceClock: true, emitLlmCalls: true },
    interaction: INTERACTION,
    steps: [
      span(
        'achat',
        100,
        300,
        {
          'openinference.span.kind': 'LLM',
          'llm.model_name': 'gpt-5',
          'error.type': 'APIConnectionTimeoutError',
        },
        { status: { code: 'error' }, parentSpanId: undefined },
      ),
      end,
    ],
  },
  {
    name: 'sdk6898_nested_different_models_without_response_id',
    description:
      'Nesting alone never suppresses a call: overlapping parent and child with different models and no response ID both count.',
    config: { advanceClock: true, emitLlmCalls: true },
    interaction: INTERACTION,
    steps: [
      span(
        'child',
        200,
        800,
        { 'gen_ai.operation.name': 'chat', 'gen_ai.request.model': 'other-model' },
        { parentSpanId: '0000000000006899' },
      ),
      span(
        'parent',
        100,
        900,
        { 'gen_ai.operation.name': 'chat', 'gen_ai.request.model': 'gpt-5' },
        { spanId: '0000000000006899', parentSpanId: undefined },
      ),
      end,
    ],
  },
  {
    name: 'sdk6898_lone_ok_openinference_without_usage',
    description:
      'A zero-usage OK OpenInference LLM span with no other usage span in its trace still counts.',
    config: { advanceClock: true, emitLlmCalls: true },
    interaction: INTERACTION,
    steps: [
      span(
        'achat',
        100,
        300,
        { 'openinference.span.kind': 'LLM', 'llm.model_name': 'gpt-5' },
        { parentSpanId: undefined },
      ),
      end,
    ],
  },
  ...[
    {
      name: 'same_request_model_overlap',
      parentModel: 'gpt-5',
      childModel: 'gpt-5',
      from: 200,
      to: 800,
      count: 1,
    },
    {
      name: 'same_model_nonoverlap',
      parentModel: 'gpt-5',
      childModel: 'gpt-5',
      from: 901,
      to: 1000,
      count: 2,
    },
    {
      name: 'unknown_models',
      parentModel: undefined,
      childModel: undefined,
      from: 200,
      to: 800,
      count: 2,
    },
    {
      name: 'response_id_different_model_nonoverlap',
      parentModel: 'gpt-5',
      childModel: 'other',
      responseId: 'resp-child',
      from: 901,
      to: 1000,
      count: 1,
    },
    {
      name: 'other_trace',
      parentModel: 'gpt-5',
      childModel: 'gpt-5',
      responseId: 'resp-child',
      traceId: 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
      from: 200,
      to: 800,
      count: 2,
    },
    {
      name: 'response_matches_request',
      parentModel: 'served-model',
      childModel: 'request-model',
      responseModel: 'served-model',
      from: 200,
      to: 800,
      count: 1,
    },
  ].map(
    ({
      name,
      parentModel,
      childModel,
      responseId,
      responseModel,
      traceId,
      from,
      to,
      count,
    }): Case => ({
      name: `sdk6898_nested_${name}`,
      description: `Language-neutral nested rule: response ID OR shared response/request model with inclusive overlapping windows, same trace, through non-model descendants. Expected ${count} calls.`,
      config: { advanceClock: true, emitLlmCalls: true },
      interaction: INTERACTION,
      steps: [
        span(
          'child',
          from,
          to,
          {
            'gen_ai.operation.name': 'chat',
            'gen_ai.request.model': childModel,
            'gen_ai.response.model': responseModel,
            'gen_ai.response.id': responseId,
            ...(count === 1 && !responseId ? { 'gen_ai.usage.input_tokens': 0 } : {}),
          },
          { parentSpanId: '00000000000068bb', ...(traceId ? { traceId } : {}) },
        ),
        span(
          'bridge',
          150,
          Math.max(850, to),
          { 'gen_ai.operation.name': 'invoke_agent' },
          { spanId: '00000000000068bb', parentSpanId: '00000000000068aa' },
        ),
        span(
          'parent',
          100,
          900,
          { 'gen_ai.operation.name': 'chat', 'gen_ai.request.model': parentModel },
          { spanId: '00000000000068aa', parentSpanId: undefined },
        ),
        end,
      ],
    }),
  ),
  ...[
    { name: 'zero_input_genai', attrs: { 'gen_ai.usage.input_tokens': 0 }, count: 2 },
    { name: 'zero_output_openinference', attrs: { 'llm.token_count.completion': 0 }, count: 2 },
    {
      name: 'zero_cache_write_genai',
      attrs: { 'gen_ai.usage.cache_write.input_tokens': 0 },
      count: 2,
    },
    {
      name: 'zero_cache_read_openinference',
      attrs: { 'llm.token_count.prompt_details.cache_read': 0 },
      count: 2,
    },
    { name: 'zero_legacy_genai', attrs: { 'gen_ai.usage.prompt_tokens': 0 }, count: 2 },
    { name: 'zero_ai_sdk', attrs: { 'ai.usage.promptTokens': 0 }, count: 2 },
    {
      name: 'mirascope_usage',
      attrs: { 'mirascope.response.usage': '{"cache_write_tokens":0}' },
      count: 2,
    },
    { name: 'response_id', attrs: { 'gen_ai.response.id': 'resp-prep' }, count: 2 },
    {
      name: 'genai_tool_output',
      attrs: {
        'gen_ai.output.messages':
          '[{"role":"assistant","parts":[{"type":"tool_call","name":"lookup"}]}]',
      },
      count: 2,
    },
    {
      name: 'openinference_tool_output',
      attrs: { 'llm.output_messages.1.message.tool_calls.0.tool_call.function.name': 'lookup' },
      count: 2,
    },
    {
      name: 'structured_output',
      attrs: { 'output.value': '{"result":true}', 'output.mime_type': 'application/json' },
      count: 2,
    },
    {
      name: 'failed_with_usage_sibling',
      attrs: { 'error.type': 'APIConnectionTimeoutError' },
      error: true,
      count: 2,
    },
    {
      name: 'non_openinference',
      attrs: { 'gen_ai.operation.name': 'chat', 'openinference.span.kind': undefined },
      count: 2,
    },
    { name: 'other_trace', attrs: {}, traceId: 'bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb', count: 2 },
    { name: 'usage_before_tolerance', attrs: {}, usageStart: 98, count: 2 },
    { name: 'usage_at_tolerance', attrs: {}, usageStart: 99, count: 1 },
    { name: 'unset_status', attrs: {}, unset: true, count: 1 },
    { name: 'other_interaction', attrs: {}, otherInteraction: true, count: 1 },
  ].map(({ name, attrs, error, unset, traceId, usageStart, otherInteraction, count }): Case => ({
    name: `sdk6898_prep_${name}`,
    description: `Prep suppression requires no usage attributes (zero counts protect it), no response ID, no output of any kind and non-ERROR OpenInference LLM status; usage evidence must share the interaction and trace and start at or after prep start minus 1 ms. Expected ${count} calls.`,
    config: { advanceClock: true, emitLlmCalls: true },
    interaction: INTERACTION,
    steps: [
      span(
        'achat',
        usageStart ?? 120,
        900,
        {
          'gen_ai.operation.name': 'chat',
          'gen_ai.request.model': 'gpt-5',
          'gen_ai.usage.input_tokens': 100,
          ...(otherInteraction ? { 'rudderstack.interaction_id': 'different-interaction' } : {}),
        },
        { parentSpanId: undefined, ...(traceId ? { traceId } : {}) },
      ),
      span(
        '_prepare_chat_with_tools',
        100,
        110,
        {
          'openinference.span.kind': 'LLM',
          'llm.model_name': 'gpt-5',
          ...attrs,
        },
        { parentSpanId: undefined, status: { code: error ? 'error' : unset ? 'unset' : 'ok' } },
      ),
      end,
    ],
  })),
  ...(['flush', 'sdk_flush', 'shutdown'] as const).map((op): Case => ({
    name: `sdk6898_deferred_lone_prep_${op}`,
    description:
      'A lone prep candidate records immediately; processor flush, SDK flush and processor shutdown do not change counting. Interaction end retains measured timing and emits exactly one call event before the answer.',
    config: { advanceClock: true, exactCallTiming: true, emitLlmCalls: true, perCallContent: true },
    interaction: INTERACTION,
    steps: [
      span(
        '_prepare_chat_with_tools',
        100,
        110,
        { 'openinference.span.kind': 'LLM', 'llm.model_name': 'gpt-5' },
        { parentSpanId: undefined },
      ),
      { op: 'expect_recorded_calls', count: 1 },
      { op: 'advance_clock', timeUnixNano: ms(2000) },
      { op },
      { op: 'expect_recorded_calls', count: 1 },
      end,
    ],
  })),
  ...[false, true].map((childEnds): Case => {
    const parent = span(
      'parent',
      100,
      900,
      {
        'gen_ai.operation.name': 'chat',
        'gen_ai.request.model': 'gpt-5',
        'gen_ai.response.time_to_first_chunk': 0.2,
        'gen_ai.output.messages': output('Parent output'),
      },
      { spanId: '00000000000068cc', parentSpanId: undefined },
    );
    const child = span(
      'child',
      200,
      800,
      {
        'gen_ai.operation.name': 'chat',
        'gen_ai.request.model': 'other-model',
      },
      { parentSpanId: '00000000000068cc' },
    );
    return {
      name: `sdk6898_pending_parent_${childEnds ? 'child_ends' : 'interaction_ends'}`,
      description:
        'A parent records immediately despite an unfinished descendant. A different-model child without a response ID cannot suppress it; if the child never ends, interaction end counts the parent. Original 800 ms latency, 200 ms TTFT remain intact; event timestamps follow the existing call-event release barrier.',
      config: {
        advanceClock: true,
        exactCallTiming: true,
        emitLlmCalls: true,
        perCallContent: true,
        captureContent: true,
      },
      interaction: INTERACTION,
      steps: [
        { ...parent, op: 'span_start' } as Step,
        { ...child, op: 'span_start' } as Step,
        parent,
        { op: 'expect_recorded_calls', count: 1 },
        { op: 'advance_clock', timeUnixNano: ms(2000) },
        ...(childEnds ? [child, { op: 'expect_recorded_calls', count: 2 } as Step] : []),
        end,
      ],
    };
  }),
  {
    name: 'sdk6898_ordinary_call_stays_immediate',
    description:
      'An ordinary model span with no unfinished descendants records its call immediately before interaction end, retaining timing.',
    config: { advanceClock: true, exactCallTiming: true, emitLlmCalls: true },
    interaction: INTERACTION,
    steps: [
      span('chat', 100, 900, openaiChat(), { parentSpanId: undefined }),
      { op: 'expect_recorded_calls', count: 1 },
      end,
    ],
  },
  {
    name: 'sdk6898_prep_settles_after_interaction_finalizers',
    description:
      'Usage spans completed by an interaction finalizer must be recorded before filtering prep candidates and building the answer.',
    config: { advanceClock: true, emitLlmCalls: true },
    interaction: INTERACTION,
    steps: [
      span(
        '_prepare_chat_with_tools',
        100,
        110,
        { 'openinference.span.kind': 'LLM', 'llm.model_name': 'gpt-5' },
        { parentSpanId: undefined },
      ),
      {
        ...span(
          'achat',
          120,
          900,
          {
            'openinference.span.kind': 'LLM',
            'llm.model_name': 'gpt-5',
            'llm.token_count.prompt': 100,
          },
          { parentSpanId: undefined },
        ),
        op: 'span_on_end',
      } as Step,
      { op: 'expect_recorded_calls', count: 1 },
      { op: 'advance_clock', timeUnixNano: ms(1000) },
      end,
    ],
  },
];

// Appending cases preserves existing fixture span IDs.
const failedFallback: Case = {
  name: 'sdk6898_review_failed_parent_successful_fallback',
  description:
    'An ERROR model-A parent retains its failure when a successful model-B fallback descendant has a response ID.',
  config: { advanceClock: true, emitLlmCalls: true, perCallContent: true },
  interaction: INTERACTION,
  steps: [
    span(
      'fallback B',
      200,
      800,
      {
        'gen_ai.operation.name': 'chat',
        'gen_ai.request.model': 'model-B',
        'gen_ai.response.id': 'fallback-B',
        'gen_ai.usage.input_tokens': 100,
      },
      { parentSpanId: '0000000000006901' },
    ),
    span(
      'failed A',
      100,
      900,
      {
        'gen_ai.operation.name': 'chat',
        'gen_ai.request.model': 'model-A',
        'error.type': 'APIConnectionTimeoutError',
      },
      { spanId: '0000000000006901', parentSpanId: undefined, status: { code: 'error' } },
    ),
    { op: 'expect_recorded_calls', count: 2 },
    end,
  ],
};

const prepChild: Case = {
  name: 'sdk6898_review_usage_parent_prep_child_same_millisecond',
  description:
    'A usage-bearing parent and same-model prep child start in the same millisecond. Neither may use the other as prep evidence; a counted call must survive.',
  config: { advanceClock: true, emitLlmCalls: true, perCallContent: true },
  interaction: INTERACTION,
  steps: [
    span(
      'usage parent',
      100,
      900,
      {
        'openinference.span.kind': 'LLM',
        'llm.model_name': 'model-A',
        'llm.token_count.prompt': 100,
      },
      { spanId: '0000000000006902', parentSpanId: undefined },
    ),
    span(
      'prep child',
      100,
      110,
      {
        'openinference.span.kind': 'LLM',
        'llm.model_name': 'model-A',
      },
      { spanId: '00000000000000af', parentSpanId: '0000000000006902' },
    ),
    end,
  ],
};

const modelA = span(
  'call A',
  100,
  300,
  {
    'gen_ai.operation.name': 'chat',
    'gen_ai.request.model': 'model-A',
    'gen_ai.response.id': 'response-A',
    'gen_ai.usage.input_tokens': 100,
  },
  { spanId: '0000000000006903', parentSpanId: undefined },
);
const toolA = span(
  'tool under A',
  200,
  900,
  {
    'gen_ai.operation.name': 'execute_tool',
    'gen_ai.tool.name': 'lookup',
  },
  { parentSpanId: '0000000000006903', kind: 'internal' },
);
const openToolOrdering: Case = {
  name: 'sdk6898_review_open_tool_preserves_A_B_order',
  description:
    'A finishes with an open tool descendant, then independent B finishes. Calls are recorded immediately as A=1, B=2 before the tool ends.',
  config: { advanceClock: true, emitLlmCalls: true, perCallContent: true, exactCallTiming: true },
  interaction: INTERACTION,
  steps: [
    { ...modelA, op: 'span_start' } as Step,
    { ...toolA, op: 'span_start' } as Step,
    modelA,
    { op: 'expect_recorded_calls', count: 1 },
    span(
      'call B',
      400,
      500,
      {
        'gen_ai.operation.name': 'chat',
        'gen_ai.request.model': 'model-B',
        'gen_ai.response.id': 'response-B',
        'gen_ai.usage.input_tokens': 200,
      },
      { parentSpanId: undefined },
    ),
    { op: 'expect_recorded_calls', count: 2 },
    toolA,
    end,
  ],
};
const zeroUsageChild: Case = {
  name: 'sdk6898_usage_parent_zero_usage_child_without_response_id',
  description:
    'A usage parent stays counted when its overlapping same-model descendant has no usage attributes or response ID; the richer parent and zero-usage child both count.',
  config: { advanceClock: true, emitLlmCalls: true, perCallContent: true },
  interaction: INTERACTION,
  steps: [
    span(
      'usage parent',
      100,
      900,
      {
        'gen_ai.operation.name': 'chat',
        'gen_ai.request.model': 'model-A',
        'gen_ai.usage.input_tokens': 100,
      },
      { spanId: '0000000000006904', parentSpanId: undefined },
    ),
    span(
      'zero-usage child',
      200,
      800,
      { 'gen_ai.operation.name': 'chat', 'gen_ai.request.model': 'model-A' },
      { spanId: '0000000000006907', parentSpanId: '0000000000006904' },
    ),
    { op: 'expect_recorded_calls', count: 2 },
    end,
  ],
};

CASES.push(failedFallback, prepChild, openToolOrdering, zeroUsageChild);

const wrapperTwinParent = span(
  'wrapper span twin',
  100,
  900,
  {
    'gen_ai.operation.name': 'chat',
    'gen_ai.provider.name': 'openai',
    'gen_ai.request.model': 'model-A',
    'gen_ai.response.id': 'wrapper-response',
    'gen_ai.usage.input_tokens': 7,
  },
  { spanId: '0000000000006908', parentSpanId: undefined },
);
const wrapperTwinCall: Step = {
  op: 'wrapper_call',
  call: {
    provider: 'openai',
    model: 'model-A',
    responseId: 'wrapper-response',
    inputTokens: 100,
    outputTokens: 0,
    startTimeUnixNano: ms(100),
    endTimeUnixNano: ms(900),
  },
};
const wrapperTwinChild = span(
  'nested child',
  200,
  800,
  {
    'gen_ai.operation.name': 'chat',
    'gen_ai.provider.name': 'openai',
    'gen_ai.request.model': 'model-A',
    'gen_ai.response.id': 'nested-response',
    'gen_ai.usage.input_tokens': 1,
  },
  { parentSpanId: '0000000000006908' },
);
const wrapperTwinNested: Case = {
  name: 'sdk6898_wrapper_twin_nested_child_keeps_wrapper_tokens_and_event',
  description:
    'A wrapper call merges with its span twin behind a pending prep span. The nested child cannot suppress the wrapper: both calls count, wrapper usage remains authoritative at 100 tokens, and its delayed call event survives. The pure prep span is suppressed using the surviving wrapper twin as evidence.',
  config: { advanceClock: true, emitLlmCalls: true, perCallContent: true },
  interaction: INTERACTION,
  steps: [
    span(
      'pending prep',
      0,
      50,
      { 'openinference.span.kind': 'LLM', 'llm.model_name': 'model-A' },
      { parentSpanId: undefined },
    ),
    { ...wrapperTwinParent, op: 'span_start' } as Step,
    { ...wrapperTwinChild, op: 'span_start' } as Step,
    wrapperTwinCall,
    wrapperTwinParent,
    wrapperTwinChild,
    { op: 'expect_recorded_calls', count: 3 },
    end,
  ],
};
CASES.push(wrapperTwinNested);

const nonTextOutputs: Case = {
  name: 'sdk6898_prep_non_text_framework_outputs',
  description:
    'OpenInference LLM spans with structured objects, files, snake-case tool calls, Pydantic final results, Traceloop entity output or Mirascope trace output are real calls, even without usage or response IDs. An unrelated usage-bearing sibling must not suppress them.',
  config: { advanceClock: true, emitLlmCalls: true },
  interaction: INTERACTION,
  steps: [
    ...[
      'ai.response.object',
      'ai.response.files',
      'ai.response.tool_calls',
      'final_result',
      'traceloop.entity.output',
      'mirascope.trace.output',
    ].map((key) =>
      span(
        key,
        100,
        110,
        {
          'openinference.span.kind': 'LLM',
          'llm.model_name': 'gpt-5',
          [key]: '{"result":true}',
        },
        { parentSpanId: undefined },
      ),
    ),
    span(
      'achat',
      120,
      900,
      {
        'gen_ai.operation.name': 'chat',
        'gen_ai.request.model': 'gpt-5',
        'gen_ai.usage.input_tokens': 100,
      },
      { parentSpanId: undefined },
    ),
    end,
  ],
};
CASES.push(nonTextOutputs);

const authoritativeWrappers: Case[] = [false, true].map((outer) => {
  const providerSpan = span(
    'Anthropic provider span',
    200,
    800,
    {
      'gen_ai.operation.name': 'chat',
      'gen_ai.provider.name': 'anthropic',
      'gen_ai.request.model': 'claude-sonnet-5',
      'gen_ai.response.id': 'authoritative-wrapper-response',
      'gen_ai.response.model': 'claude-haiku-5',
      'gen_ai.usage.input_tokens': 7,
      'gen_ai.usage.output_tokens': 1,
    },
    { parentSpanId: outer ? '0000000000006910' : undefined },
  );
  const wrapperOuter = span(
    'LiteLLM outer call',
    100,
    900,
    { 'gen_ai.operation.name': 'invoke_agent' },
    { spanId: '0000000000006910', parentSpanId: undefined },
  );
  return {
    name: outer
      ? 'sdk6898_litellm_wrapper_outer_provider_child_keeps_one_call'
      : 'sdk6898_wrapper_overlapping_provider_span_keeps_one_call',
    description: outer
      ? 'LiteLLM-over-Anthropic: the wrapper records the outer call and the provider span is its child for the same request. Exactly one call survives with the wrapper model and tokens; a wrapper or merged twin is never skippable.'
      : 'A wrapper-recorded call and an overlapping provider span for the same request merge into exactly one call with the wrapper model and tokens. Only pure span-sourced calls can be skipped.',
    config: { advanceClock: true, emitLlmCalls: true, perCallContent: true },
    interaction: INTERACTION,
    steps: [
      ...(outer ? [{ ...wrapperOuter, op: 'span_start' } as Step] : []),
      {
        op: 'wrapper_call',
        call: {
          integration: 'openai',
          provider: outer ? 'litellm' : 'anthropic',
          model: outer ? 'anthropic/claude-sonnet-5' : 'claude-sonnet-5',
          responseId: 'authoritative-wrapper-response',
          inputTokens: 100,
          outputTokens: 20,
          startTimeUnixNano: ms(100),
          endTimeUnixNano: ms(900),
        },
      },
      providerSpan,
      ...(outer ? [wrapperOuter] : []),
      { op: 'expect_recorded_calls', count: 1 },
      end,
    ],
  };
});
CASES.push(...authoritativeWrappers);

CASES.push({
  name: 'sdk6898_unknown_bridge_ancestry_keeps_both_calls',
  description:
    'A root OpenInference LLM call A and a usage-bearing call B whose parent is an unknown non-model bridge both survive. The missing bridge edge cannot prove nesting or the unrelated relationship required by prep suppression.',
  config: { advanceClock: true, emitLlmCalls: true, perCallContent: true },
  interaction: INTERACTION,
  steps: [
    span(
      'A',
      100,
      900,
      { 'openinference.span.kind': 'LLM', 'llm.model_name': 'gpt-5' },
      { spanId: '0000000000006911', parentSpanId: undefined },
    ),
    span('B', 200, 800, openaiChat(), { parentSpanId: '0000000000006912' }),
    { op: 'expect_recorded_calls', count: 2 },
    end,
  ],
});

CASES.push({
  name: 'sdk6898_nested_distinct_response_ids_keeps_both',
  description:
    'Successful nested calls to the same provider and model with overlapping windows, distinct response IDs and usage are separate requests. Keep both calls and their usage.',
  config: { advanceClock: true, emitLlmCalls: true, perCallContent: true },
  interaction: INTERACTION,
  steps: [
    span(
      'child',
      200,
      800,
      {
        'gen_ai.operation.name': 'chat',
        'gen_ai.provider.name': 'openai',
        'gen_ai.request.model': 'gpt-5',
        'gen_ai.response.id': 'resp-child',
        'gen_ai.usage.input_tokens': 100,
        'gen_ai.usage.output_tokens': 20,
      },
      { parentSpanId: '0000000000006913' },
    ),
    span(
      'parent',
      100,
      900,
      {
        'gen_ai.operation.name': 'chat',
        'gen_ai.provider.name': 'openai',
        'gen_ai.request.model': 'gpt-5',
        'gen_ai.response.id': 'resp-parent',
        'gen_ai.usage.input_tokens': 200,
        'gen_ai.usage.output_tokens': 40,
      },
      { spanId: '0000000000006913', parentSpanId: undefined },
    ),
    end,
  ],
});

const anthropicSdkScope = { name: 'com.anthropic.sdk.typescript' };
const anthropicSdkRequest = {
  'gen_ai.operation.name': 'chat',
  'gen_ai.provider.name': 'anthropic',
  'gen_ai.request.model': 'claude-sonnet-5',
};
const anthropicSdkResponse = {
  'gen_ai.response.model': 'claude-sonnet-5-20261101',
  'gen_ai.response.id': 'msg-sdk-7558',
  'gen_ai.usage.input_tokens': 1200,
  'gen_ai.usage.output_tokens': 80,
  'gen_ai.usage.cache_read.input_tokens': 100,
  'gen_ai.usage.cache_write.input_tokens': 300,
  'http.response.status_code': 200,
};

CASES.push({
  name: 'anthropic_sdk_span_max_tokens',
  description:
    'Anthropic SDK stop_reason max_tokens reports an incomplete response without finish_reasons.',
  config: { emitLlmCalls: true },
  interaction: INTERACTION,
  steps: [
    span(
      'anthropic.messages.create',
      100,
      900,
      {
        ...anthropicSdkRequest,
        ...anthropicSdkResponse,
        'anthropic.message.stop_reason': 'max_tokens',
      },
      { scope: anthropicSdkScope },
    ),
    end,
  ],
});

const anthropicAppSpanId = '0000000000007558';
CASES.push({
  name: 'anthropic_sdk_span_beside_instrumentation_succeeded',
  description:
    'OpenLLMetry and Anthropic SDK sibling spans with the same response ID count as one successful request.',
  config: { advanceClock: true, emitLlmCalls: true },
  interaction: INTERACTION,
  steps: [
    span(
      'anthropic.messages.create',
      200,
      800,
      {
        ...anthropicSdkRequest,
        ...anthropicSdkResponse,
        'anthropic.message.stop_reason': 'end_turn',
      },
      { parentSpanId: anthropicAppSpanId, scope: anthropicSdkScope },
    ),
    span(
      'anthropic.chat',
      100,
      900,
      {
        'llm.request.type': 'chat',
        'gen_ai.system': 'anthropic',
        'gen_ai.request.model': anthropicSdkRequest['gen_ai.request.model'],
        'gen_ai.response.id': anthropicSdkResponse['gen_ai.response.id'],
        'llm.token_count.prompt': 1200,
        'llm.token_count.completion': 80,
      },
      {
        parentSpanId: anthropicAppSpanId,
        scope: { name: '@traceloop/instrumentation-anthropic' },
      },
    ),
    span(
      'app.request',
      0,
      1000,
      {},
      {
        kind: 'internal',
        parentSpanId: undefined,
        spanId: anthropicAppSpanId,
      },
    ),
    end,
  ],
});

/** Shifts fixture times (T0-based) onto the wall clock at which the interaction starts. */
function shift(nanos: string, base: bigint): string {
  return String(BigInt(nanos) - T0 + base);
}

function rebase(s: FixtureSpan, base: bigint): FixtureSpan {
  return {
    ...s,
    attributes: { ...s.attributes },
    startTimeUnixNano: shift(s.startTimeUnixNano, base),
    endTimeUnixNano: shift(s.endTimeUnixNano, base),
    ...(s.events
      ? { events: s.events.map((e) => ({ ...e, timeUnixNano: shift(e.timeUnixNano, base) })) }
      : {}),
  };
}

const nanosToMs = (nanos: string) => Number(BigInt(nanos)) / 1e6;

/** The fixture's deterministic classify(): fixed labels, after `delay_ms`. */
function classifier(spec: NonNullable<Case['config']['classifier']>): ClassifierOptions {
  const { classify, delay_ms: delay = 0 } = spec;
  return {
    intents: spec.intents,
    outcomes: spec.outcomes,
    classify: () =>
      new Promise((resolve) =>
        setTimeout(
          () =>
            resolve({
              intent: classify.intent,
              outcome: classify.outcome,
              intentSummary: classify.intent_summary,
            }),
          delay,
        ),
      ),
  };
}

/** Runs a case and returns the product events, normalised like the v0.2 conformance driver. */
async function run(c: Case): Promise<Json[]> {
  const processorOnly = c.config.analytics === 'processor_only';
  const analytics = setup({
    global: !processorOnly,
    captureContent: c.config.captureContent ?? false,
    emitLlmCalls: c.config.emitLlmCalls ?? false,
    toolBreakdown: c.config.toolBreakdown ?? false,
    prices: c.config.prices ?? {},
    ...(c.config.classifier ? { classifier: classifier(c.config.classifier) } : {}),
  });
  const processor = createSpanProcessor({
    analytics,
    processor: 'simple',
    productEvents: true,
  });
  const base = BigInt(Date.now()) * 1_000_000n;
  const interaction = startInteraction(c.interaction);
  // New lifecycle cases advance the portable clock with finished span times; legacy cases
  // retain their recorded driver behavior (their answer latency is normalized).
  let now = Number(base / 1_000_000n);
  const clock = c.config.advanceClock;
  if (clock) {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(now);
  }
  try {
    for (const step of c.steps) {
      if (clock && (step.op === 'span' || step.op === 'span_start'))
        now = Math.max(
          now,
          Number(
            BigInt(
              shift(
                step.op === 'span' ? step.span.endTimeUnixNano : step.span.startTimeUnixNano,
                base,
              ),
            ) / 1_000_000n,
          ),
        );
      if (clock) vi.setSystemTime(now);
      if (step.op === 'span_start') {
        const started = fixtureToSpan(rebase(step.span, base)) as Span;
        started.setAttribute = (key, value) => {
          started.attributes[key] = value;
          return started;
        };
        processor.onStart(started, ROOT_CONTEXT);
      } else if (step.op === 'span_on_end') {
        interaction.beforeEnd(() => processor.onEnd(fixtureToSpan(rebase(step.span, base))));
      } else if (step.op === 'span') processor.onEnd(fixtureToSpan(rebase(step.span, base)));
      else if (step.op === 'wrapper_call') {
        const { startTimeUnixNano, endTimeUnixNano, toolCallIds, ...call } = step.call;
        const recorded = interaction.recordCall({
          ...call,
          startedAt: nanosToMs(shift(startTimeUnixNano, base)),
          endedAt: nanosToMs(shift(endTimeUnixNano, base)),
        });
        if (recorded && toolCallIds?.length)
          interaction.recordToolCall(toolCallIds.length, toolCallIds);
      } else if (step.op === 'flush') await processor.forceFlush();
      else if (step.op === 'shutdown') await processor.shutdown();
      else if (step.op === 'sdk_flush') await flush();
      else if (step.op === 'expect_recorded_calls')
        expect(interaction.callCount, c.name).toBe(step.count);
      else if (step.op === 'advance_clock') {
        now = Number(BigInt(shift(step.timeUnixNano, base)) / 1_000_000n);
        vi.setSystemTime(now);
      } else if (step.op === 'end') interaction.end({ responseText: step.responseText });
    }
  } finally {
    if (clock) vi.useRealTimers();
  }
  // Span events are not product events.
  return analytics.events
    .filter((e) => e.event !== 'ai_otel_span')
    .map((e) => {
      const properties: Json = { ...e.properties };
      if (!c.config.perCallContent) delete properties.call_index;
      for (const k of ['latency_ms', 'time_to_first_token_ms', 'classifier_duration_ms']) {
        if (
          !(c.config.exactCallTiming && e.event === 'ai_llm_response_received') &&
          typeof properties[k] === 'number' &&
          properties[k] >= 0
        )
          properties[k] = '<number>';
      }
      const {
        name: _name,
        version: _version,
        ...wrapperLibrary
      } = e.context.wrapperLibrary as Json;
      return {
        event: e.event,
        ...(c.config.exactCallTiming && e.event === 'ai_llm_response_received'
          ? { timestampOffsetMs: new Date(e.timestamp!).getTime() - Number(base / 1_000_000n) }
          : {}),
        ...(e.userId ? { userId: e.userId } : {}),
        ...(e.anonymousId ? { anonymousId: e.anonymousId } : {}),
        properties,
        context: { ...e.context, wrapperLibrary },
      };
    });
}

if (process.env.UPDATE_FIXTURES || !existsSync(FIXTURE)) {
  const cases = [];
  // One at a time: cases share the global configuration.
  // Read once instead of checking existence first, so the file can't change in between.
  let previous: { cases: (Case & { expected: Json[] })[] } | undefined;
  try {
    previous = JSON.parse(readFileSync(FIXTURE, 'utf8')) as typeof previous;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
  }
  for (const c of CASES) {
    const expected = await run(c);
    const recorded = previous?.cases.find((old) => old.name === c.name);
    if (recorded)
      expect({ ...c, expected }, `existing fixture changed: ${c.name}`).toEqual(recorded);
    // Preserve recorded object-key order as well as values for every existing case.
    cases.push(recorded ?? { ...c, expected });
  }
  const fixture = {
    description:
      'productEvents (explicit mode): each case starts an interaction (startInteraction(interaction) under config), then runs steps in order: "span" ends that span through the span processor created with productEvents (its onEnd only; the span already carries rudderstack.interaction_id as onStart would set it), "wrapper_call" calls interaction.recordCall with the call fields plus its window and then recordToolCall(toolCallIds) when it was recorded, "end" ends the interaction (responseText optional), "flush" awaits the span processor\'s forceFlush. config: captureContent, emitLlmCalls, toolBreakdown and prices go to configure(); the span processor is always created with the in-memory client (ai_otel_span events it exports are not compared); analytics "processor_only" also clears the configure() client (configure({ analytics: null })), otherwise the same client is the configure() client; classifier { intents?, outcomes?, classify: { intent?, outcome?, intent_summary? }, delay_ms? } is configure({ classifier: { classify, intents, outcomes } }) with a classify that returns those fields after delay_ms. Span, event and wrapper-call times are nanoseconds based at 1760000000000000000; drivers add (wall clock in ns taken just before the interaction starts) - 1760000000000000000 to every one of them. expected is every product event in order, without timestamp/messageId, context.wrapperLibrary without name/version, latency_ms, time_to_first_token_ms and classifier_duration_ms replaced by "<number>". config.perCallContent (SDK-6798, default false): keep call_index in ai_llm_response_received; without it drivers delete call_index from those events before comparing, so older cases need not list it. With captureContent and emitLlmCalls the span input and output become input_messages, output_text and output_tool_calls. SDK-6898 lifecycle additions: "span_start" runs onStart for ancestry before any end; "span_on_end" schedules onEnd in an interaction finalizer; "shutdown" awaits processor shutdown; "sdk_flush" awaits the SDK flush. config.advanceClock (default false) advances the portable wall clock to the maximum span start/end seen so far; "end" uses that clock as interaction end. "advance_clock" sets the clock from timeUnixNano; "expect_recorded_calls" asserts the number of model calls already recorded at that checkpoint. config.exactCallTiming keeps numeric per-call latency/TTFT and adds timestampOffsetMs relative to the interaction clock base to expected call events. Existing cases keep their original clocks. Prep tolerance is 1 ms, inclusive; overlapping windows are inclusive. Generated by ai-sdk-node test/tracing/product-events-conformance.test.ts.',
    schema_version: '0.1',
    cases,
  };
  writeFileSync(FIXTURE, `${JSON.stringify(fixture, null, 2)}\n`);
}

describe('productEvents conformance fixture', () => {
  const fixture = JSON.parse(readFileSync(FIXTURE, 'utf8')) as {
    cases: (Case & { expected: Json[] })[];
  };

  it('covers every case defined here', () => {
    expect(fixture.cases.map((c) => c.name)).toEqual(CASES.map((c) => c.name));
  });

  for (const c of fixture.cases) {
    it(c.name, async () => {
      expect(await run(c)).toEqual(c.expected);
    });
  }
});

describe('SDK-6898 end-time filtering', () => {
  for (const c of authoritativeWrappers) {
    it(c.name, async () => {
      const events = await run(c);
      const calls = events.filter((e) => e.event === 'ai_llm_response_received');
      expect(calls).toHaveLength(1);
      expect(calls[0]?.properties).toMatchObject({
        model: 'claude-sonnet-5',
        input_tokens: 100,
        output_tokens: 20,
      });
      expect(events.at(-1)?.properties).toMatchObject({ llm_call_count: 1, total_tokens: 120 });
    });
  }
  for (const emitLlmCalls of [false, true]) {
    it.each([false, true])(
      `keeps a wrapper merged with prep tags (emitLlmCalls=${emitLlmCalls}, span first=%s)`,
      async (spanFirst) => {
        const parent = wrapperTwinParent as Extract<Step, { op: 'span' }>;
        const prep: Step = {
          ...parent,
          span: {
            ...parent.span,
            attributes: {
              'rudderstack.interaction_id': INTERACTION_ID,
              'openinference.span.kind': 'LLM',
              'llm.model_name': 'model-A',
              'gen_ai.provider.name': 'openai',
            },
          },
        };
        const child = wrapperTwinChild as Extract<Step, { op: 'span' }>;
        const sibling: Step = { ...child, span: { ...child.span } };
        delete sibling.span.parentSpanId;
        const events = await run({
          ...wrapperTwinNested,
          config: { ...wrapperTwinNested.config, emitLlmCalls },
          steps: [
            wrapperTwinNested.steps[0]!,
            ...(spanFirst ? [prep, wrapperTwinCall] : [wrapperTwinCall, prep]),
            sibling,
            { op: 'expect_recorded_calls', count: 3 },
            end,
          ],
        });
        expect(events.at(-1)?.properties).toMatchObject({
          llm_call_count: 2,
          total_tokens: 101,
        });
        const calls = events.filter((e) => e.event === 'ai_llm_response_received');
        expect(calls).toHaveLength(emitLlmCalls ? 2 : 0);
        if (emitLlmCalls)
          expect(calls[0]?.properties).toMatchObject({
            response_id: 'wrapper-response',
            input_tokens: 100,
          });
      },
    );

    it.each([false, true])(
      `keeps wrapper twin usage and events (emitLlmCalls=${emitLlmCalls}, span first=%s)`,
      async (spanFirst) => {
        const events = await run({
          ...wrapperTwinNested,
          config: { ...wrapperTwinNested.config, emitLlmCalls },
          steps: [
            ...wrapperTwinNested.steps.slice(0, 3),
            ...(spanFirst
              ? [wrapperTwinParent, wrapperTwinCall]
              : [wrapperTwinCall, wrapperTwinParent]),
            ...wrapperTwinNested.steps.slice(5),
          ],
        });
        expect(events.at(-1)?.properties).toMatchObject({
          llm_call_count: 2,
          total_input_tokens: 101,
          total_tokens: 101,
        });
        const calls = events.filter((e) => e.event === 'ai_llm_response_received');
        expect(calls).toHaveLength(emitLlmCalls ? 2 : 0);
        if (emitLlmCalls)
          expect(calls[0]?.properties).toMatchObject({
            response_id: 'wrapper-response',
            input_tokens: 100,
            total_tokens: 100,
            call_index: 1,
          });
      },
    );
  }

  it('records prep immediately and filters even when call events are disabled', async () => {
    const events = await run({
      ...prepChild,
      config: { advanceClock: true },
      steps: [
        // Establish the prep child's ancestry so unrelatedness can be proven.
        { ...prepChild.steps[0]!, op: 'span_start' } as Step,
        prepChild.steps[1]!,
        { op: 'expect_recorded_calls', count: 1 },
        span('unrelated usage', 120, 900, openaiChat(), { parentSpanId: undefined }),
        { op: 'expect_recorded_calls', count: 2 },
        end,
      ],
    });
    expect((events.at(-1)?.properties as Json).llm_call_count).toBe(1);
  });

  it('counts a redundant parent whose match already released its call event', async () => {
    const parent = failedFallback.steps[1] as Extract<Step, { op: 'span' }>;
    const events = await run({
      ...failedFallback,
      steps: [
        {
          ...span(
            'open child',
            200,
            800,
            { 'gen_ai.operation.name': 'chat' },
            { parentSpanId: '0000000000006901' },
          ),
          op: 'span_start',
        } as Step,
        parent,
        {
          op: 'wrapper_call',
          call: {
            model: 'model-A',
            errorType: 'timeout',
            usageKnown: false,
            startTimeUnixNano: ms(100),
            endTimeUnixNano: ms(900),
          },
        },
        span(
          'failed child',
          200,
          800,
          {
            'gen_ai.operation.name': 'chat',
            'gen_ai.request.model': 'model-A',
            'gen_ai.response.id': 'child-response',
          },
          { parentSpanId: '0000000000006901', status: { code: 'error' } },
        ),
        end,
      ],
    });
    expect(events.filter((e) => e.event === 'ai_llm_response_received')).toHaveLength(2);
    expect((events.at(-1)?.properties as Json).llm_call_count).toBe(2);
  });
});

describe('SDK-6898 review regressions', () => {
  it('retains every non-text framework output alongside a usage sibling', async () => {
    const events = await run(nonTextOutputs);
    expect(events.filter((e) => e.event === 'ai_llm_response_received')).toHaveLength(7);
    expect(events.find((e) => e.event === 'ai_response_received')?.properties).toMatchObject({
      llm_call_count: 7,
    });
  });
  it('keeps a failed parent with a successful fallback', async () => {
    const events = await run(failedFallback);
    const calls = events.filter((e) => e.event === 'ai_llm_response_received');
    expect(calls.map((e) => e.properties)).toEqual([
      expect.objectContaining({ model: 'model-B', call_index: 1 }),
      expect.objectContaining({ model: 'model-A', call_index: 2, error_type: 'timeout' }),
    ]);
    expect(events.at(-1)?.properties).toEqual(
      expect.objectContaining({
        llm_call_count: 2,
        usage_breakdown: expect.arrayContaining([
          expect.objectContaining({ model: 'model-A', call_count: 1, error_count: 1 }),
        ]),
      }),
    );
  });

  it.each([false, true])(
    'keeps the usage parent and prep child (child ends first=%s)',
    async (childFirst) => {
      const events = await run({
        ...prepChild,
        steps: childFirst ? [prepChild.steps[1]!, prepChild.steps[0]!, end] : prepChild.steps,
      });
      expect(events.at(-1)?.properties).toMatchObject({
        llm_call_count: 2,
        total_tokens: 100,
      });
    },
  );

  it('records A before B while a tool under A remains open', async () => {
    const events = await run(openToolOrdering);
    expect(
      events.filter((e) => e.event === 'ai_llm_response_received').map((e) => e.properties),
    ).toEqual([
      expect.objectContaining({ model: 'model-A', call_index: 1, latency_ms: 200 }),
      expect.objectContaining({ model: 'model-B', call_index: 2, latency_ms: 100 }),
    ]);
  });
});

describe('SDK-6898 suppression invariants', () => {
  for (const childError of [false, true]) {
    for (const sameModel of [false, true]) {
      for (const overlaps of [false, true]) {
        it(`failed parent: childError=${childError}, sameModel=${sameModel}, overlaps=${overlaps}`, async () => {
          const c: Case = {
            ...failedFallback,
            steps: [
              span(
                'child',
                overlaps ? 200 : 901,
                overlaps ? 800 : 1000,
                {
                  'gen_ai.operation.name': 'chat',
                  'gen_ai.request.model': sameModel ? 'model-A' : 'model-B',
                  'gen_ai.response.id': 'child-response',
                },
                { parentSpanId: '0000000000006901', status: { code: childError ? 'error' : 'ok' } },
              ),
              failedFallback.steps[1]!,
              end,
            ],
          };
          const events = await run(c);
          expect((events.at(-1)?.properties as Json).llm_call_count).toBe(
            childError && sameModel && overlaps ? 1 : 2,
          );
        });
      }
    }
  }

  it('never uses an already suppressed usage span as prep evidence', async () => {
    const events = await run({
      ...prepChild,
      steps: [
        span(
          'retained child',
          120,
          800,
          {
            'gen_ai.operation.name': 'chat',
            'gen_ai.request.model': 'model-B',
            'gen_ai.response.id': 'retained-child',
          },
          { parentSpanId: '0000000000006904' },
        ),
        span(
          'suppressed usage parent',
          100,
          900,
          {
            'gen_ai.operation.name': 'chat',
            'gen_ai.request.model': 'model-A',
            'gen_ai.usage.input_tokens': 100,
          },
          { spanId: '0000000000006904', parentSpanId: undefined },
        ),
        span(
          'unrelated prep',
          100,
          110,
          {
            'openinference.span.kind': 'LLM',
            'llm.model_name': 'model-prep',
          },
          { parentSpanId: undefined },
        ),
        end,
      ],
    });
    expect(
      events
        .filter((e) => e.event === 'ai_llm_response_received')
        .map((e) => (e.properties as Json).model),
    ).toEqual(['model-B', 'model-prep']);
  });

  const permutations = <T>(items: T[]): T[][] =>
    items.length === 0
      ? [[]]
      : items.flatMap((item, i) =>
          permutations(items.filter((_, j) => i !== j)).map((rest) => [item, ...rest]),
        );
  // Each parent/prep pair formerly referenced each other. Other usage partners also
  // create suppression cycles between the pairs. Every group must retain a call.
  for (const order of permutations([0, 1, 2, 3])) {
    it(`retains a call from each mutually referencing group in end order ${order.join(',')}`, async () => {
      const spans: Step[] = [];
      for (const [model, id] of [
        ['group-A', '0000000000006905'],
        ['group-B', '0000000000006906'],
      ]) {
        spans.push(
          span(
            'usage parent',
            100,
            900,
            {
              'openinference.span.kind': 'LLM',
              'llm.model_name': model,
              'llm.token_count.prompt': 100,
            },
            { spanId: id, parentSpanId: undefined },
          ),
          span(
            'prep child',
            100,
            110,
            {
              'openinference.span.kind': 'LLM',
              'llm.model_name': model,
            },
            { parentSpanId: id },
          ),
        );
      }
      const events = await run({
        ...prepChild,
        steps: [
          ...spans.map((s) => ({ ...s, op: 'span_start' }) as Step),
          ...order.map((i) => spans[i]!),
          end,
        ],
      });
      const calls = events.filter((e) => e.event === 'ai_llm_response_received');
      for (const model of ['group-A', 'group-B']) {
        expect(
          calls.filter((e) => (e.properties as Json).model === model).length,
        ).toBeGreaterThanOrEqual(1);
      }
    });
  }

  for (const operation of ['invoke_agent', 'chain']) {
    it(`an open ${operation} descendant does not defer A`, async () => {
      const steps = openToolOrdering.steps.map((step): Step => {
        if ((step.op === 'span' || step.op === 'span_start') && step.span.name === 'tool under A') {
          return {
            ...step,
            span: {
              ...step.span,
              attributes: {
                'rudderstack.interaction_id': INTERACTION_ID,
                'gen_ai.operation.name': operation,
              },
            },
          };
        }
        return step;
      });
      const events = await run({ ...openToolOrdering, steps });
      expect(
        events
          .filter((e) => e.event === 'ai_llm_response_received')
          .map((e) => (e.properties as Json).model),
      ).toEqual(['model-A', 'model-B']);
    });
  }
});
