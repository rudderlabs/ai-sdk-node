// Run in a fresh process so each matrix starts with isolated SDK state.
import crypto from 'node:crypto';
import { syncBuiltinESMExports } from 'node:module';
import { pathToFileURL } from 'node:url';
import { resolve } from 'node:path';
import OpenAI from 'openai';
import Anthropic from '@anthropic-ai/sdk';
import { GoogleGenAI } from '@google/genai';
import {
  BedrockRuntimeClient,
  ConverseCommand,
  ConverseStreamCommand,
} from '@aws-sdk/client-bedrock-runtime';
let nextId = 0;
crypto.randomUUID = () => `00000000-0000-4000-8000-${String(++nextId).padStart(12, '0')}`;
syncBuiltinESMExports();
const root = process.argv[2];
const load = (entry) => import(pathToFileURL(resolve(root, 'dist', `${entry}.mjs`)));
const { configure, aiInteraction, flush } = await load('index');
const { wrapOpenAI } = await load('openai');
const { wrapAnthropic } = await load('anthropic');
const { wrapGoogleGenAI } = await load('google-genai');
const { wrapBedrock } = await load('bedrock');
const now = 1_800_000_000_000;
const RealDate = Date;
globalThis.Date = class extends RealDate {
  constructor(...args) {
    super(...(args.length ? args : [now]));
  }
  static now() {
    return now;
  }
};
Object.defineProperty(performance, 'now', { value: () => 0 });
const results = {};
const response = {
  id: 'r',
  responseId: 'r',
  model: 'm',
  modelVersion: 'm',
  status: 'completed',
  choices: [{ finish_reason: 'stop', message: { content: 'answer' } }],
  content: [{ type: 'text', text: 'answer' }],
  stop_reason: 'end_turn',
  stopReason: 'end_turn',
  output: { message: { content: [{ text: 'answer' }] } },
  candidates: [{ finishReason: 'STOP', content: { parts: [{ text: 'answer' }] } }],
  usage: {
    prompt_tokens: 1,
    completion_tokens: 2,
    input_tokens: 1,
    output_tokens: 2,
    inputTokens: 1,
    outputTokens: 2,
  },
  usageMetadata: { promptTokenCount: 1, candidatesTokenCount: 2 },
};
function chunk(provider, terminal) {
  if (provider === 'openai')
    return {
      ...response,
      choices: [{ delta: { content: 'answer' }, ...(terminal ? { finish_reason: 'stop' } : {}) }],
    };
  if (provider === 'responses')
    return terminal
      ? { type: 'response.completed', response: { ...response, output: [] } }
      : { type: 'response.output_text.delta', delta: 'answer' };
  if (provider === 'anthropic')
    return terminal ? { type: 'message_stop' } : { type: 'message_start', message: response };
  if (provider === 'bedrock')
    return terminal
      ? { messageStop: { stopReason: 'end_turn' }, metadata: { usage: response.usage } }
      : { contentBlockDelta: { contentBlockIndex: 0, delta: { text: 'answer' } } };
  return {
    ...response,
    candidates: [
      { ...(terminal ? { finishReason: 'STOP' } : {}), content: { parts: [{ text: 'answer' }] } },
    ],
  };
}
function invoke(provider, original, streaming, controller) {
  const p = {
    model: 'm',
    messages: [{ role: 'user', content: 'hello' }],
    input: 'hello',
    contents: 'hello',
    stream: streaming,
  };
  if (provider === 'openai')
    return wrapOpenAI({ chat: { completions: { create: original } } }).chat.completions.create(p, {
      signal: controller.signal,
    });
  if (provider === 'responses')
    return wrapOpenAI({ responses: { create: original } }).responses.create(p);
  if (provider === 'anthropic')
    return wrapAnthropic({ messages: { create: original } }).messages.create(p);
  if (provider === 'bedrock')
    return wrapBedrock({ send: original }).send(
      new (streaming ? ConverseStreamCommand : ConverseCommand)({
        modelId: 'm',
        messages: [{ role: 'user', content: [{ text: 'hello' }] }],
      }),
      { abortSignal: controller.signal },
    );
  if (provider === 'google') {
    const client = wrapGoogleGenAI({
      models: { generateContent: original, generateContentStream: original },
    });
    return client.models[streaming ? 'generateContentStream' : 'generateContent'](p);
  }
  const client = wrapGoogleGenAI({
    chats: { create: () => ({ sendMessage: original, sendMessageStream: original }) },
  });
  return client.chats
    .create({ model: 'm' })
    [streaming ? 'sendMessageStream' : 'sendMessage']({ message: 'hello' });
}
async function run(name, content, explicit, work) {
  const events = [];
  configure({
    analytics: { track: (event) => events.push(event) },
    emitSpans: false,
    emitLlmCalls: content,
    captureContent: content,
    flushOnExit: false,
    redact: false,
    eventRules: null,
    credits: null,
  });
  const checkpoints = {};
  // The package version changes with every release; the recorded bytes must not.
  const snapshot = () =>
    JSON.stringify(events).replace(
      /("name":"@rudderstack\/ai","version":")[^"]*"/g,
      '$1<sdk-version>"',
    );
  const action = async (interaction) => {
    try {
      await work(interaction);
    } catch (error) {
      if (name.includes('/retry-503-200/')) throw error;
      /* Provider errors are part of the matrix. */
    }
    checkpoints.beforeEnd = snapshot();
  };
  if (explicit) await aiInteraction({ userId: 'u' }, action);
  else await action();
  checkpoints.beforeFlush = snapshot();
  await flush();
  checkpoints.afterFlush = snapshot();
  results[name] = checkpoints;
}
for (const provider of ['openai', 'responses', 'anthropic', 'bedrock', 'google', 'google.chat'])
  for (const content of [false, true])
    for (const explicit of [false, true])
      for (const outcome of [
        'success',
        'stream-terminal',
        'stream-no-terminal',
        'break-terminal',
        'break-no-terminal',
        'abort-terminal',
        'abort-no-terminal',
        'unread',
        'throw',
        'reject',
        'stream-error',
        'throwing-response-getter',
      ]) {
        const name = `${provider}/${outcome}/content=${content}/interaction=${explicit}`;
        await run(name, content, explicit, async () => {
          const controller = new AbortController();
          const streaming = !['success', 'throw', 'reject', 'throwing-response-getter'].includes(
            outcome,
          );
          const raw = Object.assign(
            (async function* () {
              yield chunk(
                provider,
                outcome.endsWith('terminal') && !outcome.endsWith('no-terminal'),
              );
              if (outcome === 'stream-error')
                throw Object.assign(new Error('stream failed'), { name: 'APIError' });
            })(),
            { controller },
          );
          const original = () => {
            if (outcome === 'throw') throw Object.assign(new Error('failed'), { status: 503 });
            if (outcome === 'reject')
              return Promise.reject(Object.assign(new Error('failed'), { status: 503 }));
            if (outcome === 'throwing-response-getter')
              return Promise.resolve({
                get usage() {
                  throw new Error('getter');
                },
              });
            return Promise.resolve(
              streaming
                ? provider === 'bedrock'
                  ? { stream: raw }
                  : raw
                : provider === 'responses'
                  ? { ...response, output: [] }
                  : response,
            );
          };
          const result = await invoke(provider, original, streaming, controller);
          if (streaming && outcome !== 'unread') {
            for await (const _ of provider === 'bedrock' ? result.stream : result) {
              if (outcome.startsWith('abort')) controller.abort();
              if (outcome.startsWith('abort') || outcome.startsWith('break')) break;
            }
          }
        });
      }
