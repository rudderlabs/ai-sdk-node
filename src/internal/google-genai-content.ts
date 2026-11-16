import type { GenAiMessage, GenAiPart } from '../core/call-content.js';
import {
  blobPart,
  modalityOf,
  message,
  messages as keepMessages,
  otherPart,
  reasoningPart,
  textPart,
  toolCallPart,
  toolResponsePart,
  uriPart,
} from '../core/genai-messages.js';

export const isRecord = (v: unknown): v is Record<string, unknown> =>
  v !== null && typeof v === 'object' && !Array.isArray(v);

/** Part fields that qualify another field instead of being a part kind. */
const PART_META = new Set(['thought', 'thoughtSignature', 'videoMetadata', 'mediaResolution']);

/** One request part as GenAI parts, or a function response to send as its own `tool` message. */
function inputPart(part: unknown): { parts: GenAiPart[]; response?: GenAiPart } {
  if (typeof part === 'string') return { parts: textPart(part) };
  if (!isRecord(part)) return { parts: [] };
  if (typeof part.text === 'string')
    return { parts: part.thought === true ? reasoningPart(part.text) : textPart(part.text) };
  if (isRecord(part.functionCall))
    return {
      parts: toolCallPart(part.functionCall.id, part.functionCall.name, part.functionCall.args),
    };
  if (isRecord(part.functionResponse))
    return {
      parts: [],
      response: toolResponsePart(part.functionResponse.id, part.functionResponse.response),
    };
  if (isRecord(part.inlineData))
    return { parts: [blobPart(modalityOf(part.inlineData.mimeType), part.inlineData.mimeType)] };
  if (isRecord(part.fileData))
    return {
      parts: uriPart(
        modalityOf(part.fileData.mimeType),
        part.fileData.fileUri,
        part.fileData.mimeType,
      ),
    };
  return { parts: otherPart(Object.keys(part).find((k) => !PART_META.has(k))) };
}

/** Parts under `role`; a function response is its own `tool` message, in order. */
function partMessages(role: string, parts: unknown[]): GenAiMessage[] {
  const out: GenAiMessage[] = [];
  let current: GenAiPart[] = [];
  const flush = (): void => {
    if (current.length) out.push(message(role, current));
    current = [];
  };
  for (const part of parts) {
    const mapped = inputPart(part);
    if (mapped.response) {
      flush();
      out.push(message('tool', [mapped.response]));
    } else current.push(...mapped.parts);
  }
  flush();
  return out;
}

const hasParts = (v: unknown): v is { role?: unknown; parts: unknown[] } =>
  isRecord(v) && Array.isArray(v.parts);

/**
 * Request contents (a string, a part, a content, or an array of those) as messages. Like the
 * SDK, an array of strings and parts is one user turn.
 */
function contentMessages(value: unknown): GenAiMessage[] {
  if (Array.isArray(value)) {
    if (value.some(hasParts)) return value.flatMap(contentMessages);
    return partMessages('user', value);
  }
  if (hasParts(value))
    return partMessages(value.role === 'model' ? 'assistant' : 'user', value.parts);
  return partMessages('user', [value]);
}

/** The conversation sent on the call's first request: system instruction, history, the new turn. */
export function inputMessagesOf(...sources: unknown[]): GenAiMessage[] {
  const [system, ...turns] = sources;
  const instruction = system === undefined ? [] : contentMessages(system);
  return keepMessages([
    ...instruction.map((m) => message('system', m.parts)),
    ...turns.flatMap(contentMessages),
  ]);
}
