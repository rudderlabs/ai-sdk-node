import { types } from 'node:util';
import type { ResolveRule } from '../core/capture-value.js';
import { Budget, MAX_DEPTH, stripBinary } from '../core/normalize.js';
import { ownRuleEntry, plainRuleValue } from '../core/rule-value.js';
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

function entries(value: object, budget: Budget, accessor?: () => void): Map<string, unknown> {
  const data = new Map<string, unknown>();
  const read = (key: string): void => {
    const descriptor = Object.getOwnPropertyDescriptor(value, key);
    if (descriptor && !('value' in descriptor)) accessor?.();
    data.set(key, descriptor?.value);
  };
  if (Array.isArray(value)) {
    data.set('length', value.length);
    for (let index = 0; index < value.length && budget.take(); index++) read(String(index));
  } else {
    for (const key of Object.keys(value)) {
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
  const aliases: object[] = [];
  const budget = new Budget();
  let incomplete = false;
  const visit = (source: unknown, path: Path, underList: boolean): void => {
    if (!plainRuleValue(source)) return;
    const previous = records.get(source);
    if (previous) {
      aliases.push(source);
      return;
    }
    if (path.length >= MAX_DEPTH) {
      budget.cut = true;
      return;
    }
    const before = entries(source, budget, () => {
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
  const markAlias = (source: unknown): void => {
    if (source === null || typeof source !== 'object') return;
    const record = records.get(source);
    if (!record || record.ambiguous) return;
    record.ambiguous = true;
    for (const child of record.before.values()) markAlias(child);
  };
  for (const source of aliases) markAlias(source);

  return {
    freeze(): boolean {
      if (budget.cut) return false;
      const afterBudget = new Budget();
      const save = (source: unknown): void => {
        if (source === null || typeof source !== 'object' || afterBudget.cut) return;
        const record = records.get(source);
        if (!record || record.after) return;
        record.after = plainRuleValue(source)
          ? entries(source, afterBudget)
          : new Map<string, unknown>();
        for (const child of record.before.values()) save(child);
      };
      save(result);
      save(original);
      if (projection) save(value);
      return !afterBudget.cut;
    },
    capture(
      extra: Json,
      delivered: unknown,
      resolve: ResolveRule,
      wireAliases: WeakSet<object>,
    ): unknown {
      const sources = new WeakMap<object, object>();
      const unchangedTree = (source: unknown): boolean => {
        if (source === null || typeof source !== 'object') return true;
        const record = records.get(source);
        if (!record) return true;
        return (
          !record.ambiguous &&
          record.before.size === record.after?.size &&
          [...record.before].every(
            ([key, value]) =>
              record.after?.has(key) &&
              Object.is(value, record.after.get(key)) &&
              unchangedTree(value),
          )
        );
      };
      const origins = new WeakMap<object, object>();
      const live = stripBinary(
        resolve(extra, {
          sources,
          entries: (source) => records.get(source)?.after,
          useLive: (source) => records.has(source) || !wireAliases.has(source),
          replacement: (source, parent, key) => {
            const record = records.get(source);
            if (record && !plainRuleValue(source))
              return {
                value:
                  record.ambiguous || record.underList ? undefined : at(delivered, record.path),
              };
            const owner = parent && records.get(parent);
            if (
              owner?.before.get(key) === source &&
              !ArrayBuffer.isView(source) &&
              !types.isArrayBuffer(source) &&
              !plainRuleValue(source)
            )
              return { value: at(delivered, [...owner.path, key]) };
            return undefined;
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
        const source = sources.get(origins.get(node) ?? node);
        const record = source && records.get(source);
        const target = record && at(delivered, record.path);
        if (source && !record && incomplete) return withheld;
        if (record?.ambiguous || record?.underList) return withheld;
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
          for (const [key, entry] of Object.entries(target)) {
            if (!record.before.has(key) && !record.after?.has(key)) output.push([key, entry]);
          }
        }
        return Object.fromEntries(output);
      };
      const root = sources.get(origins.get(live) ?? live);
      const merged =
        root && records.has(root)
          ? merge(live)
          : Object.fromEntries(
              Object.entries(live)
                .map(([key, value]) => [key, merge(value)] as const)
                .filter(([, value]) => value !== withheld),
            );
      return merged === withheld ? undefined : stripBinary(merged);
    },
  };
}
