/* eslint-disable @typescript-eslint/no-explicit-any -- provider wire shapes */
// Presigned media URLs carry credentials in the query string: captured content sends a URI without
// its query string and fragment. The cut follows masking, so what masking hides stays hidden.
import { describe, expect, it } from 'vitest';
import { startInteraction } from '../src/index.ts';
import { rudderstackMiddleware } from '../src/vercel-ai-sdk/index.ts';
import { setup } from './helpers.ts';
import { spanAttributes } from './serializer-capture-driver.ts';

const S3 =
  'https://bucket.s3.amazonaws.com/a.png?X-Amz-Algorithm=AWS4-HMAC-SHA256&X-Amz-Credential=SECRETCRED&X-Amz-Signature=SECRETSIG';
const SAS = 'https://acct.blob.core.windows.net/c/doc.pdf?sv=2025-01-05&sp=r&sig=SECRETSIG#page=2';
// Masked values that span the `?`: masked whole, as without the cut.
const USERINFO = 'https://u:pa?ss@h/a.png';
const PATH_SECRET = 'https://example.com/password=abc?x';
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
            { type: 'uri', modality: 'image', uri: USERINFO },
            { type: 'uri', modality: 'image', uri: PATH_SECRET },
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
          { type: 'uri', modality: 'image', uri: 'https://u:[secret]@h/a.png' },
          { type: 'uri', modality: 'image', uri: 'https://example.com/password=[secret]' },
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
                { type: 'file', data: USERINFO, mediaType: 'image/png' },
                { type: 'file', data: PATH_SECRET, mediaType: 'image/png' },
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
      'https://u:[secret]@h/a.png',
      'https://example.com/password=[secret]',
    ];
    const spanParts = JSON.parse(JSON.stringify(spanAttributes(a)['gen_ai.input.messages']));
    expect(spanParts[0].parts.map((p: { uri: string }) => p.uri)).toEqual(uris);
    const eventParts = a.named('ai_llm_response_received')[0]!.properties.input_messages as any;
    expect(eventParts[0].parts.map((p: { uri: string }) => p.uri)).toEqual(uris);
  });
});
