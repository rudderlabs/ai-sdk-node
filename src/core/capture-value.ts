import { Budget, cutMedia, MAX_DEPTH, MAX_NODES, stripBinary, stripShared } from './normalize.js';

/** Values the provider responses a root's projections read may hold together (a test seam). */
export const sourceLimit = { nodes: MAX_NODES * MAX_DEPTH };

// These references exist only while the app serializer is running synchronously.
const running = new Set<object>();
const recipe = Symbol('capture recipe');
interface Recipe {
  [recipe]: (resolve: (value: unknown) => unknown) => unknown;
}
interface Resolved {
  value: unknown;
  json: unknown;
  invalid?: boolean;
}

const FALLBACK = Symbol('size an app serializer produced');
const CAPPED = Symbol('too much work to measure exactly');
const BUFFER_JSON = Buffer.byteLength('{"type":"Buffer","data":[]}');
const jsonBytes = (v: unknown): number => Buffer.byteLength(JSON.stringify(v), 'utf8');

const isBytes = (v: unknown): v is ArrayBufferView | ArrayBuffer =>
  ArrayBuffer.isView(v) || v instanceof ArrayBuffer;

/**
 * UTF-8 bytes of a native byte view as JSON (a Buffer as `{type, data}`, any other as an object of
 * its own keys), once per identity so a shared one costs its length once.
 */
function bytesSize(value: ArrayBufferView | ArrayBuffer, memo: Map<object, number>): number {
  const known = memo.get(value);
  if (known !== undefined) return known;
  let n: number;
  if (Buffer.isBuffer(value)) {
    n = BUFFER_JSON;
    for (const byte of value) n += String(byte).length + 1;
    if (value.length) n -= 1;
  } else {
    n = 2;
    let count = 0;
    for (const key of Object.keys(value)) {
      // An own `toJSON` on a byte view is an app serializer: native bytes bypass it.
      if (key === 'toJSON') continue;
      n += jsonBytes(key) + 1 + jsonBytes((value as unknown as Record<string, unknown>)[key]);
      if (count++) n += 1;
    }
  }
  memo.set(value, n);
  return n;
}

type ReadOnce = (owner: object, key: string | number, read: () => unknown) => unknown;
class Threw {
  constructor(readonly error: unknown) {}
}

/**
 * Property reads of app objects. `once` records what the walk reads, so no later pass reads a getter
 * again (as on base); `recall` serves the exact measure from that record without growing it, and
 * reads only what the walk never reached.
 */
function propertyReads(): { once: ReadOnce; recall: ReadOnce } {
  const reads = new WeakMap<object, Map<string | number, unknown>>();
  const settle = (value: unknown): unknown => {
    if (value instanceof Threw) throw value.error;
    return value;
  };
  return {
    once(owner, key, read) {
      let seen = reads.get(owner);
      if (!seen) reads.set(owner, (seen = new Map<string | number, unknown>()));
      if (!seen.has(key)) {
        try {
          seen.set(key, read());
        } catch (error) {
          seen.set(key, new Threw(error));
        }
      }
      return settle(seen.get(key));
    },
    recall(owner, key, read) {
      const seen = reads.get(owner);
      return seen?.has(key) ? settle(seen.get(key)) : read();
    },
  };
}

/** The `toJSON` capture would call on `value`: own or inherited. */
function serializerOf(value: object, readOnce: ReadOnce): unknown {
  for (let owner: object | null = value; owner && owner !== Object.prototype;) {
    if (Object.hasOwn(owner, 'toJSON'))
      return readOnce(value, 'toJSON', () => (value as { toJSON?: unknown }).toJSON);
    owner = Object.getPrototypeOf(owner) as object | null;
  }
  return undefined;
}

/**
 * UTF-8 bytes of `value` as compact JSON, for a value the budget cut: each object is measured once
 * and its size added at every place it appears. Undefined when JSON would not hold it (a cycle, a
 * bigint, a throwing getter, more than 64 levels); FALLBACK when an app serializer is involved, or
 * more than MAX_NODES * 64 distinct objects are visited (getters that build fresh children), which
 * are sized from the captured copy.
 */
