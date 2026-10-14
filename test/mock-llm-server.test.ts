// The mock LLM server's edge modes (spec/fixtures/CASSETTE-FORMAT.md), through the real provider clients.
import Anthropic from '@anthropic-ai/sdk';
import OpenAI from 'openai';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { startMockLlmServer, type MockLlmServer } from '@internal/testkit';

let llm: MockLlmServer;
beforeAll(async () => {
  llm = await startMockLlmServer();
});
afterAll(() => llm.close());

const openai = () => new OpenAI({ apiKey: 'test', baseURL: llm.openaiBaseUrl, maxRetries: 0 });
const anthropic = () =>
  new Anthropic({ apiKey: 'test', baseURL: llm.anthropicBaseUrl, maxRetries: 0 });
const chat = (model: string) =>
  openai().chat.completions.create({ model, messages: [{ role: 'user', content: 'hi' }] });
const message = (model: string) =>
  anthropic().messages.create({
    model,
    max_tokens: 30,
    messages: [{ role: 'user', content: 'hi' }],
  });

describe('mock LLM server edge modes', () => {
  it.each([
    ['mock-unauthorized', 401, 'invalid_request_error', 'invalid_api_key'],
    ['mock-forbidden', 403, 'invalid_request_error', 'permission_denied'],
  ])('OpenAI %s is HTTP %s', async (model, status, type, code) => {
    await expect(chat(model)).rejects.toMatchObject({ status, type, code });
  });

  it.each([
    ['mock-unauthorized', 401, 'authentication_error'],
    ['mock-forbidden', 403, 'permission_error'],
  ])('Anthropic %s is HTTP %s', async (model, status, type) => {
    await expect(message(model)).rejects.toMatchObject({ status, error: { error: { type } } });
  });

  it.each([
    ['OpenAI 429', () => chat('gpt-rate-limit'), 429],
    ['Anthropic 529', () => message('claude-overloaded'), 529],
  ])('%s carries retry-after: 1', async (_, call, status) => {
    const error = (await call().catch((e: unknown) => e)) as { status: number; headers: Headers };
    expect(error.status).toBe(status);
    expect(error.headers.get('retry-after')).toBe('1');
  });

  it('reports 4 reasoning tokens on chat and responses usage', async () => {
    expect((await chat('gpt-mock')).usage?.completion_tokens_details?.reasoning_tokens).toBe(4);
    const response = await openai().responses.create({ model: 'gpt-mock', input: 'hi' });
    expect(response.usage?.output_tokens_details?.reasoning_tokens).toBe(4);
  });

  it('adds a thinking block when the request enables thinking', async () => {
    const params = {
      model: 'claude-mock',
      max_tokens: 2048,
      thinking: { type: 'enabled' as const, budget_tokens: 1024 },
      messages: [{ role: 'user' as const, content: 'hi' }],
    };
    const json = await anthropic().messages.create(params);
    expect(json.content[0]).toEqual({
      type: 'thinking',
      thinking: 'I should answer concisely.',
      signature: 'mock-signature',
    });
    const types: string[] = [];
    const stream = anthropic().messages.stream(params);
    stream.on('streamEvent', (event) => types.push(event.type));
    const streamed = await stream.finalMessage();
    expect(streamed.content[0]).toEqual(json.content[0]);
    expect(streamed.content[1]).toMatchObject({ type: 'text' });
    // The client consumes ping as a keepalive; the stream still completes.
    expect(types[0]).toBe('message_start');
    expect(types.at(-1)).toBe('message_stop');
    expect((await message('claude-mock')).content[0]?.type).toBe('text');
  });

  it('sends ping right after message_start on every Anthropic stream', async () => {
    const res = await fetch(`${llm.anthropicBaseUrl}/v1/messages`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ model: 'claude-mock', max_tokens: 30, stream: true, messages: [] }),
    });
    const events = [...(await res.text()).matchAll(/^event: (\S+)/gm)].map((m) => m[1]);
    expect(events.slice(0, 2)).toEqual(['message_start', 'ping']);
  });

  it('raises the mock-stream-error mid-stream error', async () => {
    await expect(
      anthropic()
        .messages.stream({
          model: 'mock-stream-error',
          max_tokens: 30,
          messages: [{ role: 'user', content: 'hi' }],
        })
        .finalMessage(),
    ).rejects.toThrow(/overloaded_error/);
  });
});
