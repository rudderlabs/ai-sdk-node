import { expect, it } from 'vitest';
import { captureValue } from '../src/core/capture-value.ts';

it.each([
  'text',
  { text: 'é' },
  Buffer.from('abc'),
  new Uint8Array([1, 2]),
  new DataView(new ArrayBuffer(4)),
  new ArrayBuffer(4),
  new Map([['value', 1]]),
  new Set([1]),
  [undefined, () => {}, Symbol('x')],
  { bigint: 1n },
])('keeps base JSON sizes without serializers: %s', (value) => {
  let expected: number | undefined;
  try {
    expected = Buffer.byteLength(typeof value === 'string' ? value : JSON.stringify(value));
  } catch {
    /* base cannot measure bigint */
  }
  const size = captureValue(value, (_resolved, _resolve, size) => size(value, true));
  expect(size).toBe(expected);
});
it('native bytes skip an overridden serializer even when measured', () => {
  const bytes = Buffer.from('abc');
  let calls = 0;
  bytes.toJSON = () => {
    calls++;
    return { type: 'Buffer', data: [] };
  };
  expect(captureValue(bytes, (_resolved, _resolve, size) => size(bytes))).toBe(35);
  expect(calls).toBe(0);
});
it('a serializer returning a spread of itself runs once and never walks the original fields', () => {
  let calls = 0;
  const value = {
    secret: 'hidden',
    toJSON() {
      calls++;
      return { toJSON: this.toJSON, public: 'visible' };
    },
  };
  expect(captureValue(value)).toEqual({ public: 'visible' });
  expect(calls).toBe(1);
});
it('app-invoked nested serializers are outside the SDK dispatch count', () => {
  let calls = 0;
  const child = {
    toJSON() {
      calls++;
      return 'visible';
    },
  };
  const parent = {
    toJSON() {
      return { nested: child.toJSON(), other: child };
    },
  };
  expect(captureValue(parent)).toEqual({ nested: 'visible', other: 'visible' });
  expect(calls).toBe(2);
});