function exactJsonSize(
  root: unknown,
  recall: ReadOnce,
): number | undefined | typeof FALLBACK | typeof CAPPED {
  const done = new Map<object, { size: number; height: number }>();
  const bytesDone = new Map<object, number>();
  const path = new Set<object>();
  const flag = { state: 'ok' as 'ok' | 'invalid' | 'fallback' | 'capped', visits: 0 };
  const fail = (to: 'invalid' | 'fallback' | 'capped'): number => {
    if (flag.state !== 'fallback' && flag.state !== 'capped') flag.state = to;
    return 0;
  };
  // Size of one value; `omit` marks one JSON leaves out of an object. Height counts object levels below.
  const measure = (value: unknown, depth: number): { size: number; height: number } | 'omit' => {
    if (typeof value === 'bigint') return { size: fail('invalid'), height: 0 };
    if (typeof value === 'undefined' || typeof value === 'function' || typeof value === 'symbol')
      return 'omit';
    if (value === null || typeof value !== 'object') return { size: jsonBytes(value), height: 0 };
    // Native bytes are leaves: the walk lets them past the depth cap.
    if (isBytes(value)) return { size: bytesSize(value, bytesDone), height: -1 };
    const prior = done.get(value);
    if (prior) return depth + prior.height >= 64 ? { size: fail('invalid'), height: 0 } : prior;
    if (path.has(value) || depth >= 64) return { size: fail('invalid'), height: 0 };
    if (++flag.visits > MAX_NODES * 64) return { size: fail('capped'), height: 0 };
    // An app serializer, checked before the special cases: only Date's own is built in.
    let custom = running.has(value) || recipe in value;
    if (!custom) {
      try {
        const serializer = serializerOf(value, recall);
        custom =
          typeof serializer === 'function' &&
          !(value instanceof Date && serializer === Date.prototype.toJSON);
      } catch {
        custom = true;
      }
    }
    if (custom) return { size: fail('fallback'), height: 0 };
    if (value instanceof Date)
      return {
        size: Number.isNaN(value.getTime()) ? 4 : jsonBytes(value.toISOString()),
        height: 0,
      };
    if (value instanceof Map || value instanceof Set) return { size: 2, height: 0 };
    if (value instanceof Number || value instanceof String || value instanceof Boolean)
      return measure(value.valueOf(), depth);
    path.add(value);
    try {
      let size = 2;
      let height = 0;
      let count = 0;
      const add = (key: string | undefined, item: unknown): void => {
        if (flag.state !== 'ok') return;
        const m = measure(item, depth + 1);
        if (m === 'omit' && key !== undefined) return;
        const inner = m === 'omit' ? { size: 4, height: 0 } : m;
        height = Math.max(
          height,
          inner.height + (typeof item === 'object' && item !== null && !isBytes(item) ? 1 : 0),
        );
        size += inner.size + (key === undefined ? 0 : jsonBytes(key) + 1) + (count++ ? 1 : 0);
      };
      if (Array.isArray(value)) {
        // By index, as JSON.stringify and the walk read an array.
        for (let i = 0; i < value.length; i++)
          add(
            undefined,
            recall(value, i, () => value[i]),
          );
      } else {
        for (const key of Object.keys(value)) {
          let item: unknown;
          try {
            item = recall(value, key, () => (value as Record<string, unknown>)[key]);
          } catch {
            return { size: fail('invalid'), height: 0 };
          }
          add(key, item);
        }
      }
      const out = { size, height };
      done.set(value, out);
      return out;
    } finally {
      path.delete(value);
    }
  };
  const total = measure(root, 0);
  if (flag.state === 'capped') return CAPPED;
  if (flag.state === 'fallback') return FALLBACK;
  if (flag.state === 'invalid' || total === 'omit') return undefined;
  return total.size;
}

/** A content projection consumed during capture, never retained on the completed report. */
export function contentProjection<T, R>(value: T, project: (resolved: T) => R): R {
  return { [recipe]: (resolve: (value: unknown) => unknown) => project(resolve(value) as T) } as R;
}

/**
 * The only telemetry dispatcher for app serializers. Its identity memo lasts one synchronous
 * report pass. The builder projects the resolved view and measures the same pass; only its
 * detached, byte-free output survives. Existing base-owned originals may supply captured aliases.
 */
