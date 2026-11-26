import { Budget, MAX_NODES, stripBinary } from './normalize.js';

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

const FALLBACK = Symbol('size from the captured copy');
const BUFFER_JSON = Buffer.byteLength('{"type":"Buffer","data":[]}');
const jsonBytes = (v: unknown): number => Buffer.byteLength(JSON.stringify(v), 'utf8');

/**
 * UTF-8 bytes of `value` as compact JSON, exact at any size: each object is measured once and its
 * size added at every place it appears. Undefined when JSON would not hold it (a cycle, a bigint, a
 * throwing getter, more than 64 levels); FALLBACK when an app serializer is involved, which is
 * sized from the captured copy.
 */
function exactJsonSize(root: unknown): number | undefined | typeof FALLBACK {
  const done = new Map<object, { size: number; height: number }>();
  const path = new Set<object>();
  const flag = { state: 'ok' as 'ok' | 'invalid' | 'fallback' };
  const fail = (to: 'invalid' | 'fallback'): number => {
    if (flag.state !== 'fallback') flag.state = to;
    return 0;
  };
  // Size of one value; `omit` marks one JSON leaves out of an object. Height counts object levels below.
  const measure = (value: unknown, depth: number): { size: number; height: number } | 'omit' => {
    if (typeof value === 'bigint') return { size: fail('invalid'), height: 0 };
    if (typeof value === 'undefined' || typeof value === 'function' || typeof value === 'symbol')
      return 'omit';
    if (value === null || typeof value !== 'object') return { size: jsonBytes(value), height: 0 };
    if (value instanceof Date)
      return {
        size: Number.isNaN(value.getTime()) ? 4 : jsonBytes(value.toISOString()),
        height: 0,
      };
    const prior = done.get(value);
    if (prior) return depth + prior.height >= 64 ? { size: fail('invalid'), height: 0 } : prior;
    if (path.has(value) || depth >= 64) return { size: fail('invalid'), height: 0 };
    if (value instanceof Map || value instanceof Set) return { size: 2, height: 0 };
    if (value instanceof Number || value instanceof String || value instanceof Boolean) {
      const unboxed = measure(value.valueOf(), depth);
      return unboxed;
    }
    const bytes = ArrayBuffer.isView(value) || value instanceof ArrayBuffer;
    if (!bytes && (running.has(value) || recipe in value || hasSerializer(value)))
      return { size: fail('fallback'), height: 0 };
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
          inner.height + (typeof item === 'object' && item !== null ? 1 : 0),
        );
        size += inner.size + (key === undefined ? 0 : jsonBytes(key) + 1) + (count++ ? 1 : 0);
      };
      if (Buffer.isBuffer(value)) {
        let n = BUFFER_JSON;
        for (const byte of value) n += String(byte).length + 1;
        if (value.length) n -= 1;
        return { size: n, height: 0 };
      }
      if (Array.isArray(value)) {
        for (const item of value) add(undefined, item);
      } else {
        for (const key of Object.keys(value)) {
          if (bytes && key === 'toJSON') continue;
          let item: unknown;
          try {
            item = (value as Record<string, unknown>)[key];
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
  ) => T,
  captured: ReadonlyArray<readonly [object, unknown]> | WeakMap<object, unknown> = [],
  remembered?: WeakMap<object, unknown>,
): T {
  const memo = new Map<object, Resolved>(
    captured instanceof WeakMap
      ? []
      : captured.map(([key, value]) => [key, { value, json: value }]),
  );
  const path = new Set<object>();
  let walkFailed = false;
  // Each root has its own budget; walks nested in one (a recipe's resolves) share it.
  let budget = new Budget();
  let nesting = 0;
  // Values this root's budget cut short are never memoised: a later root of the report captures
  // them whole. Their serializer output is kept so the app serializer still runs once per report.
  const cut = new Set<object>();
  const dumped = new Map<object, unknown>();
  const remember = (value: object, output: Resolved): void => {
    if (!cut.has(value)) memo.set(value, output);
  };
  const spent = (): boolean => {
    if (budget.take()) return false;
    for (const open of path) cut.add(open);
    return true;
  };
  const root = <R>(run: () => R): R => {
    if (!nesting) {
      budget = new Budget();
      cut.clear();
    }
    nesting++;
    try {
      return run();
    } finally {
      nesting--;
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
          output = walk((value as Recipe)[recipe](resolve), key, depth + 1);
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
            serializer = (value as { toJSON?: unknown }).toJSON;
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
        for (const [index, item] of Array.from(value).entries()) {
          if (spent()) break;
          const resolved = walk(item, String(index), depth + 1, strict);
          invalid ||= resolved.invalid === true;
          json.push(resolved.json ?? null);
          if (resolved.value !== undefined) normal.push(resolved.value);
          // JSON gives null for unsupported returns; only cycle and depth edges are omitted.
          else if (!resolved.invalid) normal.push(null);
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
          for (const [key, item] of [...value.entries()]) {
            if (spent()) break;
            if (!['string', 'number', 'boolean', 'bigint'].includes(typeof key)) continue;
            visit(String(key), () => item);
          }
        } else {
          for (const key of Object.keys(value)) {
            if (spent()) break;
            visit(key, () => (value as Record<string, unknown>)[key]);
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
  // Null-prototype containers cannot inherit a serializer from Object.prototype.
  const bare = <C extends object>(container: C): C => Object.setPrototypeOf(container, null) as C;
  const sizingJson = (value: unknown, sizing: Budget): unknown => {
    if (Buffer.isBuffer(value)) return bare({ type: 'Buffer', data: bare(Array.from(value)) });
    if (ArrayBuffer.isView(value) || value instanceof ArrayBuffer)
      // An own `toJSON` on a byte view is an app serializer: native bytes bypass it, and its
      // value is never read.
      return bare(
        Object.fromEntries(
          Object.keys(value)
            .filter((key) => key !== 'toJSON')
            .map((key) => [key, (value as unknown as Record<string, unknown>)[key]]),
        ),
      );
    if (Array.isArray(value)) {
      const out: unknown[] = [];
      for (const item of value) {
        if (!sizing.take()) break;
        out.push(sizingJson(item, sizing));
      }
      return bare(out);
    }
    if (value !== null && typeof value === 'object') {
      const out: Array<[string, unknown]> = [];
      for (const key of Object.keys(value)) {
        if (!sizing.take()) break;
        out.push([key, sizingJson((value as Record<string, unknown>)[key], sizing)]);
      }
      return bare(Object.fromEntries(out));
    }
    return value;
  };
  const size = (value: unknown, stringAsText = false): number | undefined => {
    if (typeof value !== 'string' || !stringAsText) {
      const exact = exactJsonSize(value);
      if (exact !== FALLBACK) return exact;
    }
    const resolved = root(() => walk(value));
    if (resolved.invalid) return undefined;
    // The memoised json shares sub-trees: measure a copy bounded by its own budget.
    const text =
      stringAsText && typeof value === 'string' && typeof resolved.json === 'string'
        ? resolved.json
        : JSON.stringify(sizingJson(resolved.json, new Budget()));
    return text === undefined ? undefined : Buffer.byteLength(text, 'utf8');
  };
  try {
    const resolved = resolve(value);
    return stripBinary(build ? build(resolved, resolve, size, walkFailed) : resolved) as T;
  } finally {
    if (remembered) {
      // Each entry is its own root; the total is capped so many large shared entries cannot add up.
      let work = MAX_NODES * 64;
      for (const [key, output] of memo) {
        if (work <= 0) break;
        const entry = new Budget();
        remembered.set(key, stripBinary(output.value, entry));
        work -= MAX_NODES - entry.left;
      }
    }
    memo.clear();
    path.clear();
  }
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
