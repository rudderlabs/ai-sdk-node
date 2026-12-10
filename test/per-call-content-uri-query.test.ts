/* eslint-disable @typescript-eslint/no-explicit-any -- provider wire shapes */
// Presigned media URLs carry credentials in the query string: captured content sends a URI without
// its query string and fragment. The cut follows masking, so what masking hides stays hidden.
import { AIMessage } from '@langchain/core/messages';
import { BaseChatModel } from '@langchain/core/language_models/chat_models';
import type { ChatResult } from '@langchain/core/outputs';
import { describe, expect, it } from 'vitest';
import { aiInteraction, startInteraction } from '../src/index.ts';
import { RudderStackCallbackHandler } from '../src/langchain/index.ts';
import { wrapOpenAI } from '../src/openai/index.ts';
import { rudderstackMiddleware } from '../src/vercel-ai-sdk/index.ts';
import { setup } from './helpers.ts';
import { spanAttributes } from './serializer-capture-driver.ts';
import { captureSpanContent, maskContent } from '../src/tracing/content.ts';

const S3 =
  'https://bucket.s3.amazonaws.com/a.png?X-Amz-Algorithm=AWS4-HMAC-SHA256&X-Amz-Credential=SECRETCRED&X-Amz-Signature=SECRETSIG';
const SAS = 'https://acct.blob.core.windows.net/c/doc.pdf?sv=2025-01-05&sp=r&sig=SECRETSIG#page=2';
// A masked value runs past the `?`: the URI is masked whole.
const SPANNING = [
  'https://u:pa?ss@h/a.png',
  'https://example.com/password=abc?x',
  'https://example.com/password=abc?x=1&sig=SECRETSIG',
  'https://example.com/password=abcd?x&sig=SECRETSIG',
];
const SPANNING_SENT = SPANNING.map(() => '[secret]');
const call = { provider: 'openai', model: 'gpt-4o-mini', inputTokens: 10, outputTokens: 5 };

// A LangChain model that calls a wrapped OpenAI client with an image URL.
class ImageModel extends BaseChatModel {
  _llmType() {
    return 'test';
  }
  override getLsParams() {
    return { ls_provider: 'openai', ls_model_name: 'm', ls_model_type: 'chat' as const };
  }
  async _generate(): Promise<ChatResult> {
    const create = async () => ({
      id: 'r',
      model: 'm',
      usage: { prompt_tokens: 2, completion_tokens: 1 },
      choices: [{ finish_reason: 'stop', message: { content: 'answer' } }],
    });
    await wrapOpenAI({ chat: { completions: { create } } } as any).chat.completions.create({
      model: 'm',
      messages: [
        {
          role: 'user',
          content: [
            { type: 'image_url', image_url: { url: 'https://example.com/MASKME.png' } },
            { type: 'text', text: 'hi' },
          ],
        },
      ],
    } as any);
    return {
      llmOutput: { id: 'r' },
      generations: [{ text: 'answer', message: new AIMessage('answer') }],
    };
  }
}

