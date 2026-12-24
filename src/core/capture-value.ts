import { types } from 'node:util';
import {
  Budget,
  cutMedia,
  droppedReportedPayload,
  MAX_DEPTH,
  MAX_NODES,
  PayloadRestrictions,
  stripBinary,
  stripMarkedPayload,
  stripReportedPayload,
  stripShared,
} from './normalize.js';
import { plainRuleValue, ruleAccessor } from './rule-value.js';

export interface RuleWalk {
  seeds?: WeakMap<object, unknown> | undefined;
  roots?: readonly unknown[];
  sources?: WeakMap<object, { source: object; delivered?: unknown }>;
  scalarSources?: WeakMap<object, Map<string, unknown>>;
  cuts?: WeakSet<object>;
  entries?: (source: object) => ReadonlyMap<string, unknown> | undefined;
  useLive?: (source: object) => boolean;
  changedEntry?: (parent: object, key: string) => boolean;
  serializerMemo?: (source: object) => 'reuse' | 'only' | undefined;
  serializerReceiver?: (
    source: object,
    captureEntry: (key: string, value: unknown, distance: number) => unknown,
  ) => object | undefined;
  delivered?: (
    source: object,
    budget: Budget,
    depth: number,
    canSerialize: boolean,
  ) => { value: unknown; sameCapture?: true } | undefined;
  replacement?: (source: object, budget: Budget, depth: number) => { value: unknown } | undefined;
}

export type ResolveRule = (
  value: unknown,
  options?: RuleWalk,
  budget?: Budget,
  depth?: number,
) => unknown;

export class ToolRuleCapture extends WeakMap<object, unknown> {
  readonly payloads = new PayloadRestrictions();
  readonly layouts = new WeakMap<object, number[]>();
  readonly earlier = new WeakMap<object, unknown>();
  /** Objects captured inside a snapshot that held a stripped payload. */
  readonly held = new WeakSet<object>();
  /** Objects a capture walk reached, and whether one stopped short of the rest. */
  readonly seen = new WeakSet<object>();
  truncated = false;
  /** Objects no walk reached, each with the roots that still hold it. */
  readonly unseen = new WeakMap<object, unknown[]>();

  snapshot(value: object): unknown {
    return this.earlier.has(value) ? this.earlier.get(value) : this.get(value);
  }
}

const serializedMemoEntries = new WeakMap<WeakMap<object, unknown>, WeakSet<object>>();
interface GetterRead {
  get: WeakRef<() => unknown>;
  value: unknown;
}
type GetterReads = Map<string | number, GetterRead>;
const capturedGetters = new WeakMap<WeakMap<object, unknown>, WeakMap<object, GetterReads>>();
const capturedNonSerializers = new WeakMap<
  WeakMap<object, unknown>,
  WeakMap<object, GetterRead['get']>
>();
const capturedDepthCuts = new WeakMap<WeakMap<object, unknown>, WeakSet<object>>();
const omittedGetterItem = Symbol('omitted getter item');

function matchingEntry(snapshot: unknown, parent: object | undefined, key: string): unknown {
  return snapshot !== null &&
    typeof snapshot === 'object' &&
    (!Array.isArray(snapshot) || (Array.isArray(parent) && snapshot.length === parent.length)) &&
    Object.hasOwn(snapshot, key)
    ? (snapshot as Record<string, unknown>)[key]
    : undefined;
}

const containerKind = (value: unknown): 'list' | 'object' | undefined =>
  value !== null && typeof value === 'object'
    ? Array.isArray(value)
      ? 'list'
      : 'object'
    : undefined;

interface RuleSnapshot {
  value: unknown;
  indices?: number[];
  length?: number;
}

