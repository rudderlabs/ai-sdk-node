import { warnOnce } from './debug.js';
import { capturesField, type ResolvedCapture } from './capture.js';
import { filterAppMap } from './normalize.js';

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
  // Per-call content; input_truncated is a boolean marker, not text, so it is not guarded.
  'input_messages',
  'output_text',
  'output_tool_calls',
]);

/** Warehouse-style snake_case used for content and SDK-owned property guards. */
export const normalizePropertyKey = (key: string): string =>
  key
    .replace(/([A-Z]+)([A-Z][a-z])/g, '$1_$2')
    .replace(/([a-z0-9])([A-Z])/g, '$1_$2')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '_')
    .replace(/^_+|_+$/g, '');

/** Drops a custom content property when its kind of capture is off, warning once per name. */
export function dropContentProperty(key: string, capture: boolean | ResolvedCapture): boolean {
  const field = normalizePropertyKey(key);
  if (!CONTENT_FIELDS.has(field)) return false;
  if (typeof capture === 'boolean' ? capture : capturesField(capture, field)) return false;
  warnOnce(
    `content-property:${key}`,
    `custom property ${key} was dropped because content capture is off; use a non-content property name`,
  );
  return true;
}

/** Filters custom event properties while preserving the original names of allowed keys. */
export function guardEventProperties(
  extra: Record<string, unknown> | undefined,
  capture: boolean | ResolvedCapture,
  reserved: ReadonlySet<string>,
): Record<string, unknown> {
  // A serializer may resolve the bag to raw bytes; never enumerate them into numbered properties.
  const bag =
    extra &&
    typeof extra === 'object' &&
    !Array.isArray(extra) &&
    !ArrayBuffer.isView(extra) &&
    !((extra as unknown) instanceof ArrayBuffer)
      ? extra
      : {};
  return filterAppMap(
    bag,
    (key) => !dropContentProperty(key, capture) && !reserved.has(normalizePropertyKey(key)),
  );
}