export function captureValue<T = unknown>(
  value: unknown,
  build?: (
    resolved: unknown,
    resolve: (value: unknown) => unknown,
    size: (value: unknown, stringAsText?: boolean) => number | undefined,
    walkFailed: boolean,
    /** Whether the budget cut any value walked so far. */
    cut: () => boolean,
    /** The root as `resolved` was before the budget existed: a view for fields that are not content. */
    full: () => unknown,
  ) => T,
  captured: ReadonlyArray<readonly [object, unknown]> | WeakMap<object, unknown> = [],
  remembered?: WeakMap<object, unknown>,
  // Detaches the built value; a builder whose fields are separate captured values detaches each on its own.
  detach: (built: unknown) => unknown = stripBinary,
): T {
  const memo = new Map<object, Resolved>(
    captured instanceof WeakMap
      ? []
      : captured.map(([key, value]) => [key, { value, json: value }]),
  );
  const path = new Set<object>();
  const { once: readOnce, recall } = propertyReads();
  let walkFailed = false;
  // Each root has its own budget; walks nested in one (a recipe's resolves) share it.
  let budget = new Budget();
  let nesting = 0;
  // Set while a walk stands in for the unbudgeted one: only captured content is budgeted.
  let unbounded = false;
  // Values this root's budget cut short are never memoised: a later root of the report captures
  // them whole. Their serializer output is kept so the app serializer still runs once per report.
  const cut = new Set<object>();
  const dumped = new Map<object, unknown>();
  const remember = (value: object, output: Resolved): void => {
    if (!cut.has(value)) memo.set(value, output);
  };
  let anyCut = false;
  const spent = (): boolean => {
    if (budget.take()) return false;
    anyCut = true;
    for (const open of path) cut.add(open);
    return true;
  };
  const root = <R>(run: () => R): R => {
    if (!nesting) {
      budget = new Budget(unbounded ? Infinity : MAX_NODES);
      sources = undefined;
      cut.clear();
    }
    nesting++;
    try {
      return run();
    } finally {
      nesting--;
    }
  };
  // A projection reads its source with a larger budget of its own, shared by the root's projections,
  // so only the projected value counts against the root's.
  let sources: Budget | undefined;
  const ownBudget = (source: unknown): unknown => {
    const outer = budget;
    budget = sources ??= new Budget(unbounded ? Infinity : sourceLimit.nodes);
    try {
      return resolve(source);
    } finally {
      budget = outer;
    }
  };
  const walk = (value: unknown, key = '', depth = 0, strict = false, dispatch = true): Resolved => {
    if (typeof value === 'bigint') return { value: String(value), json: undefined, invalid: true };
    if (['undefined', 'function', 'symbol'].includes(typeof value))
      return { value: undefined, json: undefined };
    if (value === null || typeof value !== 'object') {
      const normal = typeof value === 'number' && !Number.isFinite(value) ? null : value;
      return { value: normal, json: normal };
    }
    if (ArrayBuffer.isView(value) || value instanceof ArrayBuffer) {
      // Native bytes remain in the pass view only. Sizing converts them without toJSON.
      return { value, json: value };
    }
    if (running.has(value)) return { value: null, json: null };
    if (path.has(value) || depth >= 64) return { value: undefined, json: undefined, invalid: true };
    const prior =
      memo.get(value) ??
      (captured instanceof WeakMap && captured.has(value)
        ? { value: captured.get(value), json: captured.get(value) }
        : undefined);
    if (prior) return prior;
    path.add(value);
    try {
      if (recipe in value) {
        let output: Resolved;
        try {
          output = walk((value as Recipe)[recipe](ownBudget), key, depth + 1);
        } catch {
          output = { value: null, json: null };
        }

        remember(value, output);
        return output;
      }
      let serializer: unknown;
      try {
        for (
          let owner: object | null = dispatch ? value : null;
          owner && owner !== Object.prototype;
        ) {
          if (Object.hasOwn(owner, 'toJSON')) {
            serializer = readOnce(value, 'toJSON', () => (value as { toJSON?: unknown }).toJSON);
            break;
          }
          owner = Object.getPrototypeOf(owner) as object | null;
        }
      } catch {
        const failed = { value: null, json: null };
        memo.set(value, failed);
        return failed;
      }
      if (typeof serializer === 'function') {
        running.add(value);
        let output: Resolved;
        try {
          // Traversal of the return is inside the serializer's failure boundary.
          const returned: unknown = dumped.has(value)
            ? dumped.get(value)
            : serializer.call(value, key);
          output = walk(returned, key, depth + 1, true, false);
          if (cut.has(value)) dumped.set(value, returned);
        } catch {
          output = { value: null, json: null };
        } finally {
          running.delete(value);
        }
        remember(value, output);
        return output;
      }
      // JSON unboxes these after toJSON, including nested wrappers.
      if (value instanceof Number || value instanceof String || value instanceof Boolean) {
        const primitive =
          value instanceof Number
            ? Number.prototype.valueOf.call(value)
            : value instanceof String
              ? String.prototype.valueOf.call(value)
              : Boolean.prototype.valueOf.call(value);
        const output = walk(primitive, key, depth + 1);
        remember(value, output);
        return output;
      }
      if (value instanceof Date) {
        const text = Number.isNaN(value.getTime()) ? null : value.toISOString();
        return { value: text, json: text };
      }
      let invalid = false;
      let output: Resolved;
      if (Array.isArray(value) || value instanceof Set) {
        const json: unknown[] = [];
        const normal: unknown[] = [];
        const add = (item: unknown, index: number): void => {
          const resolved = walk(item, String(index), depth + 1, strict);
          invalid ||= resolved.invalid === true;
          json.push(resolved.json ?? null);
          if (resolved.value !== undefined) normal.push(resolved.value);
          // JSON gives null for unsupported returns; only cycle and depth edges are omitted.
          else if (!resolved.invalid) normal.push(null);
        };
        // Read lazily: the budget is checked before each value is requested.
        if (Array.isArray(value)) {
          const length = value.length;
          for (let i = 0; i < length; i++) {
            if (spent()) break;
            add(
              readOnce(value, i, () => value[i]),
              i,
            );
          }
        } else {
          let index = 0;
          for (const item of value) {
            if (spent()) break;
            add(item, index++);
          }
        }
        output = {
          value: normal,
          json: value instanceof Set ? {} : json,
          invalid: value instanceof Set ? false : invalid,
        };
      } else {
        const json: Array<[string, unknown]> = [];
        const normal: Array<[string, unknown]> = [];
        const visit = (key: string, read: () => unknown): void => {
          let item: unknown;
          try {
            item = read();
          } catch (error) {
            if (strict) throw error;
            walkFailed = true;
            invalid = true;
            return;
          }
          const resolved = walk(item, key, depth + 1, strict);
          invalid ||= resolved.invalid === true;
          if (resolved.json !== undefined) json.push([key, resolved.json]);
          if (resolved.value !== undefined) normal.push([key, resolved.value]);
        };
        if (value instanceof Map) {
          for (const [key, item] of value) {
            if (spent()) break;
            if (!['string', 'number', 'boolean', 'bigint'].includes(typeof key)) continue;
            visit(String(key), () => item);
          }
        } else {
          for (const key of Object.keys(value)) {
            if (spent()) {
              // A cut media object may have lost its marker: its payload goes too.
              normal.splice(0, normal.length, ...cutMedia(value, normal));
              break;
            }
            visit(key, () => readOnce(value, key, () => (value as Record<string, unknown>)[key]));
          }
        }
        output = {
          value: Object.fromEntries(normal),
          json: value instanceof Map ? {} : Object.fromEntries(json),
          invalid: value instanceof Map ? false : invalid,
        };
      }
      remember(value, output);
      return output;
    } finally {
      path.delete(value);
    }
  };
  const resolve = (value: unknown): unknown => {
    try {
      return root(() => walk(value).value);
    } catch {
      walkFailed = true;
      return undefined;
    }
  };
  // UTF-8 bytes of the memoised json as compact JSON. It shares sub-trees, so each place counts
  // against `sizing`; a byte view is one value, sized once per identity.
  const treeSize = (value: unknown, sizing: Budget, bytesDone: Map<object, number>): number => {
    if (isBytes(value)) return bytesSize(value, bytesDone);
    if (Array.isArray(value)) {
      let n = 2;
      let count = 0;
      for (const item of value) {
        if (!sizing.take()) break;
        n += treeSize(item, sizing, bytesDone) + (count++ ? 1 : 0);
      }
      return n;
    }
    if (value !== null && typeof value === 'object') {
      let n = 2;
      let count = 0;
      for (const key of Object.keys(value)) {
        if (!sizing.take()) break;
        const item = (value as Record<string, unknown>)[key];
        n += jsonBytes(key) + 1 + treeSize(item, sizing, bytesDone) + (count++ ? 1 : 0);
      }
      return n;
    }
    return jsonBytes(value);
  };
  // The size of a serializer-owned result as the unbudgeted copy measures it.
  const fullSize = (target: unknown): number | undefined => {
    unbounded = true;
    try {
      const resolved = root(() => walk(target));
      if (resolved.invalid || resolved.json === undefined) return undefined;
      return treeSize(resolved.json, new Budget(Infinity), new Map());
    } finally {
      unbounded = false;
    }
  };
  const size = (value: unknown, stringAsText = false): number | undefined => {
    const resolved = root(() => walk(value));
    const walkCut = budget.cut;
    let bytes: number | undefined;
    let sizingCut = false;
    if (!resolved.invalid && resolved.json !== undefined) {
      const sizing = new Budget();
      bytes =
        stringAsText && typeof value === 'string' && typeof resolved.json === 'string'
          ? Buffer.byteLength(resolved.json, 'utf8')
          : treeSize(resolved.json, sizing, new Map());
      sizingCut = sizing.cut;
    }
    // Within the budget the copy is the measure; once it cut, a plain value is measured exactly.
    if ((walkCut || sizingCut) && !(typeof value === 'string' && stringAsText)) {
      const exact = exactJsonSize(value, recall);
      if (exact === CAPPED) return bytes; // hostile getters: the copy, not an unbounded walk
      if (exact !== FALLBACK) return exact;
      return fullSize(value);
    }
    return bytes;
  };
  let fullView: { value: unknown } | undefined;
  const full = (): unknown => {
    if (!fullView) {
      unbounded = true;
      try {
        fullView = { value: resolve(value) };
      } finally {
        unbounded = false;
      }
    }
    return fullView.value;
  };
  try {
    const resolved = resolve(value);
    return detach(
      build ? build(resolved, resolve, size, walkFailed, () => anyCut, full) : resolved,
    ) as T;
  } finally {
    if (remembered) {
      // One pass: each distinct container is stripped once and reused where it appears; consumers
      // re-walk it with their own budget and depth cap.
      const shared = new Map<object, unknown>();
      for (const [key, output] of memo) remembered.set(key, stripShared(output.value, shared));
    }
    memo.clear();
    path.clear();
  }
}

