import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { describe, expect, it, vi } from 'vitest';
import {
  captureBlocks,
  captureValue,
  contentProjection,
  sourceLimit,
} from '../src/core/capture-value.ts';
import { captureCallContent } from '../src/core/call-content.ts';
import { Budget, MAX_DEPTH, MAX_NODES, stripBinary, stripEach } from '../src/core/normalize.ts';
import { errorMessage, resultStats } from '../src/mcp/util.ts';
import { strippedAttributes, summarizeGenAi } from '../src/tracing/genai.ts';
import { spanToTrackMessage } from '../src/tracing/mapper.ts';
import { fixtureToSpan } from './tracing/helpers.ts';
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

const ms = (fn: () => void): number => {
  const started = performance.now();
  fn();
  return performance.now() - started;
};
/**
 * `big` takes no longer per unit of `work` (its work over `small`'s) than `small`. Both are timed in the
 * same run, best of three, so a slower runtime or a busy runner slows both.
 */
const stays = (big: () => void, small: () => void, work = 1): void => {
  let repeats = 1;
  const smalls = () => {
    for (let i = 0; i < repeats; i++) small();
  };
  while (ms(smalls) < 10) repeats *= 2; // above clock resolution
  const best = (fn: () => void) => Math.min(ms(fn), ms(fn), ms(fn));
  const ratio = best(big) / work / (best(smalls) / repeats);
  expect(ratio).toBeLessThanOrEqual(4);
};

// Depth 15 expands to 65,535 nodes: large enough to compare with MAX_NODES, and entirely uncut.
const graphWorkRatio = MAX_NODES / (2 ** 16 - 1);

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
])('a deep graph of shared %s is captured within the budget', (_n, make) => {
  expect(count(captureValue(make(22)))).toBeLessThanOrEqual(MAX_NODES);
  stays(
    () => captureValue(make(22)),
    () => captureValue(make(15)),
    graphWorkRatio,
  );
});

it('a captured shared graph is sized and stripped within the budget', () => {
  const sized = (make: (d: number) => unknown, depth: number) => () => {
    captureValue(make(depth), (resolved, _resolve, size) => size(resolved));
  };
  stays(sized(sharedObjects, 22), sized(sharedObjects, 15), graphWorkRatio);
  stays(
    () => stripBinary(sharedArrays(22)),
    () => stripBinary(sharedArrays(15)),
    graphWorkRatio,
  );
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
    // Not ended: the end-of-interaction events send the app's raw context, which is not captured content.
    const run = (depth: number) => () => {
      const i = startInteraction({ userId: 'u', context: { graph: make(depth) } });
      i.run(() => span({ name: 'lookup', operation: 'retrieval' }, () => {}));
    };
    stays(run(22), run(15), graphWorkRatio);
    await new Promise((r) => setImmediate(r));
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
  const capped = record(sharedObjects(22));
  expect(Object.keys(small.llm).length).toBeGreaterThan(0);
  expect(capped.llm).toEqual(small.llm);
  expect(capped.response).toEqual(small.response);
});

it('remembering many entries that share one deep graph stays bounded', () => {
  const graph = sharedObjects(30) as object;
  const report = Array.from({ length: 3_000 }, () => ({ graph }));
  stays(
    () => {
      const remembered = new WeakMap<object, unknown>();
      captureValue(report, undefined, [], remembered);
      expect(remembered.has(graph)).toBe(true);
    },
    () => captureValue(graph), // the cost of one capture of the graph
  );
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
  const capture = (calls: number) => () =>
    captureCallContent({
      outputToolCalls: Array.from({ length: calls }, () => ({ name: 't', arguments: argument })),
    });
  expect(count(capture(50)()?.outputToolCalls)).toBeLessThanOrEqual(MAX_NODES);
  // One 90,000-item argument fits; the large run captures at most MAX_NODES.
  stays(capture(50), capture(1), MAX_NODES / 90_000);
});

// Review round 1.
const part = (): { type: string; content: string } => ({ type: 'text', content: 'x' });
const call = (): { name: string; arguments: { a: number } } => ({
  name: 't',
  arguments: { a: 1 },
});
const tool = (n: number) => Array.from({ length: n }, call);
const messages = (n: number) => [{ role: 'user', parts: Array.from({ length: n }, part) }];

it('each content field keeps what it would alone, however large the others are', () => {
  setup({ captureContent: true, redact: false });
  const input = captureCallContent({ inputMessages: messages(20_000) })!;
  const calls = captureCallContent({ outputToolCalls: tool(30_000) })!;
  const both = captureCallContent({
    inputMessages: messages(20_000),
    outputToolCalls: tool(30_000),
  })!;
  expect(input.inputMessages?.[0]?.parts).toHaveLength(20_000);
  expect(calls.outputToolCalls!.length).toBeGreaterThan(20_000);
  expect(calls.outputToolCalls!.length).toBeLessThan(30_000);
  expect(both.inputMessages?.[0]?.parts).toHaveLength(20_000);
  expect(both.outputToolCalls).toHaveLength(calls.outputToolCalls!.length);
});

it('a tool rule that returns a shared graph is settled within the budget by recordToolCall', () => {
  const a = setup({
    captureContent: true,
    emitLlmCalls: true,
    redact: false,
    eventRules: {
      tools: { lookup: { event: 'Lookup', properties: () => ({ g: graph() }) } },
    },
  });
  let graph = () => sharedObjects(12);
  const settle = () => {
    const i = startInteraction({ userId: 'u' });
    i.recordToolCall(1, [{ id: 't1', name: 'lookup', result: 'ok' }]);
    i.end();
  };
  // The largest text anything encodes while settling: an unbudgeted shared graph expands to tens of MB.
  let largest = 0;
  const stringify = JSON.stringify;
  JSON.stringify = ((...args: Parameters<typeof JSON.stringify>) => {
    const text = stringify(...args);
    largest = Math.max(largest, text?.length ?? 0);
    return text;
  }) as typeof JSON.stringify;
  try {
    settle();
    graph = () => sharedObjects(22);
    settle();
  } finally {
    JSON.stringify = stringify;
  }
  expect(largest).toBeLessThan(5_000_000);
  expect(a.named('Lookup')).toHaveLength(2);
});

