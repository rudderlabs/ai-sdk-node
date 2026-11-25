/* eslint-disable @typescript-eslint/no-explicit-any -- mutating app objects */
import { expect, it, vi } from 'vitest';
import { span, startInteraction } from '../src/index.ts';
import { captureValue } from '../src/core/capture-value.ts';
import { setup } from './helpers.ts';
import { spanAttributes } from './serializer-capture-driver.ts';

// Non-enumerable and removed in finally, so a failing assertion can still be reported.
const withInheritedHook = <T>(run: () => T): T => {
  Object.defineProperty(Object.prototype, 'toJSON', {
    configurable: true,
    value: () => {
      throw Error('inherited');
    },
  });
  try {
    return run();
  } finally {
    delete (Object.prototype as any).toJSON;
  }
};

const manualSpan = (attributes: Record<string, unknown>) => {
  const a = setup({ captureContent: true, emitSpans: true, redact: false });
  const i = startInteraction({ userId: 'u' });
  i.run(() => span({ name: 'lookup', operation: 'retrieval', attributes }, () => {}));
  i.end();
  return a;
};

// Thread 1: a root serializer on the attributes bag never drops the span or the SDK-owned fields.
it.each([
  ['returns null', () => null],
  [
    'throws',
    () => {
      throw Error('boom');
    },
  ],
  ['returns a primitive', () => 'text'],
  [
    'overwrites the SDK fields',
    () => ({ 'gen_ai.operation.name': 'evil', 'rudderstack.span_source': 'evil', kept: 1 }),
  ],
  ['returns an empty bag', () => ({})],
])('a manual span root toJSON that %s still sends the span with SDK-owned fields', (_n, toJSON) => {
  const bag: Record<string, unknown> = {};
  Object.defineProperty(bag, 'toJSON', { enumerable: true, value: toJSON });
  const a = manualSpan(bag);
  const attrs = spanAttributes(a);
  expect(attrs['gen_ai.operation.name']).toBe('retrieval');
  expect(attrs['rudderstack.span_source']).toBe('manual');
});

// Thread 2: unsupported serializer returns keep their array position; cycles stay omitted.
it('array elements whose toJSON returns an unsupported value keep a null placeholder', () => {
  const item = (v: () => unknown) => ({ toJSON: v });
  const out = captureValue(
    [item(() => undefined), 7, item(() => () => 1), item(() => Symbol('s'))],
    (resolved) => resolved,
  );
  expect(out).toEqual([null, 7, null, null]);
  const sized = captureValue([item(() => undefined), 7], (_r, _res, size) =>
    size([item(() => undefined), 7]),
  );
  expect(sized).toBe(Buffer.byteLength(JSON.stringify([null, 7])));
  const cyclic: unknown[] = [1];
  cyclic.push(cyclic);
  expect(captureValue(cyclic, (resolved) => resolved)).toEqual([1]);
});

// Thread 3: accessor hooks on native byte views are never read.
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
  return a.one('looked_up').properties.result_size_bytes as number | undefined;
};
it.each(['Uint8Array', 'DataView', 'ArrayBuffer'])(
  'a tool result %s with a throwing toJSON getter still reaches the rule',
  (kind) => {
    const plain = sizeOf(view(kind));
    const bytes = view(kind);
    let reads = 0;
    Object.defineProperty(bytes, 'toJSON', {
      enumerable: true,
      get() {
        reads++;
        throw Error('boom');
      },
    });
    expect(sizeOf(bytes)).toBe(plain);
    expect(reads).toBe(0);
  },
);

