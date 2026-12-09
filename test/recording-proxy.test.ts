// The recording proxy in front of the mock LLM server, driven by the real provider clients.
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import Anthropic from '@anthropic-ai/sdk';
import { AnthropicBedrock } from '@anthropic-ai/bedrock-sdk';
import OpenAI from 'openai';
import { afterAll, beforeAll, expect, it } from 'vitest';
import {
  providerFacts,
  readCassette,
  replayCassette,
  startMockLlmServer,
  startRecordingProxy,
  type MockLlmServer,
  type RecordingProxy,
} from '@internal/testkit';

let llm: MockLlmServer;
let proxy: RecordingProxy;
beforeAll(async () => {
  llm = await startMockLlmServer();
  proxy = await startRecordingProxy({
    upstream: llm.url,
    bodyOverride: { pathSuffix: '/chat/completions', body: { reasoning_effort: 'none' } },
  });
});
afterAll(() => Promise.all([proxy.close(), llm.close()]));

it('forwards, streams back and records chat and messages calls', async () => {
  const openai = new OpenAI({ apiKey: 'sk-test-0123456789abcdefghij', baseURL: `${proxy.url}/v1` });
  const anthropic = new Anthropic({ apiKey: 'test', baseURL: proxy.url });
  const messages = [{ role: 'user' as const, content: 'Hello there' }];

  const json = await openai.chat.completions.create({ model: 'gpt-mock', messages });
  expect(json.choices[0]?.message.content).toContain('Thanks for reaching out');

  const stream = await openai.chat.completions.create({
    model: 'gpt-mock',
    messages,
    stream: true,
    stream_options: { include_usage: true },
  });
  let text = '';
  for await (const chunk of stream) text += chunk.choices[0]?.delta.content ?? '';
  expect(text).toBe(json.choices[0]?.message.content);

  const message = await anthropic.messages
    .stream({ model: 'claude-mock', max_tokens: 30, messages })
    .finalMessage();
  expect(message.content[0]).toMatchObject({ type: 'text' });

  // The override reaches the upstream on chat routes only; the client's encoding is replaced.
  const [first, second, third] = llm.requests;
  expect(first!.body).toMatchObject({ model: 'gpt-mock', reasoning_effort: 'none' });
  expect(second!.body).toMatchObject({ stream: true, reasoning_effort: 'none' });
  expect(third!.body).not.toHaveProperty('reasoning_effort');
  expect(first!.headers['accept-encoding']).toBe('identity');

  const cassette = proxy.cassette();
  expect(cassette).toMatchObject({ synthetic: false, recorded_at: expect.any(String) });
  expect(cassette.interactions.map((i) => i.request)).toEqual([
    { method: 'POST', path: '/v1/chat/completions' },
    { method: 'POST', path: '/v1/chat/completions' },
    { method: 'POST', path: '/v1/messages' },
  ]);
  expect(cassette.interactions[1]!.response.events!.at(-1)).toEqual({ payload: '[DONE]' });
  expect(cassette.interactions[2]!.response.events![1]).toEqual({
    event: 'ping',
    payload: { type: 'ping' },
  });

  const usage = json.usage!;
  expect(providerFacts(cassette)).toEqual([
    {
      api: 'openai.chat',
      status: 'success',
      model: json.model,
      finish_reason: 'stop',
      usage: {
        input: usage.prompt_tokens,
        output: usage.completion_tokens,
        cached: 0,
        cache_write: 0,
        reasoning: 4,
      },
      tools: [],
    },
    expect.objectContaining({
      api: 'openai.chat',
      status: 'success',
      usage: expect.objectContaining({ input: usage.prompt_tokens, reasoning: 4 }),
    }),
    {
      api: 'anthropic.messages',
      status: 'success',
      model: 'claude-mock',
      finish_reason: 'end_turn',
      usage: {
        input: message.usage.input_tokens,
        output: message.usage.output_tokens,
        cached: 0,
        cache_write: 0,
        reasoning: 0,
      },
      tools: [],
    },
  ]);
});

