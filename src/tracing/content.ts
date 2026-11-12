import type { Attributes } from '@opentelemetry/api';
import type { TimedEvent } from '@opentelemetry/sdk-trace-base';
import type { AttributeValue } from '@opentelemetry/api';
import { redactText } from '../core/redact.js';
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

// A string (or each string of an array) through `configure({ redact })`; `undefined` when withheld.
function maskValue(value: AttributeValue | undefined): AttributeValue | undefined {
  if (typeof value === 'string') return redactText(value);
  if (!Array.isArray(value)) return value;
  const masked: unknown[] = [];
  for (const item of value as unknown[]) {
    const m = typeof item === 'string' ? redactText(item) : item;
    if (m === undefined && item !== undefined) return undefined;
    masked.push(m);
  }
  return masked as AttributeValue;
}

function maskAttributes(attributes: Attributes, all: boolean): Attributes {
  const result: Attributes = {};
  for (const [key, value] of Object.entries(attributes)) {
    if (alwaysStripped(key)) continue;
    const kept = all || isContentAttribute(key) ? maskValue(value) : value;
    if (kept !== undefined) result[key] = kept;
  }
  return result;
}

/**
 * Captured content as sent: string values of content attributes, and every attribute of content
 * events, are masked like other opt-in text; a value the masking withholds is removed.
 */
export function maskContent(content: SpanContent): SpanContent {
  const message = content.status?.message ? redactText(content.status.message) : undefined;
  return {
    ...mapAttributeLocations(content, (attributes) => maskAttributes(attributes, false)),
    status: content.status && {
      code: content.status.code,
      ...(message ? { message } : {}),
    },
    events: content.events.map((event): TimedEvent =>
      event.attributes
        ? {
            ...event,
            attributes: maskAttributes(event.attributes, isContentEvent(event.name)),
          }
        : event,
    ),
  };
}
