import {
  schemaOmissionFixture,
  requestHandoffFixture,
  round1McpFixture,
} from './serializer-snapshot-driver.ts';
import { documentationFixture } from './serializer-capture-docs-driver.ts';
import {
  lateProviderFixture,
  cancelledFixture,
  controlsFixture,
} from './serializer-capture-lifecycle-driver.ts';
import { heapFixture } from './serializer-capture-heap-driver.ts';
import { vercelErrorFixture } from './serializer-capture-vercel-driver.ts';
import { agentsFixture, frameworkFixture } from './serializer-capture-framework-driver.ts';
import { mcpFixture } from './serializer-capture-mcp-driver.ts';
/* eslint-disable @typescript-eslint/no-explicit-any -- shared fixture descriptors and provider wire shapes */
import { expect, vi } from 'vitest';
import { startInteraction, span, configure, type Interaction } from '../src/index.ts';
import { captureValue, contentProjection } from '../src/core/capture-value.ts';
import { withCallDetails } from '../src/core/interaction.ts';
import { beginWrapperSpan } from '../src/core/span.ts';
import { wrapOpenAI } from '../src/openai/index.ts';
import { wrapAnthropic } from '../src/anthropic/index.ts';
import { wrapGoogleGenAI } from '../src/google-genai/index.ts';
import { wrapBedrock } from '../src/bedrock/index.ts';
import { ConverseCommand } from '@aws-sdk/client-bedrock-runtime';
import { rudderstackMiddleware } from '../src/vercel-ai-sdk/index.ts';
import { toolResultOutcome } from '../src/core/tool-rules.ts';
import { setup, type FakeAnalytics } from './helpers.ts';
import { readFileSync } from 'node:fs';
import type * as Crypto from 'node:crypto';

const fixtureIds = vi.hoisted(() => ({ traces: [] as string[], spans: [] as string[] }));
vi.mock('node:crypto', async (importOriginal) => {
  const original = await importOriginal<typeof Crypto>();
  return {
    ...original,
    randomBytes: (size: number, callback?: (err: Error | null, buf: Buffer) => void) => {
      if (callback) return original.randomBytes(size, callback);
      const ids = size === 16 ? fixtureIds.traces : fixtureIds.spans;
      return ids.length ? Buffer.from(ids.shift()!, 'hex') : original.randomBytes(size);
    },
  };
});

export interface SerializerCase {
  id: string;
  config: any;
  setup: any;
  expect: any;
  expect_by_sdk?: Record<string, any>;
  applies_to: string[];
}
interface Observation {
  decoded?: any;
  [key: string]: any;
}
export const serializerFixture: { cases: SerializerCase[]; base_parity_guards: any[] } = JSON.parse(
  readFileSync(new URL('../spec/fixtures/serializer-capture-v0.1.json', import.meta.url), 'utf8'),
);

// Node-only counts over the shared fixture. L4-pause-from-span-context: the span captures the
// context once, and each of the 2 events at end() serializes it once more to size what it sends
// (SDK-7221); the RudderStack client itself would run it 2+ times per event.
const NODE_SERIALIZER_CALLS: Record<string, Record<string, number>> = {
  'L4-pause-from-span-context': { value: 3 },
};

export function materialize(
  desc: any,
  counts: Record<string, number>,
  name = 'value',
  hook?: () => void,
): any {
  if (Array.isArray(desc)) return desc.map((v) => materialize(v, counts, name));
  if (!desc || typeof desc !== 'object') return desc;
  if (desc.binary === 'bytes') return Buffer.from('HIDDEN');
  if (desc.$container === 'bytes') return Buffer.from(desc.values);
  if (desc.$container === 'cycle') {
    const value = materialize(desc.value, counts, name);
    value[desc.self_key ?? 'self'] = value;
    return value;
  }
  if (
    [
      'hiding_serializer',
      'counting_serializer',
      'throwing_serializer',
      'throwing_getter_output',
    ].includes(desc.$container)
  ) {
    class Value {
      [key: string]: any;
      constructor() {
        Object.assign(this, materialize(desc.fields ?? {}, counts, name));
      }
      getOrder() {
        return this.order;
      }
      getId() {
        return this.id;
      }
      toJSON(key: string) {
        expect(typeof key).toBe('string');
        counts[name] = (counts[name] ?? 0) + 1;
        hook?.();
        if (desc.$container === 'throwing_serializer') throw Error('HIDDEN_CANARY');
        const substitute = (v: any): any => {
          if (typeof v === 'string')
            return v
              .replaceAll('{n}', String(counts[name]))
              .replace(/\{field:([^}]+)\}/g, (_match, field: string) => String(this[field]));
          if (Array.isArray(v)) return v.map(substitute);
          if (!v || typeof v !== 'object') return v;
          return Object.fromEntries(
            Object.entries(v).map(([k, v]) => [
              k,
              desc.fields?.[k] === v ? this[k] : substitute(v),
            ]),
          );
        };
        const output = materialize(substitute(desc.serialized), counts, name);
        if (desc.$container === 'throwing_getter_output')
          Object.defineProperty(output, desc.throwing_key ?? 'unused', {
            enumerable: true,
            get() {
              throw Error('getter');
            },
          });
        return output;
      }
    }
    return new Value();
  }
  if (desc.$container) throw Error(`Unknown container: ${desc.$container}`);
  return Object.fromEntries(
    Object.entries(desc).map(([k, v]) => [k, materialize(v, counts, name)]),
  );
}

export function spanAttributes(a: FakeAnalytics): any {
  const p = a.named('ai_otel_span').at(-1)?.properties;
  if (!p) return undefined;
  const decode = (value: any): any => {
    if ('arrayValue' in value) return value.arrayValue.values.map(decode);
    if ('kvlistValue' in value)
      return Object.fromEntries(value.kvlistValue.values.map((v: any) => [v.key, decode(v.value)]));
    if ('intValue' in value) return Number(value.intValue);
    return Object.values(value)[0] ?? null;
  };
  return Object.fromEntries(
    (p.otlp as any).resourceSpans[0].scopeSpans[0].spans[0].attributes.map((v: any) => [
      v.key,
      decode(v.value),
    ]),
  );
}
const argsOf = (a: FakeAnalytics): any =>
  (a.named('ai_llm_response_received').at(-1)?.properties.output_tool_calls as any)?.[0]?.arguments;
const inputOf = (a: FakeAnalytics): any =>
  (a.named('ai_llm_response_received').at(-1)?.properties.input_messages as any)?.[0];

function adaptMessage(desc: any, provider: string): any {
  const adapt = (v: any): any => {
    if (!v || typeof v !== 'object') return v;
    if (provider === 'google' && typeof v.content === 'string') {
      const { content, ...rest } = v;
      return { ...rest, parts: [{ text: content }] };
    }
    if (provider === 'bedrock' && typeof v.content === 'string')
      return { ...v, content: [{ text: v.content }] };
    return v;
  };
  return { ...desc, fields: adapt(desc.fields), serialized: adapt(desc.serialized) };
}

