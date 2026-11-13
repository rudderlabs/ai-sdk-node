// SDK-6798 review: tool results and media never carry bytes; one modality and file-part scheme.
import { ConverseCommand } from '@aws-sdk/client-bedrock-runtime';
import Anthropic from '@anthropic-ai/sdk';
import { AIMessage, HumanMessage, ToolMessage } from '@langchain/core/messages';
import { BaseChatModel } from '@langchain/core/language_models/chat_models';
import type { BaseMessage } from '@langchain/core/messages';
import type { ChatResult } from '@langchain/core/outputs';
import { wrapLanguageModel, type LanguageModel } from 'ai';
import { MockLanguageModelV4 } from 'ai/test';
import { startMockLlmServer, type MockLlmServer } from '@internal/testkit';
import OpenAI from 'openai';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { aiInteraction, startInteraction } from '../src/index.ts';
import { wrapAnthropic } from '../src/anthropic/index.ts';
import { wrapBedrock } from '../src/bedrock/index.ts';
import { RudderStackCallbackHandler } from '../src/langchain/index.ts';
import { wrapOpenAI } from '../src/openai/index.ts';
import { rudderstackMiddleware } from '../src/vercel-ai-sdk/index.ts';
import { setup } from './helpers.ts';

const CONTENT = { captureContent: true, emitLlmCalls: true } as const;
const llm1 = (a: ReturnType<typeof setup>) => a.one('ai_llm_response_received').properties;
const wire = (a: ReturnType<typeof setup>) => JSON.stringify(a.events);
const LEAK = /SECRETBYTES|SECRETB64|SECRETB64RAW|c2VjcmV0|\bbase64,/;

describe('generic binary sanitiser', () => {
  const run = (parts: unknown[]) => {
    const analytics = setup(CONTENT);
    const i = startInteraction({ userId: 'u' });
    i.recordCall({
      provider: 'openai',
      model: 'm',
      inputMessages: [{ role: 'tool', parts }] as never,
    });
    i.end();
    return llm1(analytics).input_messages as Array<{ parts: Array<Record<string, unknown>> }>;
  };

  it('drops native and serialized bytes, preserves numeric objects, replaces data: URIs and drops media payload keys', () => {
    const [m] = run([
      {
        type: 'tool_call_response',
        id: 't',
        response: {
          bytes: new Uint8Array([1, 2, 3]),
          asObject: { 0: 1, 1: 2, 2: 255 },
          buffer: { type: 'Buffer', data: [1, 2, 3] },
          image: {
            type: 'image',
            source_type: 'base64',
            data: 'SECRETB64',
            mime_type: 'image/png',
          },
          inline: { inlineData: { data: 'SECRETB64', mimeType: 'image/png' } },
          url: 'data:image/png;base64,SECRETB64',
          nested: [{ type: 'media', data: 'SECRETB64', mediaType: 'image/png' }],
          keep: { data: 'hello', rows: 2 },
          list: [1, 2, 3],
          text: 'data: not a uri',
        },
      },
    ]);
    expect(m?.parts[0]?.response).toEqual({
      asObject: { 0: 1, 1: 2, 2: 255 },
      image: { type: 'image', source_type: 'base64', mime_type: 'image/png' },
      inline: { inlineData: { mimeType: 'image/png' } },
      url: 'data:image/png',
      nested: [{ type: 'media', mediaType: 'image/png' }],
      keep: { data: 'hello', rows: 2 },
      list: [1, 2, 3],
      text: 'data: not a uri',
    });
  });
});

describe('Bedrock tool results', () => {
  it('maps toolResult blocks and never sends image bytes', async () => {
    const analytics = setup(CONTENT);
    const bedrock = wrapBedrock({
      send: (_command: unknown) =>
        Promise.resolve({
          output: { message: { role: 'assistant', content: [{ text: 'ok' }] } },
          usage: { inputTokens: 1, outputTokens: 1 },
          stopReason: 'end_turn',
        }),
    });
    await aiInteraction({ userId: 'u' }, () =>
      bedrock.send(
        new ConverseCommand({
          modelId: 'm',
          messages: [
            {
              role: 'user',
              content: [
                {
                  toolResult: {
                    toolUseId: 't1',
                    content: [
                      { text: 'chart' },
                      { image: { format: 'png', source: { bytes: new Uint8Array([83, 69, 67]) } } },
                      {
                        document: {
                          format: 'pdf',
                          name: 'a',
                          source: { bytes: new Uint8Array([1]) },
                        },
                      },
                    ],
                  },
                },
              ],
            },
          ],
        }),
      ),
    );
    expect(llm1(analytics).input_messages).toEqual([
      {
        role: 'tool',
        parts: [
          {
            type: 'tool_call_response',
            id: 't1',
            response: [
              { type: 'text', content: 'chart' },
              { type: 'blob', modality: 'image', mime_type: 'image/png' },
              { type: 'blob', modality: 'document' },
            ],
          },
        ],
      },
    ]);
    expect(wire(analytics)).not.toMatch(/"0":83|\[83,69,67\]/);
  });
});

