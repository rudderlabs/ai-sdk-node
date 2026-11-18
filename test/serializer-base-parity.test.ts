import { readFileSync } from 'node:fs';
import type { PausedInteraction } from '../src/index.ts';
import { expect, it } from 'vitest';
import OpenAI from 'openai';
import Anthropic from '@anthropic-ai/sdk';
import { GoogleGenAI } from '@google/genai';
import { ConverseStreamCommand } from '@aws-sdk/client-bedrock-runtime';
import { startMockLlmServer } from '@internal/testkit';
import { setup } from './helpers.ts';
import { startInteraction } from '../src/index.ts';
import { wrapOpenAI } from '../src/openai/index.ts';
import { wrapAnthropic } from '../src/anthropic/index.ts';
import { wrapGoogleGenAI } from '../src/google-genai/index.ts';
import { wrapBedrock } from '../src/bedrock/index.ts';
import { createSpanProcessor } from '../src/tracing/setup.ts';
import { fixtureToSpan } from './tracing/helpers.ts';
it('same-source repeats update changed flags on the held call', () => {
  const analytics = setup({ emitLlmCalls: true, credits: (c) => (c.byok ? 2 : 1) });
  const i = startInteraction({ userId: 'u' });
  const call = {
    provider: 'openai',
    model: 'm',
    integration: 'tracing' as const,
    responseId: 'same',
    startedAt: 100,
    endedAt: 110,
    inputTokens: 10,
  };
  i.recordCall({ ...call, byok: false, fallbackUsed: false });
  i.recordCall({ ...call, byok: true, fallbackUsed: true });
  i.end();
  const p = analytics.one('ai_llm_response_received').properties;
  expect(p).toMatchObject({ byok: true, fallback_used: true, credits: 2 });
});

it.each(['openai-chat', 'openai-responses', 'anthropic', 'google', 'bedrock'])(
  'caller-cancelled %s wrapper plus processor twin never bills',
  async (provider) => {
    const analytics = setup({ emitSpans: true, emitLlmCalls: true, credits: () => 7 });
    const llm = await startMockLlmServer();
    const processor = createSpanProcessor({ analytics, processor: 'simple', productEvents: true });
    const i = startInteraction({ userId: 'u' });
    try {
      await i.run(async () => {
        let stream: AsyncIterable<unknown>;
        if (provider.startsWith('openai')) {
          const client = wrapOpenAI(
            new OpenAI({ apiKey: 'test', baseURL: llm.openaiBaseUrl, maxRetries: 0 }),
          );
          stream =
            provider === 'openai-chat'
              ? await client.chat.completions.create({
                  model: 'gpt-4o-mini',
                  messages: [{ role: 'user', content: 'hi' }],
                  stream: true,
                })
              : await client.responses.create({ model: 'gpt-4o-mini', input: 'hi', stream: true });
        } else if (provider === 'anthropic') {
          const client = wrapAnthropic(
            new Anthropic({ apiKey: 'test', baseURL: llm.anthropicBaseUrl, maxRetries: 0 }),
          );
          stream = await client.messages.create({
            model: 'claude-sonnet-4-5',
            messages: [{ role: 'user', content: 'hi' }],
            max_tokens: 10,
            stream: true,
          });
        } else if (provider === 'google') {
          const client = wrapGoogleGenAI(
            new GoogleGenAI({ apiKey: 'test', httpOptions: { baseUrl: llm.googleBaseUrl } }),
          );
          stream = await client.models.generateContentStream({
            model: 'gemini-2.5-flash',
            contents: 'hi',
          });
        } else {
          // The lowest supported Bedrock client speaks HTTP/1.1, the mock's Bedrock port only h2.
          const client = wrapBedrock({
            send: async (_command: unknown) => ({
              stream: (async function* () {
                yield { messageStart: { role: 'assistant' } };
                yield { contentBlockDelta: { contentBlockIndex: 0, delta: { text: 'hi' } } };
              })(),
              $metadata: {},
            }),
          });
          const result = await client.send(
            new ConverseStreamCommand({
              modelId: 'anthropic.claude-sonnet-4-5-20250929-v1:0',
              messages: [{ role: 'user', content: [{ text: 'hi' }] }],
            }),
          );
          stream = result.stream!;
        }
        for await (const _ of stream) break;
      });
      const wrapperSpan = analytics.named('ai_otel_span').at(-1)!.properties;
      const gen = wrapperSpan.gen_ai as Record<string, unknown>;
      const startMs = Date.parse(wrapperSpan.start_time as string);
      const endMs = Date.parse(wrapperSpan.end_time as string);
      i.run(() =>
        processor.onEnd(
          fixtureToSpan({
            traceId: 'a'.repeat(32),
            spanId: 'b'.repeat(16),
            name: 'chat',
            kind: 'client',
            startTimeUnixNano: String(BigInt(startMs) * 1000000n),
            endTimeUnixNano: String(BigInt(Math.max(endMs, startMs + 1)) * 1000000n),
            attributes: {
              'rudderstack.interaction_id': i.id,
              'gen_ai.operation.name': 'chat',
              'gen_ai.provider.name': gen.provider_name,
              'gen_ai.response.model': gen.response_model ?? gen.request_model,
              'gen_ai.usage.input_tokens': 10,
              'gen_ai.usage.output_tokens': 2,
            },
          }),
        ),
      );
      i.end();
      expect(analytics.response()).toMatchObject({
        response_status: 'cancelled',
        llm_call_count: 1,
      });
      expect(analytics.response()).not.toHaveProperty('total_credits');
      for (const e of analytics.named('ai_llm_response_received'))
        expect(e.properties).not.toHaveProperty('credits');
    } finally {
      i.end();
      await processor.shutdown();
      await llm.close();
    }
  },
);

