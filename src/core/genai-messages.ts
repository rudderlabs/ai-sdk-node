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

/** A file or image given by URL. */
export const uriPart = (modality: string, uri: unknown, mimeType?: unknown): GenAiPart[] =>
  typeof uri === 'string' && uri !== ''
    ? [
        {
          type: 'uri',
          modality,
          uri,
          ...(typeof mimeType === 'string' && mimeType ? { mime_type: mimeType } : {}),
        },
      ]
    : [];

/** Inline binary (base64 images, audio, files): its kind only, never the bytes. */
export const blobPart = (modality: string, mimeType?: unknown): GenAiPart => ({
  type: 'blob',
  modality,
  ...(typeof mimeType === 'string' && mimeType ? { mime_type: mimeType } : {}),
});

/** A part the SDK does not map: its type name only. */
export const otherPart = (type: unknown): GenAiPart[] =>
  typeof type === 'string' && type !== '' ? [{ type }] : [];

/** Tool calls the model requested, as `output_tool_calls`; JSON-string arguments are parsed. */
export const toolCalls = (
  tools: ReadonlyArray<{ name?: string | undefined; args?: unknown }>,
): GenAiToolCall[] =>
  tools.flatMap((t) =>
    t.name
      ? [{ name: t.name, ...(t.args === undefined ? {} : { arguments: parseToolValue(t.args) }) }]
      : [],
  );