class ScriptedChat extends BaseChatModel {
  constructor() {
    super({});
  }
  _llmType(): string {
    return 'scripted';
  }
  override bindTools(): this {
    return this;
  }
  async _generate(_m: BaseMessage[]): Promise<ChatResult> {
    return { generations: [{ text: 'ok', message: new AIMessage('ok') }] };
  }
}

describe('LangChain tool results', () => {
  it('maps image and file blocks of a ToolMessage and never sends base64', async () => {
    const analytics = setup(CONTENT);
    await aiInteraction({ userId: 'u' }, () =>
      new ScriptedChat().invoke(
        [
          new HumanMessage('hi'),
          new ToolMessage({
            tool_call_id: 'c1',
            content: [
              { type: 'text', text: 'see' },
              { type: 'image', source_type: 'base64', data: 'SECRETB64', mime_type: 'image/png' },
              { type: 'image_url', image_url: { url: 'data:image/png;base64,SECRETB64' } },
              {
                type: 'file',
                source_type: 'base64',
                data: 'SECRETB64',
                mime_type: 'application/pdf',
              },
            ] as never,
          }),
        ],
        { callbacks: [new RudderStackCallbackHandler()] },
      ),
    );
    const tool = (llm1(analytics).input_messages as Array<{ role: string; parts: unknown[] }>)[1];
    expect(tool?.parts).toEqual([
      {
        type: 'tool_call_response',
        id: 'c1',
        response: [
          { type: 'text', content: 'see' },
          { type: 'blob', modality: 'image', mime_type: 'image/png' },
          { type: 'blob', modality: 'image', mime_type: 'image/png' },
          { type: 'blob', modality: 'document', mime_type: 'application/pdf' },
        ],
      },
    ]);
    expect(wire(analytics)).not.toMatch(LEAK);
  });
});

describe('Vercel AI SDK tool results', () => {
  it('maps content outputs and never sends media data', async () => {
    const analytics = setup(CONTENT);
    const model = wrapLanguageModel({
      model: new MockLanguageModelV4({
        doGenerate: async () => ({
          content: [{ type: 'text', text: 'ok' }] as never,
          finishReason: { unified: 'stop' as const, raw: 'stop' },
          usage: {
            inputTokens: { total: 1, noCache: 1, cacheRead: 0, cacheWrite: 0 },
            outputTokens: { total: 1, text: 1, reasoning: 0 },
          },
          warnings: [],
        }),
      }),
      middleware: rudderstackMiddleware(),
    }) as LanguageModel;
    const prompt = [
      {
        role: 'tool' as const,
        content: [
          {
            type: 'tool-result' as const,
            toolCallId: 'c1',
            toolName: 'shot',
            output: {
              type: 'content' as const,
              value: [
                { type: 'text' as const, text: 'see' },
                { type: 'media' as const, data: 'SECRETB64', mediaType: 'image/png' },
              ],
            },
          },
        ],
      },
    ];
    await aiInteraction({ userId: 'u' }, () =>
      (model as unknown as { doGenerate(o: unknown): Promise<unknown> }).doGenerate({ prompt }),
    );
    expect(llm1(analytics).input_messages).toEqual([
      {
        role: 'tool',
        parts: [
          {
            type: 'tool_call_response',
            id: 'c1',
            response: [
              { type: 'text', content: 'see' },
              { type: 'blob', modality: 'image', mime_type: 'image/png' },
            ],
          },
        ],
      },
    ]);
    expect(wire(analytics)).not.toMatch(LEAK);
  });
});

