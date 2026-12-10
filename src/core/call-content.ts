import { captureValue } from './capture-value.js';
import { Budget, plain, stripBinary, stripEach } from './normalize.js';
export { plain, stripBinary } from './normalize.js';
// `captureContent` and either `emitLlmCalls` or `emitSpans` opt in to GenAI per-call content.
import { debugError } from './debug.js';
import { maskBuiltIn, maskValue, MAX_MASKED_CODE_POINTS, redactText } from './redact.js';
import { state } from './state.js';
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
  /** The provider's tool-call ID: the call's `tool_call_id`. */
  id?: string;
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

/**
 * A masked URI without its query string and fragment: the URI's part before the first `?` or `#`,
 * masked on its own, when masking the rest on its own as well gives the masked URI. Otherwise a masked
 * value runs across the cut and the URI is sent as `[secret]`. `undefined` when masking withholds
 * either part.
 */
function cutUri(raw: string, masked: string): string | undefined {
  const at = raw.search(/[?#]/);
  if (at === -1) return masked;
  // Built-in patterns first, so the redact hook never sees a piece of a value they hide whole.
  if (
    state.config.redact !== false &&
    maskBuiltIn(raw.slice(0, at)) + maskBuiltIn(raw.slice(at)) !== maskBuiltIn(raw)
  )
    return '[secret]';
  const head = redactText(raw.slice(0, at));
  const rest = redactText(raw.slice(at));
  if (head === undefined || rest === undefined) return undefined;
  return head + rest === masked ? head : '[secret]';
}

/**
 * Masked messages with each `uri` part's URL cut at its query string and fragment. `raw` is the same
 * messages before masking: it says which parts are `uri` parts (a redact hook can change `type`).
 * `undefined` when masking withholds a cut URL, as for any withheld string.
 */
export function withoutUriQueries(raw: unknown, masked: unknown): unknown {
  if (!Array.isArray(raw) || !Array.isArray(masked)) return masked;
  let withheld = false;
  const messages = masked.map((m: unknown, i) => {
    const r: unknown = raw[i];
    if (!isObject(m) || !Array.isArray(m.parts) || !isObject(r) || !Array.isArray(r.parts))
      return m;
    const rawParts: unknown[] = r.parts;
    return {
      ...m,
      parts: m.parts.map((p: unknown, j) => {
        const rp = rawParts[j];
        if (
          isObject(p) &&
          typeof p.uri === 'string' &&
          isObject(rp) &&
          rp.type === 'uri' &&
          typeof rp.uri === 'string'
        ) {
          const uri = cutUri(rp.uri, p.uri);
          if (uri === undefined) withheld = true;
          return { ...p, uri };
        }
        return p;
      }),
    };
  });
  return withheld ? undefined : messages;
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
export function captureCallContent(
  call: {
    inputMessages?: unknown;
    outputText?: unknown;
    outputToolCalls?: unknown;
  },
  resolvedView?: (
    resolved: {
      inputMessages?: unknown;
      outputText?: unknown;
      outputToolCalls?: unknown;
    },
    resolve: (value: unknown) => unknown,
  ) => void,
  captured?: WeakMap<object, unknown>,
): CallContent | undefined {
  const fields: typeof call = {};
  for (const key of ['inputMessages', 'outputText', 'outputToolCalls'] as const) {
    try {
      fields[key] = call[key];
    } catch (err) {
      debugError('call content field dropped', err);
    }
  }
  return captureValue(
    undefined,
    (_root, resolve) => {
      // Each content field is its own captured value, with its own budget.
      const view: typeof call = {};
      for (const key of Object.keys(fields) as Array<keyof typeof call>) {
        const resolved = resolve(fields[key]);
        if (resolved !== undefined) view[key] = resolved;
      }
      resolvedView?.(view, resolve);
      return buildCallContent(view);
    },
    captured,
    undefined,
    // Each content field is detached on its own, so a large one cannot cut another.
    stripEach,
  );
}

function buildCallContent(call: {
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
      debugError('call content field dropped', err);
    }
  };
  attempt(() => {
    const messages = wellFormed(plain(call.inputMessages));
    if (!messages.length) return;
    const hit = { cut: false };
    const capped = capStrings(stripBinary(messages), hit);
    const masked = maskValue(capped) as GenAiMessage[] | undefined;
    if (!masked) return;
    const kept = withoutUriQueries(capped, masked) as GenAiMessage[] | undefined;
    if (!kept) return;
    content.inputMessages = kept;
    if (hit.cut) content.inputTruncated = true;
  });
  attempt(() => {
    if (typeof call.outputText !== 'string' || call.outputText === '') return;
    const text = redactText(cut(call.outputText, MAX_MASKED_CODE_POINTS));
    if (text !== undefined) content.outputText = text;
  });
  attempt(() => {
    // One budget for the field, counting each value once in the output's shape: the call, its name,
    // its arguments when present, and what those hold (parsed JSON text instead of the text itself).
    const field = call.outputToolCalls;
    if (!Array.isArray(field)) return;
    const budget = new Budget();
    const calls: GenAiToolCall[] = [];
    for (const t of field as unknown[]) {
      if (!budget.take()) break;
      if (!isObject(t) || typeof t.name !== 'string' || t.name === '') continue;
      const id = typeof t.id === 'string' && t.id !== '' ? { id: t.id } : {};
      if (
        !budget.take() ||
        ('id' in id && !budget.take()) ||
        (t.arguments !== undefined && !budget.take())
      )
        break;
      // Seeded with the field and the call, so nesting counts from the field.
      const copied = plain(t.arguments, [field, t], false, budget);
      if (copied === undefined) calls.push({ ...id, name: t.name });
      else if (typeof copied !== 'string') calls.push({ ...id, name: t.name, arguments: copied });
      else {
        const parsed = parseToolValue(copied);
        calls.push({
          ...id,
          name: t.name,
          arguments: parsed === copied ? parsed : plain(parsed, [field, t], false, budget),
        });
      }
    }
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
  const lead = messages.findIndex((m) => m.role !== 'system');
  const first = lead === -1 ? messages.length : lead;
  // Count the drops, then cut once: a splice per dropped message is quadratic.
  let end = first;
  while (over > 0 && end < messages.length - 1) over -= bytes(messages[end++]) + 1;
  const kept = [...messages.slice(0, first), ...messages.slice(end)];
  if (over <= 0) return kept;
  const copy = structuredClone(kept);
  // A trim either empties its string or ends the loop, and changes no other length, so one sorted
  // pass replaces a fresh search per string (quadratic). The sort is stable: ties keep message order.
  const all: Leaf[] = [];
  copy.forEach((m) => leaves(m, all, m.role === 'system'));
  const order = all
    .filter((l) => l.length > 0)
    .sort((a, b) => Number(a.system) - Number(b.system) || b.length - a.length);
  for (const target of order) {
    const holder = target.holder as Record<string | number, string>;
    const chars = Array.from(holder[target.key] ?? '');
    while (chars.length > 0 && over > 0) over -= jsonBytes(chars.pop() ?? '');
    holder[target.key] = chars.join('');
    if (over <= 0) return copy;
  }
  return undefined;
}
