// Per-call content of `ai_llm_response_received` (SDK-6798): input messages, output text and
// requested tool calls, in the OpenTelemetry GenAI shapes. Opt-in: `emitLlmCalls` + `captureContent`.
import { debug } from './debug.js';
import { maskValue, MAX_MASKED_CODE_POINTS, redactText } from './redact.js';
import { dataUriMime } from './genai-messages.js';
import { parseToolValue } from './tool-rules.js';

/** One part of a GenAI message: `{ type: 'text', content }`, `tool_call`, `tool_call_response`... */
export interface GenAiPart {
  type: string;
  content?: unknown;
  [key: string]: unknown;
}

/** One message in the OpenTelemetry GenAI `gen_ai.input.messages` shape. */
export interface GenAiMessage {
  role: string;
  parts: GenAiPart[];
  [key: string]: unknown;
}

/** A tool call the model requested; `arguments` is any JSON value (a JSON string is parsed). */
export interface GenAiToolCall {
  name: string;
  arguments?: unknown;
}

/** Masked per-call content, ready for the event. */
export interface CallContent {
  inputMessages?: GenAiMessage[];
  /** Messages were shortened before masking; the event fit adds more. */
  inputTruncated?: boolean;
  outputText?: string;
  outputToolCalls?: GenAiToolCall[];
}

const isObject = (v: unknown): v is Record<string, unknown> =>
  v !== null && typeof v === 'object' && !Array.isArray(v);

/** Cuts a string to at most `max` code points. */
function cut(text: string, max: number): string {
  if (text.length <= max) return text;
  return Array.from(text).slice(0, max).join('');
}

/** Shortens every string longer than the masking cap, so masking never withholds a long message. */
function capStrings(value: unknown, hit: { cut: boolean }): unknown {
  if (typeof value === 'string') {
    const capped = cut(value, MAX_MASKED_CODE_POINTS);
    if (capped.length !== value.length) hit.cut = true;
    return capped;
  }
  if (Array.isArray(value)) return value.map((v) => capStrings(v, hit));
  if (isObject(value))
    return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, capStrings(v, hit)]));
  return value;
}

/** A part never carries inline bytes: `blob` loses its `content`, a `data:` URI becomes a blob. */
function inlineFree(part: GenAiPart): GenAiPart {
  if (part.type === 'blob') {
    const { content: _bytes, ...rest } = part;
    return rest;
  }
  if (part.type === 'uri' && typeof part.uri === 'string' && /^data:/i.test(part.uri)) {
    const { uri, mime_type: mime, ...rest } = part;
    return {
      ...rest,
      type: 'blob',
      ...(typeof mime === 'string' && mime !== '' ? { mime_type: mime } : dataMime(uri)),
    };
  }
  return part;
}

const dataMime = (uri: string): { mime_type?: string } => {
  const mime = dataUriMime(uri);
  return mime ? { mime_type: mime } : {};
};

