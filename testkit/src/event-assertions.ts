// assertAiEvents: field-by-field checks of one interaction's events (spec/fixtures/CASSETTE-FORMAT.md).

import { canonicalModel } from '../../src/core/provider-normalization.ts';
import { AssertionError } from 'node:assert';
import { readFileSync } from 'node:fs';
import { expectedInteractions, providerFacts, type Cassette, type Usage } from './cassettes.ts';
import { SCHEMA_PATH, type TrackedEvent } from './schema.ts';

/** Expected values; every key is optional and an absent key skips its check. */
export interface ExpectedAiEvents {
  identity?: { user_id?: string | null; anonymous_id?: string | null };
  conversation_id?: string;
  status?: string;
  provider?: string;
  /** A deployed or canonical model ID; Claude IDs are compared in canonical form. */
  model?: string | null;
  finish_reason?: string | null;
  llm_call_count?: number;
  usage?: Partial<Usage>;
  cost_usd?: number | null;
  tools?: Record<string, number>;
  prompt?: string;
  response?: string;
}

export interface AssertAiEventsOptions {
  /** Replaces the `ai_response_received` property names read from the spec schema. */
  optional_fields?: string[];
}

const schemaFields = (): string[] => {
  const schema = JSON.parse(readFileSync(SCHEMA_PATH, 'utf8')) as {
    $defs: { ai_response_received: { properties: Record<string, unknown> } };
  };
  return Object.keys(schema.$defs.ai_response_received.properties);
};

const show = (v: unknown): string => (v === undefined ? 'absent' : JSON.stringify(v));

function fail(property: string, message: string): never {
  throw new AssertionError({ message: `${property}: ${message}` });
}

function equal(property: string, actual: unknown, expected: unknown): void {
  if ((actual ?? null) !== (expected ?? null))
    fail(property, `expected ${show(expected)}, got ${show(actual)}`);
}

const normalise = (v: unknown): unknown =>
  typeof v === 'string' ? v.toLowerCase().replaceAll('-', '_') : v;

/** Throws an AssertionError whose message starts with the first failing property. */
export function assertAiEvents(
  events: TrackedEvent[],
  expected: ExpectedAiEvents,
  options: AssertAiEventsOptions = {},
): void {
  const responses = events.filter((e) => e.event === 'ai_response_received');
  if (responses.length !== 1)
    fail('ai_response_received', `expected exactly one, got ${responses.length}`);
  const response = responses[0]!;
  const p = response.properties ?? {};

  const identity = expected.identity;
  for (const [key, field] of [
    ['user_id', 'userId'],
    ['anonymous_id', 'anonymousId'],
  ] as const) {
    if (!identity || !(key in identity)) continue;
    for (const e of events) if (e.event !== 'ai_user_action') equal(field, e[field], identity[key]);
  }

  for (const key of ['interaction_id', 'conversation_id']) {
    const value = p[key];
    if (typeof value !== 'string' || !value)
      fail(key, `expected a non-empty value, got ${show(value)}`);
    for (const e of events) equal(key, e.properties?.[key], value);
  }
  if (expected.conversation_id !== undefined)
    equal('conversation_id', p.conversation_id, expected.conversation_id);

  if (expected.status !== undefined) equal('response_status', p.response_status, expected.status);
  if (expected.provider !== undefined)
    equal('primary_provider', p.primary_provider, expected.provider);
  if (expected.model !== undefined)
    equal(
      'primary_model',
      p.primary_model,
      expected.model ? canonicalModel(expected.model) : expected.model,
    );
  if (expected.finish_reason !== undefined)
    equal('finish_reason', normalise(p.finish_reason), normalise(expected.finish_reason));
  if (expected.llm_call_count !== undefined)
    equal('llm_call_count', p.llm_call_count, expected.llm_call_count);

  const optional = new Set(options.optional_fields ?? schemaFields());
  const usage = expected.usage;
  // [expected usage key, total property, breakdown row property, checked]
  const usageFields = [
    ['input', 'total_input_tokens', 'input_tokens', true],
    ['output', 'total_output_tokens', 'output_tokens', true],
    ['cached', 'total_cached_input_tokens', 'cached_input_tokens', true],
    [
      'reasoning',
      'total_reasoning_tokens',
      'reasoning_tokens',
      optional.has('total_reasoning_tokens'),
    ],
    [
      'cache_write',
      'total_cache_write_tokens',
      'cache_write_tokens',
      optional.has('total_cache_write_tokens'),
    ],
  ] as const;
  if (usage) {
    for (const [key, total, , checked] of usageFields) {
      if (!checked || usage[key] === undefined) continue;
      // Optional totals may be absent when zero.
      const actual = key === 'reasoning' || key === 'cache_write' ? (p[total] ?? 0) : p[total];
      equal(total, actual, usage[key]);
    }
    if (usage.input !== undefined && usage.output !== undefined)
      equal('total_tokens', p.total_tokens, usage.input + usage.output);
  }

  if ('cost_usd' in expected) {
    const cost = p.total_cost_usd;
    if (expected.cost_usd === null) {
      if (cost !== undefined && cost !== null)
        fail('total_cost_usd', `expected absent, got ${show(cost)}`);
    } else if (typeof cost !== 'number' || Math.abs(cost - expected.cost_usd) > 1e-9) {
      fail('total_cost_usd', `expected ${show(expected.cost_usd)}, got ${show(cost)}`);
    }
  }

  if (expected.llm_call_count !== undefined && expected.llm_call_count > 0) {
    const rows = p.usage_breakdown;
    if (!Array.isArray(rows)) fail('usage_breakdown', 'expected rows, got absent');
    const sum = (k: string) =>
      (rows as Array<Record<string, unknown>>).reduce((a, r) => a + ((r[k] as number) ?? 0), 0);
    equal('usage_breakdown', sum('call_count'), expected.llm_call_count);
    if (usage) {
      for (const [key, , row, checked] of usageFields) {
        if (checked && usage[key] !== undefined)
          if (sum(row) !== usage[key])
            fail('usage_breakdown', `${row} sum to ${sum(row)}, expected ${usage[key]}`);
      }
    }
    for (const [i, r] of (rows as Array<Record<string, unknown>>).entries()) {
      if (r.total_tokens !== (r.input_tokens as number) + (r.output_tokens as number))
        fail(
          'usage_breakdown',
          `row ${i} total_tokens ${show(r.total_tokens)} is not input + output`,
        );
    }
  }

  if (expected.tools) {
    const tools = expected.tools;
    const count = Object.values(tools).reduce((a, n) => a + n, 0);
    equal('tool_call_count', p.tool_call_count, count);
    const rows = p.tool_breakdown as Array<Record<string, unknown>> | undefined;
    if (rows) {
      // An MCP call `mcp__<server>__<tool>` is reported as `<tool>` on server `<server>`.
      const nameOf = (r: Record<string, unknown>) => {
        const mcp = `mcp__${String(r.mcp_server)}__${String(r.tool_name)}`;
        return r.mcp_server !== undefined && !(String(r.tool_name) in tools) && mcp in tools
          ? mcp
          : r.tool_name;
      };
      const actual = Object.fromEntries(rows.map((r) => [nameOf(r), r.call_count]));
      const same =
        rows.length === Object.keys(tools).length &&
        Object.entries(tools).every(([name, n]) => actual[name] === n);
      if (!same) fail('tool_breakdown', `expected ${show(tools)}, got ${show(actual)}`);
    }
  }

  if (expected.prompt !== undefined) {
    const prompt = events.find((e) => e.event === 'ai_user_prompt_created');
    equal('prompt_text', prompt?.properties?.prompt_text, expected.prompt);
  }
  if (expected.response !== undefined) equal('response_text', p.response_text, expected.response);
}

