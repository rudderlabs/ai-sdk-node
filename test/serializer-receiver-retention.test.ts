import { expect, it } from 'vitest';
import { startInteraction } from '../src/index.ts';
import { contentProjection } from '../src/core/capture-value.ts';
import { withCallDetails } from '../src/core/interaction.ts';
import { retainedReceivers } from './serializer-heap-reachability.ts';
import { setup } from './helpers.ts';

it('heap root guard rejects an intentionally retained caller receiver', async () => {
  const receiver = { sdk6948_guard_receiver: true, raw: Buffer.alloc(4 * 1024 * 1024) };
  const root = { sdk6948_guard_root: true, receiver };
  expect(await retainedReceivers('sdk6948_guard_root', 'sdk6948_guard_receiver')).toBe(1);
  expect(root.receiver).toBe(receiver);
});

it.each(
  [false, true].flatMap((emitSpans) =>
    ['call', 'pending-tool', 'settled-tool', 'paused-result'].map((report) => ({
      emitSpans,
      report,
    })),
  ),
)(
  'call and settled tool slots release original receivers before End; unfired rules hold them $report $emitSpans',
  async ({ emitSpans, report }) => {
    const a = setup({
      captureContent: true,
      emitLlmCalls: true,
      emitSpans,
      redact: false,
      eventRules: {
        tools: {
          lookup: {
            event: 'lookup_done',
            properties: (args, result) => ({ value: result ?? args }),
          },
        },
      },
    });
    const i = startInteraction({ userId: 'u' });
    const refs: WeakRef<object>[] = [];
    (() => {
      const value = {
        raw: Buffer.alloc(4 * 1024 * 1024),
        toJSON() {
          return { public: 'visible' };
        },
      };
      refs.push(new WeakRef(value));
      if (report === 'call')
        i.recordCall({
          provider: 'openai',
          model: 'm',
          outputText: contentProjection(value, () => 'visible'),
          outputToolCalls: [{ name: 'lookup', arguments: value }],
        });
      else {
        i.recordToolCall(1, [{ id: 't', name: 'lookup', args: value }]);
        if (report === 'paused-result') i.pause();
        if (report !== 'pending-tool') i.recordToolResult('t', { result: value, error: false });
      }
    })();
    for (let n = 0; n < 6; n++) {
      await new Promise((resolve) => setImmediate(resolve));
      global.gc!();
    }
    // A tool whose rule has not fired (pending, or paused with its result) keeps the app's own
    // objects for it, as before this series; calls and settled tools release them.
    const held = report === 'pending-tool' || report === 'paused-result';
    expect(refs.map((ref) => ref.deref() === undefined)).toEqual([!held]);
    i.end();
    if (report !== 'call')
      expect(a.one('lookup_done').properties.value).toEqual({ public: 'visible' });
  },
);

it.each([
  { inline: false, ruled: false },
  { inline: true, ruled: false },
  { inline: false, ruled: true },
])(
  'tool span capture releases budget-cut bytes (inline=$inline, ruled=$ruled)',
  async ({ inline, ruled }) => {
    const analytics = setup({
      captureContent: true,
      emitSpans: true,
      ...(ruled && {
        eventRules: {
          tools: { lookup: { event: 'lookup_done', properties: () => ({ ok: true }) } },
        },
      }),
    });
    const interaction = startInteraction({ userId: 'u' });
    let bytes: WeakRef<Buffer> | undefined;
    const result = {
      calls: 0,
      toJSON() {
        this.calls++;
        const buffer = Buffer.alloc(8 * 1024 * 1024);
        bytes = new WeakRef(buffer);
        return { buffer, rows: Array(100_000).fill(0) };
      },
    };
    const captureResolved = (resolve: (value: unknown) => unknown) => {
      resolve(result);
    };
    if (inline) {
      withCallDetails({ captureResolved }, () =>
        interaction.recordToolCall(1, [{ id: 't', name: 'lookup', result }]),
      );
    } else {
      interaction.recordToolCall(1, [{ id: 't', name: 'lookup' }]);
      if (ruled) interaction.pause();
      withCallDetails({ captureResolved }, () => interaction.recordToolResult('t', { result }));
    }
    expect(bytes).toBeDefined();
    expect(analytics.named('lookup_done')).toHaveLength(0);
    for (let attempt = 0; attempt < 50; attempt++) {
      await new Promise((resolve) => setTimeout(resolve, 10));
      global.gc!();
      if (bytes?.deref() === undefined) break;
    }
    expect(bytes?.deref() === undefined).toBe(true);
    expect(result.calls).toBe(1);
    interaction.end();
    if (ruled) expect(analytics.one('lookup_done').properties.ok).toBe(true);
  },
);

