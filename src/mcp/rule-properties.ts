import { isDeepStrictEqual, types } from 'node:util';
import { type ResolveRule } from '../core/capture-value.js';
import {
  Budget,
  hasMediaMarker,
  MAX_DEPTH,
  stripBinary,
  stripReportedPayload,
} from '../core/normalize.js';
import { ownRuleEntry, plainRuleValue, ruleAccessor, ruleSerializer } from '../core/rule-value.js';
import { isObject, type Json } from './util.js';

type Path = readonly string[];

interface RecordEntry {
  path: Path;
  underList: boolean;
  ambiguous: boolean;
  before: Map<string, unknown>;
  after?: Map<string, unknown> | null;
}

function sameJson(left: unknown, right: unknown): boolean {
  if (left === right) return true;
  if (Array.isArray(left))
    return (
      Array.isArray(right) &&
      left.length === right.length &&
      left.every((entry, index) => sameJson(entry, right[index]))
    );
  if (!isObject(left) || !isObject(right)) return false;
  const keys = Object.keys(left);
  return (
    keys.length === Object.keys(right).length &&
    keys.every((key) => Object.hasOwn(right, key) && sameJson(left[key], right[key]))
  );
}

function at(value: unknown, path: Path): unknown {
  for (const key of path) {
    if (value === null || typeof value !== 'object' || types.isProxy(value)) return undefined;
    value = ownRuleEntry(value, key);
  }
  return value;
}

function entries(
  value: object,
  budget: Budget,
  envelope: boolean,
  accessor?: () => void,
): Map<string, unknown> {
  const data = new Map<string, unknown>();
  const read = (key: string): void => {
    const descriptor = Object.getOwnPropertyDescriptor(value, key);
    if (descriptor && 'value' in descriptor) data.set(key, descriptor.value);
    else if (descriptor) {
      accessor?.();
      data.set(key, ruleAccessor);
    }
  };
  if (Array.isArray(value)) {
    data.set('length', value.length);
    for (let index = 0; index < value.length && budget.take(); index++) read(String(index));
  } else {
    for (const key of envelope
      ? ['content', 'structuredContent'].filter((key) => Object.hasOwn(value, key))
      : Object.keys(value)) {
      if (!budget.take()) break;
      read(key);
    }
  }
  return data;
}

