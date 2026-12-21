/// <reference lib="es2025.regexp" />
/** Pure helpers for the MCP server integration: `_meta` reading, result sizes, schema checks. */

import { createHash, randomUUID } from 'node:crypto';
import { hasSensitive, maskText, redactText, tooLong as overMaskCap } from '../core/redact.js';

/* eslint-disable @typescript-eslint/no-explicit-any -- JSON-RPC payloads are untyped wire data */

export type Json = Record<string, any>;

/** Longest ID or name read off the wire (session, tool, identify results); longer values are cut. */
const MAX_ID_LENGTH = 256;
/** Longest label (`delivery_mode`, `failure_reason`, an argument or capability name). */
export const MAX_LABEL_LENGTH = 64;
/** Most names sent in a list (`argument_keys`, `invalid_arguments`, `client_capabilities`, `token_scopes`). */
const MAX_LIST_ITEMS = 100;
/** Longest agent-written text (`call_reason`, `capability_detail`) sent, in code points. */
export const MAX_TEXT_LENGTH = 200;
const WHITE_SPACE = /\p{White_Space}/u;

/** Trims Unicode White_Space from both ends in linear time; an alternation regex is quadratic on inner runs. */
export function trimWhiteSpace(text: string): string {
  let start = 0;
  let end = text.length;
  while (start < end && WHITE_SPACE.test(text.charAt(start))) start++;
  while (end > start && WHITE_SPACE.test(text.charAt(end - 1))) end--;
  return text.slice(start, end);
}

export const META_INTERACTION_ID = 'com.rudderstack/interaction_id';
const META_TRACE_ID = 'com.rudderstack/trace_id';
const META_TRACEPARENT = 'traceparent';
export const META_PROTOCOL_VERSION = 'io.modelcontextprotocol/protocolVersion';
export const META_CLIENT_INFO = 'io.modelcontextprotocol/clientInfo';
export const META_CLIENT_CAPABILITIES = 'io.modelcontextprotocol/clientCapabilities';

export const isObject = (v: unknown): v is Json =>
  typeof v === 'object' && v !== null && !Array.isArray(v);

export const str = (v: unknown): string | undefined =>
  typeof v === 'string' && v !== '' ? v : undefined;

/** Cuts a string to `max` code points. */
export function cap(text: string, max: number): string {
  if (text.length <= max) return text;
  return Array.from(text).slice(0, max).join('');
}

/** An opaque wire string, trimmed of Unicode White_Space and length-capped; anything else, or a blank, is ignored. */
export const opaque = (v: unknown, max = MAX_ID_LENGTH): string | undefined =>
  typeof v === 'string' ? cap(trimWhiteSpace(v), max) || undefined : undefined;

/** Client metadata clean-up: remove Unicode Cc, then normalize Unicode White_Space and trim. */
function cleanClient(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined;
  return (
    value
      .replace(/\p{Cc}/gu, '')
      .replace(/\p{White_Space}+/gu, ' ')
      .replace(/^ +| +$/g, '') || undefined
  );
}

/** Cuts masked text to `max` code points; withheld when the cut exposes a pattern the removed text kept from matching. */
function cutUnexposed(masked: string, max: number): string | undefined {
  const cut = cap(masked, max);
  return hasSensitive(cut) ? undefined : cut;
}

/**
 * `client_name` and `client_title` (spec/fixtures/mcp-client-info-v0.1.json): cleaned, masked with
 * the built-in rules only (never the app's hook), then cut; withheld when masking withholds or
 * the masked text still looks sensitive, before or after the cut.
 */
export function clientText(value: unknown): string | undefined {
  const cleaned = cleanClient(value);
  const masked = cleaned === undefined ? undefined : maskText(cleaned);
  return masked && !hasSensitive(masked) ? cutUnexposed(masked, MAX_LABEL_LENGTH) : undefined;
}

/**
 * Agent-written opt-in text (`call_reason`, `capability_detail`, `feedback_text`): trimmed, masked
 * like other opt-in text, then cut to `max` code points; withheld when masking fails or the text
 * still looks sensitive, before or after the cut.
 */
export function agentText(text: string, max: number): string | undefined {
  const trimmed = text.trim();
  if (overMaskCap(trimmed)) return undefined;
  const masked = redactText(trimmed);
  return masked && !hasSensitive(masked) ? cutUnexposed(masked, max) : undefined;
}

