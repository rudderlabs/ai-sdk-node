import { expect, it } from 'vitest';
/* eslint-disable @typescript-eslint/no-explicit-any -- provider reproduction wire shapes */
import { setup } from './helpers.ts';
import { startInteraction } from '../src/index.ts';
import { wrapOpenAI } from '../src/openai/index.ts';
import { wrapAnthropic } from '../src/anthropic/index.ts';
import { wrapGoogleGenAI } from '../src/google-genai/index.ts';
import { wrapBedrock } from '../src/bedrock/index.ts';
import { rudderstackMiddleware } from '../src/vercel-ai-sdk/index.ts';
const { ConverseCommand } = await import('@aws-sdk/client-bedrock-runtime');

it.each(['openai', 'anthropic', 'google', 'bedrock', 'vercel'])(
  'pending request mutation: %s',
  async (provider) => {
    const a = setup({ captureContent: true, emitLlmCalls: true, emitSpans: true, redact: false });
    const i = startInteraction({ userId: 'u' });
    let release: any;
    const gate = new Promise((resolve) => {
      release = resolve;
    });
    const content: any =
      provider === 'google'
        ? { role: 'user', parts: [{ text: 'SENT' }] }
        : provider === 'bedrock'
          ? { role: 'user', content: [{ text: 'SENT' }] }
          : provider === 'vercel'
            ? { role: 'user', content: [{ type: 'text', text: 'SENT' }] }
            : { role: 'user', content: 'SENT' };
    const messages = [content];
    let received = '';
    const create = async (params: any) => {
      received = JSON.stringify(params);
      return gate;
    };
    const reply =
      provider === 'openai'
        ? {
            id: 'one',
            model: 'm',
            choices: [{ message: { content: 'answer' }, finish_reason: 'stop' }],
            usage: { prompt_tokens: 2, completion_tokens: 1 },
          }
        : provider === 'anthropic'
          ? {
              id: 'one',
              model: 'm',
              content: [{ type: 'text', text: 'answer' }],
              stop_reason: 'end_turn',
              usage: { input_tokens: 2, output_tokens: 1 },
            }
          : provider === 'google'
            ? {
                responseId: 'one',
                modelVersion: 'm',
                candidates: [{ content: { parts: [{ text: 'answer' }] }, finishReason: 'STOP' }],
                usageMetadata: { promptTokenCount: 2, candidatesTokenCount: 1 },
              }
            : provider === 'bedrock'
              ? {
                  $metadata: { requestId: 'one' },
                  output: { message: { role: 'assistant', content: [{ text: 'answer' }] } },
                  stopReason: 'end_turn',
                  usage: { inputTokens: 2, outputTokens: 1 },
                }
              : {
                  content: [{ type: 'text', text: 'answer' }],
                  finishReason: { unified: 'stop' },
                  usage: { inputTokens: { total: 2 }, outputTokens: { total: 1 } },
                };
    const pending = i.run(() =>
      provider === 'openai'
        ? wrapOpenAI({ chat: { completions: { create } } }).chat.completions.create({
            model: 'm',
            messages,
          })
        : provider === 'anthropic'
          ? wrapAnthropic({ messages: { create } }).messages.create({ model: 'm', messages })
          : provider === 'google'
            ? wrapGoogleGenAI({ models: { generateContent: create } }).models.generateContent({
                model: 'm',
                contents: messages,
              })
            : provider === 'bedrock'
              ? wrapBedrock({ send: create }).send(new ConverseCommand({ modelId: 'm', messages }))
              : rudderstackMiddleware().wrapGenerate!({
                  model: { provider: 'openai', modelId: 'm' },
                  params: { prompt: messages },
                  doGenerate: () => create({ prompt: messages }),
                } as never),
    );
    expect(received).toContain('SENT');
    if (provider === 'google') content.parts[0].text = 'PRIVATE_ADDED';
    else if (provider === 'bedrock' || provider === 'vercel')
      content.content[0].text = 'PRIVATE_ADDED';
    else content.content = 'PRIVATE_ADDED';
    release(reply);
    await pending;
    i.end();
    const input = a.one('ai_llm_response_received').properties.input_messages;
    console.log(JSON.stringify({ probe: 'pending_request', provider, input }));
    expect(JSON.stringify(input)).toContain('SENT');
    expect(JSON.stringify(a.events)).not.toContain('PRIVATE_ADDED');
  },
);

