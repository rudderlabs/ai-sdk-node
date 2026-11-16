import type {
  SpanAttributes as Attributes,
  NormalizedEvent as TimedEvent,
} from './normalized-types.js';
import { maskValue, redactText } from '../core/redact.js';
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
): SpanContent {
  return {
    ...content,
    attributes: transform(content.attributes),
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

function maskAttributes(
  attributes: Attributes,
  all: boolean,
  masked = false,
  scope?: string,
): Attributes {
  const result: Attributes = {};
  for (const [key, value] of Object.entries(attributes)) {
    if (alwaysStripped(key)) continue;
    const kept =
      (!masked && (all || isContentAttribute(key, scope))) ||
      key === 'exception.message' ||
      key === 'exception.stacktrace' ||
      // Mirascope's native error text, like exception.message, is masked even in masked content.
      (key === 'error.message' && isContentAttribute(key, scope))
        ? maskValue(value)
        : value;
    if (kept !== undefined) result[key] = kept;
  }
  return result;
}

/**
 * Captured content as sent: every string inside content attributes and attributes of content
 * events is masked like other opt-in text; any withheld string removes the whole attribute.
 */
export function maskContent(content: SpanContent, masked = false): SpanContent {
  const message = content.status?.message ? redactText(content.status.message) : undefined;
  return {
    ...mapAttributeLocations(content, (attributes) =>
      maskAttributes(attributes, false, masked, content.scopeName),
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

/** A URL attribute without its query string and fragment. */
function withoutQuery(key: string, value: unknown): unknown {
  if (typeof value !== 'string' || key === 'url.path') return value;
  const cut = value.search(/[?#]/);
  return cut === -1 ? value : value.slice(0, cut);
}

function keepByKind(
  attributes: Attributes,
  kinds: SpanCapture,
  all: boolean,
  masked: boolean,
  scope?: string,
): Attributes {
  const result: Attributes = {};
  for (const [key, value] of Object.entries(attributes)) {
    if (alwaysStripped(key)) {
      if (kinds.http && httpKeys.has(key)) {
        const url = withoutQuery(key, value);
        const kept = typeof url === 'string' ? redactText(url) : url;
        if (kept !== undefined) result[key] = kept;
      }
      continue;
    }
    const content = all || isContentAttribute(key, scope);
    if (!content) {
      result[key] = value;
      continue;
    }
    if (!(toolCallKeys.has(key) && !all ? kinds.toolCalls : kinds.messages)) continue;
    const kept =
      !masked ||
      key === 'exception.message' ||
      key === 'exception.stacktrace' ||
      (key === 'error.message' && isContentAttribute(key, scope))
        ? maskValue(value)
        : value;
    if (kept !== undefined) result[key] = kept;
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
): SpanContent {
  if (!kinds.http) {
    if (!kinds.messages && !kinds.toolCalls) return stripContent(content);
    if (kinds.messages && kinds.toolCalls) return maskContent(content, masked);
  }
  const message =
    kinds.messages && content.status?.message ? redactText(content.status.message) : undefined;
  return {
    ...mapAttributeLocations(content, (attributes) =>
      keepByKind(attributes, kinds, false, masked, content.scopeName),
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
              ),
            }
          : event,
      ),
  };
}
