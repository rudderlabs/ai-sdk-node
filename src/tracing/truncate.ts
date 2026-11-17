import { MIN_TRUNCATED_VALUE_BYTES, TRUNCATION_SUFFIX } from './constants.js';
import type { OtlpAnyValue, OtlpKeyValue, OtlpTraceRequest } from './otlp.js';

const MAX_ITERATIONS = 1000;
const SUFFIX_BYTES = Buffer.byteLength(TRUNCATION_SUFFIX);

/** UTF-8 size of the compact JSON encoding, the way RudderStack measures event size. */
export function jsonByteLength(value: unknown): number {
  return Buffer.byteLength(JSON.stringify(value));
}

/** Cuts a string to at most `maxBytes` UTF-8 bytes without splitting a character. */
export function truncateUtf8(value: string, maxBytes: number): string {
  const bytes = Buffer.from(value);
  if (bytes.length <= maxBytes) return value;
  let end = maxBytes;
  // Back off continuation bytes (10xxxxxx) to land on a character boundary.
  while (end > 0 && ((bytes[end] ?? 0) & 0xc0) === 0x80) end--;
  return bytes.subarray(0, end).toString('utf8');
}

interface StringHolder {
  stringValue: string;
}

function collectFromValue(value: OtlpAnyValue, out: StringHolder[]): void {
  if ('stringValue' in value) out.push(value as StringHolder);
  else if ('arrayValue' in value) value.arrayValue.values.forEach((v) => collectFromValue(v, out));
  else if ('kvlistValue' in value) collectFromKeyValues(value.kvlistValue.values, out);
}

function collectFromKeyValues(keyValues: OtlpKeyValue[], out: StringHolder[]): void {
  for (const kv of keyValues) collectFromValue(kv.value, out);
}

/** All attribute string values in traversal order: resource, span, events, links. */
function collectStrings(otlp: OtlpTraceRequest): StringHolder[] {
  const out: StringHolder[] = [];
  const resourceSpans = otlp.resourceSpans[0];
  const span = resourceSpans.scopeSpans[0].spans[0];
  collectFromKeyValues(resourceSpans.resource.attributes, out);
  collectFromKeyValues(span.attributes, out);
  span.events.forEach((event) => collectFromKeyValues(event.attributes, out));
  span.links.forEach((link) => collectFromKeyValues(link.attributes, out));
  return out;
}

/** Apply the same attribute-value floor as delivery, retaining every key and envelope field. */
export function truncateToMinimum(otlp: OtlpTraceRequest): void {
  for (const candidate of collectStrings(otlp)) {
    const shortened =
      truncateUtf8(candidate.stringValue, MIN_TRUNCATED_VALUE_BYTES) + TRUNCATION_SUFFIX;
    if (Buffer.byteLength(shortened) < Buffer.byteLength(candidate.stringValue)) {
      candidate.stringValue = shortened;
    }
  }
}

/**
 * Shortens the longest attribute string values inside `otlp` (in place) until `measure()` fits
 * `maxBytes`. Returns whether anything was truncated and whether the result fits.
 */
export function truncateToFit(
  otlp: OtlpTraceRequest,
  measure: () => number,
  maxBytes: number,
): { truncated: boolean; fits: boolean } {
  let truncated = false;
  let size = measure();
  const candidates = collectStrings(otlp);
  for (let i = 0; i < MAX_ITERATIONS && size > maxBytes; i++) {
    let longest: StringHolder | undefined;
    let longestBytes = -1;
    for (const candidate of candidates) {
      const bytes = Buffer.byteLength(candidate.stringValue);
      if (bytes > longestBytes) {
        longest = candidate;
        longestBytes = bytes;
      }
    }
    if (!longest || longestBytes <= MIN_TRUNCATED_VALUE_BYTES) break;
    const target = Math.max(
      MIN_TRUNCATED_VALUE_BYTES,
      longestBytes - (size - maxBytes) - SUFFIX_BYTES,
    );
    const shortened = truncateUtf8(longest.stringValue, target) + TRUNCATION_SUFFIX;
    if (Buffer.byteLength(shortened) >= longestBytes) {
      // Already at the floor: stop considering it so the loop makes progress.
      candidates.splice(candidates.indexOf(longest), 1);
      continue;
    }
    longest.stringValue = shortened;
    truncated = true;
    size = measure();
  }
  return { truncated, fits: size <= maxBytes };
}
