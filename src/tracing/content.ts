import type {
  SpanAttributes as Attributes,
  NormalizedEvent as TimedEvent,
} from './normalized-types.js';
import { maskValue, redactText } from '../core/redact.js';
import { stripBinary, withoutUriQueries } from '../core/call-content.js';
import {
  ALWAYS_STRIPPED_ATTRIBUTE_KEYS,
  ALWAYS_STRIPPED_ATTRIBUTE_PREFIXES,
  CONTENT_ATTRIBUTE_KEYS,
  CONTENT_ATTRIBUTE_PREFIXES,
  CONTENT_EVENT_NAME_PATTERN,
  CONTENT_EVENT_NAMES,
  HTTP_URL_ATTRIBUTE_KEYS,
  SCOPED_CONTENT_ATTRIBUTE_KEYS,
  TOOL_CALL_CONTENT_ATTRIBUTE_KEYS,
} from './constants.js';
import type { SpanContent } from './otlp.js';
import type { SpanCapture } from '../core/capture.js';

const contentKeys = new Set(CONTENT_ATTRIBUTE_KEYS);

/**
 * True when an attribute key holds prompt/completion or error text (see `CONTENT_ATTRIBUTE_KEYS`),
 * or is a generic key that holds content on spans from `scope` (`SCOPED_CONTENT_ATTRIBUTE_KEYS`).
 */
export function isContentAttribute(key: string, scope?: string): boolean {
  return (
    contentKeys.has(key) ||
    CONTENT_ATTRIBUTE_PREFIXES.some((prefix) => key.startsWith(prefix)) ||
    (scope !== undefined &&
      Object.hasOwn(SCOPED_CONTENT_ATTRIBUTE_KEYS, scope) &&
      SCOPED_CONTENT_ATTRIBUTE_KEYS[scope]?.includes(key) === true)
  );
}

/** True when a span event carries content (`gen_ai.*.message`, `gen_ai.choice`, ...). */
export function isContentEvent(name: string): boolean {
  return CONTENT_EVENT_NAMES.includes(name) || CONTENT_EVENT_NAME_PATTERN.test(name);
}

const strippedKeys = new Set(ALWAYS_STRIPPED_ATTRIBUTE_KEYS);

const alwaysStripped = (key: string): boolean =>
  strippedKeys.has(key) ||
  ALWAYS_STRIPPED_ATTRIBUTE_PREFIXES.some((prefix) => key.startsWith(prefix));

function stripAttributes(attributes: Attributes, scope?: string): Attributes {
  const result: Attributes = {};
  for (const [key, value] of Object.entries(attributes)) {
    if (!isContentAttribute(key, scope) && !alwaysStripped(key)) result[key] = value;
  }
  return result;
}

/** Applies the same known-key policy to every attribute location without changing the input. */
function mapAttributeLocations(
  content: SpanContent,
  transform: (attributes: Attributes) => Attributes,
  own = transform,
): SpanContent {
  return {
    ...content,
    attributes: own(content.attributes),
    resourceAttributes: content.resourceAttributes && transform(content.resourceAttributes),
    scopeAttributes: content.scopeAttributes && transform(content.scopeAttributes),
    links: content.links?.map((link) => ({
      ...link,
      attributes: transform(link.attributes ?? {}),
    })),
  };
}

/** Removes known content, status descriptions and exception text; keeps codes and other fields. */
export function stripContent(content: SpanContent): SpanContent {
  return {
    ...mapAttributeLocations(content, (attributes) =>
      stripAttributes(attributes, content.scopeName),
    ),
    status: content.status && { code: content.status.code },
    events: content.events
      .filter((event) => !isContentEvent(event.name))
      .map((event): TimedEvent =>
        event.attributes
          ? { ...event, attributes: stripAttributes(event.attributes, content.scopeName) }
          : event,
      ),
  };
}

/** Content masked before export: all of it, or the span attributes a provider wrapper set. */
type Masked = boolean | ReadonlySet<string>;
const isMasked = (masked: Masked, key: string): boolean =>
  typeof masked === 'boolean' ? masked : masked.has(key);

// Media URLs in GenAI messages are cut after masking, as captured call content is; content masked
// before export was cut then.
const uriQueriesCut = (key: string, value: unknown, kept: unknown, masked: boolean): unknown =>
  key === 'gen_ai.input.messages' && !masked ? withoutUriQueries(stripBinary(value), kept) : kept;

function maskAttributes(
  attributes: Attributes,
  all: boolean,
  masked: Masked = false,
  scope?: string,
): Attributes {
  const result: Attributes = {};
  for (const [key, value] of Object.entries(attributes)) {
    if (alwaysStripped(key)) continue;
    const own = isMasked(masked, key);
    const kept =
      (!own && (all || isContentAttribute(key, scope))) ||
      key === 'exception.message' ||
      key === 'exception.stacktrace' ||
      // Mirascope's native error text, like exception.message, is masked even in masked content.
      (key === 'error.message' && isContentAttribute(key, scope))
        ? maskValue(value)
        : value;
    const cut = kept === undefined ? undefined : uriQueriesCut(key, value, kept, own);
    if (cut !== undefined) result[key] = cut;
  }
  return result;
}

/**
 * Captured content as sent: every string inside content attributes and attributes of content
 * events is masked like other opt-in text; any withheld string removes the whole attribute.
 */
