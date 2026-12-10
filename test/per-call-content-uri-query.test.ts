/* eslint-disable @typescript-eslint/no-explicit-any -- provider wire shapes */
// Presigned media URLs carry credentials in the query string: captured content sends a URI without
// its query string and fragment. The cut follows masking, so what masking hides stays hidden.
import { describe, expect, it } from 'vitest';
import { startInteraction } from '../src/index.ts';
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
