import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { captureSpanContent, maskContent, stripContent } from '../../src/tracing/content.ts';
import type { SpanContent } from '../../src/tracing/otlp.ts';

const { spans } = JSON.parse(
  readFileSync(new URL('../../spec/fixtures/capture-policy-v0.1.json', import.meta.url), 'utf8'),
) as {
  spans: {
    input: SpanContent;
    cases: Array<{
      name: string;
      spans: { messages: boolean; tool_calls: boolean; http: boolean };
      expected: Pick<SpanContent, 'attributes' | 'events' | 'status'>;
    }>;
  };
};

describe('capture-policy-v0.1 span kinds', () => {
  it.each(spans.cases.map((c) => [c.name, c] as const))('%s', (_, c) => {
    const out = captureSpanContent(spans.input, {
      messages: c.spans.messages,
      toolCalls: c.spans.tool_calls,
      http: c.spans.http,
    });
    expect({ attributes: out.attributes, events: out.events, status: out.status }).toEqual(
      c.expected,
    );
  });

  it('matches the boolean paths when every kind but http agrees', () => {
    const none = { messages: false, toolCalls: false, http: false };
    expect(captureSpanContent(spans.input, none)).toEqual(stripContent(spans.input));
    expect(captureSpanContent(spans.input, { ...none, messages: true, toolCalls: true })).toEqual(
      maskContent(spans.input),
    );
  });
});