it('records a stream the client aborted to its end', async () => {
  // An upstream that streams slowly, so the client leaves before it ends.
  const events = ['one', 'two', 'three'];
  const upstream = createServer((_req, res) => {
    void (async () => {
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      for (const name of events) {
        res.write(`event: ${name}\ndata: {"type":"${name}"}\n\n`);
        await new Promise((resolve) => setTimeout(resolve, 50));
      }
      res.end();
    })();
  });
  await new Promise<void>((resolve) => upstream.listen(0, '127.0.0.1', resolve));
  const aborting = await startRecordingProxy({
    upstream: `http://127.0.0.1:${(upstream.address() as AddressInfo).port}`,
  });
  try {
    const controller = new AbortController();
    const response = await fetch(`${aborting.url}/v1/messages`, {
      method: 'POST',
      signal: controller.signal,
    });
    await response.body!.getReader().read();
    controller.abort();
    await aborting.idle();
    expect(aborting.cassette().interactions[0]!.response.events).toEqual(
      events.map((name) => ({ event: name, payload: { type: name } })),
    );
  } finally {
    await aborting.close();
    await new Promise((resolve) => upstream.close(resolve));
  }
});

it('replays and records a Bedrock event stream for the real AnthropicBedrock client', async () => {
  const cassette = readCassette('examples/node-anthropic-cloud-bedrock.json');
  replayCassette(llm, cassette);
  const bedrock = new AnthropicBedrock({
    apiKey: 'test-bedrock-key',
    awsRegion: 'us-east-1',
    baseURL: proxy.url,
    maxRetries: 0,
  });
  const model = 'us.anthropic.claude-haiku-4-5-20251001-v1:0';
  const messages = [{ role: 'user' as const, content: 'Hello there' }];
  await bedrock.messages.create({ model, max_tokens: 30, messages });
  const message = await bedrock.messages.stream({ model, max_tokens: 30, messages }).finalMessage();
  expect(message.content[0]).toMatchObject({ type: 'text', text: 'Hello there, happy to help!' });

  await proxy.idle();
  const recorded = proxy.cassette().interactions.slice(-2);
  expect(recorded.map((i) => i.response)).toEqual(cassette.interactions.map((i) => i.response));
  expect(providerFacts({ synthetic: false, interactions: recorded })).toEqual(
    providerFacts(cassette),
  );
});

it('gives each completion its own ID when asked, also when the ID is split across chunks', async () => {
  // Ollama answers every call with an ID drawn from 999 values: here, always the same one.
  const ollama = createServer((req, res) => {
    req.resume();
    req.on('end', () => {
      if (req.url?.endsWith('stream')) {
        res.writeHead(200, { 'content-type': 'text/event-stream' });
        res.write('data: {"id":"chatcmpl-');
        setTimeout(() => res.end('7","choices":[]}\n\ndata: [DONE]\n\n'), 10);
      } else {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end('{"id":"chatcmpl-7","choices":[]}');
      }
    });
  });
  await new Promise<void>((resolve) => ollama.listen(0, '127.0.0.1', resolve));
  const unique = await startRecordingProxy({
    upstream: `http://127.0.0.1:${String((ollama.address() as AddressInfo).port)}`,
    uniqueCompletionIds: true,
  });
  try {
    const bodies: string[] = [];
    for (const path of ['/json', '/json', '/stream'])
      bodies.push(
        await (await fetch(`${unique.url}${path}`, { method: 'POST', body: '{}' })).text(),
      );
    expect(bodies).toEqual([
      '{"id":"chatcmpl-7-0","choices":[]}',
      '{"id":"chatcmpl-7-1","choices":[]}',
      'data: {"id":"chatcmpl-7-2","choices":[]}\n\ndata: [DONE]\n\n',
    ]);
    await unique.idle();
    expect(unique.cassette().interactions.map((i) => i.response.body ?? i.response.events)).toEqual(
      [
        { id: 'chatcmpl-7-0', choices: [] },
        { id: 'chatcmpl-7-1', choices: [] },
        [{ payload: { id: 'chatcmpl-7-2', choices: [] } }, { payload: '[DONE]' }],
      ],
    );
  } finally {
    await unique.close();
    await new Promise((resolve) => ollama.close(resolve));
  }
});
