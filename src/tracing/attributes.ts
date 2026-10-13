import type { ReadableSpan } from '@opentelemetry/sdk-trace-base';

/** Reads a non-empty string (numbers and bigints are stringified) from an attribute value. */
export function asString(value: unknown): string | undefined {
  if (typeof value === 'string') return value === '' ? undefined : value;
  if (typeof value === 'number' && Number.isFinite(value)) return String(value);
  if (typeof value === 'bigint') return value.toString();
  return undefined;
}

/** Reads a finite, non-negative integer count from an attribute value. */
export function asCount(value: unknown): number | undefined {
  if (typeof value === 'number' && Number.isInteger(value) && value >= 0) return value;
  return undefined;
}

/** Reads a string attribute from the span, falling back to its resource. */
export function spanOrResourceString(span: ReadableSpan, key: string): string | undefined {
  return asString(span.attributes[key]) ?? asString(span.resource.attributes[key]);
}