function guardSnapshot(
  value: unknown,
  snapshots: WeakMap<object, RuleSnapshot>,
  origins: WeakMap<object, object>,
  layouts: WeakMap<object, number[]>,
): unknown {
  const budget = new Budget();
  const pairingBudget = new Budget(4 * MAX_NODES);
  const equalityBudget = new Budget(2 * MAX_NODES);
  const scalarIds = new Map<unknown, number>();
  const shapeIds = new Map<string, number>();
  const shapes = new WeakMap<object, number>();
  const shape = (item: unknown): number | undefined => {
    if (!equalityBudget.take()) return undefined;
    if (item === null || typeof item !== 'object') {
      if (!scalarIds.has(item)) scalarIds.set(item, -scalarIds.size - 1);
      return scalarIds.get(item);
    }
    if (shapes.has(item)) return shapes.get(item);
    const list = Array.isArray(item);
    const entries = list ? item : Object.keys(item).sort();
    const parts: unknown[] = [];
    for (const entry of entries) {
      const id = shape(list ? entry : (item as Record<string, unknown>)[entry as string]);
      if (id === undefined) return undefined;
      parts.push(list ? id : [entry, id]);
    }
    const key = JSON.stringify([list, parts]);
    const id = shapeIds.get(key) ?? shapeIds.size;
    shapeIds.set(key, id);
    shapes.set(item, id);
    return id;
  };
  const captured = (item: unknown): RuleSnapshot | undefined =>
    item !== null && typeof item === 'object'
      ? snapshots.get(origins.get(item) ?? item)
      : undefined;

  const verify = (live: unknown, previous?: unknown, strict = false): unknown => {
    // A captured object is checked against its own snapshot wherever the rule puts it.
    const own = captured(live);
    if (own && previous === undefined) {
      previous = own.value;
      strict = true;
    }
    if (live === previous) return live;
    const kind = containerKind(live);
    if (!kind) return strict ? undefined : live;
    if (previous !== undefined && kind !== containerKind(previous)) return undefined;
    if (kind === 'list') {
      const list = live as unknown[];
      if (!list.length) return list;
      if (!Array.isArray(previous))
        return list.flatMap((item) => {
          const entry = budget.take() ? verify(item, undefined, strict) : undefined;
          return entry === undefined ? [] : [entry];
        });
      const old = previous as unknown[];
      const pairs = new Array<number | undefined>(list.length);
      const used = new Set<number>();
      const match = <Key>(oldKey: (item: unknown) => Key, liveKey: (item: unknown) => Key) => {
        const cost = old.length + list.length;
        if (cost > pairingBudget.left) return false;
        pairingBudget.left -= cost;
        const available = new Map<Key, number[]>();
        for (let index = old.length - 1; index >= 0; index--) {
          if (used.has(index)) continue;
          const key = oldKey(old[index]);
          if (key === undefined) continue;
          const bucket = available.get(key);
          if (bucket) bucket.push(index);
          else available.set(key, [index]);
        }
        for (let index = 0; index < list.length; index++) {
          if (pairs[index] !== undefined) continue;
          const paired = available.get(liveKey(list[index]))?.pop();
          if (paired === undefined) continue;
          pairs[index] = paired;
          used.add(paired);
        }
        return true;
      };
      const reserved = match(
        (item) => (containerKind(item) ? item : undefined),
        (item) => captured(item)?.value,
      );
      if (!reserved) return [];
      const matched =
        used.size === list.length ||
        used.size === old.length ||
        (match(shape, shape) && !equalityBudget.cut);

      const liveLayout = layouts.get(list);
      const oldLayout = layouts.get(old);
      const sameLength = (own?.length ?? list.length) === (oldLayout?.at(-1) ?? old.length);
      const oldIndices =
        oldLayout && new Map(oldLayout.slice(0, -1).map((slot, index) => [slot, index]));
      const kept: unknown[] = [];
      for (const [index, item] of list.entries()) {
        if (!budget.take()) break;
        let paired = pairs[index];
        if (paired === undefined && matched && sameLength && containerKind(item)) {
          const offset = liveLayout?.[index] ?? index;
          const slot = own?.indices?.[offset] ?? offset;
          const fallback = oldIndices ? oldIndices.get(slot) : slot;
          if (fallback !== undefined && fallback < old.length && !used.has(fallback)) {
            paired = fallback;
            used.add(fallback);
          }
        }
        if (paired === undefined) continue;
        const entry = verify(item, old[paired], strict);
        if (entry !== undefined) kept.push(entry);
      }
      return kept;
    }
    const record = previous as Record<string, unknown> | undefined;
    const kept: Array<[string, unknown]> = [];
    for (const [key, item] of Object.entries(live as object)) {
      if (!budget.take()) break;
      if (record && !Object.hasOwn(record, key)) continue;
      const entry = verify(item, record?.[key], strict);
      if (entry !== undefined) kept.push([key, entry]);
    }
    return Object.fromEntries(kept);
  };
  return verify(value);
}

