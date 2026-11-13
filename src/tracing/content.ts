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
} from './constants.js';
import type { SpanContent } from './otlp.js';

const contentKeys = new Set(CONTENT_ATTRIBUTE_KEYS);

/** True when an attribute key holds prompt/completion or error text (see `CONTENT_ATTRIBUTE_KEYS`). */
export function isContentAttribute(key: string): boolean {
  return (
    contentKeys.has(key) || CONTENT_ATTRIBUTE_PREFIXES.some((prefix) => key.startsWith(prefix))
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

function stripAttributes(attributes: Attributes): Attributes {
  const result: Attributes = {};
  for (const [key, value] of Object.entries(attributes)) {
    if (!isContentAttribute(key) && !alwaysStripped(key)) result[key] = value;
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
    ...mapAttributeLocations(content, stripAttributes),
    status: content.status && { code: content.status.code },
    events: content.events
      .filter((event) => !isContentEvent(event.name))
      .map((event): TimedEvent =>
        event.attributes ? { ...event, attributes: stripAttributes(event.attributes) } : event,
      ),
  };
}

function maskAttributes(attributes: Attributes, all: boolean, masked = false): Attributes {
  const result: Attributes = {};
  for (const [key, value] of Object.entries(attributes)) {
    if (alwaysStripped(key)) continue;
    const kept =
      (!masked && (all || isContentAttribute(key))) ||
      key === 'exception.message' ||
      key === 'exception.stacktrace'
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
    ...mapAttributeLocations(content, (attributes) => maskAttributes(attributes, false, masked)),
    status: content.status && {
      code: content.status.code,
      ...(message ? { message } : {}),
    },
    events: content.events.map((event): TimedEvent =>
      event.attributes
        ? {
            ...event,
            attributes: maskAttributes(event.attributes, isContentEvent(event.name), masked),
          }
        : event,
    ),
  };
}
