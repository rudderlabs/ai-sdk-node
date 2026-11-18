import { readFileSync } from 'node:fs';
import { expect, it } from 'vitest';
import { startInteraction } from '../src/index.ts';
import { stripBinary } from '../src/core/normalize.ts';
import { spanToOtlp } from '../src/tracing/otlp.ts';
import type { NormalizedSpan } from '../src/tracing/normalized-types.ts';
import { setup } from './helpers.ts';

type NativeInput =
  null | string | number | boolean | NativeInput[] | { [key: string]: NativeInput };
const cases: Array<{ name: string; input: NativeInput; expected: unknown }> = JSON.parse(
  readFileSync(new URL('../spec/fixtures/conformance-v0.4.json', import.meta.url), 'utf8'),
).native_content_cases;
function build(v: NativeInput): unknown {
  if (v === null || typeof v !== 'object') return v;
  if (Array.isArray(v)) return v.map(build);
  if (typeof v.binary === 'string') {
    const bytes = Uint8Array.from(Buffer.from('PRIVATE_BINARY_CANARY'));
    if (v.binary === 'arraybuffer') return bytes.buffer;
    if (v.binary === 'dataview') return new DataView(bytes.buffer);
    return v.binary === 'bytes' ? Buffer.from(bytes) : bytes;
  }
  if (Array.isArray(v.entries))
    return new Map(
      (v.entries as Array<[NativeInput, NativeInput]>).map(([k, x]) => [build(k), build(x)]),
    );
  if (Array.isArray(v.set)) return new Set(v.set.map(build));
  if (v.construct_as) {
    class Payload {
      [key: string]: unknown;
      readonly marker = undefined;
      constructor(fields: object) {
        Object.assign(this, fields);
      }
    }
    const p = new Payload(build(v.fields!) as object) as Record<string, unknown>;
    if (v.cycle) p.nested = p;
    return (v.construct_as as Record<string, NativeInput>).node === 'frozen' ? Object.freeze(p) : p;
  }
  return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, build(x)]));
}
it.each(cases)(
  'SDK-6942 $name: native values in calls and span attributes/events',
  ({ input, expected }) => {
    for (const emitSpans of [false, true]) {
      const a = setup({ emitSpans, emitLlmCalls: true, captureContent: true });
      const value = build(input);
      expect(stripBinary(value)).toEqual(expected);
      const i = startInteraction({ userId: 'u' });
      i.recordCall({
        provider: 'openai',
        model: 'm',
        inputMessages: [{ role: 'tool', parts: [{ type: 'tool_call_response', response: value }] }],
        outputToolCalls: [{ name: 'lookup', arguments: value }],
        outputText: value as never,
      });
      i.end();
      const p = a.one('ai_llm_response_received').properties;
      expect(
        (p.input_messages as Array<{ parts: Array<{ response: unknown }> }>)[0]!.parts[0]!.response,
      ).toEqual(expected);
      expect((p.output_tool_calls as Array<{ arguments: unknown }>)[0]!.arguments).toEqual(
        expected,
      );
      expect(p).not.toHaveProperty('output_text');
      const encode = (v: unknown) => {
        const span: NormalizedSpan = {
          name: 'chat',
          kind: 0,
          spanContext: () => ({ traceId: '1'.repeat(32), spanId: '2'.repeat(16), traceFlags: 1 }),
          startTime: [0, 1],
          endTime: [0, 2],
          status: { code: 0 },
          links: [],
          attributes: { 'gen_ai.input.messages': v },
          events: [{ name: 'gen_ai.content', time: [0, 1], attributes: { content: v } }],
          resource: { attributes: {} },
          instrumentationScope: { name: 'test' },
        };
        return spanToOtlp(span, { attributes: span.attributes, events: span.events });
      };
      const span = encode(value);
      expect(span).toEqual(encode(expected));
      expect(JSON.stringify([a.events, span])).not.toContain('PRIVATE_BINARY_CANARY');
    }
  },
);
