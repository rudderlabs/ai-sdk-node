import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { expect, it } from 'vitest';
import { captureValue } from '../src/core/capture-value.ts';
import { captureCallContent } from '../src/core/call-content.ts';
import { MAX_NODES, stripBinary } from '../src/core/normalize.ts';
import { span, startInteraction } from '../src/index.ts';
import { setup } from './helpers.ts';

interface Case {
  name: string;
  input: unknown;
  expected?: unknown;
  expected_nodes?: number;
  expected_sha256?: string;
}
const fixture = JSON.parse(
  readFileSync(new URL('../spec/fixtures/capture-budget-v0.1.json', import.meta.url), 'utf8'),
) as { max_nodes: number; cases: Case[] };

/** Builds a fixture descriptor: `$repeat` shares one built value, `$nest` wraps it level by level. */
function build(d: unknown): unknown {
  if (Array.isArray(d)) return d.map(build);
  if (d === null || typeof d !== 'object') return d;
  const o = d as Record<string, unknown>;
  if ('$repeat' in o) {
    const one = build(o.$repeat);
    return Array.from({ length: o.times as number }, () => one);
  }
  if ('$nest' in o) {
    let level = build(o.$nest);
    for (let i = 0; i < (o.depth as number); i++) {
      const below = level;
      level = o.keys
        ? Object.fromEntries((o.keys as string[]).map((k) => [k, below]))
        : Array.from({ length: o.width as number }, () => below);
    }
    return level;
  }
  return Object.fromEntries(Object.entries(o).map(([k, v]) => [k, build(v)]));
}

/** Values in a captured tree, the root included. */
function count(root: unknown): number {
  let n = 0;
  const stack = [root];
  while (stack.length) {
    const v = stack.pop();
    n++;
    if (Array.isArray(v)) stack.push(...v);
    else if (v !== null && typeof v === 'object') stack.push(...Object.values(v));
  }
  return n;
}

function canonical(v: unknown): string {
  if (Array.isArray(v)) return `[${v.map(canonical).join(',')}]`;
  if (v !== null && typeof v === 'object')
    return `{${Object.keys(v)
      .sort()
      .map((k) => `${JSON.stringify(k)}:${canonical((v as Record<string, unknown>)[k])}`)
      .join(',')}}`;
  return JSON.stringify(v);
}

const sharedObjects = (depth: number) => build({ $nest: 'v', keys: ['a', 'b'], depth });
const sharedArrays = (depth: number) => build({ $nest: 'v', width: 2, depth });

it('the fixture budget is the constant', () => {
  expect(fixture.max_nodes).toBe(MAX_NODES);
});

it.each(fixture.cases)('capture-budget fixture: $name', (c) => {
  const out = captureValue(build(c.input));
  if (c.expected_nodes === undefined) {
    expect(out).toEqual(build(c.expected));
    return;
  }
  expect(count(out)).toBe(c.expected_nodes);
  expect(createHash('sha256').update(canonical(out), 'utf8').digest('hex')).toBe(c.expected_sha256);
});

it.each([
  ['objects', sharedObjects],
  ['arrays', sharedArrays],
])('a 40-deep graph of shared %s is captured within the budget, quickly', (_n, make) => {
  globalThis.gc?.();
  const before = process.memoryUsage().heapUsed;
  const started = Date.now();
  const out = captureValue(make(40));
  expect(Date.now() - started).toBeLessThan(5_000);
  expect(count(out)).toBeLessThanOrEqual(MAX_NODES);
  globalThis.gc?.();
  expect(process.memoryUsage().heapUsed - before).toBeLessThan(300 * 1024 * 1024);
});

it('a captured shared graph is sized and stripped within the budget', () => {
  const started = Date.now();
  const sizes: Array<number | undefined> = [];
  captureValue(sharedObjects(40), (resolved, _resolve, size) => {
    sizes.push(size(resolved));
    return resolved;
  });
  stripBinary(sharedArrays(40));
  expect(sizes[0]).toBeGreaterThan(0);
  expect(Date.now() - started).toBeLessThan(5_000);
});

it('each resolve of a value has its own budget', () => {
  const wide = Array.from({ length: MAX_NODES - 1 }, () => 'v');
  const lengths: number[] = [];
  captureValue(undefined, (_resolved, resolve) => {
    lengths.push((resolve(wide) as unknown[]).length, (resolve(wide) as unknown[]).length);
    return undefined;
  });
  expect(lengths).toEqual([MAX_NODES - 1, MAX_NODES - 1]);
});

it('a shared graph in a span message context is captured quickly', async () => {
  for (const make of [sharedObjects, sharedArrays]) {
    const a = setup({ captureContent: true, emitSpans: true, redact: false });
    const started = Date.now();
    // Not ended: the end-of-interaction events send the app's raw context, which is not captured content.
    const i = startInteraction({ userId: 'u', context: { graph: make(40) } });
    i.run(() => span({ name: 'lookup', operation: 'retrieval' }, () => {}));
    await new Promise((r) => setImmediate(r));
    expect(Date.now() - started).toBeLessThan(10_000);
    // The captured context is far over the 32 KiB event limit, so the span event is dropped, not hung.
    expect(a.invalid()).toEqual([]);
  }
});