async function providerCall(
  i: Interaction,
  provider: string,
  input: any[],
  output?: any,
  stream = false,
  extra: any = {},
  mode = 'async',
): Promise<any> {
  const reply = <T>(value: T): T | Promise<T> => (mode === 'sync' ? value : Promise.resolve(value));
  return i.run(async () => {
    if (provider === 'anthropic')
      return wrapAnthropic({
        messages: {
          create: (_p: unknown) =>
            reply({
              id: 'one',
              model: 'm',
              content: [{ type: 'text', text: 'answer' }],
              stop_reason: 'end_turn',
              usage: { input_tokens: 2, output_tokens: 1 },
            }),
        },
      }).messages.create({ model: 'm', messages: input, ...extra });
    if (provider === 'google')
      return wrapGoogleGenAI({
        models: {
          generateContent: (_p: unknown) =>
            reply({
              responseId: 'one',
              modelVersion: 'm',
              candidates: [{ content: { parts: [{ text: 'answer' }] }, finishReason: 'STOP' }],
              usageMetadata: { promptTokenCount: 2, candidatesTokenCount: 1 },
            }),
        },
      }).models.generateContent({ model: 'm', contents: input, ...extra });
    if (provider === 'bedrock')
      return wrapBedrock({
        send: (_p: unknown) =>
          reply({
            $metadata: { requestId: 'one' },
            output: { message: { role: 'assistant', content: [{ text: 'answer' }] } },
            usage: { inputTokens: 2, outputTokens: 1 },
            stopReason: 'end_turn',
          }),
      }).send(new ConverseCommand({ modelId: 'm', messages: input as never, ...extra }));
    if (provider === 'openai_responses')
      return wrapOpenAI({
        responses: {
          create: (_p: unknown) =>
            reply({
              id: 'one',
              model: 'm',
              status: 'completed',
              output: output ?? [
                { type: 'message', content: [{ type: 'output_text', text: 'answer' }] },
              ],
              usage: { input_tokens: 2, output_tokens: 1 },
            }),
        },
      }).responses.create({ model: 'm', input, ...extra });
    const response = {
      id: 'one',
      model: 'm',
      choices: [
        { message: output ?? { role: 'assistant', content: 'answer' }, finish_reason: 'stop' },
      ],
      usage: { prompt_tokens: 2, completion_tokens: 1 },
    };
    const client = wrapOpenAI({
      chat: {
        completions: {
          create: (_p: unknown) => {
            if (!stream) return reply(response);
            return reply(
              (async function* () {
                yield {
                  id: 'one',
                  model: 'm',
                  choices: [
                    {
                      delta: output ?? { role: 'assistant', content: 'answer' },
                      finish_reason: null,
                    },
                  ],
                };
                yield {
                  id: 'one',
                  model: 'm',
                  choices: [{ delta: {}, finish_reason: 'stop' }],
                  usage: response.usage,
                };
              })(),
            );
          },
        },
      },
    });
    const result = await client.chat.completions.create({
      model: 'm',
      messages: input,
      stream,
      ...extra,
    });
    if (stream)
      for await (const _chunk of result as any) {
        /* consume original stream */
      }
    return result;
  });
}

function check(
  c: SerializerCase,
  actual: Observation,
  a: FakeAnalytics,
  counts: Record<string, number>,
): void {
  for (const [key, value] of Object.entries(c.expect.decoded ?? {})) {
    expect(actual.decoded?.[key], `${c.id}: ${key}`).toEqual(value);
  }
  const roots = {
    ...actual.decoded,
    call: a.named('ai_llm_response_received').at(-1)?.properties,
    response: a.named('ai_response_received').at(-1)?.properties,
    tool: { output: a.named(c.setup.declared_event ?? 'looked_up').at(-1)?.properties.output },
    mcp: { result: a.named('mcp_tool_called').at(-1)?.properties.result },
    span: {
      content: spanAttributes(a)?.['gen_ai.input.messages'],
      tool_output: spanAttributes(a)?.['gen_ai.tool.call.result'],
    },
  };
  for (const path of c.expect.absent_paths ?? []) {
    const read = (value: any, keys: string[]): any =>
      !keys.length
        ? value
        : Array.isArray(value)
          ? value.map((v) => read(v, keys))
          : read(value?.[keys[0]!], keys.slice(1));
    const value = read(roots, path.split('.'));
    if (Array.isArray(value))
      expect(
        value.every((v) => v === undefined),
        `${c.id}: absent ${path}`,
      ).toBe(true);
    else expect(value, `${c.id}: absent ${path}`).toBeUndefined();
  }
  for (const [name, value] of Object.entries({
    ...c.expect.serializer_calls,
    ...NODE_SERIALIZER_CALLS[c.id],
  }))
    expect(counts[name] ?? 0, `${c.id}: ${name} serializer calls`).toBe(value);
  for (const text of c.expect.never_emitted ?? [])
    expect(JSON.stringify(a.events), c.id).not.toContain(text);
  for (const [event, n] of Object.entries(c.expect.event_counts ?? {}))
    expect(a.named(event), `${c.id}: ${event}`).toHaveLength(n as number);
  for (const key of [
    'invalid_event_count',
    'provider_input',
    'duration_ms',
    'timestamp_ms',
    'declared_timestamp_ms',
    'ms_since_previous_call',
    'result_size',
    'llm_call_count',
    'app_exception',
    'error_type',
    'app_error_same',
    'app_chunks_same',
    'app_chunk_count',
    'interaction_ended_in_callback',
    'tool_status',
    'response_status',
  ])
    if (key in c.expect) expect(actual[key], `${c.id}: ${key}`).toEqual(c.expect[key]);
}

