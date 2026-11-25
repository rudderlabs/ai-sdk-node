/* eslint-disable @typescript-eslint/no-explicit-any -- mutating app objects */
import { expect, it } from 'vitest';
import { startInteraction } from '../src/index.ts';
import { wrapOpenAI } from '../src/openai/index.ts';
import { setup } from './helpers.ts';

const collect = async () => {
  for (let n = 0; n < 10; n++) {
    await new Promise<void>((r) => setImmediate(r));
    global.gc!();
  }
};

class Order {
  constructor(public quantity: number) {}
  total() {
    return this.quantity * 2;
  }
}

// Pending tool-call arguments stay strongly held until the result settles, so rules always see
// the app's own objects (SDK-6948 R5).
const argCases: Array<[string, () => any, (args: any) => boolean, (args: any) => any, number]> = [
  ['class', () => new Order(3), (a) => a instanceof Order, (a) => ({ total: a.total() }), 6],
  [
    'date',
    () => ({ when: new Date(Date.UTC(2026, 0, 2)) }),
    (a) => a.when instanceof Date,
    (a) => ({ total: a.when.getUTCDate() }),
    2,
  ],
  [
    'buffer',
    () => ({ file: Buffer.from('abc') }),
    (a) => Buffer.isBuffer(a.file),
    (a) => ({ total: a.file.length }),
    3,
  ],
];
const rules = (seen: boolean[], check: (a: any) => boolean, props: (a: any) => any) => ({
  tools: {
    run: {
      event: 'ran',
      when: (args: any) => {
        seen.push(check(args));
        return true;
      },
      properties: (args: any) => props(args),
    },
  },
});

for (const captureContent of [false, true])
  it.each(argCases)(
    `rule sees the original %s args after a pending tool is collected (capture=${captureContent})`,
    async (_kind, make, check, props, want) => {
      const seen: boolean[] = [];
      const a = setup({ captureContent, eventRules: rules(seen, check, props) });
      const i = startInteraction({ userId: 'u' });
      (() => i.recordToolCall(1, [{ id: 't1', name: 'run', args: make() }]))();
      await collect();
      i.recordToolResult('t1', { result: { ok: true }, error: false });
      i.end();
      expect(seen).toEqual([true]);
      expect(a.one('ran').properties.total).toBe(want);
    },
  );

it('an unsettled tool fires its rule at end with the original class args', async () => {
  const seen: boolean[] = [];
  const a = setup({
    captureContent: false,
    eventRules: rules(
      seen,
      (args) => args instanceof Order,
      (args) => ({ total: args.total() }),
    ),
  });
  const i = startInteraction({ userId: 'u' });
  (() => i.recordToolCall(1, [{ id: 't1', name: 'run', args: new Order(4) }]))();
  await collect();
  i.end();
  expect(seen).toEqual([true]);
  expect(a.one('ran').properties.total).toBe(8);
});

it.each([false, true])(
  'a result recorded while paused reaches the rule as the original on resume (capture=%s)',
  async (captureContent) => {
    const seen: boolean[] = [];
    const a = setup({
      captureContent,
      eventRules: {
        tools: {
          run: {
            event: 'ran',
            when: (_args: any, result: any) => (seen.push(result instanceof Order), true),
            properties: (_args: any, result: any) => ({ total: result.total() }),
          },
        },
      },
    });
    const i = startInteraction({ userId: 'u' });
    i.recordToolCall(1, [{ id: 't1', name: 'run', args: { q: 1 } }]);
    i.pause();
    (() => i.recordToolResult('t1', { result: new Order(5), error: false }))();
    await collect();
    i.end();
    expect(seen).toEqual([true]);
    expect(a.one('ran').properties.total).toBe(10);
  },
);

it('provider-parsed tool arguments reach the rule unchanged across requests', async () => {
  const seen: unknown[] = [];
  const a = setup({
    captureContent: false,
    emitLlmCalls: true,
    eventRules: {
      tools: {
        lookup: {
          event: 'looked_up',
          when: (args: any) => (seen.push(args), true),
          properties: (args: any) => ({ q: args.q }),
        },
      },
    },
  });
  const i = startInteraction({ userId: 'u' });
  const call = {
    id: 'c1',
    type: 'function',
    function: { name: 'lookup', arguments: '{"q":"x","n":1}' },
  };
  const replies = [
    {
      id: 'r1',
      model: 'm',
      choices: [
        { message: { role: 'assistant', tool_calls: [call] }, finish_reason: 'tool_calls' },
      ],
      usage: { prompt_tokens: 2, completion_tokens: 1 },
    },
    {
      id: 'r2',
      model: 'm',
      choices: [{ message: { role: 'assistant', content: 'done' }, finish_reason: 'stop' }],
      usage: { prompt_tokens: 3, completion_tokens: 1 },
    },
  ];
  let k = 0;
  const client = wrapOpenAI({
    chat: { completions: { create: async () => replies[k++] } },
  } as any);
  await i.run(async () => {
    await client.chat.completions.create({
      model: 'm',
      messages: [{ role: 'user', content: 'hi' }],
    });
    await collect();
    await client.chat.completions.create({
      model: 'm',
      messages: [
        { role: 'user', content: 'hi' },
        { role: 'assistant', tool_calls: [call] },
        { role: 'tool', tool_call_id: 'c1', content: 'result' },
      ],
    });
  });
  i.end();
  expect(seen).toEqual([{ q: 'x', n: 1 }]);
  expect(a.one('looked_up').properties.q).toBe('x');
});

it('a pending tool holds its args until the result, then releases them', async () => {
  setup({
    captureContent: true,
    eventRules: { tools: { lookup: { event: 'lookup_done', properties: () => ({}) } } },
  });
  const i = startInteraction({ userId: 'u' });
  let ref!: WeakRef<object>;
  (() => {
    const args = { raw: Buffer.alloc(1024) };
    ref = new WeakRef(args);
    i.recordToolCall(1, [{ id: 't', name: 'lookup', args }]);
  })();
  await collect();
  expect(ref.deref()).toBeDefined();
  i.recordToolResult('t', { result: { ok: true }, error: false });
  await collect();
  expect(ref.deref()).toBeUndefined();
  i.end();
});