describe('result_size_bytes within the budget is the base measure', () => {
  const bytes = (v: unknown) => Buffer.byteLength(JSON.stringify(v));
  it('sizes a Map, Date or wrapper with its own toJSON by what it serializes to', () => {
    const map = Object.assign(new Map([['x', 1]]), { toJSON: () => ({ public: 'visible' }) });
    const date = Object.assign(new Date(0), { toJSON: () => 'custom-date-text' });
    const num = Object.assign(new Number(7), { toJSON: () => 'seven-as-text' });
    for (const v of [{ m: map }, { d: date }, { n: num }]) expect(resultSize(v)).toBe(bytes(v));
  });
  it('leaves a result deeper than 64 levels unsized', () => {
    let deep: unknown = 1;
    for (let i = 0; i < 70; i++) deep = { d: deep };
    expect(resultSize(deep)).toBeUndefined();
  });
  it('reads a getter once', () => {
    let reads = 0;
    const result = {
      get a() {
        reads++;
        return 1;
      },
    };
    resultSize(result);
    expect(reads).toBe(1);
  });
});

describe('result_size_bytes of a result the budget cut', () => {
  const pad = () => Array.from({ length: MAX_NODES }, () => 0);
  it('measures a shared Buffer once', () => {
    const buffer = Buffer.alloc(250_000, 7);
    const withRefs = (n: number, padding = MAX_NODES) => ({
      pad: Array.from({ length: padding }, () => 0),
      buffers: Array.from({ length: n }, () => buffer),
    });
    const each = Buffer.byteLength(JSON.stringify(buffer));
    const shell = Buffer.byteLength(JSON.stringify({ pad: pad(), buffers: [] }));
    expect(resultSize(withRefs(1_500))).toBe(shell + 1_500 * each + 1_499);
    stays(
      () => resultSize(withRefs(1_500)),
      () => resultSize(withRefs(2, MAX_NODES - 10)),
    );
  });
  it('sizes a serializer-owned Map as the whole copy, as before the budget', () => {
    const map = Object.assign(new Map([['x', 1]]), { toJSON: () => ({ public: 'visible' }) });
    const result = { map, pad: Array.from({ length: 2 * MAX_NODES }, () => 0) };
    expect(resultSize(result)).toBe(Buffer.byteLength(JSON.stringify(result)));
  });
  it('gives up on getters that build fresh children, sizing the budgeted copy', () => {
    let reads = 0;
    const fresh = (depth: number): object => ({
      get a() {
        reads++;
        return depth ? fresh(depth - 1) : 1;
      },
      get b() {
        reads++;
        return depth ? fresh(depth - 1) : 1;
      },
    });
    // A small visit cap keeps this fast; the production cap is MAX_NODES * 64 distinct objects.
    sourceLimit.visits = 20_000;
    try {
      const size = resultSize({ pad: pad(), fresh: fresh(23) });
      // Two getters per visited object, then the budgeted copy (itself bounded).
      expect(reads).toBeLessThanOrEqual(2 * 20_000 + 2 * MAX_NODES + 1_000);
      expect(typeof size === 'number' || size === undefined).toBe(true);
    } finally {
      sourceLimit.visits = MAX_NODES * 64;
    }
  });
  it('leaves a result unsized when a getter throws, rather than throwing', () => {
    const result = {
      pad: pad(),
      bad: {
        get x(): number {
          throw new Error('boom');
        },
      },
    };
    expect(captureValue(result, (_r, _res, size) => size(result))).toBeUndefined();
  });
  it('reads an array by index, as JSON.stringify does', () => {
    const array = Object.assign([1, 2, 3], {
      [Symbol.iterator]: () => [1_111_111, 2_222_222].values(),
    });
    const result = { pad: pad(), array };
    expect(resultSize(result)).toBe(Buffer.byteLength(JSON.stringify(result)));
  });
  it('sizes native bytes at any depth, as the walk lets them past the depth cap', () => {
    let deep: unknown = Buffer.from([1, 2]);
    for (let i = 0; i < 63; i++) deep = [deep];
    const result = { pad: pad(), x: deep };
    expect(resultSize(result)).toBe(Buffer.byteLength(JSON.stringify(result)));
  });
});

it('pulls a Set or Map only as far as the budget', () => {
  let pulls = 0;
  const counting = <T extends object>(collection: T, make: () => Iterator<unknown>): T =>
    Object.assign(collection, {
      [Symbol.iterator]: () => {
        const iterator = make();
        return {
          next: () => {
            pulls++;
            return iterator.next();
          },
        };
      },
    });
  const set = counting(new Set(), () => Array.from({ length: 2 * MAX_NODES }, () => 1).values());
  const map = counting(new Map(), () =>
    Array.from({ length: 2 * MAX_NODES }, (_, i): [string, number] => [`k${i}`, 1]).values(),
  );
  for (const collection of [set, map]) {
    pulls = 0;
    captureValue(collection);
    expect(pulls).toBeLessThanOrEqual(MAX_NODES);
    pulls = 0;
    stripBinary(collection);
    expect(pulls).toBeLessThanOrEqual(MAX_NODES);
  }
});

it('reads an array only as far as the budget', () => {
  let reads = 0;
  const array = new Array<number>(MAX_NODES + 50_000);
  for (let i = 0; i < array.length; i++)
    Object.defineProperty(array, i, {
      enumerable: true,
      get: () => {
        reads++;
        return 1;
      },
    });
  captureValue(array);
  expect(reads).toBe(MAX_NODES - 1);
  reads = 0;
  stripBinary(array);
  expect(reads).toBe(MAX_NODES - 1);
});