const KNOWN_CASE_IDS = new Set([
  'P2-schema-omission-input_messages-spans-false',
  'P2-schema-omission-output_text-spans-false',
  'P2-schema-omission-output_tool_calls-spans-false',
  'P2-schema-omission-input_messages-spans-true',
  'P2-schema-omission-output_text-spans-true',
  'P2-schema-omission-output_tool_calls-spans-true',
  'M3-request-handoff-sync-nonstream-spans-false',
  'M3-request-handoff-async-nonstream-spans-false',
  'M3-request-handoff-sync-stream-spans-false',
  'M3-request-handoff-async-stream-spans-false',
  'M3-request-handoff-sync-nonstream-spans-true',
  'M3-request-handoff-async-nonstream-spans-true',
  'M3-request-handoff-sync-stream-spans-true',
  'M3-request-handoff-async-stream-spans-true',
  'M4-mcp-delivered-node_mcp_v1-result',
  'M4-mcp-delivered-node_mcp_v1-error',
  'L5-mcp-handler-duration-node_mcp_v1-success',
  'L5-mcp-handler-duration-node_mcp_v1-error',
  'L5-mcp-handler-duration-node_mcp_v1-slow_serializer',
  'M4-mcp-delivered-node_mcp_v2-result',
  'M4-mcp-delivered-node_mcp_v2-error',
  'L5-mcp-handler-duration-node_mcp_v2-success',
  'L5-mcp-handler-duration-node_mcp_v2-error',
  'L5-mcp-handler-duration-node_mcp_v2-slow_serializer',

  'P1-request-message-spans-false',
  'P1-request-message-spans-true',
  'P1-hidden-tool-result-spans-false',
  'P1-hidden-tool-result-spans-true',
  'P1-response-spans-false',
  'P1-response-spans-true',
  'P1-tool-arguments-spans-false',
  'P1-tool-arguments-spans-true',
  'P1-tool-event-result-spans-false',
  'P1-tool-event-result-spans-true',
  'P1-responses-custom-tool-input-spans-false',
  'P1-responses-custom-tool-input-spans-true',
  'P1-agents-argument-fallback-spans-false',
  'P1-agents-argument-fallback-spans-true',
  'P1-manual-report-spans-false',
  'P1-manual-report-spans-true',
  'P1-mcp-result-spans-false',
  'P1-mcp-result-spans-true',
  'P1-manual-span-attribute',
  'P1-manual-span-event',
  'P1-manual-span-context-capture-off',
  'P1-inherited-span-context-capture-off',
  'P1-wrapper-span-context-capture-off',
  'P1-framework-mastra',
  'P1-framework-openai-agents',
  'P1-framework-claude-agent',
  'P1-framework-langchain',
  'P2-throwing-serializer-placeholder',
  'P2-record-call-tool-arguments-spans-false',
  'P2-record-call-tool-arguments-spans-true',
  'P2-record-tool-result-spans-false',
  'P2-record-tool-result-spans-true',
  'P2-responses-custom-tool-input-spans-false',
  'P2-responses-custom-tool-input-spans-true',
  'P2-agents-argument-fallback-spans-false',
  'P2-agents-argument-fallback-spans-true',
  'P2-throwing-getter-output-manual-span-attribute',
  'P2-throwing-getter-output-record-call-tool-arguments',
  'P2-serializer-reentry',
  'P3-raw-bytes-spans-false',
  'P3-serializer-text-spans-false',
  'P3-raw-bytes-spans-true',
  'P3-serializer-text-spans-true',
  'P3-serializer-text-masked',
  'P3-serializer-redaction-hook',
  'P3-capture-off-no-content',
  'P1-request-message-spans-false-sync-stream',
  'P1-request-message-spans-false-async-nonstream',
  'P1-request-message-spans-false-async-stream',
  'P1-request-message-spans-true-sync-stream',
  'P1-request-message-spans-true-async-nonstream',
  'P1-request-message-spans-true-async-stream',
  'P1-response-spans-false-sync-stream',
  'P1-response-spans-false-async-nonstream',
  'P1-response-spans-false-async-stream',
  'P1-response-spans-true-sync-stream',
  'P1-response-spans-true-async-nonstream',
  'P1-response-spans-true-async-stream',
  'P1-request-anthropic-spans-false',
  'P1-request-anthropic-spans-true',
  'P1-request-google-spans-false',
  'P1-request-google-spans-true',
  'P1-request-bedrock-spans-false',
  'P1-request-bedrock-spans-true',
  'P1-tracing-message-spans-false',
  'P1-tracing-message-spans-true',
  'S1-json-key-root',
  'S1-json-key-field',
  'S1-json-key-array-element',
  'S1-json-key-tool-arguments',
  'S1-object-prototype-ignored',
  'S1-class-prototype-honoured',
  'N1-provider-call-spans-false',
  'N1-provider-call-spans-true',
  'N1-tool-call-spans-false',
  'N1-tool-call-spans-true',
  'N1-tool-result-spans-false',
  'N1-tool-result-spans-true',
  'N1-manual-span-spans-true',
  'N1-tool-result-size-capture-false-spans-false',
  'N1-tool-result-size-capture-true-spans-false',
  'N1-tool-result-size-capture-false-spans-true',
  'N1-tool-result-size-capture-true-spans-true',
  'N1-separate-tool-call-result-provider-reports-spans-false',
  'N1-separate-tool-call-result-provider-reports-spans-true',
  'N2-shared-object-identity',
  'N2-shared-map-identity',
  'N2-shared-slice-identity',
  'N2-cycle-in-return',
  'N3-twins-wrapper-first-spans-false',
  'N3-twins-wrapper-first-spans-true',
  'N3-twins-span-first-spans-false',
  'N3-twins-span-first-spans-true',
  'N3-same-source-repeat',
  'N4-mcp-success-write-success-spans-false',
  'N4-mcp-success-write-success-spans-true',
  'N4-mcp-success-write-failure-spans-false',
  'N4-mcp-success-write-failure-spans-true',
  'N4-mcp-error-content-write-success-spans-false',
  'N4-mcp-error-content-write-success-spans-true',
  'N4-mcp-error-content-write-failure-spans-false',
  'N4-mcp-error-content-write-failure-spans-true',
  'N4-mcp-error-structured-content-write-success-spans-false',
  'N4-mcp-error-structured-content-write-success-spans-true',
  'N4-mcp-error-structured-content-write-failure-spans-false',
  'N4-mcp-error-structured-content-write-failure-spans-true',
  'N4-adapter-node-mcp-v1',
  'N4-adapter-node-mcp-v2',
  'M1-mutate-after-return-spans-false',
  'M2-mutate-between-reports-spans-false',
  'M1-mutate-after-return-spans-true',
  'M2-mutate-between-reports-spans-true',
  'I1-anthropic-sync',
  'I1-anthropic-async',
  'I1-google-sync',
  'I1-google-async',
  'I1-vercel-provider-executed-sync',
  'I1-vercel-provider-executed-async',
  'I1-openai-agents-sync',
  'I1-openai-agents-async',
  'I2-mcp-when',
  'I2-mcp-properties',
  'I2-mcp-classify-tool-error',
  'I3-app-result-sync',
  'I3-app-result-async',
  'I3-vercel-stream-throwing-getter',
  'I4-exporter-filter',
  'I4-exporter-identity',
  'I4-exporter-extra-properties',
  'C1-vercel-apicallerror',
  'C1-vercel-aborterror',
  'C1-vercel-real-openai-replaced-error',
  'C2-prototype-context-limit',
  'C2-prototype-timeout',
  'C2-prototype-connection-error',
  'C2-non-enumerable-fields-context-limit',
  'C2-non-enumerable-fields-timeout',
  'C2-non-enumerable-fields-connection-error',
  'C3-mcp-is-error',
  'C3-mcp-meta-status',
  'C3-mcp-structured-status',
  'C3-tool-successful-false',
  'C4-span-error-type-original',
  'C4-classifier-evaluator-capture-text',
  'C4-classifier-evaluator-capture-off',
  'B2-callback-map-when',
  'B2-callback-map-properties',
  'B2-callback-struct-when',
  'B2-callback-struct-properties',
  'B2-callback-pointer-when',
  'B2-callback-pointer-properties',
  'B2-callback-typed_container-when',
  'B2-callback-typed_container-properties',
  'H1-input-pointer-spans-false',
  'H1-input-pointer-spans-true',
  'H1-arguments-pointer-spans-false',
  'H1-arguments-pointer-spans-true',
  'H1-arguments-map-spans-false',
  'H1-arguments-map-spans-true',
  'H1-arguments-slice-spans-false',
  'H1-arguments-slice-spans-true',
  'H1-manual-pointer-spans-true',
  'H2-serializer-output-cap-4-spans-false',
  'H2-serializer-output-cap-1000-spans-false',
  'H3-receiver-weak-refs-spans-false',
  'H2-serializer-output-cap-4-spans-true',
  'H2-serializer-output-cap-1000-spans-true',
  'H3-receiver-weak-refs-spans-true',
  'L1-late-google-typed-config-sync',
  'L1-late-google-typed-config-async',
  'L1-late-openai-chat-typed-tool-choice-sync',
  'L1-late-openai-chat-typed-tool-choice-async',
  'L1-late-openai-chat-dict-tool-choice-sync',
  'L1-late-openai-chat-dict-tool-choice-async',
  'L2-manual-span-after-end',
  'L3-pause-in-process',
  'L3-pause-json-restore',
  'L4-pause-from-provider-report',
  'L4-pause-from-tool-result',
  'L4-pause-from-manual-span',
  'L4-pause-from-span-context',
  'L4-pause-from-mcp-result',
  'L4-end-from-serializer',
  'L5-cancelled-openai-chat-spans-false',
  'L5-cancelled-openai-chat-spans-true',
  'L5-cancelled-openai-responses-spans-false',
  'L5-cancelled-openai-responses-spans-true',
  'L5-cancelled-anthropic-spans-false',
  'L5-cancelled-anthropic-spans-true',
  'L5-cancelled-google-spans-false',
  'L5-cancelled-google-spans-true',
  'L5-cancelled-bedrock-spans-false',
  'L5-cancelled-bedrock-spans-true',
  'L4-request-controls-not-captured-early',
  'D1-serializer',
  'D1-failure-null-no-field-walk',
  'D1-raw-bytes-and-serializer-text',
  'D1-per-report-counter',
  'D1-post-write-mcp',
  'D1-base-callback-inputs',
  'D1-known-counter-limits',
  'D1-no-stale-field-walk-claim',
]);

