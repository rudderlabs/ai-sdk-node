import type * as Crypto from 'node:crypto';
import { readFileSync } from 'node:fs';
import { describe, expect, it, vi } from 'vitest';
import { ConverseCommand } from '@aws-sdk/client-bedrock-runtime';
import { span, startInteraction } from '../src/index.ts';
import { wrapOpenAI } from '../src/openai/index.ts';
import { wrapAnthropic } from '../src/anthropic/index.ts';
import { wrapBedrock } from '../src/bedrock/index.ts';
import { wrapGoogleGenAI } from '../src/google-genai/index.ts';
import { setup } from './helpers.ts';
import type { OtlpAnyValue, OtlpTraceRequest } from '../src/tracing/otlp.ts';

const clockIds = vi.hoisted(() => ({
  enabled: false,
  traces: [] as string[],
  spans: [] as string[],
}));
vi.mock('node:crypto', async (importOriginal) => {
  const original = await importOriginal<typeof Crypto>();
  return {
    ...original,
    randomBytes: (size: number) => {
      if (!clockIds.enabled) return original.randomBytes(size);
      const id = (size === 16 ? clockIds.traces : clockIds.spans).shift();
      if (!id) throw new Error(`fixture exhausted ${size}-byte IDs`);
      return Buffer.from(id, 'hex');
    },
  };
});
type Json = Record<string, unknown>;
interface Step {
  kind: 'span' | 'chat';
  name?: string;
  operation?: 'retrieval' | 'execute_tool' | 'invoke_agent';
  provider?: string;
  advance_ms: number;
  attempt_durations_ms?: number[];
  attributes?: Json;
  error?: string;
  afc_turns?: number;
  steps?: Step[];
}
interface Scenario {
  name: string;
  config: { emit_spans: boolean; emit_llm_calls?: boolean; capture_content?: boolean };
  clock: { start_ms: number };
  ids: { trace_ids: string[]; span_ids: string[] };
  steps: Step[];
  expected_spans: Array<Json & { attributes: Json }>;
  expected_call_span_ids: Array<string | null>;
}
const fixture = JSON.parse(
  readFileSync(new URL('../spec/fixtures/emit-spans-v0.1.json', import.meta.url), 'utf8'),
) as { scenarios: Scenario[] };

