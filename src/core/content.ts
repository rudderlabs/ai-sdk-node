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
]);

/** Drops a custom content property when capture is off, warning once per name. */
export function dropContentProperty(key: string, capture: boolean): boolean {
  if (capture || !CONTENT_FIELDS.has(key)) return false;
  warnOnce(
    `content-property:${key}`,
    `custom property ${key} was dropped because content capture is off; use a non-content property name`,
  );
  return true;
}
