import { types } from 'node:util';
import { hasSerializer, type ResolveRule } from '../core/capture-value.js';
import {
  Budget,
  isByte,
  MAX_DEPTH,
  stripBinary,
  stripReportedMarkers,
  stripReportedPayload,
} from '../core/normalize.js';
import { ownRuleEntry, plainRuleValue, ruleAccessor } from '../core/rule-value.js';
import { isObject, type Json } from './util.js';

type Path = readonly string[];

interface RecordEntry {
  path: Path;
  underList: boolean;
  ambiguous: boolean;
  before: Map<string, unknown>;
  after?: Map<string, unknown>;
}

function at(value: unknown, path: Path): unknown {
  for (const key of path) {
    if (value === null || typeof value !== 'object') return undefined;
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

export function recordHandler(
  result: unknown,
  value: unknown,
  projection: boolean,
  original: unknown,
) {
  const records = new WeakMap<object, RecordEntry>();
  const opaque = new WeakMap<object, Path | null>();
  const aliases: object[] = [];
  const budget = new Budget();
  let incomplete = false;
  const visit = (source: unknown, path: Path, underList: boolean): void => {
    if (!plainRuleValue(source)) {
      if (source !== null && typeof source === 'object')
        opaque.set(source, opaque.has(source) ? null : path);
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
  if (original !== result && !budget.cut) visit(original, ['result'], false);
  if (projection && !budget.cut) visit(value, ['projection'], false);
  const callbackListPath =
    plainRuleValue(value) && Array.isArray(value) ? records.get(value)?.path : undefined;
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

  return {
    freeze(): boolean {
      if (budget.cut) return false;
      const afterBudget = new Budget();
      const save = (source: unknown): void => {
        if (source === null || typeof source !== 'object' || afterBudget.cut) return;
        const record = records.get(source);
        if (!record || record.after) return;
        record.after = plainRuleValue(source)
          ? entries(source, afterBudget, record.path.length === 1 && record.path[0] === 'result')
          : new Map<string, unknown>();
        for (const child of record.before.values()) save(child);
      };
      save(result);
      save(original);
      if (projection) save(value);
      result = original = value = undefined;
      return !afterBudget.cut;
    },
    capture(
      extra: Json,
      captureDelivered: (value: unknown, budget: Budget, depth: number) => unknown,
      resolve: ResolveRule,
      wireAliases: WeakSet<object>,
      snapshot: unknown,
      deliveredProjection: () => unknown,
    ): unknown {
      const sources = new WeakMap<object, { source: object; delivered: unknown }>();
      const cuts = new WeakSet<object>();
      const rawDelivered = (path: Path): unknown =>
        at(path[0] === 'projection' ? deliveredProjection() : snapshot, path.slice(1));
      const changedEntry = (parent: object, key: string): boolean => {
        const record = records.get(parent);
        return (
          !!record?.after?.has(key) &&
          (!record.before.has(key) || !Object.is(record.before.get(key), record.after.get(key)))
        );
      };
      const unchangedTree = (source: unknown): boolean => {
        if (source === null || typeof source !== 'object') return true;
        const record = records.get(source);
        if (!record) return true;
        return (
          !record.ambiguous &&
          !cuts.has(source) &&
          record.before.size === record.after?.size &&
          [...record.before].every(
            ([key, value]) =>
              value !== ruleAccessor &&
              record.after?.has(key) &&
              Object.is(value, record.after.get(key)) &&
              unchangedTree(value),
          )
        );
      };
      const origins = new WeakMap<object, object>();
      let readSerialized: (source: object) => { value: unknown } | undefined = () => undefined;
      const live = stripBinary(
        resolve(extra, {
          sources,
          cuts,
          entries: (source) => records.get(source)?.after,
          useLive: (source) => records.has(source) || !wireAliases.has(source),
          changedEntry,
          delivered: (source, budget, depth) => {
            const path = records.get(source)?.path;
            if (!path) return undefined;
            return captureDelivered(
              path === callbackListPath ? deliveredProjection() : rawDelivered(path),
              budget,
              depth,
            );
          },
          readSerialized: (read) => {
            readSerialized = read;
          },
          replacement: (source, parent, key, budget, depth) => {
            const record = records.get(source);
            const moved = parent && changedEntry(parent, key);
            const path =
              moved && record
                ? record.ambiguous || record.underList
                  ? null
                  : record.path
                : moved ||
                    wireAliases.has(source) ||
                    (parent && records.has(parent)) ||
                    (snapshot !== undefined &&
                      opaque.has(source) &&
                      !types.isProxy(source) &&
                      hasSerializer(source))
                  ? opaque.get(source)
                  : undefined;
            if (!path && record && Array.isArray(source) && !plainRuleValue(source))
              return { value: undefined };
            return path === undefined
              ? undefined
              : {
                  value: path ? captureDelivered(rawDelivered(path), budget, depth) : undefined,
                };
          },
        }),
        undefined,
        undefined,
        origins,
      );
      if (!isObject(live)) return live;
      const withheld = Symbol('withheld rule property');
      const preservesDrops = (node: unknown, target: unknown): boolean => {
        if (node === null || typeof node !== 'object') return true;
        const raw = origins.get(node);
        if (Array.isArray(node) && Array.isArray(raw)) {
          if (Array.isArray(target) && raw.length !== node.length && target.length !== node.length)
            return false;
          return node.every((child, index) =>
            preservesDrops(child, Array.isArray(target) ? target[index] : undefined),
          );
        }
        if (!isObject(node) || !isObject(raw) || !isObject(target)) return true;
        return Object.entries(raw).every(([key, entry]) => {
          if (!Object.hasOwn(target, key)) return true;
          if (!Object.hasOwn(node, key)) return false;
          if (typeof entry === 'string' && node[key] !== entry && node[key] !== target[key])
            return false;
          return preservesDrops(node[key], target[key]);
        });
      };
      const merge = (node: unknown): unknown => {
        if (node === null || typeof node !== 'object') return node;
        const captured = sources.get(origins.get(node) ?? node);
        const source = captured?.source;
        const record = source && records.get(source);
        if (source && !record && incomplete) return withheld;
        if (record?.ambiguous || record?.underList) return withheld;
        const target = captured?.delivered;
        if (Array.isArray(node)) {
          if (record)
            return Array.isArray(target) && unchangedTree(source) && preservesDrops(node, target)
              ? target
              : withheld;
          const children = node.map(merge);
          return children.includes(withheld) ? withheld : children;
        }
        const output: Array<[string, unknown]> = [];
        if (
          record &&
          (!isObject(target) ||
            ![...record.before.keys()].some((key) => Object.hasOwn(target, key)))
        )
          return withheld;
        for (const [key, entry] of Object.entries(node)) {
          if (record?.after?.get(key) === ruleAccessor) continue;
          let child = merge(entry);
          if (
            isObject(target) &&
            record?.before.has(key) &&
            Object.is(record.before.get(key), record.after?.get(key))
          ) {
            if (!Object.hasOwn(target, key)) continue;
            if (Object.is(entry, record.before.get(key))) child = target[key];
          }
          if (child === withheld) return withheld;
          output.push([key, child]);
        }
        if (record && isObject(target)) {
          if (!source || !cuts.has(source))
            for (const [key, entry] of Object.entries(target)) {
              if (!record.before.has(key) && !record.after?.has(key)) output.push([key, entry]);
            }
          const normalized = (marker: unknown): unknown => {
            if (marker === ruleAccessor) return 'image';
            if (types.isStringObject(marker)) return String.prototype.valueOf.call(marker);
            if (types.isNumberObject(marker)) return Number.prototype.valueOf.call(marker);
            if (marker === null || typeof marker !== 'object')
              return typeof marker === 'function' || typeof marker === 'symbol'
                ? undefined
                : marker;
            const serialized = readSerialized(marker);
            return serialized ? serialized.value : opaque.has(marker) ? 'image' : marker;
          };
          const marker = normalized(record.before.get('type'));
          const data = record.before.get('data');
          const list =
            marker === 'Buffer' && Array.isArray(data) ? records.get(data)?.before : undefined;
          let buffer = marker === 'Buffer' && list?.size === Number(list?.get('length')) + 1;
          if (buffer && list)
            for (const [key, value] of list)
              if (key !== 'length' && !isByte(normalized(value))) {
                buffer = false;
                break;
              }
          return Object.fromEntries(
            stripReportedPayload(
              target,
              stripReportedMarkers(
                (key) => normalized(record.before.get(key)) !== undefined,
                marker,
                buffer,
                output,
              ),
            ),
          );
        }
        return Object.fromEntries(output);
      };
      const root = sources.get(origins.get(live) ?? live)?.source;
      const merged =
        root && records.has(root)
          ? merge(live)
          : Object.fromEntries(
              Object.entries(live)
                .map(([key, value]) => {
                  if (root !== extra && !types.isProxy(extra)) {
                    const descriptor = Object.getOwnPropertyDescriptor(extra, key);
                    if (descriptor && !('value' in descriptor)) return [key, withheld] as const;
                  }
                  return [key, merge(value)] as const;
                })
                .filter(([, value]) => value !== withheld),
            );
      return merged === withheld ? undefined : stripBinary(merged);
    },
  };
}
