import { types } from 'node:util';
import { type ResolveRule, type RuleWalk } from '../core/capture-value.js';
import {
  Budget,
  dataUriRestriction,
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
  listLength: number | undefined;
  ambiguous: boolean;
  before: Map<string, unknown>;
  after?: Map<string, unknown> | null;
}

class Identity {
  record?: RecordEntry;
  opaque?: { path: Path; underList: boolean } | null;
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
  const arrayValue = Array.isArray(value);
  const nonObjectValue = !isObject(value);
  const projectionPath = ['projection'];
  const identities = new WeakMap<object, Identity>();
  const recordOf = (source: object): RecordEntry | undefined => identities.get(source)?.record;
  const tokenOf = (entry: object): Identity => {
    let token = identities.get(entry);
    if (!token) identities.set(entry, (token = new Identity()));
    return token;
  };
  const identity = (entry: unknown): unknown => {
    if ((entry === null || typeof entry !== 'object') && typeof entry !== 'function') return entry;
    return tokenOf(entry);
  };
  const descriptorIdentity = (
    descriptor: Omit<PropertyDescriptor, 'get' | 'set'> & { get?: unknown; set?: unknown },
  ): unknown[] => [
    descriptor.configurable,
    descriptor.enumerable,
    descriptor.writable,
    identity(descriptor.value),
    identity(descriptor.get),
    identity(descriptor.set),
  ];
  const serializers = new WeakMap<object, unknown[]>();
  const aliases: Identity[] = [];
  const budget = new Budget();
  const handlerStrings = new Set<string>();
  let incomplete = false;
  const visit = (source: unknown, path: Path, underList: boolean, listLength?: number): void => {
    if (!plainRuleValue(source)) {
      if (source !== null && typeof source === 'object') {
        const token = tokenOf(source);
        token.opaque = token.opaque === undefined ? { path, underList } : null;
        const descriptor = ruleSerializer(source);
        if (
          descriptor &&
          (!('value' in descriptor) ||
            (typeof descriptor.value === 'function' &&
              !(types.isDate(source) && descriptor.value === Date.prototype.toJSON)))
        )
          serializers.set(source, descriptorIdentity(descriptor));
      }
      return;
    }
    const token = tokenOf(source);
    const previous = token.record;
    if (previous) {
      aliases.push(token);
      return;
    }
    if (path.length >= MAX_DEPTH) {
      budget.cut = true;
      return;
    }
    const children = entries(source, budget, path.length === 1 && path[0] === 'result', () => {
      incomplete = true;
    });
    const before = new Map<string, unknown>();
    token.record = { path, underList, listLength, before, ambiguous: false };
    for (const [key, child] of children) {
      before.set(key, identity(child));
      if (typeof child === 'string') handlerStrings.add(child);
      if (budget.cut) break;
      visit(
        child,
        [...path, key],
        underList || Array.isArray(source),
        Array.isArray(source) ? source.length : undefined,
      );
    }
  };
  const opaqueProjection =
    (arrayValue || types.isProxy(value)) &&
    !plainRuleValue(value) &&
    value !== null &&
    typeof value === 'object'
      ? tokenOf(value)
      : undefined;
  visit(result, ['result'], false);
  const independentArray = !projection && arrayValue && plainRuleValue(value) && !recordOf(value);
  projection ||= independentArray;
  if (projection && !budget.cut) visit(value, projectionPath, false);
  const markAlias = (source: unknown): void => {
    if (!(source instanceof Identity)) return;
    if (source.opaque !== undefined) source.opaque = null;
    const record = source.record;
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
        const record = recordOf(source);
        if (!record || record.after !== undefined) return;
        const snapshot = entries(
          source,
          afterBudget,
          record.path.length === 1 && record.path[0] === 'result',
        );
        record.after = plainRuleValue(source) ? snapshot : null;
        for (const child of snapshot.values()) save(child);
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
      hasDelivery: boolean,
    ): unknown {
      if (arrayValue && types.isProxy(extra)) return undefined;
      if (arrayValue && hasDelivery) extra = Object.fromEntries(Object.entries(extra));
      const sources = new WeakMap<object, { source: object; delivered?: unknown }>();
      const scalarSources = new WeakMap<object, Map<string, unknown>>();
      const verifiedStrings = new WeakMap<object, Set<string>>();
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
      const receiverBudget = new Budget();
      const captureLive = () =>
        stripBinary(
          resolve(extra, {
            sources,
            scalarSources,
            cuts,
            entries: (source) => recordOf(source)?.after ?? undefined,
            replacement: (source, budget, depth) => {
              if (!opaqueProjection || identities.get(source) !== opaqueProjection)
                return undefined;
              const { raw, captured } = deliveredRoot(true);
              const paired =
                captured !== null &&
                typeof captured === 'object' &&
                Array.isArray(captured) === arrayValue;
              const delivered = paired ? captureDelivered(raw, budget, depth) : undefined;
              return { value: budget.cut ? undefined : stripBinary(delivered) };
            },
            useLive: (source) => !!recordOf(source) || !wireAliases.has(source),
            serializerMemo: (source) => {
              if (serialized && wireAliases.has(source) && recordOf(source)?.after === null)
                return 'only';
              const prior = serializers.get(source);
              if (!prior) return undefined;
              const current =
                serialized === false && !wireAliases.has(source) && ruleSerializer(source);
              return current &&
                descriptorIdentity(current).every((entry, index) => Object.is(entry, prior[index]))
                ? 'reuse'
                : 'only';
            },
            serializerReceiver: detachReceiver,
            changedEntry: (parent, key) => {
              const record = recordOf(parent);
              return (
                !!record?.after?.has(key) &&
                (!record.before.has(key) ||
                  !Object.is(record.before.get(key), identity(record.after.get(key))))
              );
            },
            delivered: (source, budget, depth, canSerialize) => {
              const record = recordOf(source);
              if (record) reached.add(source);
              const opaque = identities.get(source)?.opaque;
              const placement = record ?? (canSerialize && opaque);
              if (!canSerialize && !record) return undefined;
              if (!placement) return opaque !== undefined ? { value: undefined } : undefined;
              const { path } = placement;
              if (serialized === undefined && !(independentArray && path[0] === 'projection'))
                return serializers.has(source) &&
                  path[0] === 'result' &&
                  at(wireResult, path.slice(1)) === source
                  ? { value: undefined, sameCapture: true }
                  : { value: undefined };
              const root = deliveredRoot(path[0] === 'projection');
              const relative = path.slice(1);
              let kept = root.captured;
              let rawParent = root.raw;
              for (const key of relative) {
                if (
                  Array.isArray(rawParent) &&
                  (!Array.isArray(kept) || rawParent.length !== kept.length)
                ) {
                  kept = undefined;
                  break;
                }
                kept = at(kept, [key]);
                rawParent = at(rawParent, [key]);
              }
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
      const withheld = Symbol('withheld rule property');
      const keptPrefix = (children: unknown[]): unknown[] => {
        const firstWithheld = children.indexOf(withheld);
        return firstWithheld === -1 ? children : children.slice(0, firstWithheld);
      };
      const verifiable = (source: object): boolean => {
        const record = recordOf(source);
        if (!record?.after || record.ambiguous || !plainRuleValue(source)) return false;
        for (const [key, entry] of record.after) {
          if (entry !== null && typeof entry === 'object') {
            if (record.before.get(key) !== identity(entry) || !verifiable(entry)) return false;
          } else if (
            typeof entry === 'function' ||
            typeof entry === 'symbol' ||
            typeof entry === 'bigint'
          ) {
            return false;
          }
        }
        return true;
      };
      const provenance = (node: unknown) =>
        node !== null && typeof node === 'object'
          ? sources.get(origins.get(node) ?? node)
          : undefined;
      const independentlyProjected = (source: object): boolean =>
        independentArray && recordOf(source)?.path[0] === projectionPath[0];
      const directlySelected = (key: string | undefined, source: object): boolean =>
        hasDelivery && key !== undefined && ownRuleEntry(extra, key) === source;
      const intersect = (
        node: unknown,
        source: object,
        target: unknown,
        inList: boolean,
        substitute: boolean,
        capturedPath = wireAliases.has(source),
      ): unknown => {
        const record = recordOf(source);
        if (record?.ambiguous) return withheld;
        if (record?.underList && !inList) {
          if (!sameJson(node, target)) return withheld;
          substitute = false;
        }
        if (
          serialized !== undefined &&
          !record &&
          !inList &&
          identities.get(source)?.opaque?.underList
        )
          return withheld;
        const afterEntries = record?.after;
        if (!record || !afterEntries)
          return target !== undefined && sameJson(node, target) ? node : withheld;
        const item = (key: string, entry: unknown, delivered: unknown): unknown => {
          const before = record.before.get(key);
          const after = afterEntries.get(key);
          const uri = dataUriRestriction(before);
          if (uri?.payload && entry === after && after === uri.payload)
            return capturedPath && delivered === uri.preview ? delivered : withheld;
          if (before instanceof Identity) {
            const child = before.record;
            const captured = provenance(entry);
            if (
              captured &&
              before === identity(after) &&
              captured.source === after &&
              child?.after &&
              child.path.length === record.path.length + 1 &&
              child.path.at(-1) === key &&
              record.path.every((part, index) => child.path[index] === part)
            )
              return intersect(
                entry,
                captured.source,
                delivered,
                inList || Array.isArray(node),
                substitute,
                capturedPath || wireAliases.has(captured.source),
              );
          } else if (
            record.before.has(key) &&
            Object.is(before, after) &&
            Object.is(entry, before)
          ) {
            return substitute || sameJson(entry, delivered) ? delivered : withheld;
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
        let verified: Set<string> | undefined;
        for (const [key, entry] of Object.entries(node)) {
          if (!Object.hasOwn(target, key)) continue;
          const child = item(key, entry, target[key]);
          if (child !== withheld) output.push([key, child]);
          if (
            typeof child === 'string' &&
            child === entry &&
            child === record.before.get(key) &&
            child === afterEntries.get(key)
          )
            (verified ??= new Set()).add(key);
        }
        if (substitute && !cuts.has(source))
          for (const [key, entry] of Object.entries(target))
            if (!record.before.has(key) && !afterEntries.has(key)) output.push([key, entry]);
        const merged = Object.fromEntries(
          stripReportedPayload(
            origins.get(node) ?? node,
            output,
            hasMediaMarker(beforeKeys, record.before.get('type')),
          ),
        );
        if (verified) verifiedStrings.set(merged, verified);
        return merged;
      };
      const rewrite = (
        node: unknown,
        depth = 0,
        rootKey?: string,
        index?: string,
        length?: number,
      ): unknown => {
        if (node === null || typeof node !== 'object') return node;
        const raw = origins.get(node) ?? node;
        const captured = sources.get(raw);
        if (captured) {
          const { source, delivered } = captured;
          if ('delivered' in captured) {
            const record = recordOf(source);
            const deliveredList =
              length !== undefined && length === record?.listLength && index === record.path.at(-1)
                ? at(
                    deliveredRoot(record.path[0] === 'projection').captured,
                    record.path.slice(1, -1),
                  )
                : undefined;
            const copyItem = Array.isArray(deliveredList) && deliveredList.length === length;
            return intersect(
              node,
              source,
              delivered,
              copyItem,
              !copyItem && (!independentlyProjected(source) || directlySelected(rootKey, source)),
            );
          }
          if (incomplete && depth !== 0) return withheld;
        }
        const scalars = scalarSources.get(raw);
        const child = (key: string, value: unknown, length?: number): unknown =>
          scalars?.has(key) && !sameJson(scalars.get(key), value)
            ? withheld
            : rewrite(value, depth + 1, depth === 0 ? key : undefined, key, length);
        if (Array.isArray(node)) {
          if (scalars && Array.isArray(raw) && raw.length !== node.length) return withheld;
          return keptPrefix(node.map((entry, index) => child(String(index), entry, node.length)));
        }
        const children = Object.entries(node).map(
          ([key, entry]) => [key, child(key, entry)] as const,
        );
        return Object.fromEntries(children.filter(([, entry]) => entry !== withheld));
      };
      // String guard: a handler string the client received nowhere, or one the rule deleted or
      // changed in a handler container it returned, is left out unless verified at its own path.
      const blockedStrings = (): Set<string> => {
        const blocked = new Set<string>();
        if (handlerStrings.size) {
          const received = new Set<string>();
          const gather = (node: unknown): void => {
            if (typeof node === 'string') received.add(node);
            else if (node !== null && typeof node === 'object')
              for (const child of Object.values(node)) gather(child);
          };
          // A live in-memory reply the SDK couldn't snapshot has no delivered copy: nothing was received.
          if (serialized !== undefined) gather(deliveredRoot(false).captured);
          if (projection && (serialized !== undefined || independentArray))
            gather(deliveredRoot(true).captured);
          for (const text of handlerStrings) {
            if (received.has(text)) continue;
            blocked.add(text);
            const payload = dataUriRestriction(text)?.payload;
            if (payload) blocked.add(payload);
          }
        }
        const seen = new Set<object>();
        const removed = (entry: unknown): void => {
          if (typeof entry === 'string') blocked.add(entry);
          else if (entry instanceof Identity && !seen.has(entry)) {
            seen.add(entry);
            for (const child of entry.record?.before.values() ?? []) removed(child);
          }
        };
        for (const source of reached) {
          const record = recordOf(source);
          if (record?.after)
            for (const [key, entry] of record.before)
              if (!record.after.has(key) || !Object.is(identity(record.after.get(key)), entry))
                removed(entry);
        }
        return blocked;
      };
      const guard = (node: unknown, blocked: Set<string>): unknown => {
        if (typeof node === 'string') return blocked.has(node) ? withheld : node;
        if (node === null || typeof node !== 'object') return node;
        if (Array.isArray(node)) return keptPrefix(node.map((entry) => guard(entry, blocked)));
        const verified = verifiedStrings.get(node);
        return Object.fromEntries(
          Object.entries(node)
            .map(
              ([key, entry]) => [key, verified?.has(key) ? entry : guard(entry, blocked)] as const,
            )
            .filter(([, entry]) => entry !== withheld),
        );
      };
      const detachReceiver: NonNullable<RuleWalk['serializerReceiver']> = (
        source,
        captureEntry,
      ) => {
        const active = new WeakSet<object>();
        const cyclic = new WeakSet<object>();
        const copies = new WeakMap<object, object>();
        const receiverRecord = recordOf(source);
        const detach = (entry: object, key: string, depth: number): object | undefined => {
          const token = entry === source ? undefined : identities.get(entry);
          if (opaqueProjection && token === opaqueProjection) {
            const captured = captureEntry(key, entry, depth);
            return captured !== null && typeof captured === 'object' ? captured : undefined;
          }
          if (types.isProxy(entry) || depth >= MAX_DEPTH) return undefined;
          if (active.has(entry)) {
            cyclic.add(entry);
            return entry;
          }
          const copy = copies.get(entry);
          if (copy) return copy;
          if (token?.record) {
            if (!verifiable(entry)) return undefined;
            const node = stripBinary(
              captureEntry(key, entry, depth),
              undefined,
              undefined,
              origins,
            );
            const captured = provenance(node);
            if (captured?.source !== entry || !('delivered' in captured)) return undefined;
            const originalChild = depth === 1 && receiverRecord?.before.get(key) === token;
            const merged = intersect(
              node,
              entry,
              captured.delivered,
              originalChild,
              !independentlyProjected(entry) ||
                (source === extra && depth === 1 && directlySelected(key, entry)),
            );
            if (merged === withheld) return undefined;
            const detached = guard(merged, blockedStrings()) as object;
            copies.set(entry, detached);
            return detached;
          }
          if (token?.opaque !== undefined) return undefined;
          active.add(entry);
          const descriptors: Array<[PropertyKey, PropertyDescriptor]> = [];
          let changed = false;
          let accessor = false;
          for (const property of Reflect.ownKeys(entry)) {
            if (!receiverBudget.take()) return undefined;
            const descriptor = Object.getOwnPropertyDescriptor(entry, property);
            if (!descriptor) return undefined;
            descriptors.push([property, descriptor]);
            if (!('value' in descriptor)) {
              if (nonObjectValue) return undefined;
              accessor = true;
            }
            if (entry === source && property === 'toJSON' && serializers.has(source)) continue;
            const child: unknown = descriptor.value;
            if ((child === null || typeof child !== 'object') && typeof child !== 'function')
              continue;
            const detached = detach(child, String(property), depth + 1);
            if (!detached) return undefined;
            if (detached !== child) {
              descriptor.value = detached;
              changed = true;
            }
          }
          const prototype = Object.getPrototypeOf(entry) as object | null;
          if (
            nonObjectValue &&
            prototype &&
            prototype !== Object.prototype &&
            prototype !== Array.prototype &&
            prototype !== Function.prototype &&
            detach(prototype, '', depth + 1) !== prototype
          )
            return undefined;
          active.delete(entry);
          if (!changed) {
            copies.set(entry, entry);
            return entry;
          }
          const nestedSerializer = entry !== source && ruleSerializer(entry);
          if (
            accessor ||
            cyclic.has(entry) ||
            typeof entry === 'function' ||
            (nestedSerializer &&
              (!('value' in nestedSerializer) || typeof nestedSerializer.value === 'function'))
          )
            return undefined;
          const receiver = Object.defineProperties(
            Array.isArray(entry)
              ? (Object.setPrototypeOf([], prototype) as object)
              : (Object.create(prototype) as object),
            Object.fromEntries(descriptors),
          );
          copies.set(entry, receiver);
          return receiver;
        };
        return detach(source, '', 0);
      };
      const live = captureLive();
      if (!isObject(live)) return live;
      const output = rewrite(live);
      if (output === withheld) return undefined;
      const blocked = blockedStrings();
      return blocked.size ? guard(output, blocked) : output;
    },
  };
}