function materialize(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(materialize);
  if (!value || typeof value !== 'object') return value;
  const v = value as Json;
  switch (v.$container) {
    case 'bytes':
      return new Uint8Array(v.values as number[]);
    case 'bigint':
      return BigInt(v.value as string);
    case 'symbol':
      return Symbol('fixture');
    case 'map':
      return new Map(
        (v.entries as unknown[][]).map(([k, item]) => [materialize(k), materialize(item)]),
      );
    case 'set':
      return new Set((v.values as unknown[]).map(materialize));
    case 'class': {
      // eslint-disable-next-line @typescript-eslint/no-extraneous-class -- the portable fixture requires a class instance
      class Container {
        constructor(fields: object) {
          Object.assign(this, fields);
        }
      }
      return new Container(materialize(v.fields) as object);
    }
    case 'cycle': {
      const copy = materialize(v.value) as Json;
      copy[String(v.self_key)] = copy;
      return copy;
    }
    default:
      return Object.fromEntries(Object.entries(v).map(([k, item]) => [k, materialize(item)]));
  }
}
function decode(value: OtlpAnyValue): unknown {
  if ('stringValue' in value) return value.stringValue;
  if ('boolValue' in value) return value.boolValue;
  if ('intValue' in value) return Number(value.intValue);
  if ('arrayValue' in value) return value.arrayValue.values.map(decode);
  if ('kvlistValue' in value)
    return Object.fromEntries(value.kvlistValue.values.map((v) => [v.key, decode(v.value)]));
  return null;
}
describe('portable emit-spans fixture', () => {
  it.each(fixture.scenarios)('$name', async (scenario) => {
    const a = setup({
      emitSpans: scenario.config.emit_spans,
      emitLlmCalls: scenario.config.emit_llm_calls ?? false,
      captureContent: scenario.config.capture_content ?? false,
    });
    clockIds.enabled = true;
    clockIds.traces = [...scenario.ids.trace_ids];
    clockIds.spans = [...scenario.ids.span_ids];
    let now = scenario.clock.start_ms;
    const clock = vi.spyOn(Date, 'now').mockImplementation(() => now);
    const i = startInteraction({
      userId: 'u',
      interactionId: 'fixture-interaction',
      conversationId: 'fixture-conversation',
    });
    let sequence = 0;
    const run = async (step: Step): Promise<void> => {
      const error = step.error
        ? Object.assign(new Error(step.error), {
            name: step.kind === 'chat' ? step.error : 'Error',
          })
        : undefined;
      const advance = () => {
        now += (step.attempt_durations_ms ?? [step.advance_ms]).reduce((sum, ms) => sum + ms, 0);
      };
      try {
        if (step.kind === 'span') {
          await span(
            {
              name: step.name!,
              operation: step.operation!,
              attributes: materialize(step.attributes) as Json,
            },
            async () => {
              for (const child of step.steps ?? []) await run(child);
              advance();
              if (error) throw error;
            },
          );
        } else {
          const respond = (value: unknown) => {
            advance();
            if (error) throw error;
            return Promise.resolve(value);
          };
          const id = `response-${++sequence}`;
          if (step.provider === 'openai')
            await wrapOpenAI({
              chat: {
                completions: {
                  create: (_p: unknown) =>
                    respond({
                      id,
                      model: 'm',
                      choices: [{ finish_reason: 'stop', message: { content: 'answer' } }],
                      usage: { prompt_tokens: 2, completion_tokens: 1 },
                    }),
                },
              },
            }).chat.completions.create({
              model: 'm',
              messages: [{ role: 'user', content: 'hello' }],
            });
          else if (step.provider === 'anthropic')
            await wrapAnthropic({
              messages: {
                create: (_p: unknown) =>
                  respond({
                    id,
                    model: 'm',
                    stop_reason: 'end_turn',
                    content: [{ type: 'text', text: 'answer' }],
                    usage: { input_tokens: 2, output_tokens: 1 },
                  }),
              },
            }).messages.create({ model: 'm', messages: [{ role: 'user', content: 'hello' }] });
          else if (step.provider === 'aws.bedrock')
            await wrapBedrock({
              send: (_p: unknown) =>
                respond({
                  $metadata: { requestId: id },
                  output: { message: { role: 'assistant', content: [{ text: 'answer' }] } },
                  usage: { inputTokens: 2, outputTokens: 1 },
                  stopReason: 'end_turn',
                }),
            }).send(
              new ConverseCommand({
                modelId: 'm',
                messages: [{ role: 'user', content: [{ text: 'hello' }] }],
              }),
            );
          else {
            const turns = Array.from({ length: step.afc_turns ?? 0 }, () => [
              { role: 'model', parts: [{ functionCall: { name: 'lookup', args: {} } }] },
              { role: 'user', parts: [{ functionResponse: { name: 'lookup', response: {} } }] },
            ]).flat();
            await wrapGoogleGenAI({
              models: {
                generateContent: (_p: unknown) =>
                  respond({
                    responseId: id,
                    modelVersion: 'm',
                    candidates: [
                      { finishReason: 'STOP', content: { parts: [{ text: 'answer' }] } },
                    ],
                    usageMetadata: { promptTokenCount: 2, candidatesTokenCount: 1 },
                    automaticFunctionCallingHistory: turns,
                  }),
              },
            }).models.generateContent({ model: 'm', contents: 'hello' });
          }
        }
      } catch (actual) {
        expect(actual).toBe(error);
      }
    };
    try {
      await i.run(async () => {
        for (const step of scenario.steps) await run(step);
      });
      i.end();
      const spans = a.named('ai_otel_span');
      expect(spans).toHaveLength(scenario.expected_spans.length);
      spans.forEach((message, index) => {
        const { attributes, ...properties } = scenario.expected_spans[index]!;
        expect(message.properties).toMatchObject(properties);
        const encoded = (message.properties.otlp as OtlpTraceRequest).resourceSpans[0].scopeSpans[0]
          .spans[0];
        const attrs = Object.fromEntries(
          encoded.attributes.map((kv) => [kv.key, decode(kv.value)]),
        );
        expect(attrs).toMatchObject(attributes);
      });
      expect(
        a.named('ai_llm_response_received').map((call) => call.properties.span_id ?? null),
      ).toEqual(scenario.expected_call_span_ids);
      expect(clockIds.spans).toHaveLength(0);
    } finally {
      i.end();
      clock.mockRestore();
      clockIds.enabled = false;
    }
  });
});
