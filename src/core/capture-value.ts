import {
  Budget,
  cutMedia,
  isMediaMarker,
  MAX_DEPTH,
  MAX_NODES,
  reportArrayIndices,
  reportField,
  reportItem,
  type ReportValue,
  stripBinary,
  stripHiddenMedia,
  stripShared,
} from './normalize.js';

/** Values the provider responses a root's projections read may hold together (a test seam). */
export const sourceLimit = { nodes: MAX_NODES * MAX_DEPTH, visits: MAX_NODES * 64 };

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

export type ReportCopy = (value: object) => ReportValue | undefined;
interface DispatchSeen {
  dispatched: WeakSet<object>;
  undispatched: WeakSet<object>;
}

const reportOverrides = new WeakMap<WeakMap<object, unknown>, WeakMap<object, ReportValue>>();

export function rememberedReportCopy(
  remembered: WeakMap<object, unknown> | undefined,
  value: object,
): ReportValue | undefined {
  if (!remembered) return undefined;
  return (
    reportOverrides.get(remembered)?.get(value) ??
    (remembered.has(value) ? { value: remembered.get(value) } : undefined)
  );
}

interface RuleCapture {
  aliases?: ReadonlyArray<readonly [object, unknown]>;
  reportCopy?: ReportCopy;
  deliveredCopy?: (value: object, dispatch: boolean) => ReportValue | undefined;
}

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

/** Reads one level of a value at a time, as the copy would have it, each property once. */
export interface TopLevel {
  /** `key` is the property name (the index for an array item, '' for the root), as JSON.stringify passes it. */
  view(value: unknown, key: string): unknown;
  read(owner: object, key: string | number): unknown;
}

interface SizeHooks {
  /** Reads a property once per capture, recording it for the walk. */
  once: ReadOnce;
  /** Reads a recorded property without recording more. */
  recall: ReadOnce;
  /** The serializer capture would call on a value (own or inherited), if any. */
  serializerOf(value: object): unknown;
  /** What a value's serializer returns, called at most once per report. */
  outputOf(value: object, serializer: (key: string) => unknown, key: string): unknown;
}
class StrictFail extends Error {}

/**
 * UTF-8 bytes of `value` as compact JSON, as the budgetless copy measures it: each object is
 * measured once and its size added at every place it appears, so the work is linear in distinct
 * objects. A serializer's output is measured in its place (called once, as the walk does).
 * Undefined when JSON would not hold it (a cycle, a bigint, a throwing getter, more than 64
 * levels); CAPPED when more than `sourceLimit.visits` distinct objects are visited (getters that
 * build fresh children).
 */
