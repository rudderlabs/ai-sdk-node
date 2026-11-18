/* eslint-disable @typescript-eslint/no-explicit-any -- app objects with serializers */
import { expect, it } from 'vitest';
import { aiInteraction, span, startInteraction } from '../src/index.ts';
import { beginIntegrationSpan } from '../src/core/span.ts';
import { RudderStackCallbackHandler } from '../src/langchain/index.ts';
import { wrapOpenAI } from '../src/openai/index.ts';
import { setup } from './helpers.ts';
import { spanAttributes } from './serializer-capture-driver.ts';

// Messages content, tool-call content, an always-stripped URL and plain metadata.
const KEYS = ['input.value', 'gen_ai.input.messages', 'gen_ai.tool.call.arguments', 'url.full'];
const counted = () => {
  const calls: Record<string, number> = {};
  const values: Record<string, unknown> = { 'app.meta': 'kept' };
  for (const key of KEYS)
    values[key] = { toJSON: () => `capture-${(calls[key] = (calls[key] ?? 0) + 1)}` };
  return { calls, values };
};
const POLICIES = [
  ['off', false],
  ['toolCalls only', { spans: { toolCalls: true } }],
  ['messages only', { spans: { messages: true } }],
  ['on', true],
] as const;
// What captureSpanContent keeps: tool-span content is the toolCalls kind.
const kept = (policy: string, tool: boolean): string[] => {
  const messages = policy === 'on' || policy === 'messages only';
  const toolCalls = policy === 'on' || policy === 'toolCalls only';
  return [
    ...((tool ? toolCalls : messages) ? ['input.value', 'gen_ai.input.messages'] : []),
    ...(toolCalls ? ['gen_ai.tool.call.arguments'] : []),
  ];
};
const check = (a: any, calls: Record<string, number>, policy: string, tool: boolean) => {
  const keep = kept(policy, tool);
  const attrs = spanAttributes(a);
  expect(attrs['app.meta']).toBe('kept');
  expect(calls).toEqual(Object.fromEntries(keep.map((key) => [key, 1])));
  for (const key of KEYS)
    expect(attrs[key], key).toBe(keep.includes(key) ? 'capture-1' : undefined);
};

it.each(
  (['execute_tool', 'retrieval', 'invoke_agent'] as const).flatMap((operation) =>
    ['start', 'setAttributes', 'root bag at start', 'root bag via setAttributes', 'marker'].flatMap(
      (where) =>
        POLICIES.map(([policy, captureContent]) => ({ operation, where, policy, captureContent })),
    ),
  ),
)(
  'manual $operation span ($where) serializes only kept attributes: $policy',
  ({ operation, where, policy, captureContent }) => {
    const a = setup({ captureContent, emitSpans: true, redact: false });
    const { calls, values } = counted();
    let root = 0;
    const bag = where.startsWith('root bag')
      ? {
          toJSON: () => {
            root++;
            return values;
          },
        }
      : where === 'marker'
        ? { ...values, 'openinference.span.kind': 'TOOL' }
        : values;
    const atStart = where !== 'setAttributes' && where !== 'root bag via setAttributes';
    const i = startInteraction({ userId: 'u' });
    i.run(() =>
      span({ name: 'op', operation, attributes: atStart ? bag : { 'app.first': 1 } }, (h) => {
        if (!atStart) h.setAttributes(bag);
      }),
    );
    i.end();
    check(a, calls, policy, operation === 'execute_tool' || where === 'marker');
    // The root bag's own serializer still supplies the permitted metadata, once.
    expect(root).toBe(where.startsWith('root bag') ? 1 : 0);
  },
);

it.each(
  (['execute_tool', 'retrieval', 'invoke_agent', 'chat'] as const).flatMap((operation) =>
    ['initial', 'setAttributes'].flatMap((where) =>
      POLICIES.map(([policy, captureContent]) => ({ operation, where, policy, captureContent })),
    ),
  ),
)(
  'framework $operation span ($where) serializes only kept attributes: $policy',
  async ({ operation, where, policy, captureContent }) => {
    const a = setup({ captureContent, emitSpans: true, redact: false });
    const { calls, values } = counted();
    await aiInteraction({ userId: 'u' }, (interaction) => {
      const s = beginIntegrationSpan(
        interaction,
        'fw',
        operation,
        undefined,
        where === 'initial' ? values : {},
      )!;
      if (where === 'setAttributes') s.setAttributes(values);
      s.end();
    });
    check(a, calls, policy, operation === 'execute_tool');
  },
);

it.each(POLICIES.map(([policy, captureContent]) => ({ policy, captureContent })))(
  'LangChain tool span runs a result serializer only when tool calls are kept: $policy',
  async ({ policy, captureContent }) => {
    const a = setup({ captureContent, emitSpans: true, redact: false });
    let n = 0;
    const handler = new RudderStackCallbackHandler();
    const i = startInteraction({ userId: 'u' });
    await i.run(async () => {
      handler.handleToolStart({} as never, '{}', 'run-t', undefined, [], {}, 'lookup', 'call_1');
      handler.handleToolEnd({ toJSON: () => `capture-${++n}` }, 'run-t');
    });
    i.end();
    const on = policy === 'on' || policy === 'toolCalls only';
    expect(n).toBe(on ? 1 : 0);
    expect(spanAttributes(a)['gen_ai.output.messages']).toBe(on ? 'capture-1' : undefined);
  },
);

it.each(POLICIES.map(([policy, captureContent]) => ({ policy, captureContent })))(
  'wrapper span runs a message serializer only when span messages are kept: $policy',
  async ({ policy, captureContent }) => {
    const a = setup({ captureContent, emitSpans: true, redact: false });
    let n = 0;
    const message = {
      role: 'user',
      content: 'question',
      toJSON: () => ({ role: 'user', content: `capture-${++n}` }),
    };
    const client = wrapOpenAI({
      chat: {
        completions: {
          create: async () => ({
            id: 'r',
            model: 'm',
            choices: [{ message: { role: 'assistant', content: 'answer' }, finish_reason: 'stop' }],
            usage: { prompt_tokens: 1, completion_tokens: 1 },
          }),
        },
      },
    } as any);
    const i = startInteraction({ userId: 'u' });
    await i.run(() => client.chat.completions.create({ model: 'm', messages: [message] } as any));
    i.end();
    const messages = spanAttributes(a)['gen_ai.input.messages'];
    const on = policy === 'on' || policy === 'messages only';
    expect(n).toBe(on ? 1 : 0);
    expect(JSON.stringify(messages ?? null).includes('capture-1')).toBe(on);
  },
);