it('an object the budget cut that is media loses its payload keys', () => {
  const filler = Object.fromEntries(Array.from({ length: MAX_NODES }, (_, i) => [`k${i}`, 0]));
  const media = { data: 'AAAA', ...filler, mime_type: 'image/png' };
  for (const out of [captureValue<object>(media), stripBinary(media) as object])
    expect(Object.keys(out)).not.toContain('data');
  const plainObject = { data: 'AAAA', ...filler };
  expect(captureValue<Record<string, unknown>>(plainObject).data).toBe('AAAA');
});

it("a projection's source has a budget of its own", () => {
  const input = Array.from({ length: 60_000 }, () => 'v');
  const out = captureValue<{ input: unknown[] }>(
    contentProjection(input, (resolved) => ({ input: resolved })),
  );
  expect(out.input).toHaveLength(60_000);
});

describe('surviving mutants', () => {
  const formula = (d: number, glue: number) => {
    let n = 3; // "v"
    for (let i = 0; i < d; i++) n = 2 * n + glue;
    return n;
  };
  const sized = (graph: unknown) => {
    let size: number | undefined;
    captureValue(graph, (resolved, _resolve, sizeOf) => {
      size = sizeOf(resolved);
      return undefined;
    });
    return size;
  };
  // Counts calls without recording arguments or results (a spy would keep every one alive).
  const calls = (target: object, key: PropertyKey, run: () => void): number => {
    const holder = target as Record<PropertyKey, (...args: unknown[]) => unknown>;
    const original = holder[key]!;
    let n = 0;
    holder[key] = function (this: unknown, ...args: unknown[]) {
      n++;
      return original.apply(this, args);
    };
    try {
      run();
    } finally {
      holder[key] = original;
    }
    return n;
  };
  it('walks a shared object graph for its size only as far as the budget', () => {
    const graph = sharedObjects(22);
    let size: number | undefined;
    const n = calls(Object, 'keys', () => (size = sized(graph)));
    expect(size).toBe(formula(22, 11));
    expect(n).toBeLessThanOrEqual(3 * MAX_NODES);
  });
  it('walks a shared array graph for its size only as far as the budget', () => {
    const graph = sharedArrays(22);
    let size: number | undefined;
    const n = calls(Array.prototype, Symbol.iterator, () => (size = sized(graph)));
    expect(size).toBe(formula(22, 3));
    expect(n).toBeLessThanOrEqual(3 * MAX_NODES);
  });
  it('counts a Map entry whose key is left out in the plain copy', () => {
    const entries = Array.from({ length: MAX_NODES - 2 }, (): [object, number] => [{}, 1]);
    expect(stripBinary({ m: new Map(entries), after: 'v' })).toEqual({ m: {} });
  });
  it('stops requesting values once the walk budget is spent', () => {
    let reads = 0;
    const array = new Array<number>(MAX_NODES * 2);
    for (let i = 0; i < array.length; i++)
      Object.defineProperty(array, i, { enumerable: true, get: () => ++reads });
    captureValue(undefined, (_root, resolve) => resolve(array) && undefined);
    expect(reads).toBeLessThanOrEqual(MAX_NODES);
  });
  it('parses JSON-text tool arguments only while the field has budget', () => {
    const text = JSON.stringify(Array.from({ length: 90_000 }, (_, i) => i));
    const parse = vi.spyOn(JSON, 'parse');
    captureCallContent({
      outputToolCalls: Array.from({ length: 50 }, () => ({ name: 't', arguments: text })),
    });
    const big = parse.mock.calls.filter(([arg]) => typeof arg === 'string' && arg.length > 1e5);
    parse.mockRestore();
    expect(big.length).toBeGreaterThan(0);
    expect(big.length).toBeLessThan(10);
  });
});

it('a bag detached key by key that is itself media loses its payload keys', () => {
  const bag = { mime_type: 'image/png', data: 'AAAA', note: 'kept' };
  expect(stripEach(bag)).toEqual({ mime_type: 'image/png', note: 'kept' });
  expect(stripEach(bag)).toEqual(stripBinary(bag));
  const content = { inputMessages: [{ role: 'user', parts: [] }], outputText: 'ok' };
  expect(stripEach(content)).toEqual(stripBinary(content));
});

describe('result_size_bytes of a serializer-owned result with bytes', () => {
  const sized = (v: unknown) => captureValue(v, (_r, _res, size) => size(v));
  it('matches JSON for a Buffer within the budget', () => {
    const v = { toJSON: () => ({ v: Buffer.alloc(300_000) }) };
    expect(sized(v)).toBe(Buffer.byteLength(JSON.stringify(v)));
  });
  it('measures a shared Buffer once', () => {
    const buffer = Buffer.alloc(100_000, 7);
    const withRefs = (n: number) => ({ toJSON: () => Array.from({ length: n }, () => buffer) });
    expect(sized(withRefs(30))).toBe(Buffer.byteLength(JSON.stringify(withRefs(30))));
    stays(
      () => sized(withRefs(400)),
      () => sized(withRefs(2)),
    );
  });
});

it('each attribute of an integration span keeps its own budget', async () => {
  const { beginIntegrationSpan } = await import('../src/core/span.ts');
  setup({ captureContent: true, emitSpans: true, redact: false });
  const interaction = startInteraction({ userId: 'u' });
  const handle = beginIntegrationSpan(interaction, 'integration', 'chat')!;
  const big = () => Array.from({ length: 60_000 }, () => 'v');
  handle.setAttributes({ 'gen_ai.input.messages': big(), 'gen_ai.output.messages': big() });
  captureValue(undefined, (_unused, resolve) => handle.captureAttributes(resolve));
  const kept = handle.ctx.spanAttributes!;
  expect((kept['gen_ai.input.messages'] as unknown[]).length).toBe(60_000);
  expect((kept['gen_ai.output.messages'] as unknown[]).length).toBe(60_000);
});