/** The identity every example sends. */
export const EXAMPLE_IDENTITY = {
  user_id: 'user_42',
  anonymous_id: '3f2b8c1e-7a4d-4e9b-b6c5-0d1e2f3a4b5c',
};

/**
 * Checks each `ai_response_received` (and its interaction's events) against the calls
 * recorded in `cassette`; the provider comes from the caller, identity from the examples.
 */
export function assertCassetteEvents(
  events: TrackedEvent[],
  cassette: Cassette,
  provider: string,
): void {
  const responses = events.filter((e) => e.event === 'ai_response_received');
  const expected = expectedInteractions(providerFacts(cassette), responses);
  responses.forEach((response, i) => {
    const id = response.properties?.interaction_id;
    assertAiEvents(
      events.filter((e) => e.properties?.interaction_id === id),
      { ...expected[i]!, identity: EXAMPLE_IDENTITY, provider },
    );
  });
}

/**
 * {@link assertCassetteEvents} for one answer spread over several processes (a LangGraph run
 * paused at `interrupt()` and resumed elsewhere): each run's events are checked on their own, the
 * cassette's calls are split among all runs' responses in order, and `overrides[i]` replaces
 * expected values of the i-th response (e.g. `{ status: 'paused' }`).
 */
export function assertCassetteRuns(
  runs: TrackedEvent[][],
  cassette: Cassette,
  provider: string,
  overrides: Array<Partial<ExpectedAiEvents>> = [],
): void {
  const responses = runs.flat().filter((e) => e.event === 'ai_response_received');
  const expected = expectedInteractions(providerFacts(cassette), responses);
  let i = 0;
  for (const events of runs) {
    for (const response of events.filter((e) => e.event === 'ai_response_received')) {
      const id = response.properties?.interaction_id;
      assertAiEvents(
        events.filter((e) => e.properties?.interaction_id === id),
        { ...expected[i]!, identity: EXAMPLE_IDENTITY, provider, ...overrides[i] },
      );
      i += 1;
    }
  }
}

/** A model price as an example registers it (USD per 1M tokens). */
export interface ExamplePrice {
  inputPerMtok: number;
  outputPerMtok: number;
  cachedInputPerMtok?: number;
  cacheWritePerMtok?: number;
  cacheWrite1hPerMtok?: number;
}

const round8 = (n: number): number => Math.round(n * 1e8) / 1e8;

/**
 * `total_cost_usd` of `calls` at `price`, each call rounded to 8 decimals as the SDKs price it.
 * `input` includes cached and cache-write tokens; `cache_write_1h` is the part of `cache_write`
 * written to Anthropic's 1-hour cache.
 */
export function expectedCost(
  calls: Array<Partial<Usage> & { cache_write_1h?: number }>,
  price: ExamplePrice,
): number {
  const write = price.cacheWritePerMtok ?? price.inputPerMtok;
  return round8(
    calls.reduce((total, u) => {
      const [input, output, cached, cacheWrite] = [u.input, u.output, u.cached, u.cache_write].map(
        (n) => n ?? 0,
      ) as [number, number, number, number];
      const write1h = u.cache_write_1h ?? 0;
      const cost =
        (input - cached - cacheWrite) * price.inputPerMtok +
        cached * (price.cachedInputPerMtok ?? price.inputPerMtok) +
        (cacheWrite - write1h) * write +
        write1h * (price.cacheWrite1hPerMtok ?? write) +
        output * price.outputPerMtok;
      return total + round8(cost / 1_000_000);
    }, 0),
  );
}
