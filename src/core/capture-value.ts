import { stripBinary } from './normalize.js';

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

        memo.set(value, output);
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
          output = walk(serializer.call(value, key), key, depth + 1, true, false);
        } catch {
          output = { value: null, json: null };
        } finally {
          running.delete(value);
        }
        memo.set(value, output);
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
        memo.set(value, output);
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
        const normal = Array.from(value).flatMap((item, index) => {
          const resolved = walk(item, String(index), depth + 1, strict);
          invalid ||= resolved.invalid === true;
          json.push(resolved.json ?? null);
          if (resolved.value !== undefined) return [resolved.value];
          // JSON gives null for unsupported returns; only cycle and depth edges are omitted.
          return resolved.invalid ? [] : [null];
        });
        output = {
          value: normal,
          json: value instanceof Set ? {} : json,
          invalid: value instanceof Set ? false : invalid,
        };
      } else {
        const entries: Array<[string, unknown]> =
          value instanceof Map
            ? [...value.entries()].flatMap(([key, item]): Array<[string, unknown]> =>
                ['string', 'number', 'boolean', 'bigint'].includes(typeof key)
                  ? [[String(key), item]]
                  : [],
              )
            : Object.keys(value).flatMap((key): Array<[string, unknown]> => {
                try {
                  return [[key, (value as Record<string, unknown>)[key]]];
                } catch (error) {
                  if (strict) throw error;
                  walkFailed = true;
                  invalid = true;
                  return [];
                }
              });
        const json: Array<[string, unknown]> = [];
        const normal = Object.fromEntries(
          entries.flatMap(([key, item]) => {
            const resolved = walk(item, key, depth + 1, strict);
            invalid ||= resolved.invalid === true;
            if (resolved.json !== undefined) json.push([key, resolved.json]);
            return resolved.value === undefined ? [] : [[key, resolved.value]];
          }),
        );
        output = {
          value: normal,
          json: value instanceof Map ? {} : Object.fromEntries(json),
          invalid: value instanceof Map ? false : invalid,
        };
      }
      memo.set(value, output);
      return output;
    } finally {
      path.delete(value);
    }
  };
  const resolve = (value: unknown): unknown => {
    try {
      return walk(value).value;
    } catch {
      walkFailed = true;
      return undefined;
    }
  };
  // Null-prototype containers cannot inherit a serializer from Object.prototype.
  const bare = <C extends object>(container: C): C => Object.setPrototypeOf(container, null) as C;
  const sizingJson = (value: unknown): unknown => {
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
    if (Array.isArray(value)) return bare(value.map(sizingJson));
    if (value !== null && typeof value === 'object')
      return bare(
        Object.fromEntries(Object.entries(value).map(([key, value]) => [key, sizingJson(value)])),
      );
    return value;
  };
  const size = (value: unknown, stringAsText = false): number | undefined => {
    const resolved = walk(value);
    if (resolved.invalid) return undefined;
    const text =
      stringAsText && typeof value === 'string' && typeof resolved.json === 'string'
        ? resolved.json
        : JSON.stringify(sizingJson(resolved.json));
    return text === undefined ? undefined : Buffer.byteLength(text, 'utf8');
  };
  try {
    const resolved = resolve(value);
    return stripBinary(build ? build(resolved, resolve, size, walkFailed) : resolved) as T;
  } finally {
    if (remembered)
      for (const [key, output] of memo) remembered.set(key, stripBinary(output.value));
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
