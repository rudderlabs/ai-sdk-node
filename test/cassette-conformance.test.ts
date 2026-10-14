// Runs every vector of spec/fixtures/cassette-conformance-v0.1.json (shared with the Python SDK).
import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import {
  assertAiEvents,
  expectedInteractions,
  providerFacts,
  readCassette,
  scrub,
  type Cassette,
  type ExpectedAiEvents,
  type TrackedEvent,
} from '@internal/testkit';

interface AssertCase {
  name: string;
  error: string | null;
  expected?: Partial<ExpectedAiEvents>;
  expected_replace?: ExpectedAiEvents;
  set?: Record<string, unknown>;
  delete?: string[];
  duplicate?: number[];
  remove?: number[];
  optional_fields?: string[];
}

const vectors = JSON.parse(
  readFileSync(new URL('../spec/fixtures/cassette-conformance-v0.1.json', import.meta.url), 'utf8'),
) as {
  scrub: Array<{ name: string; env: Record<string, string>; input: Cassette; output: Cassette }>;
  facts: Array<{ name: string; cassette: string | Cassette; calls: unknown[] }>;
  expected_interactions: Array<{
    name: string;
    cassette: string | Cassette;
    llm_call_counts: number[];
    expected?: unknown[];
    error?: string;
  }>;
  assert: {
    base_events: TrackedEvent[];
    base_expected: ExpectedAiEvents;
    cases: AssertCase[];
  };
};

const cassetteOf = (c: string | Cassette): Cassette =>
  typeof c === 'string' ? readCassette(c) : c;

/** Walks a dotted path (numeric segments index arrays) and returns the parent and last key. */
function locate(root: unknown, path: string): [Record<string, unknown>, string] {
  const keys = path.split('.');
  let node = root as Record<string, unknown>;
  for (const k of keys.slice(0, -1)) node = node[k] as Record<string, unknown>;
  return [node, keys.at(-1)!];
}

describe('cassette conformance vectors', () => {
  it.each(vectors.scrub.map((v) => [v.name, v] as const))('scrub: %s', (_, v) => {
    expect(scrub(v.input, v.env)).toEqual(v.output);
  });

  it.each(vectors.facts.map((v) => [v.name, v] as const))('facts: %s', (_, v) => {
    expect(providerFacts(cassetteOf(v.cassette))).toEqual(v.calls);
  });

  it.each(vectors.expected_interactions.map((v) => [v.name, v] as const))(
    'expected interactions: %s',
    (_, v) => {
      const responses = v.llm_call_counts.map((n) => ({
        event: 'ai_response_received',
        properties: { llm_call_count: n },
      }));
      const run = () => expectedInteractions(providerFacts(cassetteOf(v.cassette)), responses);
      if (v.error) expect(run).toThrow(new RegExp(`^${v.error}`));
      else expect(run()).toEqual(v.expected);
    },
  );

  it.each(vectors.assert.cases.map((c) => [c.name, c] as const))('assert: %s', (_, c) => {
    const base = structuredClone(vectors.assert.base_events);
    const expected = c.expected_replace ?? { ...vectors.assert.base_expected, ...c.expected };
    for (const [path, value] of Object.entries(c.set ?? {})) {
      const [parent, key] = locate(base, path);
      parent[key] = value;
    }
    for (const path of c.delete ?? []) {
      const [parent, key] = locate(base, path);
      Reflect.deleteProperty(parent, key);
    }
    const events = [...base, ...(c.duplicate ?? []).map((i) => structuredClone(base[i]!))].filter(
      (_e, i) => !(c.remove ?? []).includes(i),
    );
    const run = () =>
      assertAiEvents(events, expected, { optional_fields: c.optional_fields ?? [] });
    if (c.error === null) run();
    else expect(run).toThrow(new RegExp(`^${c.error}`));
  });
});