export function recordHandler(result: unknown, value: unknown, projection: boolean) {
  const records = new WeakMap<object, RecordEntry>();
  const opaque = new WeakMap<object, { path: Path; underList: boolean } | null>();
  const serializers = new WeakMap<object, PropertyDescriptor>();
  const aliases: object[] = [];
  const budget = new Budget();
  let incomplete = false;
  const visit = (source: unknown, path: Path, underList: boolean): void => {
    if (!plainRuleValue(source)) {
      if (source !== null && typeof source === 'object') {
        opaque.set(source, opaque.has(source) ? null : { path, underList });
        const descriptor = ruleSerializer(source);
        if (
          descriptor &&
          (!('value' in descriptor) ||
            (typeof descriptor.value === 'function' &&
              !(types.isDate(source) && descriptor.value === Date.prototype.toJSON)))
        )
          serializers.set(source, descriptor);
      }
      return;
    }
    const previous = records.get(source);
    if (previous) {
      aliases.push(source);
      return;
    }
    if (path.length >= MAX_DEPTH) {
      budget.cut = true;
      return;
    }
    const before = entries(source, budget, path.length === 1 && path[0] === 'result', () => {
      incomplete = true;
    });
    records.set(source, { path, underList, before, ambiguous: false });
    for (const [key, child] of before) {
      if (budget.cut) break;
      visit(child, [...path, key], underList || Array.isArray(source));
    }
  };
  visit(result, ['result'], false);
  if (projection && !budget.cut) visit(value, ['projection'], false);
  const markAlias = (source: unknown): void => {
    if (source === null || typeof source !== 'object') return;
    if (opaque.has(source)) opaque.set(source, null);
    const record = records.get(source);
    if (!record || record.ambiguous) return;
    record.ambiguous = true;
    for (const child of record.before.values()) markAlias(child);
  };
  for (const source of aliases) markAlias(source);
  aliases.length = 0;
  // Every string the record holds, gathered after the rule ran (the string guard in capture()).
  const handlerStrings = new Set<string>();

  return {
    freeze(): boolean {
      if (budget.cut) return false;
      const afterBudget = new Budget();
      const save = (source: unknown): void => {
        if (source === null || typeof source !== 'object' || afterBudget.cut) return;
        const record = records.get(source);
        if (!record || record.after !== undefined) return;
        record.after = plainRuleValue(source)
          ? entries(source, afterBudget, record.path.length === 1 && record.path[0] === 'result')
          : null;
        for (const child of record.before.values()) {
          if (typeof child === 'string') handlerStrings.add(child);
          else save(child);
        }
      };
      save(result);
      if (projection) save(value);
      result = value = undefined;
      return !afterBudget.cut;
    },
    capture(
      extra: Json,
      captureDelivered: (value: unknown, budget: Budget, depth: number) => unknown,
      resolve: ResolveRule,
      wireAliases: WeakSet<object>,
      wireResult: unknown,
      serialized: boolean | undefined,
      deliveredProjection: () => unknown,
    ): unknown {
      const sources = new WeakMap<object, { source: object; delivered?: unknown }>();
      const scalarSources = new WeakMap<object, Map<string, unknown>>();
      const cuts = new WeakSet<object>();
      const origins = new WeakMap<object, object>();
      const deliveredRoots = new Map<boolean, { raw: unknown; captured: unknown }>();
      const deliveredRoot = (projected: boolean): { raw: unknown; captured: unknown } => {
        let root = deliveredRoots.get(projected);
        if (!root) {
          const raw = captureDelivered(
            projected ? deliveredProjection() : wireResult,
            new Budget(),
            0,
          );
          deliveredRoots.set(projected, (root = { raw, captured: stripBinary(raw) }));
        }
        return root;
      };
      const reached = new Set<object>();
      const live = stripBinary(
        resolve(extra, {
          sources,
          scalarSources,
          cuts,
          entries: (source) => records.get(source)?.after ?? undefined,
          useLive: (source) => records.has(source) || !wireAliases.has(source),
          serializerMemo: (source) => {
            if (serialized && wireAliases.has(source) && records.get(source)?.after === null)
              return 'only';
            if (!serializers.has(source)) return undefined;
            const current =
              serialized === false && !wireAliases.has(source) && ruleSerializer(source);
            return current && isDeepStrictEqual(current, serializers.get(source))
              ? 'reuse'
              : 'only';
          },
          changedEntry: (parent, key) => {
            const record = records.get(parent);
            return (
              !!record?.after?.has(key) &&
              (!record.before.has(key) || !Object.is(record.before.get(key), record.after.get(key)))
            );
          },
          delivered: (source, budget, depth, canSerialize) => {
            if (records.has(source)) reached.add(source);
            const placement = records.get(source) ?? (canSerialize && opaque.get(source));
            if (!canSerialize && !records.has(source)) return undefined;
            if (!placement) return opaque.has(source) ? { value: undefined } : undefined;
            const { path } = placement;
            if (serialized === undefined)
              return serializers.has(source) &&
                path[0] === 'result' &&
                at(wireResult, path.slice(1)) === source
                ? { value: undefined, sameCapture: true }
                : { value: undefined };
            const root = deliveredRoot(path[0] === 'projection');
            const relative = path.slice(1);
            const kept = at(root.captured, relative);
            const value = captureDelivered(at(root.raw, relative), budget, depth);
            return {
              value:
                kept === undefined || (budget.cut && Array.isArray(value))
                  ? undefined
                  : stripBinary(value),
            };
          },
        }),
        undefined,
        undefined,
        origins,
      );
      if (!isObject(live)) return live;
      const withheld = Symbol('withheld rule property');
      const provenance = (node: unknown) =>
        node !== null && typeof node === 'object'
          ? sources.get(origins.get(node) ?? node)
          : undefined;
      const intersect = (
        node: unknown,
        source: object,
        target: unknown,
        inList: boolean,
      ): unknown => {
        const record = records.get(source);
        if (record?.ambiguous || (record?.underList && !inList)) return withheld;
        if (serialized !== undefined && !record && !inList && opaque.get(source)?.underList)
          return withheld;
        const afterEntries = record?.after;
        if (!record || !afterEntries)
          return target !== undefined && sameJson(node, target) ? node : withheld;
        const item = (key: string, entry: unknown, delivered: unknown): unknown => {
          const before = record.before.get(key);
          const after = afterEntries.get(key);
          if (before !== null && typeof before === 'object') {
            const child = records.get(before);
            const captured = provenance(entry);
            if (
              before === after &&
              captured?.source === before &&
              child?.after &&
              child.path.length === record.path.length + 1 &&
              child.path.at(-1) === key &&
              record.path.every((part, index) => child.path[index] === part)
            )
              return intersect(entry, before, delivered, inList || Array.isArray(node));
          } else if (
            record.before.has(key) &&
            Object.is(before, after) &&
            Object.is(entry, before)
          ) {
            return delivered;
          }
          return sameJson(entry, delivered) ? entry : withheld;
        };
        if (Array.isArray(node)) {
          if (
            !Array.isArray(target) ||
            node.length !== target.length ||
            node.length !== afterEntries.get('length')
          )
            return withheld;
          const children = node.map((entry, index) => item(String(index), entry, target[index]));
          return children.includes(withheld) ? withheld : children;
        }
        // An undefined value is no key in the captured handler map, so it shares nothing with D.
        const beforeKeys = [...record.before.keys()].filter(
          (key) => record.before.get(key) !== undefined,
        );
        if (
          !isObject(node) ||
          !isObject(target) ||
          (beforeKeys.length > 0 && !beforeKeys.some((key) => Object.hasOwn(target, key)))
        )
          return withheld;
        const output: Array<[string, unknown]> = [];
        for (const [key, entry] of Object.entries(node)) {
          if (!Object.hasOwn(target, key)) continue;
          const child = item(key, entry, target[key]);
          if (child !== withheld) output.push([key, child]);
        }
        if (!cuts.has(source))
          for (const [key, entry] of Object.entries(target))
            if (!record.before.has(key) && !afterEntries.has(key)) output.push([key, entry]);
        return Object.fromEntries(
          stripReportedPayload(
            origins.get(node) ?? node,
            output,
            hasMediaMarker(beforeKeys, record.before.get('type')),
          ),
        );
      };
      const rewrite = (node: unknown, root = false): unknown => {
        if (node === null || typeof node !== 'object') return node;
        const raw = origins.get(node) ?? node;
        const captured = sources.get(raw);
        if (captured) {
          const { source, delivered } = captured;
          if ('delivered' in captured) return intersect(node, source, delivered, false);
          if (incomplete && !root) return withheld;
        }
        const scalars = scalarSources.get(raw);
        const child = (key: string, value: unknown): unknown =>
          scalars?.has(key) && !sameJson(scalars.get(key), value) ? withheld : rewrite(value);
        if (Array.isArray(node)) {
          if (scalars && Array.isArray(raw) && raw.length !== node.length) return withheld;
          return node
            .map((entry, index) => child(String(index), entry))
            .filter((entry) => entry !== withheld);
        }
        const children = Object.entries(node).map(
          ([key, entry]) => [key, child(key, entry)] as const,
        );
        return Object.fromEntries(children.filter(([, entry]) => entry !== withheld));
      };
      const output = rewrite(live, true);
      if (output === withheld) return undefined;
      // String guard: a handler string the client received nowhere, or one the rule deleted or
      // changed in a handler container it returned, is left out wherever the output holds it.
      const blocked = new Set<string>();
      if (handlerStrings.size) {
        const received = new Set<string>();
        const gather = (node: unknown): void => {
          if (typeof node === 'string') received.add(node);
          else if (node !== null && typeof node === 'object')
            for (const child of Object.values(node)) gather(child);
        };
        // A live in-memory reply the SDK couldn't snapshot has no delivered copy: nothing was received.
        if (serialized !== undefined) {
          gather(deliveredRoot(false).captured);
          if (projection) gather(deliveredRoot(true).captured);
        }
        for (const text of handlerStrings) if (!received.has(text)) blocked.add(text);
      }
      const seen = new Set<object>();
      const removed = (entry: unknown): void => {
        if (typeof entry === 'string') blocked.add(entry);
        else if (entry !== null && typeof entry === 'object' && !seen.has(entry)) {
          seen.add(entry);
          for (const child of records.get(entry)?.before.values() ?? []) removed(child);
        }
      };
      for (const source of reached) {
        const record = records.get(source);
        if (record?.after)
          for (const [key, entry] of record.before)
            if (!record.after.has(key) || !Object.is(record.after.get(key), entry)) removed(entry);
      }
      if (!blocked.size) return output;
      const guard = (node: unknown): unknown => {
        if (typeof node === 'string') return blocked.has(node) ? withheld : node;
        if (node === null || typeof node !== 'object') return node;
        if (Array.isArray(node)) return node.map(guard).filter((entry) => entry !== withheld);
        return Object.fromEntries(
          Object.entries(node)
            .map(([key, entry]) => [key, guard(entry)] as const)
            .filter(([, entry]) => entry !== withheld),
        );
      };
      return guard(output);
    },
  };
}
