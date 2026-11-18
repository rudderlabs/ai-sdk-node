/* eslint-disable @typescript-eslint/no-explicit-any -- mutating app objects */
import { expect, it } from 'vitest';
import { startInteraction } from '../src/index.ts';
import { setup } from './helpers.ts';

const view = (kind: string): any =>
  kind === 'Uint8Array'
    ? new Uint8Array([1, 2])
    : kind === 'DataView'
      ? new DataView(new ArrayBuffer(2))
      : new ArrayBuffer(2);

const sizeOf = (bytes: unknown): number | undefined => {
  const a = setup({
    captureContent: true,
    eventRules: { tools: { lookup: { event: 'looked_up' } } },
  });
  const i = startInteraction({ userId: 'u' });
  i.recordToolCall(1, [{ id: 't1', name: 'lookup', args: { q: 1 } }]);
  i.recordToolResult('t1', { result: bytes, error: false });
  i.end();
  expect(a.named('looked_up')).toHaveLength(1);
  expect(a.invalid()).toEqual([]);
  return a.one('looked_up').properties.result_size_bytes as number | undefined;
};

// Native byte views bypass app serializers, so an own toJSON never changes or breaks the size.
it.each(['Uint8Array', 'DataView', 'ArrayBuffer'])(
  'a tool result %s ignores its own toJSON when sized',
  (kind) => {
    const plain = sizeOf(view(kind));
    expect(plain).toBeGreaterThan(0);
    for (const toJSON of [
      () => ({ x: 'y'.repeat(100) }),
      () => {
        throw Error('boom');
      },
    ]) {
      const bytes = view(kind);
      Object.defineProperty(bytes, 'toJSON', { enumerable: true, value: toJSON });
      expect(sizeOf(bytes)).toBe(plain);
    }
  },
);
