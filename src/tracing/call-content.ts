import { contentProjection } from '../core/capture-value.js';
// Per-call content (`input_messages`, `output_tool_calls`) of a model-call span, for `productEvents`.
// Reads the span as the product-events code receives it; core masks, caps and gates the result.
import type { Attributes } from '@opentelemetry/api';
import type { ReadableSpan } from '@opentelemetry/sdk-trace-base';
import type { GenAiMessage, GenAiPart, GenAiToolCall } from '../core/call-content.js';
import {
  blobPart,
  message,
  messages,
  otherPart,
  reasoningPart,
  textPart,
  toolCallId,
  toolCallPart,
  toolResponsePart,
  uriPart,
} from '../core/genai-messages.js';
import { asString } from './attributes.js';

type Json = Record<string, unknown>;

const isObject = (v: unknown): v is Json =>
  v !== null && typeof v === 'object' && !Array.isArray(v);

/** Provider role names onto the four GenAI roles. */
function roleOf(role: unknown): string | undefined {
  if (typeof role !== 'string' || role === '') return undefined;
  const r = role.toLowerCase();
  if (r === 'developer' || r === 'instructions') return 'system';
  if (r === 'model' || r === 'ai') return 'assistant';
  if (r === 'function') return 'tool';
  if (r === 'human') return 'user';
  return r;
}

/** A JSON-string attribute parsed; arrays of JSON strings (one per message) too. */
function parsed(value: unknown): unknown {
  if (typeof value === 'string') {
    try {
      return JSON.parse(value);
    } catch {
      return undefined;
    }
  }
  if (Array.isArray(value))
    return value.map((v: unknown) => (typeof v === 'string' ? parsed(v) : v));
  return value;
}

const modality = (v: unknown): string => (typeof v === 'string' && v ? v : 'image');

/** One GenAI semconv part (`{ type, content | id, name, arguments | modality, uri ... }`). */
function genAiPart(p: unknown): GenAiPart[] {
  if (typeof p === 'string') return textPart(p);
  if (!isObject(p)) return [];
  switch (p.type) {
    case 'text':
      return textPart(p.content ?? p.text);
    case 'reasoning':
    case 'thinking':
      return reasoningPart(p.content ?? p.text);
    case 'tool_call':
      return toolCallPart(p.id, p.name, p.arguments);
    case 'tool_call_response':
      return [toolResponsePart(p.id, p.response ?? p.result)];
    case 'uri':
      return uriPart(modality(p.modality), p.uri, p.mime_type);
    case 'blob':
      return [blobPart(modality(p.modality), p.mime_type)];
    default:
      return otherPart(p.type);
  }
}

/** Tool calls of the older `{ role, content, tool_calls }` shape (OpenAI-style or flat). */
function legacyToolCalls(value: unknown): GenAiPart[] {
  if (!Array.isArray(value)) return [];
  return value.flatMap((t) => {
    if (!isObject(t)) return [];
    const fn = isObject(t.function) ? t.function : t;
    return toolCallPart(t.id, fn.name, fn.arguments);
  });
}

/** Text of a `content` that is a string or a list of `{ type: 'text', text | content }` blocks. */
function contentParts(content: unknown): GenAiPart[] {
  if (typeof content === 'string') return textPart(content);
  return Array.isArray(content) ? content.flatMap(genAiPart) : [];
}

/** One message of `gen_ai.input.messages` / `gen_ai.output.messages`, in either shape. */
function genAiMessage(m: unknown): GenAiMessage | undefined {
  if (!isObject(m)) return undefined;
  const role = roleOf(m.role) ?? 'assistant';
  if (Array.isArray(m.parts)) return message(role, m.parts.flatMap(genAiPart));
  if (role === 'tool' && m.content !== undefined)
    return message(role, [toolResponsePart(m.tool_call_id, m.content)]);
  return message(role, [...contentParts(m.content), ...legacyToolCalls(m.tool_calls)]);
}

function genAiMessages(value: unknown): GenAiMessage[] {
  const list = parsed(value);
  return Array.isArray(list) ? messages(list.map(genAiMessage)) : [];
}

/** Sorted distinct N of the attribute keys `<prefix>.N.…`. */
function indexes(a: Attributes, prefix: string): number[] {
  const found = new Set<number>();
  for (const key of Object.keys(a)) {
    if (!key.startsWith(`${prefix}.`)) continue;
    const n = Number(key.slice(prefix.length + 1).split('.', 1)[0]);
    if (Number.isInteger(n)) found.add(n);
  }
  return [...found].sort((x, y) => x - y);
}