/** Finds what a truncated snapshot's roots hold beyond it, reading data properties only. */
export function markUncaptured(
  capture: WeakMap<object, unknown> | undefined,
  roots: readonly unknown[],
): void {
  if (!(capture instanceof ToolRuleCapture) || !capture.truncated) return;
  let left = sourceLimit.visits;
  for (const root of roots) {
    const visited = new Set<unknown>([root]);
    const stack: unknown[] = [root];
    const visit = (child: unknown): void => {
      if (left-- <= 0 || child === null || typeof child !== 'object' || visited.has(child)) return;
      visited.add(child);
      // Leaves of a capture: they are never recorded as reached.
      if (ArrayBuffer.isView(child) || types.isArrayBuffer(child)) return;
      if (types.isDate(child) || types.isBoxedPrimitive(child)) return;
      if (!capture.seen.has(child))
        capture.unseen.set(child, [...(capture.unseen.get(child) ?? []), root]);
      stack.push(child);
    };
    while (stack.length && left > 0) {
      const value = stack.pop();
      if (value === null || typeof value !== 'object' || types.isProxy(value)) continue;
      if (types.isMap(value)) Map.prototype.forEach.call(value, visit);
      else if (types.isSet(value)) Set.prototype.forEach.call(value, visit);
      else
        for (const key of Object.keys(value)) {
          if (left <= 0) break;
          visit(Object.getOwnPropertyDescriptor(value, key)?.value);
        }
    }
  }
}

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
  serialized?: true;
  deliveredScalar?: { value: unknown };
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
function propertyReads(liveRule = false): { once: ReadOnce; recall: ReadOnce } {
  const reads = new WeakMap<object, Map<string | number, unknown>>();
  const settle = (value: unknown): unknown => {
    if (!(liveRule && types.isProxy(value)) && value instanceof Threw) throw value.error;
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
function exactJsonSize(root: unknown, hooks: SizeHooks): number | undefined | typeof CAPPED {
  const done = new Map<object, { size: number; height: number }>();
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
    resolve: (value: unknown) => unknown,
    size: (value: unknown, stringAsText?: boolean) => number | undefined,
    walkFailed: boolean,
    /** Reads the top-level fields of the whole value as the copy has them, without copying it. */
    top: TopLevel,
    resolveRule: ResolveRule,
  ) => T,
  captured: ReadonlyArray<readonly [object, unknown]> | WeakMap<object, unknown> = [],
  remembered?: WeakMap<object, unknown>,
  // Detaches the built value; a builder whose fields are separate captured values detaches each on its own.
  detach: (built: unknown) => unknown = stripBinary,
): T {
  const aliases =
    !(captured instanceof WeakMap) && captured.length
      ? new Map<object, Resolved>(captured.map(([key, value]) => [key, { value, json: value }]))
      : undefined;
  const memo = new Map<object, Resolved>();
  const depthCuts = remembered && new Set<object>();
  const recording = remembered instanceof ToolRuleCapture ? remembered : undefined;
  const getterReads = remembered && new Map<object, GetterReads>();
  const getterCopies = getterReads && new Map<object, unknown>();
  const nonSerializers = remembered && new Map<object, GetterRead['get']>();
  let detached: Map<object, unknown> | undefined;
  const path = new Set<object>();
  let rule: RuleWalk | undefined;
  let projection:
    | {
        snapshots: WeakMap<object, RuleSnapshot>;
        layouts: WeakMap<object, number[]>;
        copies: Map<object, unknown>;
      }
    | undefined;
  let readLive: ReadOnce | undefined;
  const live = new Map<object, Resolved>();
  const checkedLive = new Map<object, Resolved>();
  const priorCosts = new WeakMap<object, number>();
  const priorCost = (value: unknown, depth = 0): number => {
    if (value === null || typeof value !== 'object' || isBytes(value)) return 0;
    if (depth >= MAX_DEPTH) return MAX_NODES;
    const cost = priorCosts.get(value);
    if (cost !== undefined) return cost;
    let count = 0;
    for (const item of Array.isArray(value) ? value : Object.values(value)) {
      count += 1 + priorCost(item, depth + 1);
      if (count >= MAX_NODES) break;
    }
    priorCosts.set(value, count);
    return count;
  };
  const { once: readOnce, recall } = propertyReads();
  const readReported: ReadOnce = (owner, key, read) => {
    const descriptor: { get?: () => unknown } | undefined =
      getterReads && !types.isProxy(owner)
        ? Object.getOwnPropertyDescriptor(owner, key)
        : undefined;
    const get = descriptor?.get;
    if (!getterReads || !get) return readOnce(owner, key, read);
    let reads = getterReads.get(owner);
    if (!reads) getterReads.set(owner, (reads = new Map<string | number, GetterRead>()));
    if (reads.get(key)?.get.deref() !== get)
      reads.set(key, { get: new WeakRef(get), value: undefined });
    return readOnce(owner, key, read);
  };
  let walkFailed = false;
  // Each root has its own budget; walks nested in one (a recipe's resolves) share it.
  let budget = new Budget();
  let nesting = 0;
  const chargePrior = (prior: unknown, before: number): void => {
    if (budget.left > 0)
      budget.left = Math.max(0, Math.min(budget.left, before - priorCost(prior)));
  };
  // Values this root's budget cut short are never memoised: a later root of the report captures
  // them whole. Their serializer output is kept so the app serializer still runs once per report.
  const cut = new Set<object>();
  const dumped = new Map<object, unknown>();
  const reportOf = () => rule?.seeds ?? (captured instanceof WeakMap ? captured : undefined);
  const payloads = remembered instanceof ToolRuleCapture ? remembered.payloads : undefined;
  const payloadRecords = payloads ? new Array<[object, Resolved, boolean]>() : undefined;
  const originals = payloads && new Map<object, object>();
  const visited = payloads && new Set<object>();
  // Marks every object in a captured copy; one inside a stripped payload is never sent.
  const hold = (copy: unknown, inPayload = false): void => {
    const original = originals?.get(copy as object);
    if (!original || visited?.has(copy as object)) return;
    visited?.add(copy as object);
    if (inPayload) payloads?.omit(original);
    else (remembered as ToolRuleCapture).held.add(original);
    const entries: Array<[string, unknown]> = Object.entries(copy as object);
    const { type } = copy as { type?: unknown };
    const sent = stripMarkedPayload(Object.keys(copy as object), type, entries);
    const kept = sent !== entries && new Set(sent);
    for (const entry of entries) hold(entry[1], inPayload || (!!kept && !kept.has(entry)));
  };
  const recordPayloads = (): void => {
    if (!payloads || !payloadRecords) return;
    for (const [value, output, cut] of payloadRecords) {
      originals?.set(output.value as object, value);
      if (!types.isProxy(value))
        payloads.record(
          value,
          (Array.isArray(value) ? output.json : output.value) as object,
          (key) => recall(value, key, () => undefined),
          cut,
          output.value as object,
        );
    }
    // Parents were recorded after their children: from the end, a payload claims its contents first.
    for (const [value, output] of payloadRecords.reverse())
      if (payloads.affected.has(value)) hold(output.value);
    payloadRecords.length = 0;
  };
  let failedSerializers: WeakSet<object> | undefined;
  const markSerializerFailed = (value: object): void => {
    (failedSerializers ??= new WeakSet()).add(value);
  };
  // The `toJSON` capture would call on `value`: own or inherited.
  const serializerOf = (value: object, useMemo: boolean): unknown => {
    for (let owner: object | null = value; owner && owner !== Object.prototype;) {
      const descriptor: { get?: () => unknown } | undefined = Object.getOwnPropertyDescriptor(
        owner,
        'toJSON',
      );
      if (descriptor) {
        const get = !types.isProxy(value) && !types.isProxy(owner) && descriptor.get;
        if (rule && get) {
          const report = reportOf();
          const observed =
            nonSerializers?.get(value) ??
            (report && capturedNonSerializers.get(report)?.get(value));
          if (observed?.deref() === get) return undefined;
        }
        const serializer = (rule && !useMemo ? (readLive ??= propertyReads(true).once) : readOnce)(
          value,
          'toJSON',
          () => (value as { toJSON?: unknown }).toJSON,
        );
        if (!rule && get && typeof serializer !== 'function')
          nonSerializers?.set(value, new WeakRef(get));
        return serializer;
      }
      owner = Object.getPrototypeOf(owner) as object | null;
    }
    return undefined;
  };
  const findSerializer = (value: object, useMemo = false): unknown => {
    if (failedSerializers?.has(value)) throw new Error('App serializer already failed');
    try {
      return serializerOf(value, useMemo);
    } catch (error) {
      markSerializerFailed(value);
      throw error;
    }
  };
  // What a serializer returns, called at most once per report however many passes need it.
  const outputOf = (
    value: object,
    serializer: ((key: string) => unknown) | undefined,
    key: string,
    receiver = value,
  ): unknown => {
    if (!dumped.has(value)) {
      try {
        dumped.set(value, serializer?.call(receiver, key));
      } catch (error) {
        markSerializerFailed(value);
        dumped.set(value, new Threw(error));
      }
    }
    const out = dumped.get(value);
    if (out instanceof Threw) throw out.error;
    return out;
  };
  const remember = (value: object, output: Resolved, checked = false): void => {
    if (!rule && getterReads?.has(value) && !Array.isArray(value))
      getterCopies?.set(value, output.value);
    if (!cut.has(value)) (rule ? (checked ? checkedLive : live) : memo).set(value, output);
  };
  const spent = (): boolean => {
    if (budget.take()) return false;
    if (!rule && recording) recording.truncated = true;
    for (const open of path) {
      cut.add(open);
      rule?.cuts?.add(open);
    }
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
    parent?: object,
    seeded = false,
    ignoreAlias = false,
    checked = false,
  ): Resolved => {
    const report = rule && reportOf();
    const earlier = report instanceof ToolRuleCapture ? report.payloads : undefined;
    const held =
      !!projection &&
      [report, remembered].some(
        (tool) => tool instanceof ToolRuleCapture && tool.held.has(value as object),
      );
    checked ||= held;
    // Beyond a truncated snapshot nothing can be verified.
    if (
      projection &&
      report instanceof ToolRuleCapture &&
      report.unseen.get(value as object)?.some((root) => report.held.has(root as object))
    )
      return { value: undefined, json: undefined, invalid: true };
    if (rule && !checked) {
      const latest = parent && memo.get(parent);
      const atParent = (prior: unknown): unknown => matchingEntry(prior, parent, key);
      const restrict = (payload: PayloadRestrictions | undefined) =>
        payload?.restrict(
          value,
          parent,
          key,
          () => atParent(latest?.value ?? (parent && report?.get(parent))) === value,
        );
      const current = restrict(payloads);
      const prior = !current && earlier !== payloads ? restrict(earlier) : undefined;
      let restricted = current ?? prior;
      if (prior?.value !== undefined && latest) {
        const field = atParent(latest.value);
        if (field !== prior.value)
          restricted = { value: prior.marker && typeof field === 'string' ? field : undefined };
      }
      if (restricted)
        return {
          value: restricted.value,
          json: restricted.value,
          invalid: restricted.value === undefined,
        };
    }
    if (typeof value === 'bigint') return { value: String(value), json: undefined, invalid: true };
    if (['undefined', 'function', 'symbol'].includes(typeof value))
      return { value: undefined, json: undefined };
    if (value === null || typeof value !== 'object') {
      const normal = typeof value === 'number' && !Number.isFinite(value) ? null : value;
      return { value: normal, json: normal };
    }
    if (
      ArrayBuffer.isView(value) ||
      (rule ? types.isArrayBuffer(value) : value instanceof ArrayBuffer)
    ) {
      if (!rule && payloads) payloads.hasPayload = true;
      // Native bytes remain in the pass view only. Sizing converts them without toJSON.
      return { value, json: value };
    }
    if (running.has(value)) return { value: null, json: null };
    if (!rule) recording?.seen.add(value);
    if (path.has(value) || depth >= MAX_DEPTH) {
      if (!rule && depth >= MAX_DEPTH) {
        depthCuts?.add(value);
        if (recording) recording.truncated = true;
      }
      if (rule?.cuts) for (const open of path) rule.cuts.add(open);
      return { value: undefined, json: undefined, invalid: true };
    }
    const own = memo.get(value);
    if (!rule && own) return own;
    const before = budget.left;
    ignoreAlias ||= !!(parent && rule?.changedEntry?.(parent, key));
    const alias = aliases?.get(value);
    const seed = rule?.seeds?.has(value) ? rule.seeds : undefined;
    const saved =
      captured instanceof WeakMap && captured.has(value)
        ? captured
        : seed && serializedMemoEntries.get(seed)?.has(value)
          ? seed
          : undefined;
    const prior =
      own ??
      (ignoreAlias ? undefined : alias) ??
      (saved && { value: saved.get(value), json: saved.get(value) });
    const reported = own ? own.value : seed ? seed.get(value) : prior?.value;
    const callSnapshot =
      checked && report instanceof ToolRuleCapture && report.has(value) ? report : undefined;
    if (
      rule &&
      !prior &&
      (depthCuts?.has(value) || (report && capturedDepthCuts.get(report)?.has(value)))
    )
      return { value: undefined, json: undefined, invalid: true };
    const replacement = rule?.replacement?.(value, budget, depth);
    if (replacement)
      return {
        value: replacement.value,
        json: replacement.value,
        invalid: replacement.value === undefined,
      };
    if (seeded && types.isProxy(value) && !prior)
      return { value: undefined, json: undefined, invalid: true };
    const snapshotBacked = !!(projection && (prior ?? seed));
    const plainValue =
      rule &&
      (plainRuleValue(value, checked || snapshotBacked) ||
        (checked && (types.isMap(value) || types.isSet(value))));
    const serializerMemo = dispatch && rule?.serializerMemo?.(value);
    const capturedSerializer =
      prior?.serialized ?? (saved && serializedMemoEntries.get(saved)?.has(value));
    const memoHit =
      !!rule &&
      dispatch &&
      (!checked || !plainValue || capturedSerializer === true) &&
      dumped.has(value);
    const serializerIsLive =
      rule && !plainValue && dispatch && !capturedSerializer && !snapshotBacked;
    let serializer: unknown;
    if (serializerIsLive && !memoHit && serializerMemo !== 'only') {
      try {
        serializer = findSerializer(value, !!serializerMemo);
      } catch {
        return { value: null, json: null, serialized: true };
      }
    }
    const plain =
      rule !== undefined &&
      (ignoreAlias || rule.useLive?.(value) !== false) &&
      !capturedSerializer &&
      plainValue;
    const partialKeys =
      projection && !reported
        ? (payloads?.partialKeys.get(value) ?? earlier?.partialKeys.get(value))
        : undefined;
    if (partialKeys && Array.isArray(value))
      return { value: undefined, json: undefined, invalid: true };
    if (rule && (seed || (prior && !rule.useLive)) && droppedReportedPayload(reported)) {
      if (prior) chargePrior(prior.value, before);
      return { value: undefined, json: undefined, invalid: true };
    }
    const deliveredBudget = rule?.delivered && new Budget(before + 1);
    const delivered =
      deliveredBudget &&
      rule?.delivered?.(
        value,
        deliveredBudget,
        depth,
        plainValue === true || !!serializerMemo || typeof serializer === 'function',
      );
    const place = (output: Resolved, indices?: number[], length?: number): Resolved => {
      const target = delivered?.sameCapture ? stripBinary(output.value) : delivered?.value;
      if (output.value !== null && typeof output.value === 'object') {
        if (projection && held)
          projection.snapshots.set(output.value, {
            value: callSnapshot
              ? callSnapshot.snapshot(value)
              : own && stripShared(own.value, projection.copies, undefined, projection.layouts),
            ...(indices && { indices }),
            ...(length !== undefined && { length }),
          });
        if (delivered || !rule?.sources?.has(output.value))
          rule?.sources?.set(
            output.value,
            delivered ? { source: value, delivered: target } : { source: value },
          );
      } else if (delivered) return { ...output, deliveredScalar: { value: target } };
      return output;
    };
    const previous =
      (rule?.delivered ? undefined : (checked ? checkedLive : live).get(value)) ??
      (plain || serializerMemo || typeof serializer === 'function' ? undefined : prior);
    if (previous) {
      if ((plain || delivered) && prior) chargePrior(prior.value, before);
      if (deliveredBudget) budget.left = Math.min(budget.left, deliveredBudget.left);
      return delivered ? place(previous) : previous;
    }
    const entries = plain ? rule?.entries?.(value) : undefined;
    const reuseGetters = rule !== undefined && (plain === true || !rule.useLive);
    const observedGetters = reuseGetters && report && capturedGetters.get(report)?.get(value);
    const currentGetters = reuseGetters && getterReads?.get(value);
    const read = (key: string | number): unknown => {
      const entry = entries?.get(String(key));
      if (entry === ruleAccessor && delivered && !delivered.sameCapture) {
        const target = delivered.value;
        return target !== null && typeof target === 'object' && Object.hasOwn(target, key)
          ? (target as Record<string | number, unknown>)[key]
          : undefined;
      }
      if (entries && entry !== ruleAccessor) return entry;
      const current = currentGetters ? currentGetters.get(key) : undefined;
      const observed = current ?? (observedGetters ? observedGetters.get(key) : undefined);
      if (observed) {
        const getter = observed.get.deref();
        if (getter && Object.getOwnPropertyDescriptor(value, key)?.get === getter)
          return current ? capturedGetterValue(value, key, current.value) : observed.value;
      }
      const readValue = () => (value as Record<string | number, unknown>)[key];
      if (!rule) return readReported(value, key, readValue);
      return (plain ? (readLive ??= propertyReads(true).once) : readOnce)(value, key, readValue);
    };
    path.add(value);
    try {
      if (serializerMemo && !memoHit && typeof serializer !== 'function')
        return { value: undefined, json: undefined, invalid: true };
      if (!plain && recipe in value) {
        let output: Resolved;
        try {
          output = walk((value as Recipe)[recipe](ownBudget), key, depth + 1);
        } catch {
          output = { value: null, json: null };
        }

        remember(value, output, checked);
        return output;
      }
      try {
        if (!rule && dispatch) serializer = findSerializer(value);
      } catch {
        const failed = { value: null, json: null, serialized: true } as const;
        memo.set(value, failed);
        return failed;
      }
      if (dispatch && (memoHit || typeof serializer === 'function')) {
        const receiver =
          !memoHit && rule?.serializerReceiver
            ? rule.serializerReceiver(value, (key, entry, distance) => {
                if (spent()) return undefined;
                const captured = walk(entry, key, depth + distance, true, true);
                return budget.cut || captured.invalid ? undefined : captured.value;
              })
            : value;
        if (!receiver) return { value: undefined, json: undefined, invalid: true };
        running.add(value);
        let output: Resolved;
        try {
          // Traversal of the return is inside the serializer's failure boundary.
          const returned = outputOf(
            value,
            serializer as ((key: string) => unknown) | undefined,
            key,
            receiver,
          );
          const liveRule = rule;
          if (memoHit || serializerMemo) rule = undefined;
          try {
            output = walk(returned, key, depth + 1, true, false, undefined, false, ignoreAlias);
          } finally {
            rule = liveRule;
          }
        } catch {
          markSerializerFailed(value);
          output = { value: null, json: null };
        } finally {
          running.delete(value);
        }
        const normalized = output.value;
        if (
          rule &&
          !rule.useLive &&
          reported &&
          normalized &&
          typeof normalized === 'object' &&
          !Array.isArray(normalized) &&
          !isBytes(normalized)
        ) {
          const entries = Object.entries(normalized);
          const kept = stripReportedPayload(reported, entries);
          if (kept.length !== entries.length)
            output = { ...output, value: Object.fromEntries(kept) };
        }
        const serialized = place({ ...output, serialized: true });
        remember(value, serialized, checked);
        return serialized;
      }
      // JSON unboxes these after toJSON, including nested wrappers.
      if (value instanceof Number || value instanceof String || value instanceof Boolean) {
        const primitive =
          value instanceof Number
            ? Number.prototype.valueOf.call(value)
            : value instanceof String
              ? String.prototype.valueOf.call(value)
              : Boolean.prototype.valueOf.call(value);
        const output = place(walk(primitive, key, depth + 1));
        remember(value, output, checked);
        return output;
      }
      if (value instanceof Date) {
        const text = Number.isNaN(value.getTime()) ? null : value.toISOString();
        return place({ value: text, json: text });
      }
      let invalid = false;
      let output: Resolved;
      let indices: number[] | undefined;
      let listLength: number | undefined;
      let scalars: Map<string, unknown> | undefined;
      const trackScalar = (key: string, resolved: Resolved): void => {
        if (resolved.deliveredScalar)
          (scalars ??= new Map()).set(key, resolved.deliveredScalar.value);
      };
      if (Array.isArray(value) || value instanceof Set) {
        const json: unknown[] = [];
        const normal: unknown[] = [];
        if (projection) indices = [];
        const add = (item: unknown, index: number): void => {
          if (item === omittedGetterItem) return;
          const resolved = walk(
            item,
            String(index),
            depth + 1,
            strict,
            true,
            value,
            seeded || (plain && !!prior),
            ignoreAlias,
            checked,
          );
          const getter = !rule && getterReads?.get(value)?.get(index);
          if (getter)
            getter.value =
              resolved.value === undefined && resolved.invalid ? omittedGetterItem : resolved.value;
          invalid ||= resolved.invalid === true;
          json.push(resolved.json ?? null);
          // JSON gives null for unsupported returns; only cycle and depth edges are omitted.
          if (
            resolved.value !== undefined ||
            (!resolved.invalid && !checked && !(snapshotBacked && item === undefined))
          ) {
            trackScalar(String(normal.length), resolved);
            indices?.push(index);
            normal.push(resolved.value ?? null);
          }
        };
        // Read lazily: the budget is checked before each value is requested.
        if (Array.isArray(value)) {
          const length = entries ? (entries.get('length') as number) : value.length;
          listLength = length;
          let end = length;
          if (rule && !checked && parent && report instanceof ToolRuleCapture) {
            const earlierLength = report.payloads.earlierArrayLength(value);
            if (earlierLength !== undefined) {
              const expected = matchingEntry(report.get(parent), parent, key);
              if (Array.isArray(expected) && expected !== reported)
                end = Math.min(length, earlierLength);
            }
          }
          for (let i = 0; i < end; i++) {
            if (spent()) break;
            add(read(i), i);
          }
        } else {
          let index = 0;
          for (const item of value) {
            if (spent()) break;
            add(item, index++);
          }
          listLength = index;
        }
        output = {
          value: normal,
          json: value instanceof Set ? {} : json,
          invalid: value instanceof Set ? false : invalid,
        };
      } else {
        const json: Array<[string, unknown]> = [];
        const normal: Array<[string, unknown]> = [];
        const keys = rule?.roots ? new Array<string>() : undefined;
        const visit = (key: string, read: () => unknown): void => {
          keys?.push(key);
          if (partialKeys && !partialKeys.has(key) && key !== 'type') return;
          let item: unknown;
          try {
            item = read();
          } catch (error) {
            if (strict) throw error;
            walkFailed = true;
            invalid = true;
            return;
          }
          const resolved = walk(
            item,
            key,
            depth + 1,
            strict,
            true,
            value,
            seeded || (plain && !!prior),
            ignoreAlias,
            checked,
          );
          invalid ||= resolved.invalid === true;
          if (resolved.json !== undefined) json.push([key, resolved.json]);
          if (resolved.value !== undefined) {
            trackScalar(key, resolved);
            normal.push([key, resolved.value]);
          }
        };
        if (value instanceof Map) {
          for (const [key, item] of value) {
            if (spent()) break;
            if (!['string', 'number', 'boolean', 'bigint'].includes(typeof key)) continue;
            visit(String(key), () => item);
          }
        } else {
          for (const key of entries?.keys() ?? Object.keys(value)) {
            if (spent()) {
              // A cut media object may have lost its marker: its payload goes too.
              normal.splice(0, normal.length, ...cutMedia(value, normal, () => read('type')));
              break;
            }
            visit(key, () => read(key));
          }
        }
        const type = keys && normal.find(([key]) => key === 'type')?.[1];
        const stripped =
          keys && type !== 'Buffer' ? stripMarkedPayload(keys, type, normal) : normal;
        const kept = plain ? stripReportedPayload(reported, stripped) : stripped;
        output = {
          value: Object.fromEntries(kept),
          json: value instanceof Map ? {} : Object.fromEntries(json),
          invalid: value instanceof Map ? false : invalid,
        };
      }
      if (!rule) payloadRecords?.push([value, output, cut.has(value)]);
      if (scalars) rule?.scalarSources?.set(output.value as object, scalars);
      output = place(output, indices, listLength);
      remember(value, output, checked);
      return output;
    } finally {
      if ((plain || delivered) && prior) chargePrior(prior.value, before);
      if (ignoreAlias && alias) chargePrior(alias.value, before);
      if (deliveredBudget) budget.left = Math.min(budget.left, deliveredBudget.left);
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
  const resolveRule: ResolveRule = (value, options = {}, limit, depth) => {
    const previous = rule;
    const previousReads = readLive;
    const previousProjection = projection;
    rule = options;
    readLive = undefined;
    recordPayloads();
    const report = reportOf();
    projection =
      !options.useLive &&
      (payloads?.hasPayload || (report instanceof ToolRuleCapture && report.payloads.hasPayload))
        ? {
            snapshots: new WeakMap(),
            layouts: report instanceof ToolRuleCapture ? report.layouts : new WeakMap(),
            copies: new Map(),
          }
        : undefined;
    try {
      const output = limit
        ? root(() => {
            budget = limit;
            return walk(value, '', depth).value;
          })
        : resolve(value);
      if (!projection) return output;
      const origins = new WeakMap<object, object>();
      const stripped = stripShared(output, new Map(), origins, projection.layouts);
      return guardSnapshot(stripped, projection.snapshots, origins, projection.layouts);
    } finally {
      live.clear();
      checkedLive.clear();
      rule = previous;
      readLive = previousReads;
      projection = previousProjection;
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
  const size = (value: unknown, stringAsText = false): number | undefined => {
    if (stringAsText && typeof value === 'string') return Buffer.byteLength(value, 'utf8');
    const exact = exactJsonSize(value, {
      once: readOnce,
      recall,
      serializerOf: findSerializer,
      outputOf,
    });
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
  function capturedGetterValue(owner: object, key: string | number, value: unknown): unknown {
    const shared = (detached ??= new Map<object, unknown>());
    if (!Array.isArray(owner)) {
      const record = stripShared(getterCopies?.get(owner), shared);
      return record !== null && typeof record === 'object' && Object.hasOwn(record, key)
        ? (record as Record<string | number, unknown>)[key]
        : undefined;
    }
    const stripped = stripShared(value, shared);
    return stripped === undefined && value !== undefined ? omittedGetterItem : stripped;
  }
  try {
    const resolved = resolve(value);
    return detach(
      build ? build(resolved, resolve, size, walkFailed, top, resolveRule) : resolved,
    ) as T;
  } finally {
    if (remembered) {
      recordPayloads();
      // One pass: each distinct container is stripped once and reused where it appears; consumers
      // re-walk it with their own budget and depth cap.
      const shared = (detached ??= new Map<object, unknown>());
      let serialized = serializedMemoEntries.get(remembered);
      const save = (output: Resolved, key: object): void => {
        const tool = remembered instanceof ToolRuleCapture ? remembered : undefined;
        if (tool?.held.has(key) && tool.has(key) && !tool.earlier.has(key))
          tool.earlier.set(key, tool.get(key));
        remembered.set(key, stripShared(output.value, shared, undefined, tool?.layouts));
        if (output.serialized) {
          if (!serialized) serializedMemoEntries.set(remembered, (serialized = new WeakSet()));
          serialized.add(key);
        }
      };
      aliases?.forEach(save);
      memo.forEach(save);
      if (depthCuts?.size) {
        let cuts = capturedDepthCuts.get(remembered);
        if (!cuts) capturedDepthCuts.set(remembered, (cuts = new WeakSet()));
        for (const source of depthCuts) if (!remembered.has(source)) cuts.add(source);
      }
      if (nonSerializers?.size) {
        let saved = capturedNonSerializers.get(remembered);
        if (!saved) capturedNonSerializers.set(remembered, (saved = new WeakMap()));
        for (const [source, get] of nonSerializers) saved.set(source, get);
      }
      if (getterReads?.size) {
        let getters = capturedGetters.get(remembered);
        if (!getters) capturedGetters.set(remembered, (getters = new WeakMap()));
        for (const [owner, reads] of getterReads) {
          let previous = getters.get(owner);
          if (!previous) getters.set(owner, (previous = new Map<string | number, GetterRead>()));
          for (const [key, entry] of reads)
            previous.set(key, {
              get: entry.get,
              value: capturedGetterValue(owner, key, entry.value),
            });
        }
      }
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