it('capture-off OpenAI stream has no serializer consumer', async (_params?: unknown) => {
  const a = setup({ captureContent: false, emitLlmCalls: true, emitSpans: false });
  const i = startInteraction({ userId: 'u' });
  let n = 0;
  const delta = {
    content: 'answer',
    toJSON() {
      n++;
      return { content: 'answer' };
    },
  };
  const stream = async function* () {
    yield { id: 'one', model: 'm', choices: [{ delta, finish_reason: null }] };
    yield {
      id: 'one',
      model: 'm',
      choices: [{ delta: {}, finish_reason: 'stop' }],
      usage: { prompt_tokens: 2, completion_tokens: 1 },
    };
  };
  await i.run(async (_params?: unknown) => {
    const r = await wrapOpenAI({
      chat: { completions: { create: async (_params?: unknown) => stream() } },
    }).chat.completions.create({ model: 'm', messages: [], stream: true });
    for await (const _x of r) {
      // Consume the provider's original chunks.
    }
  });
  i.end();
  console.log(
    JSON.stringify({
      probe: 'capture_off_stream',
      n,
      output: a.one('ai_llm_response_received').properties.output_text,
    }),
  );
  expect(n).toBe(0);
});

it.each(['openai', 'anthropic', 'google', 'bedrock', 'vercel'])(
  'stream serializer privacy: %s',
  async (provider) => {
    const a = setup({ captureContent: true, emitLlmCalls: true, emitSpans: true, redact: false });
    const i = startInteraction({ userId: 'u' });
    let n = 0;
    const value = {
      toJSON() {
        n++;
        return provider === 'anthropic'
          ? { type: 'text_delta', text: 'visible' }
          : provider === 'bedrock'
            ? { text: 'visible' }
            : {
                content: 'visible',
                text: 'visible',
                delta: 'visible',
                type: 'text-delta',
                id: 'x',
              };
      },
      content: 'HIDDEN_CANARY',
      text: 'HIDDEN_CANARY',
      delta: 'HIDDEN_CANARY',
      type: provider === 'anthropic' ? 'text_delta' : 'text-delta',
      id: 'x',
    };
    const partial =
      provider === 'openai'
        ? { id: 'one', model: 'm', choices: [{ delta: value, finish_reason: null }] }
        : provider === 'anthropic'
          ? { type: 'content_block_delta', index: 0, delta: value }
          : provider === 'google'
            ? {
                responseId: 'one',
                modelVersion: 'm',
                candidates: [{ content: { parts: [value] } }],
              }
            : provider === 'bedrock'
              ? { contentBlockDelta: { contentBlockIndex: 0, delta: value } }
              : value;
    const terminal =
      provider === 'openai'
        ? {
            id: 'one',
            model: 'm',
            choices: [{ delta: {}, finish_reason: 'stop' }],
            usage: { prompt_tokens: 2, completion_tokens: 1 },
          }
        : provider === 'anthropic'
          ? { type: 'message_stop' }
          : provider === 'google'
            ? {
                responseId: 'one',
                modelVersion: 'm',
                candidates: [{ content: { parts: [] }, finishReason: 'STOP' }],
                usageMetadata: { promptTokenCount: 2, candidatesTokenCount: 1 },
              }
            : provider === 'bedrock'
              ? { messageStop: { stopReason: 'end_turn' } }
              : {
                  type: 'finish',
                  finishReason: { unified: 'stop' },
                  usage: { inputTokens: { total: 2 }, outputTokens: { total: 1 } },
                };
    const stream = async function* () {
      yield partial;
      yield terminal;
    };
    const got: any[] = [];
    await i.run(async (_params?: unknown) => {
      const r: any =
        provider === 'openai'
          ? await wrapOpenAI({
              chat: { completions: { create: async (_params?: unknown) => stream() } },
            }).chat.completions.create({ model: 'm', messages: [], stream: true })
          : provider === 'anthropic'
            ? await wrapAnthropic({
                messages: { create: async (_params?: unknown) => stream() },
              }).messages.create({ model: 'm', messages: [], stream: true })
            : provider === 'google'
              ? await wrapGoogleGenAI({
                  models: { generateContentStream: async (_params?: unknown) => stream() },
                }).models.generateContentStream({ model: 'm', contents: [] })
              : provider === 'bedrock'
                ? (
                    await wrapBedrock({
                      send: async (_params?: unknown) => ({ stream: stream() }),
                    }).send(
                      new (await import('@aws-sdk/client-bedrock-runtime')).ConverseStreamCommand({
                        modelId: 'm',
                        messages: [],
                      }),
                    )
                  ).stream
                : (
                    await rudderstackMiddleware().wrapStream!({
                      model: { provider: 'openai', modelId: 'm' },
                      params: { prompt: [] },
                      doStream: async (_params?: unknown) => ({
                        stream: new ReadableStream({
                          start(c) {
                            c.enqueue(partial);
                            c.enqueue(terminal);
                            c.close();
                          },
                        }),
                      }),
                    } as never)
                  ).stream;
      for await (const x of r) got.push(x);
    });
    i.end();
    const output = a.one('ai_llm_response_received').properties.output_text;
    console.log(
      JSON.stringify({
        probe: 'stream_privacy',
        provider,
        n,
        output,
        sameChunk: got[0] === partial,
      }),
    );
    expect(got[0]).toBe(partial);
    expect(JSON.stringify(a.events)).not.toContain('HIDDEN_CANARY');
    expect(output).toBe('visible');
  },
);

