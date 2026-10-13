import type { Attributes } from '@opentelemetry/api';
import type { TimedEvent } from '@opentelemetry/sdk-trace-base';
import {
  CONTENT_ATTRIBUTE_KEYS,
  CONTENT_ATTRIBUTE_PREFIXES,
  CONTENT_EVENT_NAME_PATTERN,
  CONTENT_EVENT_NAMES,
} from './constants.js';
import type { SpanContent } from './otlp.js';

const contentKeys = new Set(CONTENT_ATTRIBUTE_KEYS);

/** True when an attribute key holds prompt/completion content (see `CONTENT_ATTRIBUTE_KEYS`). */
export function isContentAttribute(key: string): boolean {
  return (
    contentKeys.has(key) || CONTENT_ATTRIBUTE_PREFIXES.some((prefix) => key.startsWith(prefix))
  );
}

/** True when a span event carries content (`gen_ai.*.message`, `gen_ai.choice`, ...). */
export function isContentEvent(name: string): boolean {
  return CONTENT_EVENT_NAMES.includes(name) || CONTENT_EVENT_NAME_PATTERN.test(name);
}

function stripAttributes(attributes: Attributes): Attributes {
  const result: Attributes = {};
  for (const [key, value] of Object.entries(attributes)) {
    if (!isContentAttribute(key)) result[key] = value;
  }
  return result;
}

/** Removes content attributes and content events; other events keep their non-content attributes. */
export function stripContent(content: SpanContent): SpanContent {
  return {
    attributes: stripAttributes(content.attributes),
    events: content.events
      .filter((event) => !isContentEvent(event.name))
      .map((event): TimedEvent =>
        event.attributes ? { ...event, attributes: stripAttributes(event.attributes) } : event,
      ),
  };
}