it('the budget only touches captured content: usage, cost and counts are identical', () => {
  const record = (args: unknown) => {
    const a = setup({ captureContent: true, emitLlmCalls: true, redact: false });
    const i = startInteraction({ userId: 'u' });
    i.recordCall({
      provider: 'openai',
      model: 'gpt-4o-mini',
      inputTokens: 100,
      outputTokens: 50,
      costUsd: 0.01,
      outputToolCalls: [{ name: 'lookup', arguments: args }],
    });
    i.recordToolCall(1);
    i.end();
    const keep = (e: { properties: Record<string, unknown> }) =>
      Object.fromEntries(
        Object.entries(e.properties).filter(([k]) => /token|cost|count|credits/.test(k)),
      );
    return {
      llm: keep(a.one('ai_llm_response_received')),
      response: keep(a.one('ai_response_received')),
    };
  };
  const small = record({ q: 'x' });
  const capped = record(sharedObjects(40));
  expect(Object.keys(small.llm).length).toBeGreaterThan(0);
  expect(capped.llm).toEqual(small.llm);
  expect(capped.response).toEqual(small.response);
});

it('remembering many entries that share one deep graph stays bounded', () => {
  const graph = sharedObjects(30) as object;
  const report = Array.from({ length: 3_000 }, () => ({ graph }));
  const remembered = new WeakMap<object, unknown>();
  const started = Date.now();
  captureValue(report, undefined, [], remembered);
  expect(Date.now() - started).toBeLessThan(10_000);
  expect(remembered.has(graph)).toBe(true);
});

it('a value the budget cut short is captured whole by a later root of the same report', () => {
  let calls = 0;
  const shared = Array.from({ length: 50 }, () => 'v');
  const wrapped = {
    toJSON() {
      calls++;
      return shared;
    },
  };
  const first = [...Array.from({ length: MAX_NODES - 10 }, () => 'p'), wrapped];
  let later: unknown;
  captureValue(undefined, (_root, resolve) => {
    resolve(first);
    later = resolve(wrapped);
    return undefined;
  });
  expect(later).toEqual(shared);
  expect(calls).toBe(1);
});

it('a map entry whose key is left out still counts', () => {
  const entries = Array.from({ length: MAX_NODES - 2 }, (): [object, number] => [{}, 1]);
  const out = captureValue({ m: new Map(entries), after: 'v' });
  expect(out).toEqual({ m: {} });
});

/** The `result_size_bytes` an SDK sends for a plain tool result (a tool with an event rule). */
function resultSize(result: unknown): unknown {
  const a = setup({
    captureContent: true,
    redact: false,
    eventRules: { tools: { lookup: { event: 'Lookup', properties: () => ({}) } } },
  });
  const i = startInteraction({ userId: 'u' });
  i.recordToolCall(1, [{ id: 't', name: 'lookup', result }]);
  i.end();
  return a.one('Lookup').properties.result_size_bytes;
}

const sizeCases = (
  JSON.parse(
    readFileSync(new URL('../spec/fixtures/capture-budget-v0.1.json', import.meta.url), 'utf8'),
  ) as { result_size_cases: Array<{ name: string; input: unknown; result_size_bytes: number }> }
).result_size_cases;

it.each(sizeCases)('capture-budget result size: $name', (c) => {
  const input = build(c.input);
  expect(resultSize(input)).toBe(c.result_size_bytes);
  expect(Buffer.byteLength(JSON.stringify(input))).toBe(c.result_size_bytes);
});

it('a result with one object referenced several times is sized exactly', () => {
  const shared = { k: 'é', n: [1, 2.5, null, undefined, () => 1], d: new Date(0) };
  const result = { a: shared, b: shared, list: [shared, shared], buf: Buffer.from([1, 22, 255]) };
  expect(resultSize(result)).toBe(Buffer.byteLength(JSON.stringify(result)));
  const wide = { rows: Array.from({ length: 130 }, () => Array.from({ length: 1536 }, () => 0.5)) };
  expect(resultSize(wide)).toBe(Buffer.byteLength(JSON.stringify(wide)));
});

it.each([
  ['an object argument', (shared: unknown[]) => shared],
  ['JSON text', (shared: unknown[]) => JSON.stringify(shared)],
])('50 output tool calls sharing a 90,000-item argument stay within the budget: %s', (_n, arg) => {
  const shared = Array.from({ length: 90_000 }, (_, i) => i);
  const argument = arg(shared);
  const started = Date.now();
  const content = captureCallContent({
    outputToolCalls: Array.from({ length: 50 }, () => ({ name: 't', arguments: argument })),
  });
  expect(Date.now() - started).toBeLessThan(10_000);
  expect(count(content?.outputToolCalls)).toBeLessThanOrEqual(MAX_NODES);
});