describe('output tool calls count each value once', () => {
  const kept = (n: number, args: string) =>
    captureCallContent({
      outputToolCalls: Array.from({ length: n }, () => ({ name: 't', arguments: args })),
    })?.outputToolCalls;
  it('keeps 33,333 calls exactly at the budget (call, name, arguments)', () => {
    expect(kept(33_333, '{}')).toHaveLength(33_333);
  });
  it('keeps 30,000 calls that fit', () => {
    expect(kept(30_000, '{}')).toHaveLength(30_000);
  });
  it('keeps a prefix over the budget, not an empty field', () => {
    expect(kept(40_000, '{}')).toHaveLength(33_333);
  });
  it('counts what parsed JSON text holds once', () => {
    // Four values a call: the call, its name, its arguments and the one inside them.
    const out = kept(30_000, '{"a":1}')!;
    // 24,999 calls whole, then one whose arguments the budget emptied.
    expect(out).toHaveLength(25_000);
    expect(out[24_998]).toEqual({ name: 't', arguments: { a: 1 } });
    expect(out[24_999]).toEqual({ name: 't', arguments: {} });
  });
});

const mcpRun = async (result: unknown) => {
  // eslint-disable-next-line @typescript-eslint/no-deprecated -- the low-level server is what a custom transport drives
  const { Server } = await import('@modelcontextprotocol/sdk/server/index.js');
  const { CallToolRequestSchema, ListToolsRequestSchema } =
    await import('@modelcontextprotocol/sdk/types.js');
  const { wrapMcpServer } = await import('../src/mcp/index.ts');
  const { resetMcpMemory } = await import('../src/mcp/memory.ts');
  const { serializerToolCall } = await import('./mcp-helpers.ts');
  const a = setup({ captureContent: true, redact: false });
  const server = new Server({ name: 'budget', version: '1' }, { capabilities: { tools: {} } });
  server.setRequestHandler(CallToolRequestSchema, () => new Promise(() => {}));
  server.setRequestHandler(ListToolsRequestSchema, () => ({
    tools: [{ name: 'lookup', inputSchema: { type: 'object' } }],
  }));
  const t = { start: async () => {}, close: async () => {}, send: async () => {} } as {
    onmessage?: (message: unknown) => void;
    send: (message: unknown) => Promise<void>;
  };
  wrapMcpServer(server, { analytics: a });
  await server.connect(t as never);
  const tick = () => new Promise((resolve) => setImmediate(resolve));
  await serializerToolCall(t as never, tick)(1);
  await t.send({ jsonrpc: '2.0', id: 1, result });
  await tick();
  const props = a.one('mcp_tool_called').properties;
  await server.close();
  resetMcpMemory();
  return props;
};

describe('an MCP tool result with a large _meta before isError', () => {
  const run = mcpRun;
  const meta = () => ({ big: Array.from({ length: MAX_NODES + 1_000 }, () => 0) });
  it('reads content types and pagination from the whole result once the copy is cut', async () => {
    const props = await run({
      _meta: { rows: Array.from({ length: MAX_NODES + 5 }, () => 0) },
      content: [{ type: 'text', text: 'hi' }],
      structuredContent: { nextCursor: 'page-2' },
    });
    expect(props.result_content_types).toEqual(['text', 'structured']);
    expect(props.result_paginated).toBe(true);
  });
  it.each([
    ['a plain object', () => ({ content: [], _meta: meta(), isError: true })],
    ['a serializer on _meta', () => ({ content: [], _meta: { toJSON: meta }, isError: true })],
  ])('is reported as an error: %s', async (_name, make) => {
    const props = await run(make());
    expect(props.tool_status).toBe('error');
    expect(props.is_error_result).toBe(true);
  });
});

it('an object the budget cut whose type is Buffer loses its bytes', () => {
  const out = captureValue({ content: { data: new Array(MAX_NODES).fill(65), type: 'Buffer' } });
  expect(out).toEqual({ content: {} });
  expect(stripBinary({ content: { data: new Array(MAX_NODES).fill(65), type: 'Buffer' } })).toEqual(
    { content: {} },
  );
});

it('a cut object marker reads `type` once, and a throwing getter cannot escape', () => {
  const filler = Object.fromEntries(Array.from({ length: MAX_NODES }, (_, i) => [`k${i}`, 0]));
  let reads = 0;
  const counted: Record<string, unknown> = { data: 'AAAA' };
  Object.defineProperty(counted, 'type', {
    enumerable: true,
    get: () => {
      reads++;
      return 'image';
    },
  });
  Object.assign(counted, filler);
  expect(captureValue<Record<string, unknown>>(counted)).not.toHaveProperty('data');
  expect(reads).toBe(1);
  const throwing: Record<string, unknown> = { data: 'AAAA' };
  Object.defineProperty(throwing, 'type', {
    enumerable: true,
    get: () => {
      throw new Error('boom');
    },
  });
  Object.assign(throwing, filler);
  expect(() => captureValue(throwing)).not.toThrow();
});

it('a function or class with a toJSON is left out before the serializer is called', () => {
  let calls = 0;
  const fn = Object.assign(() => 1, { toJSON: () => (calls++, 'fn') });
  // eslint-disable-next-line @typescript-eslint/no-extraneous-class -- a class is the value under test
  class Klass {
    static toJSON() {
      calls++;
      return 'class';
    }
  }
  const value = { a: fn, b: Klass, c: [fn, Klass], d: 1 };
  expect(captureValue(value)).toEqual({ d: 1, c: [null, null] });
  expect(stripBinary(value)).toEqual({ d: 1, c: [null, null] });
  captureValue(value, (_r, _res, size) => size(value));
  expect(calls).toBe(0);
});

it('reads an app getter once however many passes measure the result', () => {
  let reads = 0;
  const result = {
    get g() {
      reads++;
      return reads === 1 ? ['x'] : ['x', 'a much longer second value'];
    },
    big: Array.from({ length: MAX_NODES }, () => 0),
  };
  const first = { g: ['x'], big: result.big };
  expect(resultSize(result)).toBe(Buffer.byteLength(JSON.stringify(first)));
  expect(reads).toBe(1);
});