for (const content of [false, true]) {
  await run(`manual/throwing-content/content=${content}`, content, true, (interaction) =>
    interaction.recordCall({
      get inputMessages() {
        throw new Error('content');
      },
    }),
  );
  await run(`manual/getter-order/content=${content}`, content, true, (interaction) => {
    let order = 0;
    interaction.recordCall({
      get model() {
        return `model-${++order}`;
      },
      get inputMessages() {
        order++;
        return [];
      },
    });
  });
}
// Real SDK HTTP retries and raw-response helpers, not simulated wrapper-level retries.
for (const provider of ['openai', 'anthropic', 'google', 'bedrock'])
  for (const content of [false, true])
    for (const explicit of [false, true]) {
      await run(
        `${provider}/retry-503-200/content=${content}/interaction=${explicit}`,
        content,
        explicit,
        async () => {
          let attempts = 0;
          const fetch = async () =>
            new Response(
              JSON.stringify(++attempts === 1 ? { error: { message: 'retry' } } : response),
              {
                status: attempts === 1 ? 503 : 200,
                headers: { 'content-type': 'application/json', 'retry-after-ms': '1' },
              },
            );
          if (provider === 'openai')
            await wrapOpenAI(
              new OpenAI({ apiKey: 'test', fetch, maxRetries: 1 }),
            ).chat.completions.create({ model: 'm', messages: [] });
          else if (provider === 'anthropic')
            await wrapAnthropic(
              new Anthropic({ apiKey: 'test', fetch, maxRetries: 1 }),
            ).messages.create({ model: 'm', messages: [], max_tokens: 1 });
          else if (provider === 'google') {
            const saved = globalThis.fetch;
            globalThis.fetch = fetch;
            try {
              await wrapGoogleGenAI(
                new GoogleGenAI({
                  apiKey: 'test',
                  httpOptions: { retryOptions: { attempts: 2, initialDelay: 1 } },
                }),
              ).models.generateContent({ model: 'm', contents: 'hello' });
            } finally {
              globalThis.fetch = saved;
            }
          } else {
            const client = new BedrockRuntimeClient({
              region: 'us-east-1',
              credentials: { accessKeyId: 'test', secretAccessKey: 'test' },
              maxAttempts: 2,
              retryStrategy: {
                mode: 'standard',
                retry: async (next, args) => {
                  try {
                    return await next(args);
                  } catch {
                    return next(args);
                  }
                },
              },
              requestHandler: {
                handle: async () => {
                  const r = await fetch();
                  return {
                    response: {
                      statusCode: r.status,
                      headers: { 'content-type': 'application/json' },
                      body: new TextEncoder().encode(await r.text()),
                    },
                  };
                },
              },
            });
            await wrapBedrock(client).send(new ConverseCommand({ modelId: 'm', messages: [] }));
          }
          if (attempts !== 2) throw new Error(`Expected two HTTP attempts, got ${attempts}`);
        },
      );
    }
for (const provider of ['openai', 'anthropic'])
  for (const raw of ['asResponse', 'withResponse'])
    for (const content of [false, true])
      for (const explicit of [false, true])
        await run(
          `${provider}/${raw}/content=${content}/interaction=${explicit}`,
          content,
          explicit,
          async () => {
            const fetch = async () =>
              new Response(JSON.stringify(response), {
                headers: { 'content-type': 'application/json' },
              });
            const pending =
              provider === 'openai'
                ? wrapOpenAI(new OpenAI({ apiKey: 'test', fetch })).chat.completions.create({
                    model: 'm',
                    messages: [],
                  })
                : wrapAnthropic(new Anthropic({ apiKey: 'test', fetch })).messages.create({
                    model: 'm',
                    messages: [],
                    max_tokens: 1,
                  });
            await pending[raw]();
          },
        );
console.log(JSON.stringify(results));
