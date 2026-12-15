import { types } from 'node:util';
import { isDataPlaceholder, MAX_DEPTH, MAX_NODES, stripMapFields } from './normalize.js';

type Plain = string | number | boolean | null;
const nonPlain = Symbol('non-plain');
const isPlain = (value: unknown): value is Plain =>
  value === null ||
  typeof value === 'string' ||
  typeof value === 'number' ||
  typeof value === 'boolean';

export function keyForKey(value: unknown): value is Record<string, unknown> {
  if (!value || typeof value !== 'object' || types.isProxy(value)) return false;
  const proto: unknown = Object.getPrototypeOf(value);
  return (
    (proto === null || proto === Object.prototype) &&
    !Array.isArray(value) &&
    !Object.hasOwn(value, 'toJSON') &&
    (proto === null || !Object.hasOwn(Object.prototype, 'toJSON'))
  );
}

export type MatchesCopy = (original: object, copy: unknown) => boolean;
export type EditCopy = (original: object, copy: unknown, matches: MatchesCopy) => unknown;

/** Compare only data descriptors, and finish comparing before capture can run app serializers. */
export function snapshotRuleEdits(...roots: unknown[]): () => EditCopy | undefined {
  type Before = Plain | typeof nonPlain | Record<string, unknown>;
  const snapshots = new Map<object, Map<string, Before>>();
  let left = MAX_NODES;
  const snapshot = (node: unknown, depth: number): void => {
    if (!left || depth >= MAX_DEPTH || !keyForKey(node) || snapshots.has(node)) return;
    const entries = new Map<string, Before>();
    snapshots.set(node, entries);
    for (const key of Object.keys(node)) {
      if (!left) break;
      left--;
      const descriptor = Object.getOwnPropertyDescriptor(node, key);
      if (!descriptor || !('value' in descriptor)) continue;
      const value: unknown = descriptor.value;
      if (keyForKey(value)) {
        entries.set(key, value);
        snapshot(value, depth + 1);
      } else entries.set(key, isPlain(value) ? value : nonPlain);
    }
  };
  for (const root of roots) snapshot(root, 0);
  return () => {
    const deleted = Symbol('deleted');
    type Change = Plain | typeof deleted | object;
    const edits = new Map<object, Map<string, Change>>();
    let changed = false;
    for (const [node, entries] of snapshots) {
      if (!keyForKey(node)) continue;
      for (const [key, before] of entries) {
        const descriptor = Object.getOwnPropertyDescriptor(node, key);
        if (descriptor?.enumerable && !('value' in descriptor)) continue;
        const value: unknown = descriptor?.value;
        const edit = !descriptor?.enumerable
          ? deleted
          : isPlain(value) && !Object.is(value, before)
            ? typeof value === 'number' && !Number.isFinite(value)
              ? null
              : value
            : typeof before === 'object' && before !== null && value === before
              ? before
              : undefined;
        if (edit === undefined) continue;
        changed ||= edit === deleted || isPlain(edit);
        let map = edits.get(node);
        if (!map) edits.set(node, (map = new Map<string, Change>()));
        map.set(key, edit);
      }
    }
    snapshots.clear();
    if (!changed) return undefined;

    const apply: EditCopy = (node, copy, matches) => {
      const changes = edits.get(node);
      if (!changes || !copy || typeof copy !== 'object' || Array.isArray(copy)) return copy;
      const original = copy as Record<string, unknown>;
      let updated: Record<string, unknown> | undefined;
      let substituted = false;
      for (const [key, change] of changes) {
        const field = Object.getOwnPropertyDescriptor(original, key);
        if (!field) continue;
        if (change === deleted) {
          updated ??= stripMapFields(original);
          if (updated) Reflect.deleteProperty(updated, key);
        } else if (isPlain(change)) {
          updated ??= stripMapFields(original);
          if (!updated) return undefined;
          if (!Object.hasOwn(updated, key) || isDataPlaceholder(updated[key])) continue;
          Object.defineProperty(updated, key, { ...field, value: change });
          substituted = true;
        } else if (field.value && matches(change, field.value)) {
          const child = apply(change, field.value, matches);
          if (child === field.value) continue;
          updated ??= stripMapFields(original);
          if (!updated) return undefined;
          if (!Object.hasOwn(updated, key)) continue;
          if (child === undefined) Reflect.deleteProperty(updated, key);
          else Object.defineProperty(updated, key, { ...field, value: child });
        }
        if (!updated) return undefined;
      }
      return substituted && updated ? stripMapFields(updated) : (updated ?? copy);
    };
    return apply;
  };
}