/** Legacy `gen_ai.prompt.N.*` / `gen_ai.completion.N.*` (OpenLLMetry) message `n`. */
function legacyMessage(a: Attributes, base: string, n: number): GenAiMessage | undefined {
  const at = `${base}.${n}`;
  const role = roleOf(a[`${at}.role`]) ?? (base.endsWith('completion') ? 'assistant' : 'user');
  const content = a[`${at}.content`];
  if (role === 'tool' && content !== undefined)
    return message(role, [toolResponsePart(a[`${at}.tool_call_id`], content)]);
  const calls = indexes(a, `${at}.tool_calls`).flatMap((i) =>
    toolCallPart(
      a[`${at}.tool_calls.${i}.id`],
      a[`${at}.tool_calls.${i}.name`],
      a[`${at}.tool_calls.${i}.arguments`],
    ),
  );
  return message(role, [...textPart(asString(content)), ...calls]);
}

/** OpenInference `llm.{input,output}_messages.N.message.*` message `n`. */
function openInferenceMessage(a: Attributes, base: string, n: number): GenAiMessage | undefined {
  const at = `${base}.${n}.message`;
  const role = roleOf(a[`${at}.role`]) ?? (base.includes('output') ? 'assistant' : 'user');
  const content = a[`${at}.content`];
  if (role === 'tool')
    return message(role, [
      toolResponsePart(
        a[`${at}.tool_call_id`],
        content ?? a[`${at}.contents.0.message_content.text`],
      ),
    ]);
  const blocks = indexes(a, `${at}.contents`).flatMap((i) => {
    const c = `${at}.contents.${i}.message_content`;
    const type = asString(a[`${c}.type`]);
    if (type === 'image') return uriPart('image', a[`${c}.image.image.url`]);
    return type === undefined || type === 'text' ? textPart(a[`${c}.text`]) : otherPart(type);
  });
  const calls = indexes(a, `${at}.tool_calls`).flatMap((i) => {
    const t = `${at}.tool_calls.${i}.tool_call`;
    return toolCallPart(a[`${t}.id`], a[`${t}.function.name`], a[`${t}.function.arguments`]);
  });
  return message(role, [...textPart(asString(content)), ...blocks, ...calls]);
}

/** Input messages from the first convention the span carries: GenAI, legacy, then OpenInference. */
function inputOf(a: Attributes): GenAiMessage[] {
  const genAi = genAiMessages(a['gen_ai.input.messages']);
  if (genAi.length) return genAi;
  const legacy = messages(
    indexes(a, 'gen_ai.prompt').map((n) => legacyMessage(a, 'gen_ai.prompt', n)),
  );
  if (legacy.length) return legacy;
  return messages(
    indexes(a, 'llm.input_messages').map((n) => openInferenceMessage(a, 'llm.input_messages', n)),
  );
}

/** Output messages in the same order of conventions; the first choice only for the indexed ones. */
function outputOf(a: Attributes): GenAiMessage[] {
  const genAi = genAiMessages(a['gen_ai.output.messages']);
  if (genAi.length) return genAi;
  const legacy = messages([legacyMessage(a, 'gen_ai.completion', 0)]);
  if (legacy.length) return legacy;
  return messages([openInferenceMessage(a, 'llm.output_messages', 0)]);
}

/** `gen_ai.system_instructions`: a string, or a JSON list of parts (or `{ type, content }`). */
function systemInstructions(value: unknown): GenAiMessage | undefined {
  const json = typeof value === 'string' ? parsed(value) : undefined;
  const list = typeof json === 'object' && json !== null ? json : value;
  const parts = Array.isArray(list) ? list.flatMap(genAiPart) : genAiPart(list);
  return message('system', parts);
}

/** What a model-call span says went in and what the model asked for. Call only when capturing. */
export function spanCallContent(span: ReadableSpan): {
  inputMessages: GenAiMessage[];
  outputToolCalls: GenAiToolCall[];
} {
  const project = (a: Attributes) => {
    const input = inputOf(a);
    const system = systemInstructions(a['gen_ai.system_instructions']);
    // A system message already leading the input is the same prompt; do not repeat it.
    const lead = system?.parts.length && input[0]?.role !== 'system' ? [system] : [];
    const outputToolCalls = outputOf(a).flatMap((m) =>
      m.parts.flatMap((p): GenAiToolCall[] =>
        p.type === 'tool_call' && typeof p.name === 'string'
          ? [
              {
                ...toolCallId(p.id),
                name: p.name,
                ...(p.arguments === undefined ? {} : { arguments: p.arguments }),
              },
            ]
          : [],
      ),
    );
    return { inputMessages: [...lead, ...input], outputToolCalls };
  };
  return {
    inputMessages: contentProjection(span.attributes, (a) => project(a).inputMessages),
    outputToolCalls: contentProjection(span.attributes, (a) => project(a).outputToolCalls),
  };
}

/** Tool identities and outcomes for accounting; does not depend on content capture. */
export function spanToolMessages(span: ReadableSpan): {
  input: GenAiMessage[];
  output: GenAiMessage[];
} {
  return { input: inputOf(span.attributes), output: outputOf(span.attributes) };
}