it('R2 legacy failed pending calls keep credits through every metadata enrichment', () => {
  const fixture = JSON.parse(
    readFileSync(
      new URL('../spec/fixtures/pause-pending-usage-v0.1.json', import.meta.url),
      'utf8',
    ),
  ).legacy_failed_credits;
  for (const error of fixture.error_types)
    for (const field of ['agentName', 'callPurpose', 'fallbackUsed', 'byok'])
      for (const explicit of [undefined, true, false]) {
        const a = setup({
          emitLlmCalls: true,
          credits: () => {
            throw new Error('failed call priced');
          },
        });
        const snapshot = JSON.parse(JSON.stringify(fixture.snapshot)) as PausedInteraction;
        const pending = snapshot.pending_calls![0]!;
        pending.error_type = error;
        if (explicit !== undefined) pending.credits_explicit = explicit;
        const i = startInteraction({ resume: snapshot });
        i.recordCall({
          provider: 'openai',
          model: 'gpt-4o',
          inputTokens: 10,
          outputTokens: 2,
          integration: 'openai',
          startedAt: 100,
          endedAt: 110,
          responseId: 'legacy',
          [field]: field === 'byok' || field === 'fallbackUsed' ? true : 'answer',
        });
        i.end();
        if (explicit === false) {
          expect(a.response()).not.toHaveProperty('total_credits');
          expect(a.named('ai_llm_response_received')[0]!.properties).not.toHaveProperty('credits');
        } else {
          expect(a.response()).toMatchObject(fixture.expected);
          expect(a.named('ai_llm_response_received')[0]!.properties).toMatchObject({
            credits: 7,
            error_type: error,
          });
        }
      }
});

it.each(['span-first', 'wrapper-first'] as const)(
  'cancelled wrappers retain base credits with an unset-status twin (%s)',
  (order) => {
    const a = setup({ emitLlmCalls: true, credits: () => 7 });
    const i = startInteraction({ userId: 'u' });
    const call = {
      provider: 'openai',
      model: 'gpt-4o',
      responseId: 'cancelled-twin',
      inputTokens: 10,
      startedAt: 100,
      endedAt: 110,
    };
    const wrapper = () => i.recordCall({ ...call, integration: 'openai', errorType: 'cancelled' });
    const tracing = () => i.recordCall({ ...call, integration: 'tracing' });
    if (order === 'span-first') {
      tracing();
      wrapper();
    } else {
      wrapper();
      tracing();
    }
    i.end();
    expect(a.response()).toMatchObject({ response_status: 'cancelled', llm_call_count: 1 });
    expect(a.response()).not.toHaveProperty('total_credits');
    expect(a.one('ai_llm_response_received').properties).not.toHaveProperty('credits');
  },
);