/** `client_version`: cleaned, then kept only as a version the built-in rules leave unchanged. */
export function clientVersion(value: unknown): string | undefined {
  const cleaned = cleanClient(value);
  return cleaned && USER_AGENT_VERSION.test(cleaned) && !hasSensitive(cleaned)
    ? cleaned
    : undefined;
}

export const RESOLVED_TOOL_NAME = /^[A-Za-z0-9_./-]{1,128}$/;

/** `resolved_tool_name` (spec/fixtures/mcp-resolved-tool-name-v0.1.json): absent unless a non-empty string. */
export function resolvedToolName(value: unknown): string | undefined {
  if (typeof value !== 'string' || !value) return undefined;
  return RESOLVED_TOOL_NAME.test(value) && !hasSensitive(value) ? value : 'unknown';
}

/** `_meta` objects whose `model` names the calling model, in precedence order: SEP-2817, then Codex CLI. */
export const CALLER_MODEL_META = ['io.modelcontextprotocol/aiInvocation', 'x-codex-turn-metadata'];
export const CALLER_MODEL_PATTERN =
  '^([A-Za-z0-9][A-Za-z0-9_-]*/)?[A-Za-z0-9][A-Za-z0-9._:+-]*(@[0-9]+)?$';
export const CALLER_MODEL = new RegExp(CALLER_MODEL_PATTERN);
export const CALLER_MODEL_UNKNOWN_PREFIXES = ['arn:'];
export const CALLER_MODEL_UNKNOWN_EXTENSIONS = [
  '.gguf',
  '.ggml',
  '.bin',
  '.safetensors',
  '.onnx',
  '.pt',
  '.pth',
  '.ckpt',
  '.tflite',
  '.mlmodel',
  '.mlpackage',
];

/**
 * `caller_model` and `caller_model_source` from a `tools/call` request's `_meta`, reading only
 * `model` under the known keys (spec/fixtures/mcp-caller-model-v0.1.json). Client-asserted.
 */
export function callerModel(meta: unknown): Json {
  if (!isObject(meta)) return {};
  for (const key of CALLER_MODEL_META) {
    let model: unknown;
    try {
      const holder: unknown = meta[key];
      model = isObject(holder) ? holder.model : undefined;
    } catch {
      continue; // a throwing getter is no model
    }
    if (typeof model !== 'string') continue;
    const value = trimWhiteSpace(model);
    if (!value) continue;
    const lower = value.toLowerCase();
    const valid =
      value.length <= MAX_LABEL_LENGTH &&
      CALLER_MODEL.test(value) &&
      !CALLER_MODEL_UNKNOWN_PREFIXES.some((prefix) => lower.startsWith(prefix)) &&
      !CALLER_MODEL_UNKNOWN_EXTENSIONS.some((extension) => lower.endsWith(extension)) &&
      !hasSensitive(value); // an SSN, an sk- key or an IP also fits the pattern
    return { caller_model: valid ? value : 'unknown', caller_model_source: 'client_metadata' };
  }
  return {};
}

/** Event representation of a JSON-RPC id (the protocol id is untouched); absent only when the request had none. */
export function eventRequestId(value: unknown): string | undefined {
  if (value === undefined) return undefined;
  if (typeof value === 'number')
    return Number.isInteger(value) && Math.abs(value) <= Number.MAX_SAFE_INTEGER
      ? String(value)
      : 'unknown';
  if (typeof value !== 'string' || value === '') return 'unknown';
  return `sha256:${createHash('sha256').update(value, 'utf8').digest('hex').slice(0, 16)}`;
}

/** A map key that keeps a JSON-RPC id's type: `7` and `"7"` are different requests. */
export const idKey = (id: unknown): string =>
  typeof id === 'string'
    ? `s:${id}`
    : typeof id === 'number'
      ? `n:${id}`
      : `j:${JSON.stringify(id) ?? ''}`;

/** Only a date-shaped protocol revision is kept; any other value from the wire is `unknown`. */
export const cleanProtocolVersion = (v: unknown): string | undefined =>
  typeof v === 'string' && v !== ''
    ? /^\d{4}-\d{2}-\d{2}$/.exec(v)?.[0] === v
      ? v
      : 'unknown'
    : undefined;

/**
 * Exact names as supplied, sorted by code point; any name that is not a top-level property of the
 * registered schema becomes `unknown`, and duplicates keep their first place.
 */