it.each(['anthropic', 'google', 'bedrock', 'vercel'])(
  'failing response block still emits accounting: %s',
  async (provider) => {
    const a = setup({ captureContent: true, emitLlmCalls: true, emitSpans: true, redact: false });
    const i = startInteraction({ userId: 'u' });
    let n = 0;
    const block = {
      type: 'text',
      text: 'base text',
      toJSON() {
        n++;
        throw Error('serializer failed');
      },
    };
    const response =
      provider === 'anthropic'
        ? {
            id: 'one',
            model: 'm',
            content: [block],
            stop_reason: 'end_turn',
            usage: { input_tokens: 2, output_tokens: 1 },
          }
        : provider === 'google'
          ? {
              responseId: 'one',
              modelVersion: 'm',
              candidates: [{ content: { parts: [block] }, finishReason: 'STOP' }],
              usageMetadata: { promptTokenCount: 2, candidatesTokenCount: 1 },
            }
          : provider === 'bedrock'
            ? {
                $metadata: { requestId: 'one' },
                output: { message: { role: 'assistant', content: [block] } },
                stopReason: 'end_turn',
                usage: { inputTokens: 2, outputTokens: 1 },
              }
            : {
                content: [block],
                finishReason: { unified: 'stop' },
                usage: { inputTokens: { total: 2 }, outputTokens: { total: 1 } },
              };
    const returned = await i.run(() =>
      provider === 'anthropic'
        ? wrapAnthropic({
            messages: { create: async (_params?: unknown) => response },
          }).messages.create({ model: 'm', messages: [] })
        : provider === 'google'
          ? wrapGoogleGenAI({
              models: { generateContent: async (_params?: unknown) => response },
            }).models.generateContent({ model: 'm', contents: [] })
          : provider === 'bedrock'
            ? wrapBedrock({ send: async (_params?: unknown) => response }).send(
                new ConverseCommand({ modelId: 'm', messages: [] }),
              )
            : rudderstackMiddleware().wrapGenerate!({
                model: { provider: 'openai', modelId: 'm' },
                params: { prompt: [] },
                doGenerate: async (_params?: unknown) => response,
              } as never),
    );
    i.end();
    console.log(
      JSON.stringify({
        probe: 'failing_block',
        provider,
        n,
        calls: a.named('ai_llm_response_received').length,
        total: a.response().llm_call_count,
        tokens: a.response().total_tokens,
        sameResult: returned === response,
      }),
    );
    expect(returned).toBe(response);
    expect(a.named('ai_llm_response_received')).toHaveLength(1);
    expect(a.response().llm_call_count).toBe(1);
    expect(a.response().total_tokens).toBe(3);
  },
);