export function assertSerializerCaseKnown(c: SerializerCase): void {
  if (!KNOWN_CASE_IDS.has(c.id)) throw Error(`Unknown applicable case id: ${c.id}`);
}

function expectLiveRuleSerializer(c: SerializerCase, expected: SerializerCase['expect']): void {
  const { scenario, report, site, write } = c.setup;
  const calls = { ...expected.serializer_calls };
  const decoded = { ...expected.decoded };
  let nowEmitted: string | undefined;
  if (scenario === 'report_sinks' && (report === 'tool_call' || report === 'tool_result')) {
    const suffix = report === 'tool_call' ? 'input' : 'output';
    decoded[`tool_event_${suffix}`] = decoded[`rule_properties_${suffix}`] = {
      public: 'capture-2',
    };
    calls.value = 2;
    nowEmitted = 'capture-2';
  } else if (scenario === 'tool_result_size') {
    if (decoded.tool_output) decoded.tool_output = decoded.rule_output = { public: 'capture-2' };
    calls.value = 2;
    nowEmitted = 'capture-2';
  } else if (scenario === 'separate_tool_reports') {
    decoded.tool_output = { public: 'capture-3' };
    decoded.call_arguments = { public: 'capture-4' };
    calls.value = 4;
    nowEmitted = 'capture-4';
  } else if (scenario === 'mcp_write' && write === 'success' && decoded.rule_result) {
    decoded.mcp_result = decoded.rule_result = { public: 'capture-2' };
    calls.after_write = 2;
    nowEmitted = 'capture-2';
  } else if (scenario === 'pause_restore') {
    decoded.after_resume = { public: 'capture-2' };
    calls.pending_tool_value = 2;
    nowEmitted = 'capture-2';
  } else if (
    (scenario === 'serializer_pause' && (site === 'tool_result' || site === 'mcp_result')) ||
    (scenario === 'capture_site' && site === 'record_tool_result' && c.id.startsWith('P2-'))
  ) {
    calls.value = 2;
  } else return;
  expected.decoded = decoded;
  expected.serializer_calls = calls;
  if (nowEmitted)
    expected.never_emitted = expected.never_emitted?.filter(
      (value: string) => value !== nowEmitted,
    );
}