describe('modality and file parts', () => {
  let llm: MockLlmServer;
  beforeAll(async () => {
    llm = await startMockLlmServer();
  });
  afterAll(() => llm.close());
  const chatOk = {
    json: {
      id: 'c',
      model: 'gpt-4o-mini',
      choices: [{ index: 0, finish_reason: 'stop', message: { role: 'assistant', content: 'ok' } }],
      usage: { prompt_tokens: 1, completion_tokens: 1 },
    },
  };

  it('OpenAI: audio mime, file_id parts, file data without bytes', async () => {
    const analytics = setup(CONTENT);
    llm.script('openai.chat', chatOk);
    llm.script('openai.responses', {
      json: {
        id: 'r',
        model: 'gpt-4o-mini',
        status: 'completed',
        output: [],
        usage: { input_tokens: 1, output_tokens: 1 },
      },
    });
    const openai = wrapOpenAI(
      new OpenAI({ apiKey: 'k', baseURL: llm.openaiBaseUrl, maxRetries: 0 }),
    );
    await aiInteraction({ userId: 'u' }, async () => {
      await openai.chat.completions.create({
        model: 'gpt-4o-mini',
        messages: [
          {
            role: 'user',
            content: [
              { type: 'input_audio', input_audio: { data: 'SECRETB64', format: 'mp3' } },
              { type: 'input_audio', input_audio: { data: 'SECRETB64', format: 'wav' } },
              { type: 'file', file: { file_id: 'file-1' } },
              { type: 'file', file: { file_data: 'data:application/pdf;base64,SECRETB64' } },
              { type: 'file', file: { file_data: 'SECRETB64RAW' } },
            ],
          },
        ] as never,
      });
      await openai.responses.create({
        model: 'gpt-4o-mini',
        input: [
          {
            role: 'user',
            content: [
              { type: 'input_image', file_id: 'file-2' },
              { type: 'input_file', file_id: 'file-3' },
              { type: 'input_file', file_url: 'https://x.test/a.pdf' },
              { type: 'input_file', file_data: 'SECRETB64RAW', filename: 'a.pdf' },
            ],
          },
        ] as never,
      });
    });
    const [chat, responses] = analytics.named('ai_llm_response_received').map((e) => e.properties);
    expect((chat?.input_messages as Array<{ parts: unknown[] }>)[0]?.parts).toEqual([
      { type: 'blob', modality: 'audio', mime_type: 'audio/mpeg' },
      { type: 'blob', modality: 'audio', mime_type: 'audio/wav' },
      { type: 'file', modality: 'document', file_id: 'file-1' },
      { type: 'blob', modality: 'document', mime_type: 'application/pdf' },
      { type: 'blob', modality: 'document' },
    ]);
    expect((responses?.input_messages as Array<{ parts: unknown[] }>)[0]?.parts).toEqual([
      { type: 'file', modality: 'image', file_id: 'file-2' },
      { type: 'file', modality: 'document', file_id: 'file-3' },
      { type: 'uri', modality: 'document', uri: 'https://x.test/a.pdf' },
      { type: 'blob', modality: 'document' },
    ]);
    expect(wire(analytics)).not.toMatch(LEAK);
  });

  it('Anthropic: documents are modality document; file and content sources', async () => {
    const analytics = setup(CONTENT);
    llm.script('anthropic.messages', {
      json: {
        id: 'm',
        type: 'message',
        role: 'assistant',
        model: 'claude-haiku-4-5',
        content: [{ type: 'text', text: 'ok' }],
        stop_reason: 'end_turn',
        stop_sequence: null,
        usage: { input_tokens: 1, output_tokens: 1 },
      },
    });
    const anthropic = wrapAnthropic(
      new Anthropic({ apiKey: 'k', baseURL: llm.anthropicBaseUrl, maxRetries: 0 }),
    );
    await aiInteraction({ userId: 'u' }, () =>
      anthropic.messages.create({
        model: 'claude-haiku-4-5',
        max_tokens: 10,
        messages: [
          {
            role: 'user',
            content: [
              {
                type: 'document',
                source: { type: 'base64', media_type: 'application/pdf', data: 'SECRETB64' },
              },
              { type: 'document', source: { type: 'file', file_id: 'file-9' } },
              { type: 'image', source: { type: 'file', file_id: 'file-8' } },
              {
                type: 'document',
                source: { type: 'text', media_type: 'text/plain', data: 'plain words' },
              },
              {
                type: 'document',
                source: { type: 'content', content: [{ type: 'text', text: 'inline words' }] },
              },
            ],
          },
        ] as never,
      }),
    );
    expect((llm1(analytics).input_messages as Array<{ parts: unknown[] }>)[0]?.parts).toEqual([
      { type: 'blob', modality: 'document', mime_type: 'application/pdf' },
      { type: 'file', modality: 'document', file_id: 'file-9' },
      { type: 'file', modality: 'image', file_id: 'file-8' },
      { type: 'text', content: 'plain words' },
      { type: 'text', content: 'inline words' },
    ]);
    expect(wire(analytics)).not.toMatch(LEAK);
  });
});

it('strips nested bytes in classes, arrays, Maps and Sets without following cycles', async () => {
  const { stripBinary } = await import('../src/core/call-content.ts');
  class Box {
    bytes = new Uint8Array([1, 2]);
    text = 'keep';
  }
  const cycle: Record<string, unknown> = {
    box: new Box(),
    set: new Set([new Box(), new Uint8Array([3])]),
    map: new Map([[1, new Box()]]),
  };
  cycle.self = cycle;
  expect(stripBinary(cycle)).toEqual({
    box: { text: 'keep' },
    set: [{ text: 'keep' }],
    map: { '1': { text: 'keep' } },
  });
});

it('preserves numeric Maps and ordinary numeric objects while stripping real and serialized bytes', async () => {
  const { stripBinary } = await import('../src/core/normalize.ts');
  expect(
    stripBinary({
      map: new Map([
        [1, 7],
        [2, 8],
      ]),
      object: { 0: 7, 1: 8 },
      bytes: Buffer.from([7, 8]),
      serialized: { type: 'Buffer', data: [7, 8] },
    }),
  ).toEqual({
    map: { '1': 7, '2': 8 },
    object: { '0': 7, '1': 8 },
  });
});

it('preserves null array placeholders for functions symbols and undefined', async () => {
  const { plain, stripBinary } = await import('../src/core/normalize.ts');
  const value = [1, () => 2, Symbol('s'), undefined, 3];
  expect(plain(value)).toEqual([1, null, null, null, 3]);
  expect(stripBinary(value)).toEqual([1, null, null, null, 3]);
});