function exactJsonSize(
  root: unknown,
  hooks: SizeHooks,
  seen?: DispatchSeen,
): number | undefined | typeof CAPPED {
  const dispatched = new Map<object, { size: number; height: number }>();
  const undispatched = new Map<object, { size: number; height: number }>();
  const bytesDone = new Map<object, number>();
  const path = new Set<object>();
  const flag = { state: 'ok' as 'ok' | 'invalid' | 'capped', visits: 0 };
  const fail = (to: 'invalid' | 'capped'): number => {
    if (flag.state !== 'capped') flag.state = to;
    return 0;
  };
  const NULL = { size: 4, height: 0 };
  // Size of one value; `omit` marks one JSON leaves out of an object. Height counts object levels below.
  const measure = (
    value: unknown,
    depth: number,
    key: string,
    strict = false,
    dispatch = true,
  ): { size: number; height: number } | 'omit' => {
    if (typeof value === 'bigint') return { size: fail('invalid'), height: 0 };
    if (typeof value === 'undefined' || typeof value === 'function' || typeof value === 'symbol')
      return 'omit';
    if (value === null || typeof value !== 'object') return { size: jsonBytes(value), height: 0 };
    // Native bytes are leaves: the walk lets them past the depth cap.
    if (isBytes(value)) return { size: bytesSize(value, bytesDone), height: -1 };
    if (running.has(value)) return NULL;
    if (depth < 64) (dispatch ? seen?.dispatched : seen?.undispatched)?.add(value);
    const done = dispatch ? dispatched : undispatched;
    const prior = done.get(value);
    if (prior) return depth + prior.height >= 64 ? { size: fail('invalid'), height: 0 } : prior;
    if (path.has(value) || depth >= 64) return { size: fail('invalid'), height: 0 };
    if (++flag.visits > sourceLimit.visits) return { size: fail('capped'), height: 0 };
    // A recipe is the walk's own business: leave it to the copy.
    if (recipe in value) return { size: fail('capped'), height: 0 };
    const read = flag.visits <= MAX_NODES ? hooks.once : hooks.recall;
    path.add(value);
    try {
      let serializer: unknown;
      try {
        if (dispatch) serializer = hooks.serializerOf(value);
      } catch {
        done.set(value, NULL);
        return NULL;
      }
      if (
        typeof serializer === 'function' &&
        !(value instanceof Date && serializer === Date.prototype.toJSON)
      ) {
        let out: { size: number; height: number } | 'omit';
        try {
          const returned = hooks.outputOf(value, serializer as (key: string) => unknown, key);
          const inner = measure(returned, depth + 1, key, true, false);
          out =
            inner === 'omit'
              ? 'omit'
              : {
                  size: inner.size,
                  height:
                    inner.height +
                    (typeof returned === 'object' && returned !== null && !isBytes(returned)
                      ? 1
                      : 0),
                };
        } catch {
          out = NULL;
        }
        if (out !== 'omit') done.set(value, out);
        return out;
      }
      if (value instanceof Date || serializer === Date.prototype.toJSON) {
        const date = value as Date;
        const out = {
          size: Number.isNaN(date.getTime()) ? 4 : jsonBytes(date.toISOString()),
          height: 0,
        };
        return out;
      }
      if (value instanceof Map || value instanceof Set) return { size: 2, height: 0 };
      // Unboxed through the native methods, as the walk does, never an overridden `valueOf`.
      if (value instanceof Number)
        return measure(Number.prototype.valueOf.call(value), depth, key, strict);
      if (value instanceof String)
        return measure(String.prototype.valueOf.call(value), depth, key, strict);
      if (value instanceof Boolean)
        return measure(Boolean.prototype.valueOf.call(value), depth, key, strict);
      let size = 2;
      let height = 0;
      let count = 0;
      const add = (name: string | undefined, item: unknown): void => {
        if (flag.state !== 'ok') return;
        // Every index and key counts, not only objects: a huge sparse array must stop too.
        if (++flag.visits > sourceLimit.visits) {
          fail('capped');
          return;
        }
        const m = measure(item, depth + 1, name ?? String(count), strict);
        if (m === 'omit' && name !== undefined) return;
        const inner = m === 'omit' ? NULL : m;
        height = Math.max(
          height,
          inner.height + (typeof item === 'object' && item !== null && !isBytes(item) ? 1 : 0),
        );
        size += inner.size + (name === undefined ? 0 : jsonBytes(name) + 1) + (count++ ? 1 : 0);
      };
      if (Array.isArray(value)) {
        // By index, as JSON.stringify and the walk read an array.
        for (let i = 0; i < value.length && flag.state === 'ok'; i++)
          add(
            undefined,
            read(value, i, () => value[i]),
          );
      } else {
        for (const name of Object.keys(value)) {
          if (flag.state !== 'ok') break;
          let item: unknown;
          try {
            item = read(value, name, () => (value as Record<string, unknown>)[name]);
          } catch (error) {
            if (strict) throw new StrictFail('getter threw', { cause: error });
            return { size: fail('invalid'), height: 0 };
          }
          add(name, item);
        }
      }
      const out = { size, height };
      done.set(value, out);
      return out;
    } finally {
      path.delete(value);
    }
  };
  const total = measure(root, 0, '');
  if (flag.state === 'capped') return CAPPED;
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
    resolve: (value: unknown, dispatch?: boolean) => unknown,
    size: (value: unknown, stringAsText?: boolean, seen?: DispatchSeen) => number | undefined,
    walkFailed: boolean,
    /** Reads the top-level fields of the whole value as the copy has them, without copying it. */
    top: TopLevel,
    reportCopy: ReportCopy,
  ) => T,
  captured: ReadonlyArray<readonly [object, unknown]> | WeakMap<object, unknown> = [],
  cache?: WeakMap<object, unknown> | { toolValues: WeakMap<object, unknown> },
  // Detaches the built value; a builder whose fields are separate captured values detaches each on its own.
  detach: (built: unknown) => unknown = stripBinary,
  rule?: RuleCapture,
): T {
  const toolCache = cache instanceof WeakMap ? undefined : cache?.toolValues;
  const byteViews = toolCache && new WeakSet<object>();
  const seeded = new Map<object, Resolved>(
    captured instanceof WeakMap
      ? []
      : captured.map(([key, value]) => [key, { value, json: value }]),
  );
  const memo = rule ? new Map<object, Resolved>() : seeded;
  const undispatched = new Map<object, Resolved>();
  let partial: Map<object, Resolved> | undefined;
  const path = new Set<object>();
  const { once: readOnce, recall } = propertyReads();
  let walkFailed = false;
  // Each root has its own budget; walks nested in one (a recipe's resolves) share it.
  let budget = new Budget();
  let nesting = 0;
  // Values this root's budget cut short are never memoised: a later root of the report captures
  // them whole. Their serializer output is kept so the app serializer still runs once per report.
  const cut = new Set<object>();
  const dumped = new Map<object, unknown>();
  // The `toJSON` capture would call on `value`: own or inherited.
  const findSerializer = (value: object): unknown => {
    for (let owner: object | null = value; owner && owner !== Object.prototype;) {
      if (Object.hasOwn(owner, 'toJSON'))
        return readOnce(value, 'toJSON', () => (value as { toJSON?: unknown }).toJSON);
      owner = Object.getPrototypeOf(owner) as object | null;
    }
    return undefined;
  };
  // What a serializer returns, called at most once per report however many passes need it.
  const outputOf = (value: object, serializer: (key: string) => unknown, key: string): unknown => {
    if (!dumped.has(value)) {
      try {
        dumped.set(value, serializer.call(value, key));
      } catch (error) {
        dumped.set(value, new Threw(error));
      }
    }
    const out = dumped.get(value);
    if (out instanceof Threw) throw out.error;
    return out;
  };
  const remember = (
    value: object,
    output: Resolved,
    contextual: boolean,
    dispatch: boolean,
  ): Resolved => {
    if (contextual) return output;
    if (!cut.has(value)) (dispatch ? memo : undispatched).set(value, output);
    else if (dispatch && toolCache) (partial ??= new Map()).set(value, output);
    return output;
  };
  const spent = (): boolean => {
    if (budget.take()) return false;
    for (const open of path) cut.add(open);
    return true;
  };
  const root = <R>(run: () => R): R => {
    if (!nesting) {
      budget = new Budget(MAX_NODES);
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
    budget = sources ??= new Budget(sourceLimit.nodes);
    try {
      return resolve(source);
    } finally {
      budget = outer;
    }
  };
  const walk = (
    value: unknown,
    key = '',
    depth = 0,
    strict = false,
    dispatch = true,
    field?: ReportValue,
  ): Resolved => {
    const object = value !== null && typeof value === 'object';
    if (
      rule &&
      object &&
      !isBytes(value) &&
      depth < 64 &&
      !path.has(value) &&
      !running.has(value)
    ) {
      const saved = seeded.get(value);
      if (saved) return saved;
      const delivered = rule.deliveredCopy?.(value, dispatch);
      if (delivered) return { value: delivered.value, json: delivered.value };
    }
    const ownReport = object && dispatch ? rule?.reportCopy?.(value) : undefined;
    const guide = ownReport ?? field;
    if (guide?.placeholder) return { value: guide.value, json: guide.value };
    if (guide && guide.value === undefined)
      return { value: undefined, json: undefined, invalid: true };
    if (typeof value === 'bigint') return { value: String(value), json: undefined, invalid: true };
    if (['undefined', 'function', 'symbol'].includes(typeof value))
      return { value: undefined, json: undefined };
    if (value === null || typeof value !== 'object') {
      const normal = typeof value === 'number' && !Number.isFinite(value) ? null : value;
      return { value: normal, json: normal };
    }
    if (ArrayBuffer.isView(value) || value instanceof ArrayBuffer) {
      // Native bytes remain in the pass view only. Sizing converts them without toJSON.
      byteViews?.add(value);
      return { value, json: value };
    }
    if (running.has(value)) return { value: null, json: null };
    if (path.has(value) || depth >= 64) return { value: undefined, json: undefined, invalid: true };
    const contextual = field !== undefined && ownReport === undefined;
    const prior = contextual ? undefined : (dispatch ? memo : undispatched).get(value);
    if (prior) return prior;
    if (captured instanceof WeakMap && captured.has(value))
      return { value: captured.get(value), json: captured.get(value) };
    path.add(value);
    try {
      if (recipe in value) {
        let output: Resolved;
        try {
          output = walk((value as Recipe)[recipe](ownBudget), key, depth + 1);
        } catch {
          output = { value: null, json: null };
        }

        return remember(value, output, contextual, dispatch);
      }
      let serializer: unknown;
      try {
        if (dispatch) serializer = findSerializer(value);
      } catch {
        const failed = { value: null, json: null };
        if (!contextual) memo.set(value, failed);
        return failed;
      }
      if (typeof serializer === 'function') {
        running.add(value);
        let output: Resolved;
        try {
          // Traversal of the return is inside the serializer's failure boundary.
          const returned = outputOf(value, serializer as (key: string) => unknown, key);
          output = walk(returned, key, depth + 1, true, false, guide);
        } catch {
          output = { value: null, json: null };
        } finally {
          running.delete(value);
        }
        return remember(value, output, contextual, dispatch);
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
        return remember(value, output, contextual, dispatch);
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
        let indices: number[] | undefined;
        let skipped = false;
        const add = (item: unknown, index: number): void => {
          const resolved = walk(
            item,
            String(index),
            depth + 1,
            strict,
            true,
            Array.isArray(guide?.value) ? reportItem(guide.value, index, item) : undefined,
          );
          invalid ||= resolved.invalid === true;
          json.push(resolved.json ?? null);
          // JSON gives null for unsupported returns; only cycle and depth edges are omitted.
          if (resolved.value !== undefined || !resolved.invalid) {
            if (skipped) (indices ??= [])[normal.length] = index;
            normal.push(resolved.value === undefined ? null : resolved.value);
          } else skipped = true;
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
        if (indices) reportArrayIndices.set(normal, indices);
        output = {
          value: normal,
          json: value instanceof Set ? {} : json,
          invalid: value instanceof Set ? false : invalid,
        };
      } else {
        const json: Array<[string, unknown]> = [];
        const normal: Array<[string, unknown]> = [];
        const report = guide?.value;
        const map = report !== null && typeof report === 'object' && !Array.isArray(report);
        let markers: Array<[string, unknown]> | undefined;
        const marker = (key: string, item: unknown): void => {
          if (!['undefined', 'function', 'symbol'].includes(typeof item))
            (markers ??= []).push([key, item]);
        };
        const visit = (key: string, read: () => unknown, field?: ReportValue): void => {
          let item: unknown;
          try {
            item = read();
          } catch (error) {
            if (strict) throw error;
            walkFailed = true;
            invalid = true;
            return;
          }
          const resolved = walk(item, key, depth + 1, strict, true, field);
          invalid ||= resolved.invalid === true;
          if (resolved.json !== undefined) json.push([key, resolved.json]);
          if (resolved.value !== undefined) normal.push([key, resolved.value]);
        };
        if (value instanceof Map) {
          for (const [key, item] of value) {
            const valid = ['string', 'number', 'boolean', 'bigint'].includes(typeof key);
            const name = valid ? String(key) : '';
            const field = map && valid ? reportField(report, name) : undefined;
            if (map && !field) {
              if (isMediaMarker(name)) marker(name, item);
              continue;
            }
            if (spent()) break;
            if (valid) visit(name, () => item, field);
          }
        } else {
          for (const key of Object.keys(value)) {
            const field = map ? reportField(report, key) : undefined;
            if (map && !field) {
              if (isMediaMarker(key)) {
                const descriptor = Object.getOwnPropertyDescriptor(value, key);
                if (descriptor) marker(key, 'value' in descriptor ? descriptor.value : 'media');
              }
              continue;
            }
            if (spent()) {
              // A cut media object may have lost its marker: its payload goes too.
              normal.splice(
                0,
                normal.length,
                ...cutMedia(value, normal, () =>
                  map && !Object.hasOwn(report, 'type')
                    ? undefined
                    : readOnce(value, 'type', () => (value as { type?: unknown }).type),
                ),
              );
              break;
            }
            visit(
              key,
              () => readOnce(value, key, () => (value as Record<string, unknown>)[key]),
              field,
            );
          }
        }
        const fresh = Object.fromEntries(normal);
        const filtered = markers ? stripHiddenMedia(fresh, markers) : fresh;
        output = {
          value: filtered,
          json: value instanceof Map ? {} : Object.fromEntries(json),
          invalid: filtered === undefined || (!(value instanceof Map) && invalid),
        };
      }
      return remember(value, output, contextual, dispatch);
    } finally {
      path.delete(value);
    }
  };
  const resolve = (value: unknown, dispatch = true): unknown => {
    try {
      return root(() => walk(value, '', 0, false, dispatch).value);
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
  let sized: DispatchSeen | undefined;
  const size = (value: unknown, stringAsText = false, seen?: DispatchSeen): number | undefined => {
    sized = seen;
    if (stringAsText && typeof value === 'string') return Buffer.byteLength(value, 'utf8');
    const exact = exactJsonSize(
      value,
      { once: readOnce, recall, serializerOf: findSerializer, outputOf },
      seen,
    );
    if (exact !== CAPPED) return exact;
    // Too much work to measure exactly (getters that build fresh children): the budgeted copy.
    const resolved = root(() => walk(value));
    if (resolved.invalid || resolved.json === undefined) return undefined;
    return treeSize(resolved.json, new Budget(), new Map());
  };
  const top: TopLevel = {
    // One level of `value` as the copy has it: what its serializer returns, else itself.
    view(item, key) {
      // The value as the walk's leaf cases have it; `dispatch` false for a serializer's own return.
      const leaf = (v: unknown): unknown => {
        if (typeof v === 'function' || typeof v === 'symbol') return undefined;
        if (typeof v === 'bigint') return String(v);
        if (typeof v === 'number') return Number.isFinite(v) ? v : null;
        return v;
      };
      if (item === null || typeof item !== 'object' || isBytes(item)) return leaf(item);
      try {
        const serializer = findSerializer(item);
        const out =
          typeof serializer === 'function'
            ? outputOf(item, serializer as (key: string) => unknown, key)
            : item;
        // JSON unboxes wrappers, as the walk does.
        if (out instanceof Number) return Number.prototype.valueOf.call(out);
        if (out instanceof String) return String.prototype.valueOf.call(out);
        if (out instanceof Boolean) return Boolean.prototype.valueOf.call(out);
        return leaf(out);
      } catch {
        return null;
      }
    },
    read(owner, key) {
      try {
        // Only own, enumerable, string-keyed properties exist in the copy; the descriptor is read
        // without running a getter.
        if (!Object.getOwnPropertyDescriptor(owner, String(key))?.enumerable) return undefined;
        return readOnce(owner, key, () => (owner as Record<string | number, unknown>)[key]);
      } catch {
        return undefined;
      }
    },
  };
  const shared = new WeakMap<object, unknown>();
  const reportOf = (value: unknown): ReportValue => {
    const stripped = stripShared(value, shared, byteViews);
    return { value: stripped, placeholder: typeof value === 'string' && value !== stripped };
  };
  const copyOf: ReportCopy = (value) => {
    const output = memo.get(value) ?? partial?.get(value);
    if (output) return reportOf(output.value);
    return sized?.dispatched.has(value) ? reportOf(resolve(value)) : undefined;
  };
  try {
    const resolved = resolve(value);
    return detach(build ? build(resolved, resolve, size, walkFailed, top, copyOf) : resolved) as T;
  } finally {
    // One pass: each distinct container is stripped once and reused where it appears; consumers
    // re-walk it with their own budget and depth cap.
    if (toolCache) {
      let overrides = reportOverrides.get(toolCache);
      const override = (key: object, report: ReportValue): void => {
        if (!overrides) reportOverrides.set(toolCache, (overrides = new WeakMap()));
        overrides.set(key, report);
      };
      for (const [key, output] of memo) {
        const report = reportOf(output.value);
        toolCache.set(key, report.value);
        if (report.placeholder) override(key, report);
        else overrides?.delete(key);
      }
      for (const [key, output] of partial ?? [])
        if (!memo.has(key) && !toolCache.has(key)) override(key, reportOf(output.value));
    } else if (cache instanceof WeakMap) {
      for (const [key, output] of memo) cache.set(key, stripShared(output.value, shared));
    }
    memo.clear();
    undispatched.clear();
    path.clear();
  }
}

export function captureRuleProperties(
  properties: unknown,
  rule?: RuleCapture,
): Record<string, unknown> | undefined {
  const captured = captureValue(properties, undefined, rule?.aliases, undefined, stripBinary, rule);
  return captured && typeof captured === 'object' && !Array.isArray(captured)
    ? (captured as Record<string, unknown>)
    : undefined;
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