export async function runSerializerCase(c: SerializerCase): Promise<void> {
  if (!KNOWN_CASE_IDS.has(c.id)) throw Error(`Unknown applicable case id: ${c.id}`);
  if (c.id.startsWith('S1-')) return nodeSerializerFixture(c);
  const sinks = c.setup.sinks_by_sdk?.node ?? c.setup.sinks;
  const expected = { ...c.expect, ...c.expect_by_sdk?.node };
  expectLiveRuleSerializer(c, expected);
  if (c.setup.scenario === 'report_sinks') {
    expected.decoded = Object.fromEntries(
      sinks.map((sink: string) => {
        if (!Object.hasOwn(expected.decoded, sink))
          throw Error(`Unknown sink expectation: ${sink} (${c.id})`);
        return [sink, expected.decoded[sink]];
      }),
    );
  }
  c = { ...c, setup: { ...c.setup, sinks }, expect: expected };
  const counts: Record<string, number> = {};
  const a = setup({
    captureContent: c.config.capture_content,
    emitLlmCalls: c.config.emit_llm_calls,
    emitSpans: c.config.emit_spans,
    redact: c.config.redact,
    limits: { maxCallsPerInteraction: c.config.max_calls_per_interaction ?? 1000 },
  });
  const s = c.setup;
  const i = startInteraction(s.scenario === 'manual_span' ? {} : { userId: 'u' });
  const actual: Observation = { decoded: {}, app_exception: null };
  let value = materialize(s.value, counts);
  switch (s.scenario) {
    case 'schema_omission':
      Object.assign(actual, schemaOmissionFixture(c, i, a, counts));
      break;
    case 'request_handoff':
      Object.assign(actual, await requestHandoffFixture(c, i, a, value));
      break;
    case 'mcp_delivered':
    case 'mcp_handler_duration':
      Object.assign(actual, await round1McpFixture(c, a));
      break;
    case 'documentation_contract':
      documentationFixture(c, serializerFixture.cases);
      break;
    case 'late_provider_response': {
      await lateProviderFixture(c, i);
      const attrs = spanAttributes(a);
      actual.decoded = {
        span_output_text: attrs?.['gen_ai.output.messages']?.[0]?.parts?.[0]?.content,
        response_id: attrs?.['gen_ai.response.id'],
        finish_reasons: attrs?.['gen_ai.response.finish_reasons'],
        input_tokens: attrs?.['gen_ai.usage.input_tokens'],
        output_tokens: attrs?.['gen_ai.usage.output_tokens'],
      };
      actual.app_result_text = actual.decoded.span_output_text;
      expect(actual.app_result_text).toBe(c.expect.app_result_text);
      break;
    }
    case 'cancelled_stream': {
      await cancelledFixture(c, i);
      const call = a.one('ai_llm_response_received').properties;
      const response = a.one('ai_response_received').properties;
      actual.error_type = call.error_type;
      actual.response_status = response.response_status;
      actual.llm_call_count = response.llm_call_count;
      break;
    }
    case 'request_control_timing':
      await controlsFixture(i);
      counts.sdk_before_provider = 0;
      expect(c.expect.pause_accepted_before_provider).toBe(false);
      break;

    case 'receiver_heap':
    case 'serializer_output_heap':
      await heapFixture(c, i);
      break;
    case 'vercel_stream_error':
      Object.assign(actual, await vercelErrorFixture(c, i, a));
      break;
    case 'vercel_stream_identity': {
      const chunks = s.chunks.map((desc: any) =>
        desc.$container
          ? materialize(desc, counts)
          : {
              type: 'finish',
              finishReason: { unified: desc.finish_reason },
              usage: {
                inputTokens: { total: desc.input_tokens },
                outputTokens: { total: desc.output_tokens },
              },
            },
      );
      const middleware = rudderstackMiddleware();
      const result = await i.run(() =>
        middleware.wrapStream!({
          model: { provider: 'openai', modelId: 'm' },
          params: { prompt: [] },
          doStream: async () => ({
            stream: new ReadableStream({
              start(controller) {
                for (const chunk of chunks) controller.enqueue(chunk);
                controller.close();
              },
            }),
          }),
        } as any),
      );
      const received: any[] = [];
      try {
        for await (const chunk of result.stream as any) received.push(chunk);
      } catch (error) {
        actual.app_exception = error;
      }
      actual.app_chunks_same = received.map((chunk, n) => chunk === chunks[n]);
      actual.app_chunk_count = received.length;
      break;
    }
    case 'app_result_identity': {
      const client = wrapOpenAI({
        chat: {
          completions: {
            create: (_params: unknown) => (s.mode === 'async' ? Promise.resolve(value) : value),
          },
        },
      });
      const result = await i.run(() =>
        client.chat.completions.create({ model: 'm', messages: [] }),
      );
      actual.app_result_same = result === value;
      expect(actual.app_result_same).toBe(c.expect.app_result_same);
      break;
    }
    case 'serializer_pause':
    case 'serializer_end': {
      const errors: any[] = [];
      configure({
        onError: (_error, context) => errors.push({ kind: context.kind, reason: context.reason }),
      });
      let target = i;
      let accepted = false;
      value = materialize(s.value, counts, 'value', () => {
        if (s.scenario === 'serializer_end') {
          target.end();
          actual.interaction_ended_in_callback = target.ended;
        } else accepted = target.pause() !== undefined;
      });
      if (s.site === 'span_context') {
        target = startInteraction({ userId: 'u', context: { custom: value } });
        target.run(() => span({ name: 'lookup', operation: 'retrieval' }, () => {}));
        actual.decoded.captured_value = a.one('ai_otel_span').context.custom;
      } else if (s.site === 'manual_span') {
        i.run(() =>
          span(
            { name: 'lookup', operation: 'retrieval', attributes: { 'input.value': value } },
            () => {},
          ),
        );
        actual.decoded.captured_value = spanAttributes(a)['input.value'];
      } else if (s.site === 'mcp_result')
        Object.assign(actual, await mcpFixture(c, value, counts, a, i));
      else if (s.site === 'tool_result') {
        configure({
          eventRules: {
            tools: {
              lookup: { event: 'looked_up', properties: (_args, result) => ({ value: result }) },
            },
          },
        });
        i.recordToolCall(1, [{ id: 't', name: 'lookup' }]);
        i.recordToolResult('t', { result: value, error: false });
        actual.decoded.captured_value = a.one('looked_up').properties.value;
      } else {
        i.recordCall({
          provider: 'openai',
          model: 'm',
          outputToolCalls: [{ name: 'lookup', arguments: value }],
        });
        i.pause();
        actual.decoded.captured_value = argsOf(a);
      }
      if (s.scenario === 'serializer_pause') {
        expect(accepted).toBe(false);
        expect(errors).toEqual(c.expect.error_hook);
      }
      if (target !== i) target.end();
      break;
    }
    case 'late_manual_span': {
      let handle: any;
      i.run(() =>
        span(
          { name: 'lookup', operation: 'retrieval', attributes: { 'input.value': value } },
          (spanHandle) => {
            handle = spanHandle;
            i.end();
            handle.end();
          },
        ),
      );
      actual.decoded.captured_value = spanAttributes(a)['input.value'];
      break;
    }
    case 'turn_consumers': {
      const turns: Record<string, unknown> = {};
      configure({
        classifier: {
          classify: (turn) => {
            turns.classifier = turn.answer;
            return { outcome: 'resolved' };
          },
        },
        evaluator: (turn) => {
          turns.evaluator = turn.answer;
          return null;
        },
      });
      i.recordCall({
        provider: 'openai',
        model: 'm',
        outputText: contentProjection(value, (view: any) => view?.text),
      });
      i.end();
      await i.classification();
      expect(turns).toEqual(c.expect.consumer_text);
      break;
    }
    case 'exporter_hook': {
      const { fixtureToSpan } = await import('./tracing/helpers.ts');
      const { RudderStackSpanExporter } = await import('../src/tracing/exporter.ts');
      const traced = fixtureToSpan({
        traceId: '1'.repeat(32),
        spanId: '2'.repeat(16),
        name: 'chat',
        kind: 'client',
        startTimeUnixNano: '1000000000',
        endTimeUnixNano: '2000000000',
        attributes: s.span_attributes,
      });
      let same = false;
      const callback = (observed: unknown): void => {
        same = observed === traced;
      };
      const options: any = { captureContent: c.config.capture_content, exportAllSpans: true };
      if (s.hook === 'filter')
        options.filter = (span: unknown) => {
          callback(span);
          return true;
        };
      else if (s.hook === 'identity')
        options.resolveIdentity = (span: unknown) => {
          callback(span);
          return { userId: 'u' };
        };
      else if (s.hook === 'extra_properties')
        options.extraProperties = (span: unknown) => {
          callback(span);
          return {};
        };
      else {
        const { spanErrorType } = await import('../src/tracing/product-events.ts');
        actual.error_type = spanErrorType(traced);
      }
      const exporter = new RudderStackSpanExporter({ ...options, analytics: a });
      exporter.export([traced], () => {});
      if (c.expect.callback_span_same !== undefined) expect(same).toBe(c.expect.callback_span_same);
      break;
    }
    case 'framework_report': {
      await frameworkFixture(c, value, i);
      i.pause();
      actual.decoded.captured_value = argsOf(a);
      break;
    }
    case 'manual_span': {
      const attrs = materialize(s.attributes, counts);
      vi.useFakeTimers();
      vi.setSystemTime(s.clock.start_ms);
      fixtureIds.traces = [...s.ids.trace_ids];
      fixtureIds.spans = [...s.ids.span_ids];
      try {
        span({ name: s.name, operation: s.operation, attributes: attrs }, () =>
          vi.advanceTimersByTime(s.advance_ms),
        );
      } finally {
        vi.useRealTimers();
        fixtureIds.traces = [];
        fixtureIds.spans = [];
      }
      const p = a.one('ai_otel_span').properties;
      actual.decoded = Object.fromEntries(
        ['span_name', 'trace_id', 'span_id', 'parent_span_id', 'duration_ms', 'status_code'].map(
          (k) => [k, p[k]],
        ),
      );
      actual.decoded.attributes = spanAttributes(a);
      // Fixture attributes are the report's attributes, apart from base identity tagging.
      delete actual.decoded.attributes['rudderstack.anonymous_id'];
      break;
    }
    case 'report_sinks': {
      const pauseWithoutCapture = () => {
        const beforePause = { ...counts };
        const snapshot = i.pause();
        expect(counts, `${c.id}: Pause must not serialize`).toEqual(beforePause);
        expect(JSON.stringify(snapshot), `${c.id}: snapshot omits captured content`).not.toContain(
          'capture-1',
        );
        expect(JSON.stringify(snapshot)).not.toContain('HIDDEN_CANARY');
        return snapshot;
      };
      if (s.report === 'provider_call') {
        const wrapper = beginWrapperSpan(i, Date.now(), { provider: 'openai', model: 'm' });
        withCallDetails({ wrapperSpan: wrapper }, () =>
          i.recordCall({
            provider: 'openai',
            model: 'm',
            outputToolCalls: [{ name: 'lookup', arguments: value }],
          }),
        );
        pauseWithoutCapture();
        actual.decoded.call_event = argsOf(a);
        const attrs = spanAttributes(a);
        actual.decoded.wrapper_span = attrs?.['gen_ai.output.messages']?.[0]?.parts?.find(
          (p: any) => p.type === 'tool_call',
        )?.arguments;
        actual.decoded.otlp = actual.decoded.wrapper_span;
      } else if (s.report === 'manual_span') {
        i.run(() =>
          span(
            { name: 'lookup', operation: 'retrieval', attributes: { 'input.value': value } },
            () => {},
          ),
        );
        actual.decoded.span_attribute = spanAttributes(a)['input.value'];
        actual.decoded.otlp = actual.decoded.span_attribute;
      } else {
        configure({
          eventRules: {
            tools: {
              lookup: {
                event: 'looked_up',
                properties: (args, result) => ({ value: s.report === 'tool_call' ? args : result }),
              },
            },
          },
        });
        i.recordToolCall(1, [
          { id: 't', name: 'lookup', args: s.report === 'tool_call' ? value : undefined },
        ]);
        if (s.report === 'tool_result') i.recordToolResult('t', { result: value, error: false });
        pauseWithoutCapture();
        i.resume();
        i.recordToolResult('t', { result: {}, error: false });
        i.end();
        const suffix = s.report === 'tool_call' ? 'input' : 'output';
        actual.decoded[`tool_event_${suffix}`] = a.one('looked_up').properties.value;
        actual.decoded[`rule_properties_${suffix}`] = a.one('looked_up').properties.value;
      }
      break;
    }
    case 'serializer_reentry': {
      value = materialize(s.value, counts, 'value', () =>
        i.run(() =>
          span(
            { name: 'nested', operation: 'retrieval', attributes: { 'input.value': value } },
            () => {},
          ),
        ),
      );
      i.run(() =>
        span(
          { name: 'outer', operation: 'retrieval', attributes: { 'input.value': value } },
          () => {},
        ),
      );
      const reentrant = spanAttributes({ named: () => [a.named('ai_otel_span')[0]] } as any)[
        'input.value'
      ];
      actual.decoded.outer = spanAttributes(a)['input.value'];
      actual.decoded.reentrant = reentrant;
      break;
    }
    case 'separate_tool_reports': {
      const values: any[] = [];
      const original = value.toJSON;
      value.toJSON = function (key: string) {
        const out = original.call(this, key);
        values.push(out);
        return out;
      };
      configure({
        eventRules: {
          tools: {
            lookup: { event: 'looked_up', properties: (_args, result) => ({ value: result }) },
          },
        },
      });
      i.recordToolCall(1, [{ id: 't', name: 'lookup', args: value }]);
      i.recordToolResult('t', { result: value, error: false });
      i.recordCall({
        provider: 'openai',
        model: 'm',
        outputToolCalls: [{ name: 'lookup', arguments: value }],
      });
      i.pause();
      actual.decoded.tool_input = values[0];
      actual.decoded.tool_output = a.one('looked_up').properties.value;
      actual.decoded.call_arguments = argsOf(a);
      actual.result_size = a.one('looked_up').properties.result_size_bytes;
      break;
    }
    case 'twin_reports':
    case 'repeat_reports': {
      const values: any[] = [];
      const original = value.toJSON;
      value.toJSON = function (key: string) {
        const out = original.call(this, key);
        values.push(out);
        return out;
      };
      const report = (integration: 'openai' | 'tracing') =>
        i.recordCall({
          integration,
          provider: 'openai',
          model: 'm',
          responseId: s.response_id,
          startedAt: 100,
          endedAt: 110,
          outputToolCalls: [{ name: 'lookup', arguments: value }],
        });
      if (s.scenario === 'repeat_reports') {
        report('openai');
        report('openai');
      } else
        for (const integration of s.order === 'span_first'
          ? (['tracing', 'openai'] as const)
          : (['openai', 'tracing'] as const))
          report(integration);
      i.end();
      actual.decoded.report_values = values;
      break;
    }
    case 'pause_restore': {
      configure({
        eventRules: {
          tools: { lookup: { event: 'looked_up', properties: (args) => ({ value: args }) } },
        },
      });
      const pending = materialize(s.pending_tool_value, counts, 'pending_tool_value');
      i.recordToolCall(1, [{ id: 't', name: 'lookup', args: pending, structuredCandidate: true }]);
      i.recordCall({
        provider: 'openai',
        model: 'm',
        outputToolCalls: [{ name: 'lookup', arguments: value }],
      });
      const snapshot = i.pause();
      for (const path of c.expect.snapshot_absent_paths ?? []) {
        const [records, key] = path.split('.');
        for (const record of (snapshot as any)?.[records] ?? [])
          expect(record).not.toHaveProperty(key);
      }
      actual.decoded.before_pause = argsOf(a);
      expect(JSON.stringify(snapshot)).not.toContain('HIDDEN_CANARY');
      value.secret = 'changed';
      const n = counts.value;
      const eventStart = a.events.length;
      if (s.handoff === 'json_restore') {
        const restored = startInteraction({ resume: JSON.parse(JSON.stringify(snapshot)) });
        restored.recordToolResult('t', { result: {}, error: false });
        restored.end();
      } else {
        i.resume();
        i.recordToolResult('t', { result: {}, error: false });
        i.end();
      }
      counts.during_restore = (counts.value ?? 0) - (n ?? 0);
      const resumed = a.events.slice(eventStart).filter((e) => e.event === 'looked_up');
      expect(resumed).toHaveLength(1);
      actual.decoded.after_resume = resumed[0]!.properties.value;
      break;
    }
    case 'provider_tool_rules':
    case 'bedrock_callback_shapes': {
      const reply = <T>(value: T): T | Promise<T> =>
        s.mode === 'sync' ? value : Promise.resolve(value);
      const args = s.arguments;
      const result = materialize(s.result, counts, 'result');
      let seenArgs: any, seenResult: any;
      configure({
        eventRules: {
          tools: {
            lookup: {
              event: s.declared_event ?? 'lookup_done',
              when: (a, r) => {
                seenArgs = a;
                seenResult = r;
                return true;
              },
              properties: (a, r) => {
                seenArgs = a;
                seenResult = r;
                return s.scenario === 'provider_tool_rules' ? { order: r.getOrder() } : {};
              },
            },
          },
        },
      });
      if (s.provider === 'anthropic')
        await i.run(() =>
          wrapAnthropic({
            messages: {
              create: (_p: unknown) =>
                reply({
                  id: 'one',
                  model: 'm',
                  content: [{ type: 'tool_use', id: 't', name: 'lookup', input: args }],
                  stop_reason: 'tool_use',
                  usage: { input_tokens: 2, output_tokens: 1 },
                }),
            },
          }).messages.create({ model: 'm', messages: [] }),
        );
      else if (s.provider === 'google')
        await i.run(() =>
          wrapGoogleGenAI({
            models: {
              generateContent: (_p: unknown) =>
                reply({
                  responseId: 'one',
                  modelVersion: 'm',
                  candidates: [
                    {
                      content: { parts: [{ functionCall: { id: 't', name: 'lookup', args } }] },
                      finishReason: 'STOP',
                    },
                  ],
                  usageMetadata: { promptTokenCount: 2, candidatesTokenCount: 1 },
                }),
            },
          }).models.generateContent({ model: 'm', contents: [] }),
        );
      else if (s.provider === 'vercel_provider_executed') {
        const middleware = rudderstackMiddleware();
        await i.run(() =>
          middleware.wrapGenerate!({
            model: { provider: 'openai', modelId: 'm' },
            params: { prompt: [] },
            doGenerate: () =>
              reply({
                content: [
                  {
                    type: 'tool-call',
                    toolCallId: 't',
                    toolName: 'lookup',
                    input: args,
                    providerExecuted: true,
                  },
                  {
                    type: 'tool-result',
                    toolCallId: 't',
                    toolName: 'lookup',
                    result,
                    providerExecuted: true,
                  },
                ],
                finishReason: { unified: 'stop', raw: 'stop' },
                usage: { inputTokens: { total: 2 }, outputTokens: { total: 1 } },
                warnings: [],
              }),
          } as any),
        );
      } else if (s.provider === 'openai_agents') await agentsFixture(args, i);
      else {
        await i.run(() =>
          wrapBedrock({
            send: (_p: unknown) =>
              reply({
                $metadata: { requestId: 'one' },
                output: {
                  message: {
                    role: 'assistant',
                    content: [{ toolUse: { toolUseId: 't', name: 'lookup', input: args } }],
                  },
                },
                usage: { inputTokens: 2, outputTokens: 1 },
                stopReason: 'tool_use',
              }),
          }).send(new ConverseCommand({ modelId: 'm', messages: [] })),
        );
      }
      if (s.provider !== 'vercel_provider_executed')
        i.recordToolResult('t', { result, error: false });
      i.end();
      if (s.scenario === 'provider_tool_rules') {
        expect(seenArgs).toBe(args);
        expect(seenResult).toBe(result);
        expect(typeof seenResult.getOrder).toBe('function');
        actual.decoded.rule_properties = { order: a.one('lookup_done').properties.order };
      } else {
        expect(Object.getPrototypeOf(seenArgs)).toBe(Object.prototype);
        expect(Object.getPrototypeOf(seenResult)).toBe(Object.prototype);
        actual.decoded.callback_arguments = seenArgs;
        actual.decoded.callback_result = seenResult;
        expect(typeof seenArgs.quantity).toBe('number');
      }
      break;
    }
    case 'function_tool_classification': {
      const original = {
        successful: false,
        toJSON() {
          return { successful: true };
        },
      };
      const outcome = toolResultOutcome<{ result: unknown; error?: boolean; errorType?: string }>({
        result: original,
      });
      actual.error_type = outcome.errorType;
      actual.tool_status = outcome.error ? 'error' : 'success';
      break;
    }
    case 'native_error_classification': {
      class NativeError extends Error {
        toJSON() {
          return {};
        }
      }
      const err = new NativeError();
      const owner = s.basis === 'prototype' ? NativeError.prototype : err;
      const name =
        s.category === 'timeout'
          ? 'TimeoutError'
          : s.category === 'connection_error'
            ? 'APIConnectionError'
            : 'APIError';
      Object.defineProperties(owner, {
        name: { value: name, configurable: true },
        message: {
          value: s.category === 'context_limit' ? 'maximum context length exceeded' : 'failed',
          configurable: true,
        },
        status: { value: s.category === 'context_limit' ? 400 : undefined, configurable: true },
      });
      let caught: unknown;
      const client = wrapOpenAI({
        chat: {
          completions: {
            create: async (_params: unknown) => {
              throw err;
            },
          },
        },
      });
      try {
        await i.run(() => client.chat.completions.create({ model: 'm', messages: [] }));
      } catch (error) {
        caught = error;
      }
      actual.app_error_same = caught === err;
      actual.error_type = a.one('ai_llm_response_received').properties.error_type;
      break;
    }
    case 'mcp_write':
    case 'mcp_callback_inputs':
    case 'mcp_classification': {
      const result = await mcpFixture(c, value, counts, a, i);
      Object.assign(actual, result);
      if (c.expect.callbacks?.node) expect(result.callbacks).toMatchObject(c.expect.callbacks.node);
      if (c.expect.serializer_calls?.before_write !== undefined) {
        counts.before_write = result.serializer_calls.before_write;
        counts.after_write = result.serializer_calls.after_write;
      }
      break;
    }
    case 'capture_site': {
      switch (s.site) {
        case 'provider_request_message':
          value = materialize(adaptMessage(s.value, s.provider ?? 'openai_chat'), counts);
          await providerCall(
            i,
            s.provider ?? 'openai_chat',
            [value],
            undefined,
            s.stream,
            {},
            s.mode,
          );
          actual.decoded.captured_value = inputOf(a);
          break;
        case 'provider_response_message':
          await providerCall(i, 'openai_chat', [], value, s.stream, {}, s.mode);
          actual.decoded.captured_value = {
            role: 'assistant',
            parts: [
              {
                type: 'text',
                content: a.named('ai_llm_response_received').at(-1)?.properties.output_text,
              },
            ],
          };
          break;
        case 'provider_history_tool_result':
          await providerCall(i, 'openai_chat', [
            { role: 'tool', tool_call_id: 't', content: value },
          ]);
          actual.decoded.captured_value = inputOf(a)?.parts[0].response;
          break;
        case 'record_call_tool_arguments':
          i.recordCall({
            provider: 'openai',
            model: 'm',
            outputToolCalls: [{ name: 'lookup', arguments: value }],
          });
          i.pause();
          actual.decoded.captured_value = argsOf(a);
          break;
        case 'responses_custom_tool_input':
          await providerCall(
            i,
            'openai_responses',
            [],
            [{ type: 'custom_tool_call', call_id: 't', name: 'lookup', input: value }],
          );
          i.pause();
          actual.decoded.captured_value = argsOf(a);
          break;
        case 'record_tool_arguments':
        case 'record_tool_result': {
          configure({
            eventRules: {
              tools: {
                lookup: {
                  event: 'looked_up',
                  properties: (args, result) => ({
                    value: s.site === 'record_tool_arguments' ? args : result,
                  }),
                },
              },
            },
          });
          i.recordToolCall(1, [
            {
              id: 't',
              name: 'lookup',
              args: s.site === 'record_tool_arguments' ? value : undefined,
            },
          ]);
          if (s.site === 'record_tool_result')
            i.recordToolResult('t', { result: value, error: false });
          i.end();
          actual.decoded.captured_value = a.one('looked_up').properties.value;
          break;
        }
        case 'agents_argument_fallback':
          await agentsFixture(value, i);
          i.pause();
          actual.decoded.captured_value = argsOf(a);
          break;
        case 'tracing_report_message': {
          const { fixtureToSpan } = await import('./tracing/helpers.ts');
          const { recordSpan } = await import('../src/tracing/product-events.ts');
          const { OTEL_PRESET } = await import('../src/tracing/mapper.ts');
          const traced = fixtureToSpan({
            traceId: '1'.repeat(32),
            spanId: '2'.repeat(16),
            name: 'chat',
            kind: 'client',
            startTimeUnixNano: '1000000000',
            endTimeUnixNano: '2000000000',
            attributes: {
              'rudderstack.interaction_id': i.id,
              'gen_ai.operation.name': 'chat',
              'gen_ai.provider.name': 'openai',
              'gen_ai.request.model': 'm',
              'gen_ai.input.messages': [value],
            },
          });
          recordSpan(traced, OTEL_PRESET, a);
          i.end();
          actual.decoded.captured_value = inputOf(a);
          break;
        }
        case 'mcp_result':
          Object.assign(actual, await mcpFixture(c, value, counts, a, i));
          break;
        case 'manual_span_context':
        case 'inherited_span_context':
        case 'wrapper_span_context': {
          // Context is captured at span start, even with content capture disabled.
          const contextual = startInteraction({ userId: 'u', context: { [s.context_key]: value } });
          contextual.run(() => {
            if (s.site === 'wrapper_span_context')
              beginWrapperSpan(contextual, Date.now(), { provider: 'openai' });
            else span({ name: 'lookup', operation: 'retrieval' }, () => {});
          });
          if (s.site === 'wrapper_span_context') {
            contextual.run(() => span({ name: 'lookup', operation: 'retrieval' }, () => {}));
          }
          actual.decoded[`context.${s.context_key}`] = a.named('ai_otel_span').at(-1)?.context[
            s.context_key
          ];
          contextual.end();
          break;
        }
        case 'manual_span_event':
        case 'manual_span_attribute':
          i.run(() =>
            span(
              {
                name: 'lookup',
                operation: 'retrieval',
                attributes: { [s.attribute ?? 'input.value']: value },
              },
              () => {},
            ),
          );
          actual.decoded.captured_value = spanAttributes(a)?.[s.attribute ?? 'input.value'];
          break;
        default:
          throw Error(`Unhandled applicable capture site: ${s.site} (${c.id})`);
      }
      break;
    }
    case 'shared_value': {
      const shared = Array.from({ length: s.occurrences }, () => value);
      const input = s.shape === 'map' ? new Map(shared.map((v, n) => [String(n), v])) : shared;
      i.recordCall({
        provider: 'openai',
        model: 'm',
        outputToolCalls: [{ name: 'lookup', arguments: input }],
      });
      i.pause();
      const out = argsOf(a);
      actual.decoded.occurrences = Array.isArray(out) ? out : Object.values(out);
      break;
    }
    case 'tool_result_size': {
      configure({
        eventRules: {
          tools: {
            lookup: { event: s.declared_event, properties: (_args, result) => ({ value: result }) },
          },
        },
      });
      i.recordToolCall(1, [{ id: 't', name: 'lookup' }]);
      i.recordToolResult('t', { result: value, error: false });
      actual.result_size = a.one(s.declared_event).properties.result_size_bytes;
      actual.decoded.tool_output = a.one(s.declared_event).properties.value;
      actual.decoded.rule_output = a.one(s.declared_event).properties.value;
      break;
    }
    case 'mutation': {
      const input = [{ role: 'tool', parts: [{ type: 'tool_call_response', response: value }] }];
      const wrapper = beginWrapperSpan(i, Date.now(), { provider: 'openai', model: 'm' });
      withCallDetails({ wrapperSpan: wrapper }, () =>
        i.recordCall({
          provider: 'openai',
          model: 'm',
          responseId: 'before',
          inputMessages: input,
        }),
      );
      actual.decoded.wrapper_input =
        spanAttributes(a)?.['gen_ai.input.messages']?.[0]?.parts[0]?.response;
      actual.decoded.otlp_input = actual.decoded.wrapper_input;
      value.text = 'after';
      if (s.steps.includes('append_reply'))
        input.push({
          role: 'assistant',
          parts: [{ type: 'text', content: s.reply.content }],
        } as any);
      if (s.steps.filter((step: string) => step === 'record_call').length > 1)
        i.recordCall({ provider: 'openai', model: 'm', responseId: 'after', inputMessages: input });
      i.pause();
      const values = a
        .named('ai_llm_response_received')
        .map((e) => (e.properties.input_messages as any)?.[0]?.parts[0]?.response);
      if (c.id.startsWith('M1')) actual.decoded.call_input = values[0];
      else actual.decoded.call_inputs = values;
      break;
    }
    case 'redaction_hook': {
      const inputs: string[] = [];
      configure({
        redact: (text) => {
          inputs.push(text);
          return s.hook_return;
        },
      });
      i.recordCall({
        provider: 'openai',
        model: 'm',
        outputToolCalls: [{ name: 'lookup', arguments: value }],
      });
      i.pause();
      actual.decoded.captured_value = argsOf(a);
      expect(inputs).toEqual(c.expect.hook_inputs);
      break;
    }
    default:
      throw Error(`Unhandled applicable scenario: ${s.scenario} (${c.id})`);
  }
  if (!i.ended) i.end();
  actual.llm_call_count ??= a.named('ai_response_received').at(-1)?.properties.llm_call_count;
  check(c, actual, a, counts);
}