const spanInput = (a: any) => {
  const p = a.named('ai_otel_span').at(-1)?.properties;
  const decode = (v: any): any =>
    'arrayValue' in v
      ? v.arrayValue.values.map(decode)
      : 'kvlistValue' in v
        ? Object.fromEntries(v.kvlistValue.values.map((p: any) => [p.key, decode(p.value)]))
        : (Object.values(v)[0] ?? null);
  const attr = p?.otlp.resourceSpans[0].scopeSpans[0].spans[0].attributes.find(
    (p: any) => p.key === 'gen_ai.input.messages',
  );
  return attr ? decode(attr.value) : undefined;
};
it.each([false, true])('Vercel one report reused by span (stream=%s)', async (stream) => {
  const a = setup({ captureContent: true, emitLlmCalls: true, emitSpans: true, redact: false });
  const i = startInteraction({ userId: 'u' });
  let n = 0;
  const message = {
    role: 'user',
    content: [{ type: 'text', text: 'base text' }],
    toJSON() {
      n++;
      return { role: 'user', content: [{ type: 'text', text: `capture-${n}` }] };
    },
  };
  const middleware = rudderstackMiddleware();
  await i.run(async (_params?: unknown) => {
    if (!stream)
      await middleware.wrapGenerate!({
        model: { provider: 'openai', modelId: 'm' },
        params: { prompt: [message] },
        doGenerate: async (_params?: unknown) => ({
          content: [{ type: 'text', text: 'answer' }],
          finishReason: { unified: 'stop' },
          usage: { inputTokens: { total: 2 }, outputTokens: { total: 1 } },
        }),
      } as never);
    else {
      const r = await middleware.wrapStream!({
        model: { provider: 'openai', modelId: 'm' },
        params: { prompt: [message] },
        doStream: async (_params?: unknown) => ({
          stream: new ReadableStream({
            start(c) {
              c.enqueue({ type: 'text-delta', id: 'x', delta: 'answer' });
              c.enqueue({
                type: 'finish',
                finishReason: { unified: 'stop' },
                usage: { inputTokens: { total: 2 }, outputTokens: { total: 1 } },
              });
              c.close();
            },
          }),
        }),
      } as never);
      for await (const _x of r.stream) {
        // Consume the provider's original chunks.
      }
    }
  });
  i.end();
  const input = a.one('ai_llm_response_received').properties.input_messages;
  const span = spanInput(a);
  console.log(JSON.stringify({ probe: 'vercel_report_reuse', stream, n, input, span }));
  expect(input).toEqual(span);
  expect(n).toBe(1);
});

it('real OpenAI request mutation after fetch receives bytes', async (_params?: unknown) => {
  const { default: OpenAI } = await import('openai');
  const a = setup({ captureContent: true, emitLlmCalls: true, emitSpans: true, redact: false });
  const i = startInteraction({ userId: 'u' });
  let release: any, atFetch: any, body: any;
  const gate = new Promise((resolve) => {
    release = resolve;
  });
  const requested = new Promise((resolve) => {
    atFetch = resolve;
  });
  const message = { role: 'user' as const, content: 'SENT' };
  const client = wrapOpenAI(
    new OpenAI({
      apiKey: 'local',
      maxRetries: 0,
      fetch: async (_url: any, options: any) => {
        body = JSON.parse(options.body);
        atFetch();
        await gate;
        return new Response(
          JSON.stringify({
            id: 'one',
            object: 'chat.completion',
            created: 1,
            model: 'gpt-4o-mini',
            choices: [
              {
                index: 0,
                message: { role: 'assistant', content: 'answer' },
                finish_reason: 'stop',
              },
            ],
            usage: { prompt_tokens: 2, completion_tokens: 1, total_tokens: 3 },
          }),
          { headers: { 'content-type': 'application/json' } },
        );
      },
    }),
  );
  const p = i.run(() =>
    client.chat.completions.create({ model: 'gpt-4o-mini', messages: [message] }),
  );
  await requested;
  message.content = 'PRIVATE_ADDED';
  release();
  await p;
  i.end();
  const captured = a.one('ai_llm_response_received').properties.input_messages;
  console.log(
    JSON.stringify({ probe: 'real_openai_mutation', sent: body.messages[0].content, captured }),
  );
  expect(body.messages[0].content).toBe('SENT');
  expect(JSON.stringify(captured)).toContain('SENT');
  expect(JSON.stringify(a.events)).not.toContain('PRIVATE_ADDED');
});