describe('fields derived from a cut copy', () => {
  it('a projection reads past a large field of its source', () => {
    const source = { unused: new Array(MAX_NODES).fill(0), text: 'tail' };
    expect(captureValue(contentProjection(source, (view: { text?: unknown }) => view.text))).toBe(
      'tail',
    );
  });
  it('sibling projections share one source budget', () => {
    sourceLimit.nodes = 1_000;
    try {
      const reads: number[] = [];
      const source = { rows: Array.from({ length: 5_000 }, (_, i) => i) };
      const project = (view: { rows?: unknown[] }) => {
        if (view.rows) reads.push(view.rows.length);
        return view.rows?.length;
      };
      captureValue(Array.from({ length: 5 }, () => contentProjection(source, project)));
      // One source walk between the siblings, not five.
      expect(reads[0]).toBe(998);
      expect(reads.reduce((a, b) => a + b, 0)).toBe(998);
    } finally {
      sourceLimit.nodes = MAX_NODES * MAX_DEPTH;
    }
  });
  it('each block of a message is captured alone', () => {
    const blocks = [
      { type: 'text', text: 'first' },
      { type: 'tool_use', input: { rows: new Array(MAX_NODES + 5).fill(0) } },
      { type: 'text', text: 'tail answer' },
    ];
    const out = captureBlocks(blocks) as Array<{ text?: string }>;
    expect(out).toHaveLength(3);
    expect(out[2]!.text).toBe('tail answer');
    // Captured as one root, the large input would cut the last block.
    expect(captureValue<unknown[]>(blocks)).toHaveLength(2);
  });
  it('the span summary reads usage and IDs past a large attribute', () => {
    const attributes = {
      big: new Array(MAX_NODES + 5).fill(0),
      'gen_ai.provider.name': 'openai',
      'gen_ai.usage.input_tokens': 7,
      'gen_ai.usage.output_tokens': 3,
      'gen_ai.response.finish_reasons': ['stop'],
      'gen_ai.conversation.id': 'conv-1',
    };
    expect(summarizeGenAi({ attributes } as never)).toMatchObject({
      provider_name: 'openai',
      input_tokens: 7,
      output_tokens: 3,
      finish_reasons: ['stop'],
      conversation_id: 'conv-1',
    });
    const span = fixtureToSpan({
      traceId: '0af7651916cd43dd8448eb211c80319c',
      spanId: 'b7ad6b7169203331',
      name: 'chat',
      kind: 'client',
      startTimeUnixNano: '1760000000123456789',
      endTimeUnixNano: '1760000001623999999',
      attributes,
    });
    let seen: Record<string, unknown> | undefined;
    spanToTrackMessage(
      span,
      {},
      {
        integration: 'tracing',
        summarizeGenAi: (normalized, genAi) => {
          seen = normalized.attributes;
          return genAi;
        },
      },
    );
    expect(seen?.['gen_ai.usage.input_tokens']).toBe(7);
  });
  it('reads signals from the raw result when only a nested field has a serializer', async () => {
    const props = await mcpRun({
      _meta: { toJSON: () => ({ rows: new Array(MAX_NODES + 5).fill(0) }) },
      content: [{ type: 'text', text: 'hi' }],
      structuredContent: { nextCursor: 'page-2' },
    });
    expect(props.result_content_types).toEqual(['text', 'structured']);
    expect(props.result_paginated).toBe(true);
  });
  it('over-budget content changes no field that is not content', async () => {
    const result = (rows: number) => ({
      isError: true,
      _meta: { rows: new Array(rows).fill(0) },
      content: [{ type: 'text', text: 'the real failure' }],
      structuredContent: { nextCursor: 'page-2' },
    });
    const small = await mcpRun(result(5));
    const large = await mcpRun(result(MAX_NODES + 5));
    for (const key of [
      'tool_status',
      'is_error_result',
      'error_type',
      'error_message',
      'result_content_types',
      'result_paginated',
    ])
      expect(large[key]).toEqual(small[key]);
    expect(large.result_size_bytes).toBe(Buffer.byteLength(JSON.stringify(result(MAX_NODES + 5))));
    expect(large.result_tokens_estimate).toBe(Math.floor((large.result_size_bytes as number) / 4));
  });
  it('reports signals of a cut result with a cycle past the cut', async () => {
    const structured: Record<string, unknown> = { nextCursor: 'p' };
    structured.self = structured;
    const props = await mcpRun({
      _meta: { rows: new Array(MAX_NODES + 5).fill(0) },
      content: [{ type: 'text', text: 'hi' }],
      structuredContent: structured,
    });
    expect(props.result_content_types).toEqual(['text', 'structured']);
    expect(props.result_paginated).toBe(true);
  });
  it('error text and signals of an MCP result come from the whole result once cut', async () => {
    const run = mcpRun;
    const props = await run({
      isError: true,
      _meta: { rows: new Array(MAX_NODES + 5).fill(0) },
      content: [{ type: 'text', text: 'the real failure' }],
    });
    expect(props.is_error_result).toBe(true);
    expect(props.result_content_types).toEqual(['text']);
    expect(String(props.error_message)).toContain('the real failure');
  });
});

it('the classifier sees the whole request, not the budgeted copy', async () => {
  const turns: Array<{ history: Array<{ content: string }> }> = [];
  setup({
    classifier: {
      classify: (turn) => {
        turns.push(turn);
        return { intent: 'x', outcome: 'resolved' };
      },
    },
  });
  const i = startInteraction({ userId: 'u', classify: true });
  const messages = Array.from({ length: 40_000 }, (_, n) => ({
    role: n % 2 ? 'assistant' : 'user',
    content: `m${n}`,
  }));
  messages.push({ role: 'user', content: 'final question' });
  i.keepMessages(messages);
  i.keepAnswer('an answer');
  i.end({ responseText: 'an answer' });
  await i.classification();
  // The newest earlier message is in the history, though a copy cut at the budget would end sooner.
  expect(turns[0]!.history.at(-1)!.content).toBe('m39999');
});