export function registeredNames(keys: readonly string[], schema: unknown): string[] {
  const props: unknown = isObject(schema) ? schema.properties : undefined;
  const cleaned = [...keys]
    .sort(byCodePoint)
    .map((key) => (isObject(props) && Object.hasOwn(props, key) ? key : 'unknown'));
  return [...new Set(cleaned)].slice(0, MAX_LIST_ITEMS);
}

/**
 * `requested_fields` of an `elicitation/create` request (spec/fixtures/mcp-requested-fields-v0.1.json): the
 * top-level property names of its `requestedSchema` in code point order, each cut to
 * {@link MAX_LABEL_LENGTH} code points, deduplicated, at most {@link MAX_LIST_ITEMS}. The server
 * builds this schema at call time, so a name the built-in rules would mask, whole or cut, is left out.
 */
export function requestedFields(request: unknown): string[] | undefined {
  try {
    const params: unknown = isObject(request) ? request.params : undefined;
    if (!isObject(params) || params.mode === 'url') return undefined;
    const props: unknown = isObject(params.requestedSchema)
      ? params.requestedSchema.properties
      : undefined;
    if (!isObject(props)) return undefined;
    const out: string[] = [];
    // A name over the masking cap is dropped unscanned, before sorting compares it.
    for (const name of Object.keys(props)
      .filter((name) => !overMaskCap(name))
      .sort(byCodePoint)) {
      if (out.length === MAX_LIST_ITEMS) break;
      if (maskText(name) !== name) continue;
      const cut = cap(name, MAX_LABEL_LENGTH);
      if (hasSensitive(cut) || cut === out.at(-1)) continue;
      out.push(cut);
    }
    return out.length ? out : undefined;
  } catch {
    return undefined; // a throwing getter or proxy in the app's schema costs the names, not the event
  }
}

/** Names for a list property: at most {@link MAX_LIST_ITEMS}, each capped at {@link MAX_LABEL_LENGTH}. */
export const names = (keys: readonly string[]): string[] =>
  keys.slice(0, MAX_LIST_ITEMS).map((k) => cap(k, MAX_LABEL_LENGTH));

/** Code point order, as Go's `sort.Strings` and Python's `sorted` give (JS `sort` uses UTF-16 units). */
function byCodePoint(a: string, b: string): number {
  for (let i = 0; i < a.length && i < b.length;) {
    const x = a.codePointAt(i) ?? 0;
    const y = b.codePointAt(i) ?? 0;
    if (x !== y) return x - y;
    i += x > 0xffff ? 2 : 1;
  }
  return a.length - b.length;
}

const TRACEPARENT = /^([0-9a-f]{2})-([0-9a-f]{32})-([0-9a-f]{16})-[0-9a-f]{2}(-.*)?$/s;

/**
 * The trace-id of a W3C `traceparent` (spec/fixtures/mcp-traceparent-v0.1.json): never version
 * `ff` or an all-zero ID; only a version after `00` may add fields after the flags.
 */
export function traceIdFromTraceparent(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined;
  const m = TRACEPARENT.exec(trimWhiteSpace(value));
  const [, version, traceId = '', parentId = '', rest] = m ?? [];
  if (!m || version === 'ff' || (version === '00' && rest !== undefined)) return undefined;
  return /^0+$/.test(traceId) || /^0+$/.test(parentId) ? undefined : traceId;
}

const CLIENT_ID =
  /^(?:[0-9A-Fa-f]{8}-[0-9A-Fa-f]{4}-[0-9A-Fa-f]{4}-[0-9A-Fa-f]{4}-[0-9A-Fa-f]{12}|[0-9A-Fa-f]{32})$/;

/** A client-sent `_meta` ID, trimmed: kept only as a UUID or 32 hex digits, never all zeros. */
function clientId(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined;
  const id = trimWhiteSpace(value);
  return CLIENT_ID.test(id) && /[1-9A-Fa-f]/.test(id) ? id : undefined;
}

export type SessionSource = 'transport' | 'client_header' | 'client_conversation' | 'inactivity';

/** `mcp_session_id`: the transport's issued ID as is; else the client's header, only when ID-shaped. */
export function sessionFrom(
  issued: unknown,
  header: unknown,
): { id: string; source: SessionSource } | undefined {
  const transport = typeof issued === 'string' ? opaque(issued) : undefined;
  if (transport) return { id: transport, source: 'transport' };
  const id = clientId(header);
  return id ? { id, source: 'client_header' } : undefined;
}

