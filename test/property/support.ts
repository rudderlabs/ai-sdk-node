import { readCassette, schemaErrors, spanSchemaErrors, type TrackedEvent } from '@internal/testkit';
import fc from 'fast-check';
import { VERSION, type TrackMessage } from '../../src/index.ts';

/**
 * fast-check settings: a fixed seed in CI (FC_SEED overrides it), so a red run reproduces; a fresh
 * seed locally, printed by fast-check when a property fails. FC_RUNS raises the run count.
 */
export const runs = (numRuns = 100): fc.Parameters<unknown> => {
  const seed = process.env.FC_SEED ?? (process.env.CI ? '5688' : undefined);
  return {
    numRuns: Number(process.env.FC_RUNS ?? numRuns),
    ...(seed === undefined ? {} : { seed: Number(seed) }),
  };
};

/** A RudderStack client that keeps what it is given. */
export class Collect {
  readonly events: Array<TrackMessage & { properties: Record<string, unknown> }> = [];
  track(message: TrackMessage): void {
    this.events.push(message as TrackMessage & { properties: Record<string, unknown> });
  }
  named(name: string): Array<Record<string, unknown>> {
    return this.events.filter((e) => e.event === name).map((e) => e.properties);
  }
}

/** Spec violations across `events` as they go over the wire (JSON); empty when all conform. */
export function specErrors(events: readonly TrackMessage[]): string[] {
  return events.flatMap((event) => {
    const wire = JSON.parse(JSON.stringify(event)) as TrackedEvent;
    return event.event === 'ai_otel_span'
      ? spanSchemaErrors(wire)
      : schemaErrors(wire, VERSION).map((error) => `${String(event.event)}: ${error}`);
  });
}

const encoder = new TextEncoder();

/** The SSE body of a recorded streamed response in `spec/fixtures/cassettes/`. */
export function sseBody(cassette: string, index = 0): Uint8Array {
  const events = readCassette(cassette).interactions[index]?.response.events ?? [];
  return encoder.encode(
    events
      .map(
        ({ event, payload }) =>
          `${event ? `event: ${event}\n` : ''}data: ${typeof payload === 'string' ? payload : JSON.stringify(payload)}\n\n`,
      )
      .join(''),
  );
}

/** A streamed HTTP response that delivers `body` in pieces, split at `cuts` (byte offsets). */
export function chunked(body: Uint8Array, cuts: readonly number[]): Response {
  const points = [...new Set(cuts.map((c) => Math.min(body.length, Math.max(0, c))))].sort(
    (a, b) => a - b,
  );
  const pieces: Uint8Array[] = [];
  let from = 0;
  for (const to of [...points, body.length]) {
    if (to > from) pieces.push(body.subarray(from, to));
    from = to;
  }
  let i = 0;
  return new Response(
    new ReadableStream<Uint8Array>({
      pull(controller) {
        if (i < pieces.length) controller.enqueue(pieces[i++]!);
        else controller.close();
      },
    }),
    { headers: { 'content-type': 'text/event-stream' } },
  );
}

/** Byte offsets inside a body of `length` bytes. */
export const cutsIn = (length: number): fc.Arbitrary<number[]> =>
  fc.array(fc.integer({ min: 1, max: Math.max(1, length - 1) }), { maxLength: 40 });

/**
 * Values a provider could put where a token count belongs: counts, zero, negatives, fractions,
 * numbers past 2^53, strings, booleans, null, nested objects and arrays. Magnitudes stay below
 * 1e15, so sums of several fields cannot overflow to Infinity: no provider reports such counts.
 */
export const oddNumber: fc.Arbitrary<unknown> = fc.oneof(
  { weight: 4, arbitrary: fc.nat({ max: 2_000_000 }) },
  fc.integer({ min: -1_000_000, max: -1 }),
  fc.double({ min: -1e15, max: 1e15, noNaN: true }),
  fc.constantFrom(2 ** 53, 2 ** 53 + 2, 0),
  fc.string({ maxLength: 8 }),
  fc.boolean(),
  fc.constant(null),
  fc.array(fc.nat(), { maxLength: 3 }),
  fc.dictionary(fc.string({ maxLength: 4 }), fc.nat(), { maxKeys: 3 }),
);

/** What the app sees: the value, or the error's class and message. */
export async function outcome(run: () => Promise<unknown>): Promise<unknown> {
  try {
    return { value: await run() };
  } catch (error) {
    return { error: error instanceof Error ? `${error.name}: ${error.message}` : error };
  }
}

/** Event properties without the fields that differ between two runs of the same call. */
export function stable(properties: Record<string, unknown>): Record<string, unknown> {
  return Object.fromEntries(
    Object.entries(properties).filter(([key]) => key !== 'interaction_id' && !key.endsWith('_ms')),
  );
}