describe('values identical to main, work linear in distinct objects', () => {
  const jsonBytes = (v: unknown) => Buffer.byteLength(JSON.stringify(v), 'utf8');
  const keep = [
    'result_size_bytes',
    'result_tokens_estimate',
    'result_content_types',
    'result_paginated',
    'error_message',
    'is_error_result',
    'error_type',
    'tool_status',
  ];
  /** What main computes for a tools/call result: its serialized form through its own code. */
  const main = (result: Record<string, unknown>): Record<string, unknown> => {
    const view = JSON.parse(JSON.stringify(result)) as Record<string, unknown>;
    const stripped = stripBinary(view, new Budget(Infinity)) as Record<string, unknown>;
    const stats: Record<string, unknown> = resultStats(stripped);
    // The estimates come from the whole serialized result, not the stripped view.
    const size = jsonBytes(view);
    return {
      ...stats,
      result_size_bytes: size,
      result_tokens_estimate: Math.floor(size / 4),
      error_message: result.isError ? errorMessage({ result: stripped }) : undefined,
    };
  };
  const shared = (depth: number) => sharedObjects(depth);
  const block = { type: 'text', text: 'shared block' };
  const variants: Array<[string, (rows: number) => Record<string, unknown>]> = [
    [
      'plain',
      (n) => ({
        _meta: { rows: new Array(n).fill(0) },
        content: [{ type: 'text', text: 'hi' }],
        structuredContent: { nextCursor: 'p2' },
      }),
    ],
    [
      'error text after meta',
      (n) => ({
        isError: true,
        _meta: { rows: new Array(n).fill(0) },
        content: [
          { type: 'text', text: 'failed here' },
          { type: 'image', data: 'x' },
        ],
      }),
    ],
    [
      'toJSON on _meta',
      (n) => ({
        _meta: { toJSON: () => ({ rows: new Array(n).fill(0) }) },
        content: [{ type: 'resource_link' }],
        nextCursor: 'zz',
      }),
    ],
    [
      'toJSON on structuredContent',
      (n) => ({
        _meta: { rows: new Array(n).fill(0) },
        content: [{ type: 'text', text: 'hi' }],
        structuredContent: { toJSON: () => ({ next_cursor: 'p3', rows: new Array(n).fill(1) }) },
      }),
    ],
    [
      'toJSON on a block',
      (n) => ({
        _meta: { rows: new Array(n).fill(0) },
        content: [{ toJSON: () => ({ type: 'audio' }) }, block],
      }),
    ],
    [
      'shared graph in structuredContent',
      (n) => ({
        _meta: { rows: new Array(n).fill(0) },
        content: [{ type: 'text', text: 'hi' }],
        structuredContent: { nextCursor: 'p', graph: shared(12) },
      }),
    ],
    [
      'one block repeated',
      (n) => ({
        _meta: { rows: new Array(n).fill(0) },
        content: Array.from({ length: 2_000 }, () => block),
        structuredContent: { rows: Array.from({ length: 50 }, () => block) },
      }),
    ],
    [
      'hidden, inherited and symbol signals',
      (n) => {
        const structured: Record<string | symbol, unknown> = { [Symbol('nextCursor')]: 'p' };
        Object.defineProperty(structured, 'nextCursor', { value: 'p', enumerable: false });
        Object.defineProperty(structured, 'next_cursor', {
          enumerable: false,
          get: () => {
            throw new Error('hidden getter');
          },
        });
        const inheritedType = Object.assign(Object.create({ type: 'text' }) as object, {
          text: 'inherited',
        });
        const hiddenType = Object.defineProperty({ text: 'hidden' }, 'type', {
          value: 'image',
          enumerable: false,
        });
        const root = Object.create({
          structuredContent: { nextCursor: 'p' },
          nextCursor: 'p',
        }) as Record<string, unknown>;
        return Object.assign(root, {
          _meta: { rows: new Array(n).fill(0) },
          content: [inheritedType, hiddenType],
          structuredContent: structured,
        });
      },
    ],
    [
      'boxed, date and bytes',
      (n) => ({
        _meta: { rows: new Array(n).fill(0), when: new Date(0), buf: Buffer.from('abc') },
        content: [{ type: new String('text'), text: new String('boxed text') }],
        nextCursor: new String('c'),
      }),
    ],
  ];
  it.each(
    variants.flatMap(([name, make]) =>
      [5, MAX_NODES + 5].map((rows) => [name, String(rows), make] as const),
    ),
  )('MCP %s with %s _meta rows', async (_name, rows, make) => {
    const result = make(Number(rows));
    const expected = main(result);
    const props = await mcpRun(result);
    for (const key of [
      'result_size_bytes',
      'result_tokens_estimate',
      'result_content_types',
      'result_paginated',
    ])
      expect(props[key], key).toEqual(expected[key]);
    expect(props.error_message, 'error_message').toEqual(expected.error_message);
    expect(Object.keys(props).filter((k) => keep.includes(k)).length).toBeGreaterThan(0);
  });

  it('calls each serializer as JSON.stringify does: its own key, once', async () => {
    const calls = () => {
      const seen: Record<string, string[]> = { root: [], structured: [], item: [] };
      const result = (rows: number) => ({
        _meta: { rows: new Array(rows).fill(0) },
        content: [
          {
            toJSON(key: string) {
              seen.item!.push(key);
              return { type: 'text', text: 'hi' };
            },
          },
        ],
        structuredContent: {
          toJSON(key: string) {
            seen.structured!.push(key);
            return { nextCursor: key === 'structuredContent' ? 'p' : '' };
          },
        },
        toJSON(this: Record<string, unknown>, key: string) {
          seen.root!.push(key);
          const { toJSON: _drop, ...rest } = this;
          return rest;
        },
      });
      return { seen, result };
    };
    for (const rows of [5, MAX_NODES + 5]) {
      const oracle = calls();
      JSON.stringify(oracle.result(rows));
      const run = calls();
      const props = await mcpRun(run.result(rows));
      expect(run.seen).toEqual(oracle.seen);
      expect(props.result_paginated).toBe(true);
    }
  });

  it('calls a shared serializer first in document order, as the copy walk did', async () => {
    const shared = {
      toJSON: (key: string) => (key === '_meta' ? { a: 1 } : { type: 'text', text: 'late' }),
    };
    const props = await mcpRun({ _meta: shared, content: [shared] });
    // The first occurrence (_meta) decides the output every later occurrence reuses.
    expect(props.result_content_types).toEqual([]);
    expect(props.result_size_bytes).toBe(jsonBytes({ _meta: { a: 1 }, content: [{ a: 1 }] }));
  });

  it('unboxes wrappers through the native methods, as the walk does', () => {
    const wrapped = {
      n: Object.assign(new Number(7), { valueOf: () => 12345 }),
      s: Object.assign(new String('ab'), { valueOf: () => 'yyyyyyyyyyy' }),
      b: Object.assign(new Boolean(false), { valueOf: () => true }),
    };
    const size = captureValue(wrapped, (_r, _res, sizeOf) => sizeOf(wrapped));
    expect(size).toBe(jsonBytes({ n: 7, s: 'ab', b: false }));
  });

  it('stops measuring a huge sparse array at the visit cap', () => {
    let reads = 0;
    const sparse = new Proxy(new Array<unknown>(5_000_000), {
      get(target, key, receiver) {
        if (typeof key === 'string' && /^\d+$/.test(key)) reads++;
        return Reflect.get(target, key, receiver) as unknown;
      },
    });
    sourceLimit.visits = 1_000;
    try {
      const size = captureValue(sparse, (_r, _res, sizeOf) => sizeOf(sparse));
      expect(typeof size === 'number' || size === undefined).toBe(true);
      // The exact sizer stops at the cap; the budgeted copy it falls back to reads at most MAX_NODES.
      expect(reads).toBeLessThanOrEqual(1_000 + MAX_NODES + 10);
    } finally {
      sourceLimit.visits = MAX_NODES * 64;
    }
  });

  it('sizes random within-budget values as JSON does', () => {
    let seed = 20_261_126;
    const rnd = () => {
      seed = (seed * 1_664_525 + 1_013_904_223) >>> 0;
      return seed / 2 ** 32;
    };
    const pick = <T>(a: T[]): T => a[Math.floor(rnd() * a.length)]!;
    const strings = [
      '',
      'a"b',
      'back\\slash',
      'tab\t\n\r',
      '\u0000\u001f',
      '  ',
      'é日本',
      '\ud83d',
      '\ude00',
      '😀',
      'x'.repeat(50),
    ];
    const numbers = [0, -0, 1, 1.5, 1e21, 1e-7, 2 ** 53, NaN, Infinity, -Infinity];
    const pool: unknown[] = [];
    const leaf = (): unknown => {
      switch (Math.floor(rnd() * 14)) {
        case 0:
          return pick(strings);
        case 1:
          return pick(numbers);
        case 2:
          return rnd() < 0.5;
        case 3:
          return null;
        case 4:
          return undefined;
        case 5:
          return () => 1;
        case 6:
          return new Date(Math.floor(rnd() * 2e12));
        case 7:
          return new Date(NaN);
        case 8:
          return pick([new Number(3), new String('b"x'), new Boolean(true)]);
        case 9:
          return pick([
            { toJSON: () => 'str' },
            { toJSON: () => 5 },
            { toJSON: () => undefined },
            { toJSON: () => () => 1 },
            { toJSON: () => ({ a: [1, { z: 1 }] }) },
            { toJSON: 5, a: 1 },
          ]);
        case 10:
          return pick([
            Buffer.from([1, 2, 255]),
            Buffer.alloc(0),
            new Uint8Array([4, 5]),
            new Float32Array([1.5, NaN]),
            new ArrayBuffer(3),
          ]);
        case 11:
          return pick([new Map([['a', 1]]), new Set([1, 2])]);
        case 12:
          return pool.length ? pick(pool) : 'p';
        default:
          return pick(strings) + pick(strings);
      }
    };
    const gen = (depth: number): unknown => {
      if (depth <= 0 || rnd() < 0.3) return leaf();
      let v: unknown;
      if (rnd() < 0.4) {
        const list: unknown[] = [];
        for (let i = Math.floor(rnd() * 6); i > 0; i--) list.push(gen(depth - 1));
        if (rnd() < 0.1) list.length += 2; // holes
        v = list;
      } else {
        const bag: Record<string, unknown> = {};
        for (let i = Math.floor(rnd() * 6); i > 0; i--)
          bag[pick(['a', 'b', 'k"q', 'é', ' ', 'toString', '😀', String(i)])] = gen(depth - 1);
        v = bag;
      }
      if (rnd() < 0.25) pool.push(v);
      return v;
    };
    const wrap = (v: unknown): unknown => {
      let out = v;
      for (let i = Math.floor(rnd() * 40); i > 0; i--) out = rnd() < 0.5 ? [out] : { k: out };
      return out;
    };
    for (let n = 0; n < Number(process.env.RANDOM_CASES ?? 3_000); n++) {
      if (n % 50 === 0) pool.length = 0;
      const v = rnd() < 0.2 ? wrap(gen(2)) : gen(5);
      const expected = JSON.stringify(v);
      const size = captureValue(v, (_r, _res, sizeOf) => sizeOf(v));
      expect(size, `case ${n}`).toBe(
        expected === undefined ? undefined : Buffer.byteLength(expected, 'utf8'),
      );
    }
  });

  it('measures an MCP result with a deep shared graph in work linear in its distinct objects', async () => {
    const result = (depth: number, rows = MAX_NODES + 5) => ({
      _meta: { rows: new Array(rows).fill(0) },
      content: [{ type: 'text', text: 'hi' }],
      structuredContent: { nextCursor: 'p', graph: shared(depth) },
    });
    // Anything that encodes the whole result as JSON produces text this large.
    let wholeEncodes = 0;
    const stringify = JSON.stringify;
    JSON.stringify = ((...args: Parameters<typeof JSON.stringify>) => {
      const text = stringify(...args);
      if ((text?.length ?? 0) >= 150_000) wholeEncodes++;
      return text;
    }) as typeof JSON.stringify;
    let props: Awaited<ReturnType<typeof mcpRun>>;
    // As in `stays`, per value captured: the baseline's 20,000 rows and 8,191 graph nodes fit the budget,
    // its JSON stays under the spy's limit, and four runs of it clear clock resolution.
    const best = async (run: () => Promise<unknown>, repeats = 1): Promise<number> => {
      let min = Infinity;
      for (let i = 0; i < 3; i++) {
        const started = performance.now();
        for (let n = 0; n < repeats; n++) await run();
        min = Math.min(min, (performance.now() - started) / repeats);
      }
      return min;
    };
    try {
      props = await mcpRun(result(40));
      const baseline = await best(() => mcpRun(result(12, 20_000)), 4);
      const ratio = (await best(() => mcpRun(result(40)))) / (MAX_NODES / 28_191) / baseline;
      expect(ratio).toBeLessThanOrEqual(4);
    } finally {
      JSON.stringify = stringify;
    }
    // Eight bytes of the graph's own text are replaced by its measured size.
    const graphless = jsonBytes({
      ...result(0),
      structuredContent: { nextCursor: 'p', graph: 'v' },
    });
    let graph = 3;
    for (let i = 0; i < 40; i++) graph = 2 * graph + 11;
    expect(props.result_size_bytes).toBe(graphless - 3 + graph);
    expect(props.result_content_types).toEqual(['text', 'structured']);
    expect(props.result_paginated).toBe(true);
    expect(wholeEncodes).toBe(0);
  });
});