/** Captures each block of a message alone, so a large one (a tool input) cannot cut a later one. */
export function captureBlocks(content: unknown): unknown {
  if (!Array.isArray(content)) return captureValue(content);
  return captureValue(
    undefined,
    (_unused, resolve) => content.map((block: unknown) => resolve(block)),
    [],
    undefined,
    (blocks) => (blocks as unknown[]).map((block) => stripBinary(block)),
  );
}

/**
 * The object `value`'s own serializer returns, with its properties unread, so a caller reads only
 * the keys it keeps. Undefined when it fails or returns no plain object.
 */
export function serializedBag(value: object): Record<string, unknown> | undefined {
  running.add(value);
  try {
    const serializer: unknown = (value as { toJSON?: unknown }).toJSON;
    const output: unknown = typeof serializer === 'function' ? serializer.call(value, '') : value;
    if (output === null || typeof output !== 'object' || Array.isArray(output)) return undefined;
    // Raw bytes would otherwise become numbered attributes that byte stripping cannot recognize.
    if (ArrayBuffer.isView(output) || output instanceof ArrayBuffer) return undefined;
    return output as Record<string, unknown>;
  } catch {
    return undefined;
  } finally {
    running.delete(value);
  }
}

/** Whether capture would call `value`'s own serializer: own or inherited, enumerable or not. */
export function hasSerializer(value: unknown): boolean {
  for (
    let owner = value !== null && typeof value === 'object' ? value : null;
    owner && owner !== Object.prototype;
    owner = Object.getPrototypeOf(owner) as object | null
  )
    if (Object.hasOwn(owner, 'toJSON')) return true;
  return false;
}

/** @internal Distinguishes app serializer re-entry from ordinary SDK callbacks. */
export const serializerRunning = (): boolean => running.size > 0;