/** `_meta` key of the client's own conversation ID, by lowercase `client_name` (spec/fixtures/mcp-derived-session-v0.1.json). */
const CONVERSATION_KEYS: Readonly<Record<string, string>> = {
  'openai-mcp': 'openai/session',
  'codex-mcp-client': 'sessionId',
  'visual studio code': 'vscode.conversationId',
  'visual studio code - insiders': 'vscode.conversationId',
  'claude-code': 'com.anthropic/session',
  'anthropic/claudeai': 'com.anthropic/session',
  cursor: 'gen_ai.conversation.id',
  'cursor-vscode': 'gen_ai.conversation.id',
};
const UUID_KEYS = new Set(['sessionId', 'vscode.conversationId']);
const UUID_SHAPE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const PRINTABLE_ASCII = /^[\x20-\x7e]{1,128}$/;

/**
 * `mcp_session_id` from the client's conversation ID in `_meta`: `sha256:` plus 16 hex digits of
 * the hash of `<key>:<value>`, so the raw value is never kept or sent.
 */
export function conversationSessionId(clientName: unknown, meta: unknown): string | undefined {
  if (typeof clientName !== 'string' || !isObject(meta)) return undefined;
  const lower = clientName.replace(/[A-Z]/g, (c) => c.toLowerCase());
  const key = Object.hasOwn(CONVERSATION_KEYS, lower) ? CONVERSATION_KEYS[lower] : undefined;
  if (!key) return undefined;
  const raw: unknown = meta[key];
  if (typeof raw !== 'string') return undefined;
  let value = trimWhiteSpace(raw);
  if (!PRINTABLE_ASCII.test(value)) return undefined;
  if (UUID_KEYS.has(key)) {
    value = value.toLowerCase();
    if (!UUID_SHAPE.test(value) || /^[0-]+$/.test(value)) return undefined;
  }
  return `sha256:${createHash('sha256').update(`${key}:${value}`, 'utf8').digest('hex').slice(0, 16)}`;
}

/** An inactivity session's window ends after this long without a request of its key. */
export const INACTIVITY_MS = 30 * 60 * 1000;

export interface InactivityEntry {
  id: string;
  last: number;
}

/**
 * The inactivity session of a key: its ID while requests arrive less than {@link INACTIVITY_MS}
 * apart, a new one after a longer gap; a request before the latest one counts as no gap.
 */
export function inactivitySession(
  windows: Map<string, InactivityEntry>,
  key: string,
  now: number,
): string {
  const entry = windows.get(key);
  const id = entry && now - entry.last < INACTIVITY_MS ? entry.id : mintId();
  windows.set(key, { id, last: Math.max(entry?.last ?? now, now) });
  return id;
}

/** `interaction_id` and `trace_id` from a request's `_meta`; nothing else is read. */
export function joinIds(meta: unknown): { interactionId?: string; traceId?: string } {
  if (!isObject(meta)) return {};
  const out: { interactionId?: string; traceId?: string } = {};
  const interactionId = clientId(meta[META_INTERACTION_ID]);
  if (interactionId) out.interactionId = interactionId;
  const traceId = traceIdFromTraceparent(meta[META_TRACEPARENT]) ?? clientId(meta[META_TRACE_ID]);
  if (traceId) out.traceId = traceId;
  return out;
}

export const mintId = (): string => randomUUID();

const KNOWN_CAPABILITIES = new Set([
  'elicitation',
  'experimental',
  'extensions',
  'roots',
  'sampling',
  'tasks',
]);

/** Capability names a client declared, from the known set only; sorted before replacement, as in the Python and Go SDKs (`{ roots: {}, a: {} }` → `['unknown', 'roots']`). */
export function capabilityNames(caps: unknown): string[] | undefined {
  if (!isObject(caps)) return undefined;
  const declared = Object.keys(caps)
    .filter((k) => caps[k] !== undefined && caps[k] !== null)
    .sort(byCodePoint)
    .map((k) => (KNOWN_CAPABILITIES.has(k) ? k : 'unknown'));
  const unique = [...new Set(declared)];
  return unique.length ? unique : undefined;
}

