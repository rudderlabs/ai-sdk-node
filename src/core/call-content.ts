// Per-call content of `ai_llm_response_received` (SDK-6798): input messages, output text and
// requested tool calls, in the OpenTelemetry GenAI shapes. Opt-in: `emitLlmCalls` + `captureContent`.
import { maskValue, MAX_MASKED_CODE_POINTS, redactText } from './redact.js';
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

/** Messages as `{ role, parts: [{ type, ... }] }`; anything else is skipped. */
function wellFormed(messages: unknown): GenAiMessage[] {
  if (!Array.isArray(messages)) return [];
  return messages.flatMap((m: unknown): GenAiMessage[] => {
    if (!isObject(m) || typeof m.role !== 'string' || !Array.isArray(m.parts)) return [];
    const parts = m.parts.filter((p): p is GenAiPart => isObject(p) && typeof p.type === 'string');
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
  const messages = wellFormed(call.inputMessages);
  if (messages.length) {
    const hit = { cut: false };
    const masked = maskValue(capStrings(messages, hit)) as GenAiMessage[] | undefined;
    if (masked) {
      content.inputMessages = masked;
      if (hit.cut) content.inputTruncated = true;
    }
  }
  if (typeof call.outputText === 'string' && call.outputText !== '') {
    const text = redactText(cut(call.outputText, MAX_MASKED_CODE_POINTS));
    if (text !== undefined) content.outputText = text;
  }
  if (Array.isArray(call.outputToolCalls)) {
    const calls = (call.outputToolCalls as unknown[]).flatMap((t): GenAiToolCall[] => {
      if (!isObject(t) || typeof t.name !== 'string' || t.name === '') return [];
      return t.arguments === undefined
        ? [{ name: t.name }]
        : [{ name: t.name, arguments: parseToolValue(t.arguments) }];
    });
    if (calls.length) {
      const hit = { cut: false };
      const masked = maskValue(capStrings(calls, hit)) as GenAiToolCall[] | undefined;
      if (masked) content.outputToolCalls = masked;
    }
  }
  return Object.keys(content).length ? content : undefined;
}

const bytes = (v: unknown): number => Buffer.byteLength(JSON.stringify(v), 'utf8');

/** Where a string lives inside a message, so it can be cut in place. */
interface Leaf {
  holder: Record<string, unknown> | unknown[];
  key: string | number;
  length: number;
}

function leaves(value: unknown, out: Leaf[]): void {
  const visit = (holder: Record<string, unknown> | unknown[], key: string | number): void => {
    const v = (holder as Record<string | number, unknown>)[key];
    if (typeof v === 'string') out.push({ holder, key, length: Array.from(v).length });
    else if (Array.isArray(v) || isObject(v)) leaves(v, out);
  };
  if (Array.isArray(value)) value.forEach((_, i) => visit(value, i));
  else if (isObject(value))
    for (const key of Object.keys(value)) if (key !== 'type' && key !== 'role') visit(value, key);
}

/**
 * Input messages within `over` bytes of the budget. First the oldest messages after the leading
 * system messages go, one at a time, always keeping the last message; then the longest string
 * (first on a tie) loses its tail, `over` code points at a time. Returns `undefined` when even empty
 * strings do not fit.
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
  for (;;) {
    const all: Leaf[] = [];
    leaves(copy, all);
    const longest = all.reduce<Leaf | undefined>(
      (best, l) => (l.length > (best?.length ?? 0) ? l : best),
      undefined,
    );
    if (!longest) return undefined;
    const holder = longest.holder as Record<string | number, string>;
    const text = Array.from(holder[longest.key] ?? '');
    const before = bytes(text.join(''));
    holder[longest.key] = text.slice(0, Math.max(0, text.length - over)).join('');
    over -= before - bytes(holder[longest.key]);
    if (over <= 0) return copy;
  }
}