it('the span summary reads usage past a deep shared app attribute without walking it', () => {
  const graph = (depth: number) => ({
    app: sharedObjects(depth),
    'gen_ai.usage.input_tokens': 7,
    'gen_ai.provider.name': 'openai',
  });
  const summarize = (depth: number) => () => {
    summarizeGenAi({ attributes: graph(depth) } as never);
  };
  stays(summarize(22), summarize(15));
  expect(summarizeGenAi({ attributes: graph(22) } as never)).toMatchObject({
    input_tokens: 7,
    provider_name: 'openai',
  });
  const span = fixtureToSpan({
    traceId: '0af7651916cd43dd8448eb211c80319c',
    spanId: 'b7ad6b7169203331',
    name: 'chat',
    kind: 'client',
    startTimeUnixNano: '1760000000123456789',
    endTimeUnixNano: '1760000001623999999',
    attributes: graph(22),
  });
  let seen: unknown;
  spanToTrackMessage(
    span,
    {},
    {
      integration: 'tracing',
      summarizeGenAi: (normalized, genAi) => {
        seen = normalized.attributes['gen_ai.usage.input_tokens'];
        return genAi;
      },
    },
  );
  expect(seen).toBe(7);
});

describe('the span summary reads each attribute once', () => {
  it('uses the first value a getter returns', () => {
    let reads = 0;
    const attributes = {
      get 'gen_ai.usage.input_tokens'() {
        reads++;
        return reads === 1 ? 7 : 8;
      },
    };
    expect(summarizeGenAi({ attributes } as never).input_tokens).toBe(7);
    expect(reads).toBe(1);
  });
  it('has the keys and values the whole-bag copy has', () => {
    const attributes = {
      kept: 'x',
      nested: { a: [1, undefined, () => 1] },
      gone: undefined,
      fn: () => 1,
      bytes: Buffer.from('ab'),
      view: new Uint8Array(2),
    };
    const whole = stripBinary(attributes, new Budget(Infinity)) as Record<string, unknown>;
    const lazy = strippedAttributes(attributes);
    expect(Object.keys(lazy)).toEqual(Object.keys(whole));
    expect({ ...lazy }).toEqual(whole);
    expect('fn' in lazy).toBe(false);
    expect('kept' in lazy).toBe(true);
  });
  it('counts only own, enumerable, string-keyed attributes, and never runs a hidden getter', () => {
    let ran = 0;
    const attributes: Record<string | symbol, unknown> = Object.create({
      'gen_ai.provider.name': 'inherited',
    }) as Record<string, unknown>;
    attributes['gen_ai.usage.prompt_tokens'] = 5;
    Object.defineProperty(attributes, 'gen_ai.usage.input_tokens', {
      value: 99,
      enumerable: false,
    });
    Object.defineProperty(attributes, 'gen_ai.request.model', {
      enumerable: false,
      get: () => {
        ran++;
        throw new Error('hidden getter');
      },
    });
    attributes[Symbol.for('gen_ai.response.model')] = 'symbol';
    const summary = summarizeGenAi({ attributes } as never);
    expect(summary).toEqual({ input_tokens: 5 });
    const lazy = strippedAttributes(attributes);
    expect(Object.keys(lazy)).toEqual(['gen_ai.usage.prompt_tokens']);
    expect('gen_ai.provider.name' in lazy).toBe(false);
    const span = fixtureToSpan({
      traceId: '0af7651916cd43dd8448eb211c80319c',
      spanId: 'b7ad6b7169203331',
      name: 'chat',
      kind: 'client',
      startTimeUnixNano: '1760000000123456789',
      endTimeUnixNano: '1760000001623999999',
      attributes,
    });
    expect(() => spanToTrackMessage(span)).not.toThrow();
    expect(ran).toBe(0);
  });
  it('never touches an attribute it does not read, through the mapper', () => {
    let appReads = 0;
    const attributes = {
      get app() {
        appReads++;
        return sharedObjects(40);
      },
      'gen_ai.usage.input_tokens': 7,
    };
    const span = fixtureToSpan({
      traceId: '0af7651916cd43dd8448eb211c80319c',
      spanId: 'b7ad6b7169203331',
      name: 'chat',
      kind: 'client',
      startTimeUnixNano: '1760000000123456789',
      endTimeUnixNano: '1760000001623999999',
      attributes,
    });
    let readsAtSummary = -1;
    let tokens: unknown;
    spanToTrackMessage(
      span,
      {},
      {
        integration: 'tracing',
        summarizeGenAi: (normalized, genAi) => {
          readsAtSummary = appReads;
          tokens = normalized.attributes['gen_ai.usage.input_tokens'];
          return genAi;
        },
      },
    );
    expect(tokens).toBe(7);
    expect(readsAtSummary).toBe(0);
  });
});