export function maskContent(
  content: SpanContent,
  masked = false,
  maskedKeys?: ReadonlySet<string>,
): SpanContent {
  const message = content.status?.message ? redactText(content.status.message) : undefined;
  return {
    ...mapAttributeLocations(
      content,
      (attributes) => maskAttributes(attributes, false, masked, content.scopeName),
      (attributes) =>
        maskAttributes(attributes, false, masked || (maskedKeys ?? false), content.scopeName),
    ),
    status: content.status && {
      code: content.status.code,
      ...(message ? { message } : {}),
    },
    events: content.events.map((event): TimedEvent =>
      event.attributes
        ? {
            ...event,
            attributes: maskAttributes(
              event.attributes,
              isContentEvent(event.name),
              masked,
              content.scopeName,
            ),
          }
        : event,
    ),
  };
}

const toolCallKeys = new Set(TOOL_CALL_CONTENT_ATTRIBUTE_KEYS);
const httpKeys = new Set(HTTP_URL_ATTRIBUTE_KEYS);

/** One URL string without its query string and fragment (`url.path` as is), masked. */
function safeUrl(key: string, value: string): string | undefined {
  const cut = key === 'url.path' ? -1 : value.search(/[?#]/);
  return redactText(cut === -1 ? value : value.slice(0, cut));
}

/** A kept URL attribute: a string, or each string of an array (others dropped); else removed. */
function urlAttribute(key: string, value: unknown): unknown {
  if (typeof value === 'string') return safeUrl(key, value);
  if (!Array.isArray(value)) return undefined;
  const kept = value
    .map((v: unknown) => (typeof v === 'string' ? safeUrl(key, v) : undefined))
    .filter((v): v is string => v !== undefined);
  return kept.length ? kept : undefined;
}

/** Error text keeps the messages kind even on a tool span. */
const ERROR_KEYS = new Set(['exception.message', 'exception.stacktrace', 'error.message']);

/**
 * A tool-execution span: its message content is the tool's arguments and result. Markers: GenAI
 * semconv (also Pydantic AI v3+ and Eve), OpenInference, Traceloop (`TraceloopSpanKindValues.TOOL`),
 * the Vercel AI SDK (`ai.toolCall` spans) and LangSmith's OTel exporter.
 */
export const isToolSpan = (attributes: Attributes): boolean =>
  attributes['gen_ai.operation.name'] === 'execute_tool' ||
  attributes['openinference.span.kind'] === 'TOOL' ||
  attributes['traceloop.span.kind'] === 'tool' ||
  attributes['ai.operationId'] === 'ai.toolCall' ||
  attributes['langsmith.span.kind'] === 'tool';

/** Whether `captureSpanContent` keeps span attribute `key` under `kinds`, before masking. */
export function keepsAttribute(
  key: string,
  kinds: SpanCapture,
  toolSpan: boolean,
  scope?: string,
): boolean {
  if (alwaysStripped(key)) return kinds.http && httpKeys.has(key);
  if (!isContentAttribute(key, scope)) return true;
  return toolCallKeys.has(key) || (toolSpan && !ERROR_KEYS.has(key))
    ? kinds.toolCalls
    : kinds.messages;
}

function keepByKind(
  attributes: Attributes,
  kinds: SpanCapture,
  all: boolean,
  masked: Masked,
  scope?: string,
  toolSpan = false,
): Attributes {
  const result: Attributes = {};
  for (const [key, value] of Object.entries(attributes)) {
    if (alwaysStripped(key)) {
      if (kinds.http && httpKeys.has(key)) {
        const kept = urlAttribute(key, value);
        if (kept !== undefined) result[key] = kept;
      }
      continue;
    }
    const content = all || isContentAttribute(key, scope);
    if (!content) {
      result[key] = value;
      continue;
    }
    const toolCall = !all && (toolCallKeys.has(key) || (toolSpan && !ERROR_KEYS.has(key)));
    if (!(toolCall ? kinds.toolCalls : kinds.messages)) continue;
    const own = isMasked(masked, key);
    const kept =
      !own ||
      key === 'exception.message' ||
      key === 'exception.stacktrace' ||
      (key === 'error.message' && isContentAttribute(key, scope))
        ? maskValue(value)
        : value;
    const cut = kept === undefined ? undefined : uriQueriesCut(key, value, kept, own);
    if (cut !== undefined) result[key] = cut;
  }
  return result;
}

/**
 * Span content as `captureContent.spans` resolves: kept kinds are masked like `maskContent`, the
 * rest removed like `stripContent`. Content events and the status message are the `messages` kind.
 */
export function captureSpanContent(
  content: SpanContent,
  kinds: SpanCapture,
  masked = false,
  maskedKeys?: ReadonlySet<string>,
): SpanContent {
  if (!kinds.http) {
    if (!kinds.messages && !kinds.toolCalls) return stripContent(content);
    if (kinds.messages && kinds.toolCalls) return maskContent(content, masked, maskedKeys);
  }
  const toolSpan = isToolSpan(content.attributes);
  const message =
    kinds.messages && content.status?.message ? redactText(content.status.message) : undefined;
  return {
    ...mapAttributeLocations(
      content,
      (attributes) => keepByKind(attributes, kinds, false, masked, content.scopeName),
      (attributes) =>
        keepByKind(
          attributes,
          kinds,
          false,
          masked || (maskedKeys ?? false),
          content.scopeName,
          toolSpan,
        ),
    ),
    status: content.status && { code: content.status.code, ...(message ? { message } : {}) },
    events: content.events
      .filter((event) => kinds.messages || !isContentEvent(event.name))
      .map((event): TimedEvent =>
        event.attributes
          ? {
              ...event,
              attributes: keepByKind(
                event.attributes,
                kinds,
                isContentEvent(event.name),
                masked,
                content.scopeName,
                toolSpan,
              ),
            }
          : event,
      ),
  };
}