describe('URI query strings', () => {
  it('recordCall sends uri parts without the query string and fragment', () => {
    const a = setup({ emitLlmCalls: true, captureContent: true });
    const i = startInteraction({ userId: 'u' });
    i.recordCall({
      ...call,
      inputMessages: [
        {
          role: 'user',
          parts: [
            { type: 'uri', modality: 'image', uri: S3 },
            { type: 'uri', modality: 'document', uri: SAS, mime_type: 'application/pdf' },
            { type: 'uri', modality: 'video', uri: 'gs://b/v.mp4#t=10' },
            { type: 'uri', modality: 'image', uri: 'DATA:image/png;base64,SECRETSIG' },
            ...SPANNING.map((uri) => ({ type: 'uri', modality: 'image', uri })),
          ],
        },
      ],
    });
    i.end();
    expect(JSON.stringify(a.events)).not.toMatch(/SECRET|X-Amz|sig=/);
    expect(a.named('ai_llm_response_received')[0]!.properties.input_messages).toEqual([
      {
        role: 'user',
        parts: [
          { type: 'uri', modality: 'image', uri: 'https://bucket.s3.amazonaws.com/a.png' },
          {
            type: 'uri',
            modality: 'document',
            uri: 'https://acct.blob.core.windows.net/c/doc.pdf',
            mime_type: 'application/pdf',
          },
          { type: 'uri', modality: 'video', uri: 'gs://b/v.mp4' },
          { type: 'blob', modality: 'image', mime_type: 'image/png' },
          ...SPANNING_SENT.map((uri) => ({ type: 'uri', modality: 'image', uri })),
        ],
      },
    ]);
  });

  it('SDK spans carry the cut URI too (Vercel AI SDK)', async () => {
    const a = setup({ emitLlmCalls: true, emitSpans: true, captureContent: true });
    const i = startInteraction({ userId: 'u' });
    await i.run(() =>
      rudderstackMiddleware().wrapGenerate!({
        model: { provider: 'openai', modelId: 'm' },
        params: {
          prompt: [
            {
              role: 'user',
              content: [
                { type: 'file', data: new URL(S3), mediaType: 'image/png' },
                { type: 'file', data: SAS, mediaType: 'application/pdf' },
                ...SPANNING.map((data) => ({ type: 'file', data, mediaType: 'image/png' })),
              ],
            },
          ],
        },
        doGenerate: async () => ({
          content: [{ type: 'text', text: 'ok' }],
          finishReason: 'stop',
          usage: { inputTokens: 2, outputTokens: 1 },
        }),
      } as any),
    );
    i.end();
    expect(JSON.stringify(a.events)).not.toMatch(/SECRET|X-Amz|sig=/);
    const uris = [
      'https://bucket.s3.amazonaws.com/a.png',
      'https://acct.blob.core.windows.net/c/doc.pdf',
      ...SPANNING_SENT,
    ];
    const spanParts = JSON.parse(JSON.stringify(spanAttributes(a)['gen_ai.input.messages']));
    expect(spanParts[0].parts.map((p: { uri: string }) => p.uri)).toEqual(uris);
    const eventParts = a.named('ai_llm_response_received')[0]!.properties.input_messages as any;
    expect(eventParts[0].parts.map((p: { uri: string }) => p.uri)).toEqual(uris);
  });

  it('span content masked before export keeps a `?` the redact hook added', () => {
    setup({ redact: (t) => t.replaceAll('MASKME', '[redacted?]') });
    const messages = [
      {
        role: 'user',
        parts: [{ type: 'uri', modality: 'image', uri: 'https://example.com/[redacted?].png' }],
      },
    ];
    const content = { attributes: { 'gen_ai.input.messages': messages }, events: [] };
    const all = { messages: true, toolCalls: true, http: false };
    expect(maskContent(content, true).attributes['gen_ai.input.messages']).toEqual(messages);
    expect(captureSpanContent(content, all, true).attributes['gen_ai.input.messages']).toEqual(
      messages,
    );
  });

  it('a redact hook that changes the part type does not stop the cut', () => {
    const a = setup({
      emitLlmCalls: true,
      captureContent: true,
      redact: (t) => (t === 'uri' ? 'link' : t),
    });
    const i = startInteraction({ userId: 'u' });
    i.recordCall({
      ...call,
      inputMessages: [{ role: 'user', parts: [{ type: 'uri', modality: 'image', uri: S3 }] }],
    });
    i.end();
    expect(JSON.stringify(a.events)).not.toMatch(/SECRET|X-Amz/);
    expect(a.named('ai_llm_response_received')[0]!.properties.input_messages).toEqual([
      {
        role: 'user',
        parts: [{ type: 'link', modality: 'image', uri: 'https://bucket.s3.amazonaws.com/a.png' }],
      },
    ]);
  });

  it('a URI is masked whole when a hook token matches its raw text before the `?`', () => {
    const a = setup({
      emitLlmCalls: true,
      captureContent: true,
      redact: (t) => t.replaceAll('[secret]', 'abc?MASKED'),
    });
    const i = startInteraction({ userId: 'u' });
    i.recordCall({
      ...call,
      inputMessages: [
        {
          role: 'user',
          parts: [{ type: 'uri', modality: 'image', uri: 'https://u:abc?tail@h/a.png' }],
        },
      ],
    });
    i.end();
    expect(a.named('ai_llm_response_received')[0]!.properties.input_messages).toEqual([
      { role: 'user', parts: [{ type: 'uri', modality: 'image', uri: '[secret]' }] },
    ]);
  });

  it('the redact hook sees no piece of a value the built-in patterns hide', () => {
    const seen: string[] = [];
    const a = setup({
      emitLlmCalls: true,
      captureContent: true,
      redact: (t) => {
        if (t.startsWith('https:') || t.startsWith('?')) seen.push(t);
        return t;
      },
    });
    const i = startInteraction({ userId: 'u' });
    i.recordCall({
      ...call,
      inputMessages: [
        { role: 'user', parts: SPANNING.map((uri) => ({ type: 'uri', modality: 'image', uri })) },
      ],
    });
    i.end();
    expect(a.named('ai_llm_response_received')).toHaveLength(1);
    expect(seen).toEqual([
      'https://u:[secret]@h/a.png',
      'https://example.com/password=[secret]',
      'https://example.com/password=[secret]&sig=SECRETSIG',
      'https://example.com/password=[secret]&sig=SECRETSIG',
    ]);
  });

  it.each([
    ['all span content', true],
    ['span messages only', { default: true, spans: { messages: true, toolCalls: false } }],
  ] as const)(
    'a LangChain span keeps the input its wrapped provider masked (%s)',
    async (_, captureContent) => {
      const seen: string[] = [];
      const errors: unknown[] = [];
      const a = setup({
        emitSpans: true,
        emitLlmCalls: true,
        captureContent,
        onError: (e) => errors.push(e),
        redact: (t) => {
          seen.push(t);
          return t.startsWith('hi') ? `${t}!` : t.replaceAll('MASKME', '[redacted?]');
        },
      });
      await aiInteraction({ userId: 'u' }, () =>
        new ImageModel({}).invoke('hello', { callbacks: [new RudderStackCallbackHandler()] }),
      );
      const input = [
        {
          role: 'user',
          parts: [
            { type: 'uri', modality: 'image', uri: 'https://example.com/[redacted?].png' },
            { type: 'text', content: 'hi!' },
          ],
        },
      ];
      expect(a.one('ai_llm_response_received').properties.input_messages).toEqual(input);
      const chat = a
        .named('ai_otel_span')
        .find(
          (e) => (e.properties.gen_ai as { operation_name?: string }).operation_name === 'chat',
        )!;
      const decode = (v: any): any =>
        'arrayValue' in v
          ? v.arrayValue.values.map(decode)
          : 'kvlistValue' in v
            ? Object.fromEntries(v.kvlistValue.values.map((p: any) => [p.key, decode(p.value)]))
            : (Object.values(v)[0] ?? null);
      const attr = (
        chat.properties.otlp as any
      ).resourceSpans[0].scopeSpans[0].spans[0].attributes.find(
        (p: any) => p.key === 'gen_ai.input.messages',
      );
      expect(decode(attr.value)).toEqual(input);
      // The span sends the wrapper's masked messages as set: the hook never sees its own output.
      expect(seen.filter((t) => t.includes('redacted') || t.includes('hi!'))).toEqual([]);
      expect(errors).toEqual([]);
    },
  );

  it('input_messages is left out when the hook withholds a URI before its `?`', () => {
    const a = setup({
      emitLlmCalls: true,
      captureContent: true,
      redact: (t) => {
        if (t === 'https://example.com/a.png') throw new Error('withheld');
        return t;
      },
    });
    const i = startInteraction({ userId: 'u' });
    i.recordCall({
      ...call,
      inputMessages: [
        {
          role: 'user',
          parts: [
            { type: 'uri', modality: 'image', uri: 'https://example.com/a.png?sig=SECRETSIG' },
          ],
        },
      ],
      outputText: 'kept',
    });
    i.end();
    const event = a.named('ai_llm_response_received')[0]!.properties;
    expect(event).not.toHaveProperty('input_messages');
    expect(event.output_text).toBe('kept');
  });
});
