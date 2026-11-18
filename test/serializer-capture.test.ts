import {
  runSerializerCase,
  serializerFixture,
  assertSerializerCaseKnown,
} from './serializer-capture-driver.ts';
import { expect, it } from 'vitest';
import { captureValue } from '../src/core/capture-value.ts';

it('calls serializers once per pass, with their JSON key, and detaches byte-free output', () => {
  const keys: string[] = [];
  const value = {
    secret: 'hidden',
    toJSON(key: string) {
      keys.push(key);
      return { text: 'visible', bytes: Buffer.alloc(16) };
    },
  };
  expect(captureValue({ first: value, second: value })).toEqual({
    first: { text: 'visible' },
    second: { text: 'visible' },
  });
  expect(keys).toEqual(['first']);
  captureValue(value);
  expect(keys).toEqual(['first', '']);
});
it('uses null when walking serializer output fails', () => {
  const value = {
    secret: 'hidden',
    toJSON() {
      return {
        get value() {
          throw Error('failed');
        },
      };
    },
  };
  expect(captureValue({ value })).toEqual({ value: null });
});
it('refuses serializer reentry without walking hidden fields', () => {
  let nested: unknown;
  const value = {
    secret: 'hidden',
    toJSON() {
      nested = captureValue(value);
      return 'visible';
    },
  };
  expect(captureValue(value)).toBe('visible');
  expect(nested).toBeNull();
});

it('fails on an unknown applicable fixture id', () => {
  const unknown = { ...serializerFixture.cases[0]!, id: 'unknown-applicable-case' };
  expect(() => assertSerializerCaseKnown(unknown)).toThrow('Unknown applicable case id');
});

const dispatchCases = serializerFixture.cases.filter((c) => c.applies_to.includes('node'));
it.each(dispatchCases)('$id', async (c) => {
  assertSerializerCaseKnown(c);
  return runSerializerCase(c);
});
