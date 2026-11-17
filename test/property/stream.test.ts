// Property tests for stream parsing, seeded from the recorded streams in spec/fixtures/cassettes:
// however the bytes are split, the app and the data plane see the same thing; however a stream is
// cut short or corrupted, the app sees exactly what the provider SDK alone gives it.

import Anthropic from '@anthropic-ai/sdk';
import fc from 'fast-check';
import OpenAI from 'openai';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { aiInteraction, configure } from '../../src/index.ts';
import { wrapAnthropic } from '../../src/anthropic/index.ts';
import { wrapOpenAI } from '../../src/openai/index.ts';
import { chunked, Collect, cutsIn, outcome, runs, specErrors, sseBody, stable } from './support.ts';

type Fetch = () => Promise<Response>;

interface StreamCase {
  name: string;
  body: Uint8Array;
  /** Streams one request on a raw (`wrapped` false) or wrapped client and returns the chunks. */
  consume(fetch: Fetch, wrapped: boolean): Promise<unknown>;
}

/** Every chunk the app got, and the error that ended the stream early, if any. */
async function collect(
  stream: AsyncIterable<unknown>,
): Promise<{ chunks: unknown[]; error?: string }> {
  const chunks: unknown[] = [];
  try {
    for await (const chunk of stream) chunks.push(JSON.parse(JSON.stringify(chunk)));
  } catch (error) {
    return {
      chunks,
      error: error instanceof Error ? `${error.name}: ${error.message}` : String(error),
    };
  }
  return { chunks };
}

const openai = (fetch: Fetch, wrapped: boolean): OpenAI => {
  const client = new OpenAI({
    apiKey: 'p',
    baseURL: 'http://property.invalid/v1',
    maxRetries: 0,
    fetch,
  });
  return wrapped ? wrapOpenAI(client) : client;
};

const CASES: StreamCase[] = [
  {
    name: 'OpenAI chat completions',
    body: sseBody('examples/node-openai.json'),
    consume: async (fetch, wrapped) =>
      collect(
        await openai(fetch, wrapped).chat.completions.create({
          model: 'gpt-4.1-mini',
          messages: [{ role: 'user', content: 'hi' }],
          stream: true,
          // The recorded stream ends with a usage chunk; without asking for it, the wrapper
          // (which asks on the app's behalf) would rightly hide that chunk from the app.
          stream_options: { include_usage: true },
        }),
      ),
  },
  {
    name: 'OpenAI Responses',
    body: sseBody('examples/node-openai-responses.json'),
    consume: async (fetch, wrapped) =>
      collect(
        await openai(fetch, wrapped).responses.create({
          model: 'gpt-4.1-mini',
          input: 'hi',
          stream: true,
        }),
      ),
  },
  {
    name: 'Anthropic messages',
    body: sseBody('examples/node-anthropic.json'),
    consume: async (fetch, wrapped) => {
      const client = new Anthropic({
        apiKey: 'p',
        baseURL: 'http://property.invalid',
        maxRetries: 0,
        fetch,
      });
      return collect(
        await (wrapped ? wrapAnthropic(client) : client).messages.create({
          model: 'claude-sonnet-4-5',
          max_tokens: 64,
          messages: [{ role: 'user', content: 'hi' }],
          stream: true,
        }),
      );
    },
  },
];

const analytics = new Collect();
const seen = (): unknown[] => analytics.events.map((e) => [e.event, stable(e.properties)]);
/** One wrapped stream inside an interaction, with the body delivered in pieces split at `cuts`. */
const tracked = (c: StreamCase, body: Uint8Array, cuts: number[]) =>
  outcome(() =>
    aiInteraction({ userId: 'u', conversationId: 'c' }, () =>
      c.consume(async () => chunked(body, cuts), true),
    ),
  );

beforeAll(() =>
  configure({ analytics, captureContent: false, emitSpans: false, flushOnExit: false }),
);
afterAll(() => configure({ analytics: null }));

describe.each(CASES)('$name stream', (c) => {
  it('gives the same chunks and events however the bytes are split', async () => {
    analytics.events.length = 0;
    const whole = await tracked(c, c.body, []);
    // The recorded stream itself must go through: no error before or during iteration.
    expect(whole).toEqual({ value: { chunks: expect.any(Array) } });
    const events = seen();
    expect(events.length).toBeGreaterThan(0);
    await fc.assert(
      fc.asyncProperty(cutsIn(c.body.length), async (cuts) => {
        analytics.events.length = 0;
        expect(await tracked(c, c.body, cuts)).toEqual(whole);
        expect(seen()).toEqual(events);
        expect(specErrors(analytics.events)).toEqual([]);
      }),
      runs(),
    );
  });

  it('passes a cut or corrupted stream through as the provider SDK alone does', async () => {
    await fc.assert(
      fc.asyncProperty(
        fc.nat({ max: c.body.length }),
        fc.uint8Array({ maxLength: 64 }),
        cutsIn(c.body.length),
        async (keep, junk, cuts) => {
          const body = new Uint8Array([...c.body.subarray(0, keep), ...junk]);
          const raw = await outcome(() => c.consume(async () => chunked(body, cuts), false));
          analytics.events.length = 0;
          expect(await tracked(c, body, cuts)).toEqual(raw);
          expect(analytics.named('ai_response_received')).toHaveLength(1);
          expect(specErrors(analytics.events)).toEqual([]);
        },
      ),
      runs(),
    );
  });
});