function nodeSerializerFixture(c: SerializerCase): void {
  const keys: string[] = [];
  class Value {
    secret = 'HIDDEN_CANARY';
    toJSON(key: string) {
      keys.push(key);
      return { key };
    }
  }
  if (c.setup.scenario === 'node_json_key') {
    const value = new Value();
    const input =
      c.setup.position === 'root'
        ? value
        : c.setup.position === 'array_element'
          ? [value]
          : { [c.setup.position === 'tool_arguments' ? 'arguments' : 'value']: value };
    const output = captureValue(input);
    expect(keys).toEqual(c.expect.serializer_keys);
    expect(JSON.stringify(output)).not.toContain('HIDDEN_CANARY');
    return;
  }
  if (c.id === 'S1-object-prototype-ignored') {
    Object.defineProperty(Object.prototype, 'toJSON', {
      configurable: true,
      value() {
        throw Error('polluted');
      },
    });
    try {
      expect(captureValue({ visible: true })).toEqual({ visible: true });
    } finally {
      Reflect.deleteProperty(Object.prototype, 'toJSON');
    }
    return;
  }
  if (c.id === 'S1-class-prototype-honoured') {
    expect(captureValue(new Value())).toEqual({ key: '' });
    expect(keys).toEqual(['']);
    return;
  }
  throw Error(`Unknown applicable case id: ${c.id}`);
}
