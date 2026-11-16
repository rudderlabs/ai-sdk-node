// Property tests for provider usage parsing: whatever a provider puts in `usage`, the app gets the
// provider SDK's result unchanged and every event the SDK sends still conforms to the spec.

import Anthropic from '@anthropic-ai/sdk';
import { GoogleGenAI } from '@google/genai';
import fc from 'fast-check';
import OpenAI from 'openai';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { aiInteraction, configure } from '../../src/index.ts';
import { wrapAnthropic } from '../../src/anthropic/index.ts';
import { wrapGoogleGenAI } from '../../src/google-genai/index.ts';
import { wrapOpenAI } from '../../src/openai/index.ts';
import { Collect, oddNumber, outcome, runs, specErrors } from './support.ts';

const analytics = new Collect();
const TOKEN_TOTALS = [
  'total_input_tokens',
  'total_output_tokens',
  'total_tokens',
  'total_cached_input_tokens',
  'total_cache_write_tokens',
];

beforeAll(() =>
  configure({ analytics, captureContent: false, emitSpans: false, flushOnExit: false }),
);
afterAll(() => configure({ analytics: null }));

/** An object with some of `keys`, each holding an odd value; or no usage, or any JSON at all. */
const usage = (shape: Record<string, fc.Arbitrary<unknown>>): fc.Arbitrary<unknown> =>
  fc.oneof(
    { weight: 6, arbitrary: fc.record(shape, { requiredKeys: [] }) },
    fc.constant(undefined),
    fc.constant(null),
    fc.jsonValue({ maxDepth: 2 }),
  );

const json = (body: unknown): Response =>
  new Response(JSON.stringify(body), { headers: { 'content-type': 'application/json' } });

/**
 * Runs `call` on the raw and the wrapped client: the app sees the same result or the same error
 * (a provider SDK that `rejects` odd usage throws itself), and the SDK sends one conforming answer.
 */
async function check<C extends object>(
  make: () => C,
  wrap: (client: C) => C,
  call: (client: C) => Promise<unknown>,
  rejects = false,
): Promise<void> {
  analytics.events.length = 0;
  const raw = await outcome(() => call(make()));
  const wrapped = wrap(make());
  const tracked = await outcome(() =>
    aiInteraction({ userId: 'u', conversationId: 'c' }, () => call(wrapped)),
  );
  expect(tracked).toEqual(raw);
  if (!rejects) expect(raw).toHaveProperty('value');
  expect(specErrors(analytics.events)).toEqual([]);
  const answers = analytics.named('ai_response_received');
  expect(answers).toHaveLength(1);
  for (const key of TOKEN_TOTALS) {
    const value = answers[0]![key];
    if (value !== undefined)
      expect(Number.isInteger(value) && (value as number) >= 0, `${key}: ${String(value)}`).toBe(
        true,
      );
  }
}

describe('usage parsing', () => {
  it('OpenAI chat completions', async () => {
    const shape = {
      prompt_tokens: oddNumber,
      completion_tokens: oddNumber,
      total_tokens: oddNumber,
      prompt_tokens_details: fc.oneof(
        oddNumber,
        fc.record({ cached_tokens: oddNumber, audio_tokens: oddNumber }, { requiredKeys: [] }),
      ),
      completion_tokens_details: fc.oneof(
        oddNumber,
        fc.record({ reasoning_tokens: oddNumber }, { requiredKeys: [] }),
      ),
    };
    await fc.assert(
      fc.asyncProperty(usage(shape), async (u) => {
        const body = {
          id: 'chatcmpl-p',
          object: 'chat.completion',
          created: 1760400000,
          model: 'gpt-4.1-mini-2025-04-14',
          choices: [
            { index: 0, message: { role: 'assistant', content: 'ok' }, finish_reason: 'stop' },
          ],
          ...(u === undefined ? {} : { usage: u }),
        };
        await check(
          () =>
            new OpenAI({
              apiKey: 'p',
              baseURL: 'http://property.invalid/v1',
              maxRetries: 0,
              fetch: async () => json(body),
            }),
          wrapOpenAI,
          (c) =>
            c.chat.completions.create({
              model: 'gpt-4.1-mini',
              messages: [{ role: 'user', content: 'hi' }],
            }),
        );
      }),
      runs(),
    );
  });

  it('Anthropic messages', async () => {
    const shape = {
      input_tokens: oddNumber,
      output_tokens: oddNumber,
      cache_read_input_tokens: oddNumber,
      cache_creation_input_tokens: oddNumber,
      cache_creation: fc.oneof(
        oddNumber,
        fc.record(
          { ephemeral_5m_input_tokens: oddNumber, ephemeral_1h_input_tokens: oddNumber },
          { requiredKeys: [] },
        ),
      ),
      server_tool_use: fc.oneof(
        oddNumber,
        fc.record(
          { web_search_requests: oddNumber, web_fetch_requests: oddNumber },
          { requiredKeys: [] },
        ),
      ),
      service_tier: fc.oneof(fc.constantFrom('standard', 'priority', 'batch'), oddNumber),
    };
    await fc.assert(
      fc.asyncProperty(usage(shape), async (u) => {
        const body = {
          id: 'msg_p',
          type: 'message',
          role: 'assistant',
          model: 'claude-sonnet-4-5',
          content: [{ type: 'text', text: 'ok' }],
          stop_reason: 'end_turn',
          stop_sequence: null,
          ...(u === undefined ? {} : { usage: u }),
        };
        await check(
          () =>
            new Anthropic({
              apiKey: 'p',
              baseURL: 'http://property.invalid',
              maxRetries: 0,
              fetch: async () => json(body),
            }),
          wrapAnthropic,
          (c) =>
            c.messages.create({
              model: 'claude-sonnet-4-5',
              max_tokens: 64,
              messages: [{ role: 'user', content: 'hi' }],
            }),
        );
      }),
      runs(),
    );
  });

  it('Google Gen AI generateContent', async () => {
    const shape = {
      promptTokenCount: oddNumber,
      candidatesTokenCount: oddNumber,
      cachedContentTokenCount: oddNumber,
      thoughtsTokenCount: oddNumber,
      toolUsePromptTokenCount: oddNumber,
      totalTokenCount: oddNumber,
    };
    let body: unknown;
    const fetch = vi.spyOn(globalThis, 'fetch').mockImplementation(async () => json(body));
    try {
      await fc.assert(
        fc.asyncProperty(usage(shape), async (u) => {
          body = {
            candidates: [
              {
                content: { role: 'model', parts: [{ text: 'ok' }] },
                finishReason: 'STOP',
                index: 0,
              },
            ],
            modelVersion: 'gemini-2.5-flash',
            responseId: 'resp-p',
            ...(u === undefined ? {} : { usageMetadata: u }),
          };
          await check(
            () =>
              new GoogleGenAI({
                apiKey: 'p',
                httpOptions: { baseUrl: 'http://property.invalid' },
              }),
            wrapGoogleGenAI,
            async (c) => {
              // The SDK returns a class instance with getters; compare its plain data.
              const r = await c.models.generateContent({
                model: 'gemini-2.5-flash',
                contents: 'hi',
              });
              return JSON.parse(JSON.stringify(r)) as unknown;
            },
            true,
          );
        }),
        runs(),
      );
    } finally {
      fetch.mockRestore();
    }
  });
});