const DATA_URI = /^data:([a-z0-9!#$&^_.+-]+\/[a-z0-9!#$&^_.+-]+)?(;[^,]*)?,/i;
const PAYLOAD_KEYS = new Set(['data', 'bytes', 'base64', 'b64_json']);
const MEDIA_KEYS = new Set(['mime_type', 'mimeType', 'media_type', 'mediaType', 'source_type']);
const MEDIA_TYPES = new Set([
  'image',
  'audio',
  'video',
  'document',
  'file',
  'media',
  'blob',
  'image-data',
  'file-data',
  'input_audio',
  'input_image',
  'input_file',
]);

/** Native byte buffers, `{ "0": 1, "1": 2 }` byte objects and `{ type: 'Buffer', data: [...] }`. */
function isBytes(v: unknown): boolean {
  if (v instanceof ArrayBuffer || ArrayBuffer.isView(v)) return true;
  if (!isObject(v)) return false;
  const keys = Object.keys(v);
  const byte = (n: unknown): boolean =>
    Number.isInteger(n) && (n as number) >= 0 && (n as number) <= 255;
  if (v.type === 'Buffer' && Array.isArray(v.data)) return v.data.every(byte);
  return keys.length > 0 && keys.every((k) => /^\d+$/.test(k) && byte(v[k]));
}

/**
 * Removes inline binary from any value: byte arrays are deleted (from their object or array), a
 * `data:` URI string becomes `data:<media type>`, and an object that looks like media (a
 * `mime_type`, `mimeType`, `media_type`, `mediaType` or `source_type` key, or a media
 * `type`) loses its `data`, `bytes`, `base64` and `b64_json` keys.
 */
export function stripBinary(value: unknown): unknown {
  if (typeof value === 'string') {
    const uri = DATA_URI.exec(value);
    return uri ? `data:${uri[1] ?? ''}` : value;
  }
  if (Array.isArray(value)) return value.filter((v) => !isBytes(v)).map(stripBinary);
  if (isObject(value)) {
    const media =
      Object.keys(value).some((k) => MEDIA_KEYS.has(k)) ||
      (typeof value.type === 'string' && MEDIA_TYPES.has(value.type));
    return Object.fromEntries(
      Object.entries(value)
        .filter(([k, v]) => !isBytes(v) && !(media && PAYLOAD_KEYS.has(k)))
        .map(([k, v]) => [k, stripBinary(v)]),
    );
  }
  return value;
}

const MAX_DEPTH = 64;

/**
 * A plain JSON-safe copy of caller data: a value that refers back to an object on its own path
 * (a cycle) or sits deeper than 64 levels is left out (its key or array element is dropped);
 * `bigint` becomes a string, a `Date` its ISO string; functions, symbols and `undefined` are left
 * out. Byte views stay as they are, for {@link stripBinary} to remove.
 */
export function plain(value: unknown, path: object[] = []): unknown {
  switch (typeof value) {
    case 'bigint':
      return String(value);
    case 'function':
    case 'symbol':
    case 'undefined':
      return undefined;
    case 'object':
      break;
    default:
      return value;
  }
  if (value === null || ArrayBuffer.isView(value) || value instanceof ArrayBuffer) return value;
  if (value instanceof Date) return Number.isNaN(value.getTime()) ? null : value.toISOString();
  if (path.length >= MAX_DEPTH || path.includes(value)) return undefined;
  path.push(value);
  try {
    if (Array.isArray(value)) return value.map((v) => plain(v, path) ?? null);
    return Object.fromEntries(
      Object.entries(value).flatMap(([k, v]) => {
        const p = plain(v, path);
        return p === undefined ? [] : [[k, p]];
      }),
    );
  } finally {
    path.pop();
  }
}

/** Messages as `{ role, parts: [{ type, ... }] }`; anything else is skipped. */
function wellFormed(messages: unknown): GenAiMessage[] {
  if (!Array.isArray(messages)) return [];
  return messages.flatMap((m: unknown): GenAiMessage[] => {
    if (!isObject(m) || typeof m.role !== 'string' || !Array.isArray(m.parts)) return [];
    const parts = m.parts
      .filter((p): p is GenAiPart => isObject(p) && typeof p.type === 'string')
      .map(inlineFree);
    return [{ ...m, role: m.role, parts }];
  });
}

/**
 * The call's content as it will be sent: strings past the masking cap shortened, then every string
 * masked like `prompt_text`. A field with a withheld string (hook failure) is left out whole.
 */
export function captureCallContent(call: {
  inputMessages?: unknown;
  outputText?: unknown;
  outputToolCalls?: unknown;
}): CallContent | undefined {
  const content: CallContent = {};
  // Each field is built on its own: one that cannot be (odd caller data) is left out, never thrown.
  const attempt = (build: () => void): void => {
    try {
      build();
    } catch (err) {
      debug('call content field dropped', err);
    }
  };
  attempt(() => {
    const messages = wellFormed(plain(call.inputMessages));
    if (!messages.length) return;
    const hit = { cut: false };
    const masked = maskValue(capStrings(stripBinary(messages), hit)) as GenAiMessage[] | undefined;
    if (!masked) return;
    content.inputMessages = masked;
    if (hit.cut) content.inputTruncated = true;
  });
  attempt(() => {
    if (typeof call.outputText !== 'string' || call.outputText === '') return;
    const text = redactText(cut(call.outputText, MAX_MASKED_CODE_POINTS));
    if (text !== undefined) content.outputText = text;
  });
  attempt(() => {
    const raw = plain(call.outputToolCalls);
    if (!Array.isArray(raw)) return;
    const calls = raw.flatMap((t): GenAiToolCall[] => {
      if (!isObject(t) || typeof t.name !== 'string' || t.name === '') return [];
      return t.arguments === undefined
        ? [{ name: t.name }]
        : [{ name: t.name, arguments: parseToolValue(t.arguments) }];
    });
    if (!calls.length) return;
    const hit = { cut: false };
    const masked = maskValue(capStrings(stripBinary(calls), hit)) as GenAiToolCall[] | undefined;
    if (masked) content.outputToolCalls = masked;
  });
  return Object.keys(content).length ? content : undefined;
}

const bytes = (v: unknown): number => Buffer.byteLength(JSON.stringify(v), 'utf8');

/** UTF-8 bytes one code point takes inside a compact JSON string (escapes counted). */
const jsonBytes = (ch: string): number => Buffer.byteLength(JSON.stringify(ch), 'utf8') - 2;

/** A string a trim may shorten, and where it lives. */
interface Leaf {
  holder: Record<string, unknown> | unknown[];
  key: string | number;
  length: number;
  system: boolean;
}

/** Keys whose strings count as content: a part's `content`, `response` and `arguments`, at any depth. */
const CONTENT_KEYS = new Set(['content', 'response', 'arguments']);

function leaves(value: unknown, out: Leaf[], system: boolean, inContent = false): void {
  const visit = (holder: Record<string, unknown> | unknown[], key: string | number): void => {
    const v = (holder as Record<string | number, unknown>)[key];
    const content = inContent || (typeof key === 'string' && CONTENT_KEYS.has(key));
    if (typeof v === 'string') {
      if (content) out.push({ holder, key, length: Array.from(v).length, system });
    } else if (Array.isArray(v) || isObject(v)) leaves(v, out, system, content);
  };
  if (Array.isArray(value)) value.forEach((_, i) => visit(value, i));
  else if (isObject(value)) for (const key of Object.keys(value)) visit(value, key);
}

/**
 * Input messages within `over` bytes of the budget (the event's compact JSON, in UTF-8 bytes).
 * 1. The oldest messages after the leading `system` ones go, one at a time, each saving its
 *    compact JSON bytes + 1; the last message always stays.
 * 2. Then the longest content string loses its tail, from the end, only as many code points as
 *    their encoded bytes need to cover `over`. Ties go to the first in message order. Strings of
 *    `system` messages are shortened only when no other string has anything left to cut.
 * Returns `undefined` when every string is empty and it still does not fit.
 */
export function trimInputMessages(
  messages: GenAiMessage[],
  over: number,
): GenAiMessage[] | undefined {
  const kept = [...messages];
  const lead = kept.findIndex((m) => m.role !== 'system');
  const first = lead === -1 ? kept.length : lead;
  while (over > 0 && kept.length > first + 1) {
    const [dropped] = kept.splice(first, 1);
    over -= bytes(dropped) + 1;
  }
  if (over <= 0) return kept;
  const copy = structuredClone(kept);
  while (over > 0) {
    const all: Leaf[] = [];
    copy.forEach((m) => leaves(m, all, m.role === 'system'));
    const longest = (pool: Leaf[]) =>
      pool.reduce<Leaf | undefined>((b, l) => (l.length > (b?.length ?? 0) ? l : b), undefined);
    const target = longest(all.filter((l) => !l.system)) ?? longest(all.filter((l) => l.system));
    if (!target) return undefined;
    const holder = target.holder as Record<string | number, string>;
    const chars = Array.from(holder[target.key] ?? '');
    while (chars.length > 0 && over > 0) over -= jsonBytes(chars.pop() ?? '');
    holder[target.key] = chars.join('');
  }
  return copy;
}