it('heap root guard follows maps and wrapper closure locals', async () => {
  const receiver = { sdk6948_closure_receiver: true };
  const root = { sdk6948_closure_root: true, wrapper: new Map([['value', () => receiver]]) };
  expect(await retainedReceivers('sdk6948_closure_root', 'sdk6948_closure_receiver')).toBe(1);
  expect(root.wrapper.get('value')!()).toBe(receiver);
});
it('tool slots release function closures and their captured receivers', async () => {
  setup({ captureContent: true });
  const i = startInteraction({ userId: 'u' });
  const refs: WeakRef<object>[] = [];
  (() => {
    const response = { hidden: Buffer.alloc(4 * 1024 * 1024) };
    const wrapper = () => response;
    refs.push(new WeakRef(response), new WeakRef(wrapper));
    i.recordToolCall(1, [{ id: 't', name: 'lookup', args: wrapper, result: wrapper }]);
  })();
  for (let n = 0; n < 6; n++) {
    await new Promise((resolve) => setImmediate(resolve));
    global.gc!();
  }
  expect(refs.map((ref) => ref.deref())).toEqual([undefined, undefined]);
  i.end();
});

import { wrapOpenAI } from '../src/openai/index.ts';
import { wrapAnthropic } from '../src/anthropic/index.ts';
import { wrapGoogleGenAI } from '../src/google-genai/index.ts';
import { wrapBedrock } from '../src/bedrock/index.ts';
import { rudderstackMiddleware } from '../src/vercel-ai-sdk/index.ts';
import { ConverseCommand } from '@aws-sdk/client-bedrock-runtime';
it.each(
  ['openai', 'anthropic', 'google', 'bedrock', 'vercel'].flatMap((provider) =>
    [false, true].map((emitSpans) => ({ provider, emitSpans })),
  ),
)(
  'provider receivers and request objects die before End $provider $emitSpans',
  async ({ provider, emitSpans }) => {
    const a = setup({ captureContent: true, emitLlmCalls: true, emitSpans, redact: false });
    const i = startInteraction({ userId: 'u' });
    const refs: WeakRef<object>[] = [];
    await i.run(async () => {
      const block = {
        type: 'text',
        text: 'HIDDEN_CANARY',
        hidden: Buffer.alloc(4 * 1024 * 1024),
        toJSON() {
          return { type: 'text', text: 'visible', content: 'visible' };
        },
      };
      const input =
        provider === 'google'
          ? [{ role: 'user', parts: [{ text: 'hello' }] }]
          : provider === 'bedrock'
            ? [{ role: 'user', content: [{ text: 'hello' }] }]
            : provider === 'vercel'
              ? [{ role: 'user', content: [{ type: 'text', text: 'hello' }] }]
              : [{ role: 'user', content: 'hello' }];
      const response =
        provider === 'openai'
          ? { choices: [{ message: block }], usage: { prompt_tokens: 2, completion_tokens: 1 } }
          : provider === 'anthropic'
            ? { content: [block], usage: { input_tokens: 2, output_tokens: 1 } }
            : provider === 'google'
              ? {
                  candidates: [{ content: { parts: [block] } }],
                  usageMetadata: { promptTokenCount: 2, candidatesTokenCount: 1 },
                }
              : provider === 'bedrock'
                ? {
                    output: { message: { content: [block] } },
                    usage: { inputTokens: 2, outputTokens: 1 },
                  }
                : {
                    content: [block],
                    usage: { inputTokens: { total: 2 }, outputTokens: { total: 1 } },
                  };
      refs.push(
        new WeakRef(block),
        new WeakRef(input),
        new WeakRef(input[0]!),
        new WeakRef(response),
      );
      if (provider === 'openai')
        await wrapOpenAI({
          chat: { completions: { create: (_p: unknown) => Promise.resolve(response) } },
        }).chat.completions.create({ model: 'm', messages: input });
      else if (provider === 'anthropic')
        await wrapAnthropic({
          messages: { create: (_p: unknown) => Promise.resolve(response) },
        }).messages.create({ model: 'm', messages: input });
      else if (provider === 'google')
        await wrapGoogleGenAI({
          models: { generateContent: (_p: unknown) => Promise.resolve(response) },
        }).models.generateContent({ model: 'm', contents: input });
      else if (provider === 'bedrock')
        await wrapBedrock({ send: (_p: unknown) => Promise.resolve(response) }).send(
          new ConverseCommand({ modelId: 'm', messages: input as never }),
        );
      else
        await rudderstackMiddleware().wrapGenerate!({
          model: { provider: 'openai', modelId: 'm' },
          params: { prompt: input },
          doGenerate: () => Promise.resolve(response),
        } as never);
    });
    for (let n = 0; n < 6; n++) {
      await new Promise((resolve) => setImmediate(resolve));
      global.gc!();
    }
    expect(refs.map((ref) => Boolean(ref.deref()))).toEqual([false, false, false, false]);
    i.end();
    expect(a.one('ai_llm_response_received').properties.output_text).toBe('visible');
  },
);
