import { types } from 'node:util';
import { Budget } from './normalize.js';

/** One live array or object: the keys it has and the containers they hold. */
export interface LiveNode {
  readonly live: object;
  /** It has a serializer (`toJSON`), so its captured copy is not its own keys. */
  opaque?: true;
  /** An object's own enumerable keys that are set, each with its container if it holds one. */
  keys?: Map<string, LiveNode | undefined>;
  /** An array's containers by index. */
  items?: Array<LiveNode | undefined>;
  /** Containers held by non-index array properties, which are not written. */
  unwritten?: LiveNode[];
}

export interface LiveGraph {
  /** Each array and object reached, by identity. One the budget did not reach has no keys or items. */
  nodes: Map<object, LiveNode>;
  /** False when a getter, Proxy, Map or Set hid part of the graph, or the budget ran out. */
  complete: boolean;
}

/** Whether capture would call a serializer of `value`. A Proxy in its prototype chain is not asked. */
export function serializes(value: object): boolean {
  for (
    let owner: object | null = value;
    owner && owner !== Object.prototype;
    owner = Object.getPrototypeOf(owner) as object | null
  ) {
    if (types.isProxy(owner)) return true;
    const descriptor = Object.getOwnPropertyDescriptor(owner, 'toJSON');
    if (descriptor)
      return !Object.hasOwn(descriptor, 'value') || typeof descriptor.value === 'function';
  }
  return false;
}

/**
 * The arrays and objects `roots` reach through own data properties, with the keys each has now.
 * Runs no app code: an accessor counts as a key that is set and is not read, and a Proxy, Map or
 * Set is not entered. Each key and index counts against `budget`.
 */
export function liveGraph(roots: readonly unknown[], budget = new Budget()): LiveGraph {
  const graph: LiveGraph = { nodes: new Map(), complete: true };
  const queue: LiveNode[] = [];
  const node = (value: unknown): LiveNode | undefined => {
    if (value === null || typeof value !== 'object') return undefined;
    const known = graph.nodes.get(value);
    if (known) return known;
    if (types.isProxy(value) || types.isMap(value) || types.isSet(value)) {
      graph.complete = false;
      return undefined;
    }
    // JSON writes these as one value.
    if (ArrayBuffer.isView(value) || types.isAnyArrayBuffer(value) || types.isBoxedPrimitive(value))
      return undefined;
    const added: LiveNode = { live: value };
    graph.nodes.set(value, added);
    queue.push(added);
    return added;
  };
  const held = (owner: object, key: PropertyKey): LiveNode | undefined | null => {
    const descriptor = Object.getOwnPropertyDescriptor(owner, key);
    // A hole or a key set to undefined is not there, as in JSON.
    if (!descriptor || ('value' in descriptor && descriptor.value === undefined)) return null;
    if ('value' in descriptor) return node(descriptor.value);
    graph.complete = false;
    return undefined;
  };
  const spend = (): boolean => {
    if (budget.take()) return true;
    graph.complete = false;
    return false;
  };
  for (const root of roots) node(root);
  // Breadth first, so a deep graph costs no stack. The queue grows as it is read.
  for (const next of queue) {
    const { live } = next;
    if (serializes(live)) next.opaque = true;
    if (Array.isArray(live)) {
      const items: Array<LiveNode | undefined> = [];
      for (let i = 0; i < live.length; i++) {
        if (!spend()) return graph;
        items.push(held(live, i) ?? undefined);
      }
      next.items = items;
      for (const key of Reflect.ownKeys(live)) {
        const index = typeof key === 'string' ? Number(key) : NaN;
        if (
          key === 'length' ||
          (Number.isInteger(index) && index >= 0 && index < items.length && String(index) === key)
        )
          continue;
        if (!spend()) return graph;
        const child = held(live, key);
        if (child) (next.unwritten ??= []).push(child);
      }
    } else {
      const keys = new Map<string, LiveNode | undefined>();
      for (const key of Object.keys(live)) {
        if (!spend()) return graph;
        const child = held(live, key);
        if (child !== null) keys.set(key, child);
      }
      next.keys = keys;
    }
  }
  return graph;
}

/**
 * Removes from `copy` the object keys the rule deleted: those `live` no longer has. Only removes,
 * so the result never holds more than `copy`. Stops, leaving the copy as it is, at a serializer's
 * output, a scalar, a type mismatch and an array of another length. `had` names the keys a live
 * object had before the rule ran, when its copy may hold keys it never had. `null` stops the walk
 * at a delivered serializer's output.
 *
 * Changes `copy` in place: pass a tree nothing else holds (`stripBinary` returns one).
 */
export function withoutDeleted(
  copy: unknown,
  live: LiveNode | undefined,
  had?: (live: object) => ReadonlyMap<string, unknown> | null | undefined,
): unknown {
  if (!live || live.opaque || copy === null || typeof copy !== 'object') return copy;
  const before = had?.(live.live);
  if (before === null) return copy;
  if (Array.isArray(copy)) {
    if (live.items?.length === copy.length)
      for (let i = 0; i < copy.length; i++) withoutDeleted(copy[i], live.items[i], had);
    return copy;
  }
  if (!live.keys) return copy;
  const bag = copy as Record<string, unknown>;
  for (const key of Object.keys(bag)) {
    if (live.keys.has(key)) withoutDeleted(bag[key], live.keys.get(key), had);
    else if (!before || before.has(key)) Reflect.deleteProperty(bag, key);
  }
  return copy;
}
