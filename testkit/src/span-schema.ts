// Validates `ai_otel_span` track messages against spec/ai-otel-span-v0.1.schema.json and checks
// that the embedded `otlp` payload is well-formed OTLP/JSON. AI events use schema.ts.

import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { otlpErrors } from './otlp.ts';
import type { TrackedEvent } from './schema.ts';

const require = createRequire(import.meta.url);
// ajv is CommonJS; require() avoids default-export interop differences between runtimes.
const Ajv2020 = require('ajv/dist/2020.js') as new (opts: Record<string, unknown>) => {
  compile(schema: unknown): ((data: unknown) => boolean) & { errors?: unknown[] | null };
};

export const SPAN_SCHEMA_PATH = new URL(
  '../../spec/ai-otel-span-v0.1.schema.json',
  import.meta.url,
);

const ajv = new Ajv2020({ strict: false, allErrors: true });
const validate = ajv.compile(JSON.parse(readFileSync(SPAN_SCHEMA_PATH, 'utf8')));

/**
 * Normalises an event built by the SDK (before the RudderStack client adds `type` and serialises
 * dates) to its wire form, so schema validation sees what the data plane would.
 */
export function toWireEvent(event: object): TrackedEvent {
  return JSON.parse(JSON.stringify({ type: 'track', ...event })) as TrackedEvent;
}

/** Returns every problem with one `ai_otel_span` event (empty when it conforms). */
export function spanSchemaErrors(event: object): string[] {
  const errors: string[] = [];
  const wire = toWireEvent(event);
  if (!validate(wire)) {
    for (const e of validate.errors ?? []) errors.push(JSON.stringify(e));
  }
  const props = wire.properties ?? {};
  errors.push(...otlpErrors(props.otlp).map((e) => `otlp: ${e}`));
  if (wire.messageId !== `${String(props.trace_id)}-${String(props.span_id)}`) {
    errors.push(`messageId ${String(wire.messageId)} does not match trace_id-span_id`);
  }
  return errors;
}

/** Throws with every problem when any `ai_otel_span` event does not conform. */
export function assertSpanEventsConform(events: readonly object[]): void {
  const bad = events
    .map((e) => ({ span: toWireEvent(e).properties?.span_name, errors: spanSchemaErrors(e) }))
    .filter((r) => r.errors.length);
  if (bad.length) throw new Error(`non-conformant events:\n${JSON.stringify(bad, null, 2)}`);
}
