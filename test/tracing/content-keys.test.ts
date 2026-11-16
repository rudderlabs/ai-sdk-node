import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import {
  CONTENT_ATTRIBUTE_KEYS,
  CONTENT_ATTRIBUTE_PREFIXES,
  CONTENT_EVENT_NAMES,
  CONTENT_EVENT_NAME_PATTERN,
  HTTP_URL_ATTRIBUTE_KEYS,
  SCOPED_CONTENT_ATTRIBUTE_KEYS,
  TOOL_CALL_CONTENT_ATTRIBUTE_KEYS,
} from '../../src/tracing/constants.ts';
import { isContentAttribute } from '../../src/tracing/content.ts';

const FIXTURE = JSON.parse(
  readFileSync(new URL('../../spec/fixtures/span-content-keys-v0.1.json', import.meta.url), 'utf8'),
) as {
  attributeKeys: string[];
  attributePrefixes: string[];
  scopedAttributeKeys: Record<string, string[]>;
  eventNames: string[];
  eventNamePattern: string;
  toolCallAttributeKeys: string[];
  httpAttributeKeys: string[];
};

describe('span content keys', () => {
  it('match the shared list every SDK checks', () => {
    expect(CONTENT_ATTRIBUTE_KEYS).toEqual(FIXTURE.attributeKeys);
    expect(CONTENT_ATTRIBUTE_PREFIXES).toEqual(FIXTURE.attributePrefixes);
    expect(SCOPED_CONTENT_ATTRIBUTE_KEYS).toEqual(FIXTURE.scopedAttributeKeys);
    expect(CONTENT_EVENT_NAMES).toEqual(FIXTURE.eventNames);
    expect(CONTENT_EVENT_NAME_PATTERN.source).toBe(FIXTURE.eventNamePattern);
    expect(TOOL_CALL_CONTENT_ATTRIBUTE_KEYS).toEqual(FIXTURE.toolCallAttributeKeys);
    expect(HTTP_URL_ATTRIBUTE_KEYS).toEqual(FIXTURE.httpAttributeKeys);
  });

  it('treats scoped keys as content only on their scope', () => {
    expect(isContentAttribute('prompt', 'pydantic-ai')).toBe(true);
    expect(isContentAttribute('prompt')).toBe(false);
    expect(isContentAttribute('prompt', 'other')).toBe(false);
    expect(isContentAttribute('toString', 'constructor')).toBe(false);
  });
});
