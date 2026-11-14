import { warnOnce } from './debug.js';

/** Content names reserved across the SDKs; custom properties cannot bypass capture rules. */
const CONTENT_FIELDS = new Set([
  'prompt_text',
  'response_text',
  'feedback_text',
  'intent_summary',
  'explanation',
  'call_reason',
  'capability_detail',
  'error_message',
]);

/** Warehouse-style snake_case used for content and SDK-owned property guards. */
export const normalizePropertyKey = (key: string): string =>
  key
    .replace(/([A-Z]+)([A-Z][a-z])/g, '$1_$2')
    .replace(/([a-z0-9])([A-Z])/g, '$1_$2')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '_')
    .replace(/^_+|_+$/g, '');

/** Drops a custom content property when capture is off, warning once per name. */
export function dropContentProperty(key: string, capture: boolean): boolean {
  if (capture || !CONTENT_FIELDS.has(normalizePropertyKey(key))) return false;
  warnOnce(
    `content-property:${key}`,
    `custom property ${key} was dropped because content capture is off; use a non-content property name`,
  );
  return true;
}

/** Filters custom event properties while preserving the original names of allowed keys. */
export function guardEventProperties(
  extra: Record<string, unknown> | undefined,
  capture: boolean,
  reserved: ReadonlySet<string>,
): Record<string, unknown> {
  return Object.fromEntries(
    Object.entries(extra ?? {}).filter(
      ([key]) => !dropContentProperty(key, capture) && !reserved.has(normalizePropertyKey(key)),
    ),
  );
}
