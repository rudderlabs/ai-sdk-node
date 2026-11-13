import OpenAI from 'openai';
import Anthropic from '@anthropic-ai/sdk';
import { GoogleGenAI } from '@google/genai';
import {
  BedrockRuntimeClient,
  ConverseCommand,
  ConverseStreamCommand,
} from '@aws-sdk/client-bedrock-runtime';
import { expect, it, vi } from 'vitest';
import { aiInteraction } from '../src/index.ts';
import { wrapOpenAI } from '../src/openai/index.ts';
import { wrapAnthropic } from '../src/anthropic/index.ts';
import { wrapBedrock } from '../src/bedrock/index.ts';
import { wrapGoogleGenAI } from '../src/google-genai/index.ts';
import { setup } from './helpers.ts';

const providers = [
  'openai.chat',
  'openai.responses',
  'anthropic',
  'bedrock',
  'google',
  'google.chat',
] as const;
type Provider = (typeof providers)[number];

function call(
  provider: Provider,
  streaming: boolean,
  failure: 'throw' | 'reject' | 'transport',
): () => unknown {
  const error = Object.assign(new Error('request failed'), { status: 503 });
  const create = (_params: unknown) => {
    if (failure === 'throw') throw error;
    return Promise.reject(error);
  };
  const fetch = () => Promise.reject(new TypeError('fetch failed'));
  const transport = failure === 'transport';
  const params = {
    model: 'm',
    messages: [],
    input: 'hello',
    contents: 'hello',
    max_tokens: 1,
    stream: streaming,
  };
  if (provider === 'openai.chat' || provider === 'openai.responses') {
    const client = wrapOpenAI(
      transport
        ? new OpenAI({ apiKey: 'test', fetch, maxRetries: 0 })
        : { chat: { completions: { create } }, responses: { create } },
    );
    return () =>
      provider === 'openai.chat'
        ? client.chat.completions.create(params)
        : client.responses.create(params);
  }
  if (provider === 'anthropic') {
    const client = wrapAnthropic(
      transport
        ? new Anthropic({ apiKey: 'test', fetch, maxRetries: 0 })
        : { messages: { create } },
    );
    return () => client.messages.create(params);
  }
  if (provider === 'bedrock') {
    const client = wrapBedrock(
      transport
        ? new BedrockRuntimeClient({
            region: 'us-east-1',
            credentials: { accessKeyId: 'test', secretAccessKey: 'test' },
            maxAttempts: 1,
            requestHandler: { handle: fetch },
          })
        : { send: create },
    );
    return () =>
      streaming
        ? client.send(new ConverseStreamCommand({ modelId: 'm', messages: [] }))
        : client.send(new ConverseCommand({ modelId: 'm', messages: [] }));
  }
  if (transport) vi.stubGlobal('fetch', fetch);
  const client = wrapGoogleGenAI(
    transport
      ? new GoogleGenAI({ apiKey: 'test', httpOptions: { retryOptions: { attempts: 1 } } })
      : {
          models: { generateContent: create, generateContentStream: create },
          chats: {
            create: (_params: unknown) => ({ sendMessage: create, sendMessageStream: create }),
          },
        },
  );
  if (provider === 'google')
    return () =>
      streaming
        ? client.models.generateContentStream(params)
        : client.models.generateContent(params);
  const chat = client.chats.create({ model: 'm' });
  return () =>
    streaming
      ? chat.sendMessageStream({ message: 'hello' })
      : chat.sendMessage({ message: 'hello' });
}

it.each(
  providers.flatMap((provider) =>
    [false, true].flatMap((streaming) =>
      (['throw', 'reject', 'transport'] as const).map((failure) => ({
        provider,
        streaming,
        failure,
      })),
    ),
  ),
)(
  'spans off emits $provider $failure failure before end, streaming=$streaming',
  async ({ provider, streaming, failure }) => {
    const analytics = setup({ emitLlmCalls: true, emitSpans: false });
    try {
      const invoke = call(provider, streaming, failure);
      await aiInteraction({ userId: 'u' }, async () => {
        await expect(Promise.resolve().then(invoke)).rejects.toBeDefined();
        expect(analytics.named('ai_response_received')).toHaveLength(0);
        expect(analytics.one('ai_llm_response_received').properties.error_type).toBeDefined();
        expect(analytics.names()).toEqual(['ai_user_prompt_created', 'ai_llm_response_received']);
      });
      expect(analytics.names()).toEqual([
        'ai_user_prompt_created',
        'ai_llm_response_received',
        'ai_response_received',
      ]);
    } finally {
      vi.unstubAllGlobals();
    }
  },
);
