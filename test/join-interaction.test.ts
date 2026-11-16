import { expect, it, vi } from 'vitest';
import { aiInteraction, configure, joinInteraction, span, startInteraction } from '../src/index.ts';
import { rearmWarning } from '../src/core/debug.ts';
import { wrapOpenAI } from '../src/openai/index.ts';
import { state } from '../src/core/state.ts';
import { setup } from './helpers.ts';

const client = () =>
  wrapOpenAI({
    chat: {
      completions: {
        create: async (_request: unknown) => ({
          id: 'r1',
          model: 'm',
          choices: [{ finish_reason: 'stop', message: { content: 'hi' } }],
          usage: { prompt_tokens: 1, completion_tokens: 1 },
        }),
      },
    },
  });

it('keeps a synchronous fn synchronous and passes its result and errors through', async () => {
  setup();
  const failure = new Error('app');
  await aiInteraction({ userId: 'u' }, (i) => {
    expect(joinInteraction({ interactionId: i.id }, () => 42)).toBe(42);
    expect(() =>
      joinInteraction({ interactionId: i.id }, () => {
        throw failure;
      }),
    ).toThrow(failure);
    expect(joinInteraction({ interactionId: 'missing' }, () => 'unchanged')).toBe('unchanged');
    const onError = vi.fn();
    configure({ onError });
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    rearmWarning('join:unknown');
    expect(joinInteraction(null as never, () => 'bad input')).toBe('bad input');
    expect(joinInteraction({ interactionId: 42 } as never, () => 'bad id')).toBe('bad id');
    expect(onError).not.toHaveBeenCalled();
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('joinInteraction'));
    warn.mockRestore();
  });
});

it('joins work that an in-process worker runs outside the interaction, with its parent span', async () => {
  const a = setup({ emitSpans: true });
  // A worker loop started before any interaction: its jobs run in its own (empty) context.
  const jobs: Array<() => void> = [];
  const worker = setInterval(() => jobs.shift()?.(), 1);
  try {
    await aiInteraction({ userId: 'u' }, (i) =>
      span({ name: 'tool', operation: 'execute_tool' }, (h) => {
        const ids = { interactionId: i.id, parentSpanId: h.spanId };
        return new Promise<void>((resolve, reject) => {
          jobs.push(() => {
            if (state.interactionStore.getStore()) reject(new Error('context was not lost'));
            joinInteraction(ids, () =>
              client().chat.completions.create({ model: 'm', messages: [] }),
            ).then(() => resolve(), reject);
          });
        });
      }),
    );
  } finally {
    clearInterval(worker);
  }
  expect(a.named('ai_response_received')).toHaveLength(1);
  expect(a.one('ai_response_received').properties.llm_call_count).toBe(1);
  const [tool, chat] = ['tool', 'chat m'].map(
    (name) => a.named('ai_otel_span').find((e) => e.properties.span_name === name)!.properties,
  );
  expect(chat!.parent_span_id).toBe(tool!.span_id);
  expect(chat!.trace_id).toBe(tool!.trace_id);
});

it('never joins a paused interaction: it continues through its own resume', async () => {
  const a = setup();
  const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
  rearmWarning('join:unknown');
  const i = startInteraction({ userId: 'u' });
  i.pause();
  await state.interactionStore.exit(() =>
    joinInteraction({ interactionId: i.id }, () =>
      client().chat.completions.create({ model: 'm', messages: [] }),
    ),
  );
  expect(warn).toHaveBeenCalledWith(expect.stringContaining('joinInteraction'));
  // The call opened its own interaction instead of resuming the paused one.
  expect(
    a.named('ai_response_received').filter((e) => e.properties.interaction_id !== i.id),
  ).toHaveLength(1);
  warn.mockRestore();
  i.resume();
  i.end();
});