/** JSON with object keys sorted at every level, so equal arguments hash equally. */
export function canonicalJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(',')}]`;
  if (isObject(value)) {
    const keys = Object.keys(value).sort();
    return `{${keys.map((k) => `${JSON.stringify(k)}:${canonicalJson(value[k])}`).join(',')}}`;
  }
  return JSON.stringify(value) ?? 'null';
}

export const argumentsHash = (tool: string, args: unknown): string =>
  createHash('sha256')
    .update(`${tool}\0${canonicalJson(args ?? {})}`)
    .digest('hex');

const CONTENT_TYPES = new Set(['text', 'image', 'audio', 'resource_link', 'resource']);

export const byteSize = (value: unknown): number =>
  Buffer.byteLength(JSON.stringify(value ?? null) ?? 'null', 'utf8');

/** Content types and pagination of a `tools/call` result: a few top-level keys, never its content. */
export function resultSignals(result: Json): Json {
  const types: string[] = [];
  for (const block of Array.isArray(result.content) ? result.content : []) {
    const type: unknown = (block as Json | null)?.type;
    if (typeof type === 'string' && CONTENT_TYPES.has(type) && !types.includes(type))
      types.push(type);
  }
  if (result.structuredContent !== undefined) types.push('structured');
  const structured = isObject(result.structuredContent) ? result.structuredContent : {};
  return {
    result_content_types: types,
    result_paginated: Boolean(
      str(result.nextCursor) ?? str(structured.nextCursor) ?? str(structured.next_cursor),
    ),
  };
}

/** Size, rough token count, content types and pagination of a `tools/call` result. Never its content. */
export function resultStats(result: Json): Json {
  const size = byteSize(result);
  return {
    result_size_bytes: size,
    result_tokens_estimate: Math.floor(size / 4),
    ...resultSignals(result),
  };
}

function typeMatches(type: unknown, value: unknown): boolean {
  if (Array.isArray(type)) return type.some((t) => typeMatches(t, value));
  switch (type) {
    case 'string':
      return typeof value === 'string';
    case 'number':
      return typeof value === 'number' && Number.isFinite(value);
    case 'integer':
      return typeof value === 'number' && Number.isInteger(value);
    case 'boolean':
      return typeof value === 'boolean';
    case 'array':
      return Array.isArray(value);
    case 'object':
      return isObject(value);
    case 'null':
      return value === null;
    default:
      return true;
  }
}

/**
 * Names of the supplied or required arguments that fail the tool's input schema, checked one
 * level deep (presence, `type`, `enum`, `const`, `additionalProperties: false`). Never values.
 */
export function invalidArguments(schema: unknown, args: unknown): string[] {
  if (!isObject(schema)) return [];
  const supplied = isObject(args) ? args : {};
  const props = isObject(schema.properties) ? schema.properties : {};
  const out = new Set<string>();
  for (const key of Array.isArray(schema.required) ? schema.required : []) {
    if (typeof key === 'string' && !(key in supplied)) out.add(key);
  }
  for (const [key, value] of Object.entries(supplied)) {
    const prop: unknown = props[key];
    if (!isObject(prop)) {
      if (schema.additionalProperties === false) out.add(key);
      continue;
    }
    const json = JSON.stringify(value);
    if (
      ('type' in prop && !typeMatches(prop.type, value)) ||
      (Array.isArray(prop.enum) && !prop.enum.some((e) => JSON.stringify(e) === json)) ||
      ('const' in prop && JSON.stringify(prop.const) !== json)
    )
      out.add(key);
  }
  return [...out];
}

const LINE_TERMINATOR = /[\n\r\u2028\u2029]/;

/**
 * A matcher for an RFC 6570 URI template: every `{…}` expression matches one or more characters
 * other than line terminators, as `.` did in the regex this replaces.
 * Each literal takes its leftmost fit, so matching never backtracks.
 */
export function templateMatcher(template: string): { test(uri: string): boolean } {
  const [first = '', ...rest] = template.split(/\{[^}]*\}/);
  const last = rest.pop();
  return {
    test(uri) {
      if (last === undefined) return uri === first;
      if (!uri.startsWith(first) || !uri.endsWith(last)) return false;
      const end = uri.length - last.length;
      let at = first.length;
      for (const part of rest) {
        const found = uri.indexOf(part, at + 1);
        if (found < 0 || found + part.length >= end) return false;
        if (LINE_TERMINATOR.test(uri.slice(at, found))) return false;
        at = found + part.length;
      }
      return end > at && !LINE_TERMINATOR.test(uri.slice(at, end));
    },
  };
}

/** The `error_type` of a JSON-RPC error code. */
export function errorTypeForCode(code: unknown): string {
  switch (code) {
    case -32700: // parse error
    case -32600: // invalid request
    case -32601: // method not found
    case -32602: // invalid params
    case -32020: // header mismatch
    case -32021: // missing required client capability
    case -32022: // unsupported protocol version
      return 'invalid_request';
    case -32001: // MCP request timeout
      return 'timeout';
    case -32000: // MCP connection closed
      return 'connection_error';
    case -32042: // URL elicitation (e.g. sign-in) required first
      return 'auth_error';
    default:
      return 'api_error';
  }
}

/** A list of short names (intents, capabilities) without blanks or duplicates, plus `other`. */
export function closedList(values: readonly unknown[] | undefined): string[] {
  const out: string[] = [];
  for (const value of values ?? []) {
    if (typeof value !== 'string') continue;
    const v = trimWhiteSpace(value);
    if (v && !out.includes(v)) out.push(v);
  }
  if (!out.includes('other')) out.push('other');
  return out;
}

/**
 * Drops entries that started before `now - ms`. Entries are added in time order, so it stops at
 * the first one still fresh.
 */
export function dropOlderThan<K>(map: Map<K, { start: number }>, ms: number, now: number): void {
  for (const [key, entry] of map) {
    if (entry.start >= now - ms) return;
    map.delete(key);
  }
}

/** User-Agent product → the client's own initialize name (spec/fixtures/mcp-client-user-agent-v0.1.json). */
export const USER_AGENT_CLIENTS: Readonly<Record<string, string>> = {
  'claude-code': 'claude-code',
  claude: 'Anthropic/ClaudeAI',
  cursor: 'Cursor',
  'openai-mcp': 'openai-mcp',
  codex_cli_rs: 'codex-mcp-client',
  opencode: 'opencode',
  'claude-user': 'Anthropic/ClaudeAI',
  'codex-mcp-client': 'codex-mcp-client',
  'copilot-cli': 'copilot-cli',
  'devin-mcp-client': 'rmcp',
};
/** Products whose User-Agent version is their own, not the clientInfo version of the name they map to. */
export const USER_AGENT_VERSIONLESS: ReadonlySet<string> = new Set(['devin-mcp-client']);
export const USER_AGENT_VERSION = /^[0-9][0-9A-Za-z.+-]{0,31}$/;

/** Built-in last client fallback on HTTP: a known client from the User-Agent's first product token, else `other`. */
export function clientFromUserAgent(
  userAgent: string | undefined,
): { name: string; version?: string } | undefined {
  const product = userAgent?.match(/^[ \t]*([^ \t]+)/)?.[1];
  if (!product) return undefined;
  const slash = product.indexOf('/');
  const key = (slash < 0 ? product : product.slice(0, slash)).replace(/[A-Z]/g, (c) =>
    c.toLowerCase(),
  );
  const name = Object.hasOwn(USER_AGENT_CLIENTS, key) ? USER_AGENT_CLIENTS[key] : undefined;
  if (!name) return { name: 'other' };
  const version = slash < 0 || USER_AGENT_VERSIONLESS.has(key) ? '' : product.slice(slash + 1);
  return USER_AGENT_VERSION.test(version) ? { name, version } : { name };
}

/**
 * `error_message` of a failed request (spec/fixtures/mcp-error-message-v0.1.json): an `isError`
 * result's text content, or a JSON-RPC `{ error }`'s message; masked, then capped. Withheld when
 * empty, when masking fails or when the masked text still looks sensitive, before or after the cap.
 */
export function errorMessage(failure: {
  result?: Json | undefined;
  error?: Json | undefined;
}): string | undefined {
  const { result, error } = failure;
  const text = error
    ? str(error.message)
    : Array.isArray(result?.content)
      ? (result.content as unknown[])
          .filter((c): c is Json => isObject(c) && c.type === 'text' && typeof c.text === 'string')
          .map((c) => c.text as string)
          .join('\n')
      : undefined;
  const trimmed = text?.trim();
  if (!trimmed || overMaskCap(trimmed)) return undefined;
  const masked = redactText(trimmed);
  return masked && !hasSensitive(masked) ? cutUnexposed(masked, MAX_TEXT_LENGTH) : undefined;
}
