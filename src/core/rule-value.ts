import { types } from 'node:util';

export const ruleAccessor = Symbol('rule accessor');

export function ruleSerializer(value: object): PropertyDescriptor | undefined {
  for (let owner: object | null = value; owner && owner !== Object.prototype;) {
    if (types.isProxy(owner)) return undefined;
    const descriptor = Object.getOwnPropertyDescriptor(owner, 'toJSON');
    if (descriptor) return descriptor;
    owner = Object.getPrototypeOf(owner) as object | null;
  }
  return undefined;
}

export function plainRuleValue(value: unknown, ignoreSerializer = false): value is object {
  if (value === null || typeof value !== 'object' || types.isProxy(value)) return false;
  const array = Array.isArray(value);
  const prototype: object | null = Object.getPrototypeOf(value) as object | null;
  if (array ? prototype !== Array.prototype : prototype !== Object.prototype && prototype !== null)
    return false;
  if (
    ArrayBuffer.isView(value) ||
    types.isArrayBuffer(value) ||
    types.isMap(value) ||
    types.isSet(value) ||
    types.isBoxedPrimitive(value)
  )
    return false;
  if (ignoreSerializer) return true;
  const descriptor = ruleSerializer(value);
  return !descriptor || ('value' in descriptor && typeof descriptor.value !== 'function');
}

export function ownRuleEntry(value: object, key: string | number): unknown {
  const descriptor = Object.getOwnPropertyDescriptor(value, key);
  return descriptor && 'value' in descriptor ? descriptor.value : undefined;
}
