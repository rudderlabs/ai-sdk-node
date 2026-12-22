import { types } from 'node:util';

export function plainRuleValue(value: unknown): value is object {
  if (value === null || typeof value !== 'object' || types.isProxy(value)) return false;
  let owner: object | null = value;
  const array = Array.isArray(value);
  const prototype: object | null = Object.getPrototypeOf(value) as object | null;
  if (!array && prototype !== Object.prototype && prototype !== null) return false;
  if (
    ArrayBuffer.isView(value) ||
    types.isArrayBuffer(value) ||
    types.isMap(value) ||
    types.isSet(value) ||
    types.isBoxedPrimitive(value)
  )
    return false;
  while (owner && owner !== Object.prototype) {
    if (types.isProxy(owner) || Object.hasOwn(owner, 'toJSON')) return false;
    owner = Object.getPrototypeOf(owner) as object | null;
  }
  return true;
}

export function ownRuleEntry(value: object, key: string | number): unknown {
  const descriptor = Object.getOwnPropertyDescriptor(value, key);
  return descriptor && 'value' in descriptor ? descriptor.value : undefined;
}
