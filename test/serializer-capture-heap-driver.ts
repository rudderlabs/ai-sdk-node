import { retainedReceivers } from './serializer-heap-reachability.ts';
import { expect } from 'vitest';
import { span, type Interaction } from '../src/index.ts';
import type { SerializerCase } from './serializer-capture-driver.ts';

async function collect(rounds: number): Promise<void> {
  expect(global.gc, 'heap cases require --expose-gc in the Vitest worker').toBeTypeOf('function');
  for (let n = 0; n < rounds; n++) {
    await new Promise((resolve) => setImmediate(resolve));
    global.gc!();
  }
  await new Promise((resolve) => setImmediate(resolve));
}
export async function heapFixture(c: SerializerCase, i: Interaction): Promise<void> {
  const s = c.setup;
  const outputRefs: WeakRef<object>[] = [];
  const receiverRefs: WeakRef<object>[] = [];
  const rootTag = `sdk6948_root_${c.id}`,
    receiverTag = `sdk6948_receiver_${c.id}`;
  Object.defineProperty(i, rootTag, { value: true, configurable: true });
  class Payload {
    raw = Buffer.alloc(s.hidden_buffer_mib ? s.hidden_buffer_mib * 1024 * 1024 : 0);
    toJSON() {
      if (s.scenario === 'serializer_output_heap') {
        const output = {
          text: s.output_text,
          raw: Buffer.alloc(s.output_buffer_mib * 1024 * 1024),
        };
        outputRefs.push(new WeakRef(output));
        return output;
      }
      return s.serializer_return;
    }
  }
  let values = Array.from({ length: s.reports }, () => {
    const value = new Payload();
    Object.defineProperty(value, receiverTag, { value: true });
    receiverRefs.push(new WeakRef(value));
    return value;
  });
  await collect(s.gc_rounds);
  const baseline = process.memoryUsage().heapUsed;
  const report = () => {
    for (const value of values) {
      if (s.site === 'manual_pointer')
        i.run(() =>
          span(
            { name: 'lookup', operation: 'retrieval', attributes: { 'input.value': value } },
            () => {},
          ),
        );
      else if (s.site === 'input_pointer')
        i.recordCall({
          provider: 'openai',
          model: 'm',
          inputMessages: [
            { role: 'tool', parts: [{ type: 'tool_call_response', response: value }] },
          ],
        });
      else
        i.recordCall({
          provider: 'openai',
          model: 'm',
          outputToolCalls: [{ name: 'lookup', arguments: value }],
        });
    }
  };
  report();
  if (!s.keep_app_values) values = [];
  await collect(s.gc_rounds);
  const refs = s.scenario === 'serializer_output_heap' ? outputRefs : receiverRefs;
  const before = refs.filter((ref) => ref.deref()).length;
  const growthBefore = (process.memoryUsage().heapUsed - baseline) / 1024 / 1024;
  if (s.keep_app_values && s.hidden_buffer_mib)
    expect(
      await retainedReceivers(rootTag, receiverTag),
      'SDK roots must not retain caller buffers before End',
    ).toBe(0);
  i.end();
  await collect(s.gc_rounds);
  const after = refs.filter((ref) => ref.deref()).length;
  const growthAfter = (process.memoryUsage().heapUsed - baseline) / 1024 / 1024;
  if (c.expect.alive_weak_refs)
    expect({ before_end: before, after_end: after }).toEqual(c.expect.alive_weak_refs);
  if (c.expect.retained_buffer_mib)
    expect({
      before_end: before * s.output_buffer_mib,
      after_end: after * s.output_buffer_mib,
    }).toEqual(c.expect.retained_buffer_mib);
  if (c.expect.heap_growth_lt_mib) {
    expect(growthBefore).toBeLessThan(c.expect.heap_growth_lt_mib.before_end);
    expect(growthAfter).toBeLessThan(c.expect.heap_growth_lt_mib.after_end);
  }
  if (s.keep_app_values && s.hidden_buffer_mib)
    expect(
      await retainedReceivers(rootTag, receiverTag),
      'SDK roots must not retain caller buffers after End',
    ).toBe(0);
  Reflect.deleteProperty(i, rootTag);
  // Keep the caller-owned receivers alive through the last collection for H1/H2.
  expect(values.length).toBe(s.keep_app_values ? s.reports : 0);
}
