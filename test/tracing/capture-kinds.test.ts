import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { captureSpanContent, maskContent, stripContent } from '../../src/tracing/content.ts';
import type { SpanContent } from '../../src/tracing/otlp.ts';
import { TOOL_CALL_CONTENT_ATTRIBUTE_KEYS } from '../../src/tracing/constants.ts';

const { spans } = JSON.parse(
  readFileSync(new URL('../../spec/fixtures/capture-policy-v0.1.json', import.meta.url), 'utf8'),
) as {
  spans: {
    tool_call_keys: string[];
    input: SpanContent;
    cases: Array<{
      name: string;
      input?: SpanContent;
      spans: { messages: boolean; tool_calls: boolean; http: boolean };
      expected: Pick<SpanContent, 'attributes' | 'events' | 'status'>;
    }>;
  };
};

describe('capture-policy-v0.1 span kinds', () => {
  it.each(spans.cases.map((c) => [c.name, c] as const))('%s', (_, c) => {
    const out = captureSpanContent(c.input ?? spans.input, {
      messages: c.spans.messages,
      toolCalls: c.spans.tool_calls,
      http: c.spans.http,
    });
    expect({ attributes: out.attributes, events: out.events, status: out.status }).toEqual(
      c.expected,
    );
  });

  it('uses the shared tool-call key list', () => {
    expect(TOOL_CALL_CONTENT_ATTRIBUTE_KEYS).toEqual(spans.tool_call_keys);
  });

  it('matches the boolean paths when every kind but http agrees', () => {
    const none = { messages: false, toolCalls: false, http: false };
    expect(captureSpanContent(spans.input, none)).toEqual(stripContent(spans.input));
    expect(captureSpanContent(spans.input, { ...none, messages: true, toolCalls: true })).toEqual(
      maskContent(spans.input),
    );
  });
});
