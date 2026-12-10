// Builders for GenAI input messages (`gen_ai.input.messages`), shared by every integration so the
// same request maps to the same parts. Nothing is masked or capped here: `captureCallContent` does.
import type { GenAiMessage, GenAiPart, GenAiToolCall } from './call-content.js';
import { parseToolValue } from './tool-rules.js';

/** `{ role, parts }`; a message without parts is left out by {@link messages}. */
export const message = (role: string, parts: GenAiPart[]): GenAiMessage => ({ role, parts });

/** Messages that have at least one part, in order. */
export const messages = (list: Array<GenAiMessage | undefined>): GenAiMessage[] =>
  list.filter((m): m is GenAiMessage => m !== undefined && m.parts.length > 0);

/** A text part; empty and non-string text gives no part. */
export const textPart = (content: unknown): GenAiPart[] =>
  typeof content === 'string' && content !== '' ? [{ type: 'text', content }] : [];

/** A reasoning or thinking part. */
export const reasoningPart = (content: unknown): GenAiPart[] =>
  typeof content === 'string' && content !== '' ? [{ type: 'reasoning', content }] : [];

/** A tool call the model made earlier; JSON-string `arguments` are parsed. */
export const toolCallPart = (id: unknown, name: unknown, args: unknown): GenAiPart[] =>
  typeof name === 'string' && name !== ''
    ? [
        {
          type: 'tool_call',
          ...(typeof id === 'string' && id !== '' ? { id } : {}),
          name,
          ...(args === undefined ? {} : { arguments: parseToolValue(args) }),
        },
      ]
    : [];

/** A tool result sent back to the model; `response` is kept as the provider sent it. */
export const toolResponsePart = (id: unknown, response: unknown): GenAiPart => ({
  type: 'tool_call_response',
  ...(typeof id === 'string' && id !== '' ? { id } : {}),
  ...(response === undefined ? {} : { response }),
});

/** The media type of a `data:` URI (`data:image/png;base64,...`), when it names one. */
export const dataUriMime = (uri: string): string | undefined => {
  const mime = /^data:([^;,]*)/i.exec(uri)?.[1];
  return mime === '' ? undefined : mime;
};

/** A URL without its query string and fragment, as span URL attributes are sent: presigned URLs carry credentials there. */
export const withoutQuery = (url: string): string => {
  const cut = url.search(/[?#]/);
  return cut === -1 ? url : url.slice(0, cut);
};

/** Inline binary (base64 images, audio, files): its kind only, never the bytes. */
export const blobPart = (modality: string, mimeType?: unknown): GenAiPart => ({
  type: 'blob',
  modality,
  ...(typeof mimeType === 'string' && mimeType ? { mime_type: mimeType } : {}),
});

/**
 * A file or image given by URL, without its query string and fragment; a `data:` URI is inline
 * data, so it becomes a blob without bytes.
 */
export const uriPart = (modality: string, uri: unknown, mimeType?: unknown): GenAiPart[] => {
  if (typeof uri !== 'string' || uri === '') return [];
  if (/^data:/i.test(uri))
    return [
      blobPart(modality, typeof mimeType === 'string' && mimeType ? mimeType : dataUriMime(uri)),
    ];
  return [
    {
      type: 'uri',
      modality,
      uri: withoutQuery(uri),
      ...(typeof mimeType === 'string' && mimeType ? { mime_type: mimeType } : {}),
    },
  ];
};

/** `image`, `audio` or `video` from a media type (`image/png`); anything else is a `document`. */
export const modalityOf = (mimeType: unknown): string => {
  const top = typeof mimeType === 'string' ? mimeType.split('/')[0] : undefined;
  return top === 'image' || top === 'audio' || top === 'video' ? top : 'document';
};

/** `audio/<format>` for an audio format name (`mp3` is `audio/mpeg`). */
export const audioMime = (format: unknown): string | undefined =>
  typeof format === 'string' && format !== ''
    ? `audio/${format.toLowerCase() === 'mp3' ? 'mpeg' : format.toLowerCase()}`
    : undefined;

/** A file the provider holds, by its ID: `{ type: 'file', modality, mime_type?, file_id }`. */
export const fileRefPart = (modality: string, fileId: unknown, mimeType?: unknown): GenAiPart[] =>
  typeof fileId === 'string' && fileId !== ''
    ? [
        {
          type: 'file',
          modality,
          ...(typeof mimeType === 'string' && mimeType ? { mime_type: mimeType } : {}),
          file_id: fileId,
        },
      ]
    : [];

/** A tool result built from parts: text only is one string, anything else the list of parts. */
export const responseOf = (parts: GenAiPart[]): unknown =>
  parts.every((p) => p.type === 'text') ? parts.map((p) => p.content).join('') : parts;

/** A part the SDK does not map: its type name only. */
export const otherPart = (type: unknown): GenAiPart[] =>
  typeof type === 'string' && type !== '' ? [{ type }] : [];

/** `{ id }` for a non-empty string tool-call ID, else nothing. */
export const toolCallId = (id: unknown): { id?: string } =>
  typeof id === 'string' && id !== '' ? { id } : {};

/** Tool calls the model requested, as `output_tool_calls`; JSON-string arguments are parsed. */
export const toolCalls = (
  tools: ReadonlyArray<{ id?: unknown; name?: string | undefined; args?: unknown }>,
): GenAiToolCall[] =>
  tools.flatMap((t) =>
    t.name
      ? [
          {
            ...toolCallId(t.id),
            name: t.name,
            ...(t.args === undefined ? {} : { arguments: parseToolValue(t.args) }),
          },
        ]
      : [],
  );
