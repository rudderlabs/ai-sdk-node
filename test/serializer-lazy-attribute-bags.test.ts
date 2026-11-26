import { expect, it } from 'vitest';
import { span, startInteraction } from '../src/index.ts';
import { setup } from './helpers.ts';
import { spanAttributes } from './serializer-capture-driver.ts';

// A bag serializer's returned properties stay unread until span capture admits their keys.
const sendSpan = (captureContent: boolean, output: () => Record<string, unknown>) => {
  const a = setup({ captureContent, emitSpans: true, redact: false });
  const i = startInteraction({ userId: 'u' });
  const bag: Record<string, unknown> = {};
  Object.defineProperty(bag, 'toJSON', { value: output });
  i.run(() => span({ name: 'lookup', operation: 'retrieval', attributes: bag }, () => {}));
  i.end();
  return spanAttributes(a);
};

it.each([false, true])(
  'a content getter in a bag serializer output runs only when content is kept (capture %s)',
  (captureContent) => {
    let reads = 0;
    const attrs = sendSpan(captureContent, () => {
      const out: Record<string, unknown> = { 'custom.meta': 'kept' };
      Object.defineProperty(out, 'gen_ai.input.messages', {
        enumerable: true,
        get: () => {
          reads++;
          return [{ role: 'user', parts: [{ type: 'text', content: 'hi' }] }];
        },
      });
      return out;
    });
    expect(reads).toBe(captureContent ? 1 : 0);
    expect(attrs['custom.meta']).toBe('kept');
  },
);

it.each([false, true])(
  'a throwing content getter in a bag serializer output keeps permitted metadata (capture %s)',
  (captureContent) => {
    const attrs = sendSpan(captureContent, () => {
      const out: Record<string, unknown> = { 'custom.meta': 'kept' };
      Object.defineProperty(out, 'gen_ai.input.messages', {
        enumerable: true,
        get: () => {
          throw Error('boom');
        },
      });
      return out;
    });
    expect(attrs['custom.meta']).toBe('kept');
    expect(attrs['gen_ai.input.messages']).toBeUndefined();
    expect(attrs['gen_ai.operation.name']).toBe('retrieval');
  },
);

it('a throwing getter on a permitted key drops only that attribute', () => {
  const attrs = sendSpan(false, () => {
    const out: Record<string, unknown> = { 'custom.meta': 'kept' };
    Object.defineProperty(out, 'custom.broken', {
      enumerable: true,
      get: () => {
        throw Error('boom');
      },
    });
    return out;
  });
  expect(attrs['custom.meta']).toBe('kept');
  expect(attrs['custom.broken']).toBeUndefined();
});

// Native byte containers returned by a serializer never reach telemetry as numbered properties.
const byteOutputs: Array<[string, () => unknown]> = [
  ['Buffer', () => Buffer.from('PRIVATE')],
  ['Uint8Array', () => new Uint8Array([80, 82, 73])],
];

it.each(byteOutputs)('a manual span bag whose toJSON returns a %s sends no bytes', (_n, out) => {
  const a = setup({ captureContent: true, emitSpans: true, redact: false });
  const i = startInteraction({ userId: 'u' });
  const bag: Record<string, unknown> = {};
  Object.defineProperty(bag, 'toJSON', { value: out });
  i.run(() => span({ name: 'lookup', operation: 'retrieval', attributes: bag }, () => {}));
  i.end();
  const attrs = spanAttributes(a);
  expect(attrs['0']).toBeUndefined();
  expect(attrs['gen_ai.operation.name']).toBe('retrieval');
  expect(JSON.stringify(a.events)).not.toContain('PRIVATE');
});

it.each(byteOutputs)('rule properties whose toJSON returns a %s send no bytes', (_n, out) => {
  const a = setup({
    captureContent: true,
    eventRules: {
      tools: {
        run: { event: 'ran', when: () => true, properties: () => ({ toJSON: out }) },
      },
    },
  });
  const i = startInteraction({ userId: 'u' });
  i.recordToolCall(1, [{ id: 't1', name: 'run', args: { q: 1 } }]);
  i.recordToolResult('t1', { result: { ok: true }, error: false });
  i.end();
  const props = a.one('ran').properties;
  expect(props['0']).toBeUndefined();
  expect(Object.values(props)).not.toContain(80);
});

it('a bag serializer output whose keys cannot be listed is skipped; other bags and the span stay', () => {
  const a = setup({ captureContent: true, emitSpans: true, redact: false });
  const i = startInteraction({ userId: 'u' });
  const hostile: Record<string, unknown> = {};
  Object.defineProperty(hostile, 'toJSON', {
    value: () =>
      new Proxy(
        {},
        {
          ownKeys: () => {
            throw Error('boom');
          },
        },
      ),
  });
  i.run(() =>
    span({ name: 'lookup', operation: 'retrieval', attributes: { 'custom.first': 1 } }, (h) => {
      h.setAttributes(hostile);
      h.setAttributes({ 'custom.last': 2 });
    }),
  );
  i.end();
  const attrs = spanAttributes(a);
  expect(attrs['custom.first']).toBe(1);
  expect(attrs['custom.last']).toBe(2);
  expect(attrs['gen_ai.operation.name']).toBe('retrieval');
});