// Thread 4: the sizing tree never inherits Object.prototype serializers.
it('an inherited Object.prototype.toJSON is ignored by capture and by the size callback', () => {
  const value = { a: [1, { b: 2 }], c: { d: 'x' } };
  const run = () => captureValue(value, (resolved, _r, size) => ({ resolved, size: size(value) }));
  const baseline = run();
  const hooked = withInheritedHook(run);
  expect(hooked).toEqual(baseline);
  expect(baseline.size).toBe(Buffer.byteLength(JSON.stringify(value)));
});
it('a throwing inherited toJSON does not interrupt tool-result settlement', () => {
  for (const result of [{ a: [1, { b: 2 }] }, new Uint8Array([1, 2]), Buffer.from([1, 2])]) {
    const a = setup({
      captureContent: true,
      eventRules: { tools: { lookup: { event: 'looked_up' } } },
    });
    const i = startInteraction({ userId: 'u' });
    i.recordToolCall(1, [{ id: 't1', name: 'lookup', args: { q: 1 } }]);
    // No message serializes under the hook, so its event is dropped before the client (which
    // would throw on it); settlement still completes and the interaction goes on.
    withInheritedHook(() => i.recordToolResult('t1', { result, error: false }));
    i.end();
    expect(a.named('looked_up')).toHaveLength(0);
    expect(a.named('ai_response_received')).toHaveLength(1);
  }
});

// An attribute bag's own serializer, inherited or non-enumerable, runs at End for both entry points.
class PrivateBag {
  'input.value' = 'HIDDEN_CANARY';
  toJSON() {
    return { 'input.value': 'visible' };
  }
}
const hiddenBag = (kind: string): any => {
  if (kind === 'inherited') return new PrivateBag();
  const bag = { 'input.value': 'HIDDEN_CANARY' };
  Object.defineProperty(bag, 'toJSON', { value: () => ({ 'input.value': 'visible' }) });
  return bag;
};
it.each([
  ['inherited', 'options'],
  ['inherited', 'setAttributes'],
  ['non-enumerable', 'options'],
  ['non-enumerable', 'setAttributes'],
])('a manual span bag with an %s toJSON passed through %s is serialized', (kind, via) => {
  const a = setup({ captureContent: true, emitSpans: true, redact: false });
  const i = startInteraction({ userId: 'u' });
  i.run(() =>
    span(
      {
        name: 'lookup',
        operation: 'retrieval',
        attributes: via === 'options' ? hiddenBag(kind) : { kept: 1 },
      },
      (h) => {
        if (via === 'setAttributes') h.setAttributes(hiddenBag(kind));
      },
    ),
  );
  i.end();
  const attrs = spanAttributes(a);
  expect(attrs['input.value']).toBe('visible');
  expect(attrs['rudderstack.span_source']).toBe('manual');
  expect(JSON.stringify(a.events)).not.toContain('HIDDEN_CANARY');
});
it('plain manual span bags keep the keys they had when handed over', () => {
  const a = setup({ captureContent: true, emitSpans: true, redact: false });
  const i = startInteraction({ userId: 'u' });
  const first: Record<string, unknown> = { 'input.value': 'sent', order: 1 };
  const more: Record<string, unknown> = { added: 1 };
  i.run(() =>
    span({ name: 'lookup', operation: 'retrieval', attributes: first }, (h) => {
      first['input.value'] = 'changed';
      h.setAttributes(more);
      h.setAttributes({ order: 2 });
      more.added = 2;
    }),
  );
  i.end();
  expect(spanAttributes(a)).toMatchObject({ 'input.value': 'sent', added: 1, order: 2 });
});
it('a manual span ends before its attributes are serialized', () => {
  const a = setup({ captureContent: true, emitSpans: true, redact: false });
  // The attribute serializer moves the clock 5 s forward; only Date is faked.
  vi.useFakeTimers({ toFake: ['Date'], now: 1_000_000 });
  try {
    const slow = {
      toJSON() {
        vi.setSystemTime(Date.now() + 5000);
        return 'q';
      },
    };
    const i = startInteraction({ userId: 'u' });
    i.run(() =>
      span(
        { name: 'lookup', operation: 'retrieval', attributes: { 'input.value': slow } },
        () => {},
      ),
    );
    i.end();
  } finally {
    vi.useRealTimers();
  }
  expect(a.named('ai_otel_span').at(-1)!.properties.duration_ms).toBeLessThan(1000);
});
