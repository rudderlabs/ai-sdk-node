import { types } from 'node:util';
import { Budget } from './normalize.js';

export interface LiveNode {
  readonly live: object;
  opaque?: true;
  edges?: Map<PropertyKey, LiveNode | undefined>;
  length?: number;
}

export interface LiveGraph {
  nodes: Map<object, LiveNode>;
  /** False when a getter, Proxy, Map or Set hid part of the graph, or the budget ran out. */
  complete: boolean;
  cut?: true;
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

/** Snapshots own data edges without running accessors or Proxy traps. */
export function liveGraph(
  roots: readonly unknown[],
  {
    namedArrays,
    data,
    budget = new Budget(),
  }: {
    namedArrays?: boolean;
    data?: Map<string, unknown> | undefined;
    budget?: Budget;
  } = {},
): LiveGraph {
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
  for (const root of roots) node(root);
  // Breadth first, so a deep graph costs no stack. The queue grows as it is read.
  for (const next of queue) {
    const { live } = next;
    const array = Array.isArray(live);
    if (serializes(live)) next.opaque = true;
    const edges = new Map<PropertyKey, LiveNode | undefined>();
    const read = (key: PropertyKey): boolean => {
      if (!budget.take()) {
        graph.cut = true;
        return (graph.complete = false);
      }
      const descriptor = Object.getOwnPropertyDescriptor(live, key);
      if (descriptor && 'value' in descriptor) {
        const value: unknown = descriptor.value;
        const child = node(value);
        if (child || (value !== undefined && !array)) edges.set(key, child);
        if (data && live === roots[0] && typeof key === 'string') data.set(key, value);
      } else if (descriptor) {
        graph.complete = false;
        edges.set(key, undefined);
      }
      return true;
    };
    if (array) {
      for (let i = 0; i < live.length; i++) if (!read(i)) return graph;
      next.length = live.length;
      next.edges = edges;
      if (namedArrays)
        for (const key of Reflect.ownKeys(live)) {
          const index = typeof key === 'string' ? Number(key) : NaN;
          if (
            key === 'length' ||
            (String(index) === key && Number.isInteger(index) && index >= 0 && index < live.length)
          )
            continue;
          if (!read(key)) return graph;
        }
    } else {
      for (const key of Object.keys(live)) if (!read(key)) return graph;
      next.edges = edges;
    }
  }
  return graph;
}

/** Removes only missing keys from a detached copy. `had` limits deletion of delivered keys; null stops it. */
export function withoutDeleted(
  copy: unknown,
  live: LiveNode | undefined,
  had?: (live: object) => ReadonlyMap<PropertyKey, unknown> | null | undefined,
): unknown {
  if (!live || live.opaque || copy === null || typeof copy !== 'object') return copy;
  const before = had?.(live.live);
  if (before === null) return copy;
  if (Array.isArray(copy)) {
    if (live.length === copy.length)
      for (let i = 0; i < copy.length; i++) withoutDeleted(copy[i], live.edges?.get(i), had);
    return copy;
  }
  if (!live.edges || live.length !== undefined) return copy;
  const bag = copy as Record<string, unknown>;
  for (const key of Object.keys(bag)) {
    if (live.edges.has(key)) withoutDeleted(bag[key], live.edges.get(key), had);
    else if (!before || before.has(key)) Reflect.deleteProperty(bag, key);
  }
  return copy;
}
