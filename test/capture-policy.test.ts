import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { aiTask, startInteraction } from '../src/index.ts';
import { setup } from './helpers.ts';
import {
  captureContentOf,
  capturesField,
  resolveCapture,
  type CaptureContent,
} from '../src/core/capture.js';

type Json = Record<string, unknown>;
interface NotApplicable {
  not_applicable?: Record<string, string>;
}
/** Cases another SDK cannot run are still run here; a `node` entry would skip them. */
const forNode = <T extends NotApplicable>(cases: T[]): T[] =>
  cases.filter((c) => !c.not_applicable?.node);
const fixture = JSON.parse(
  readFileSync(new URL('../spec/fixtures/capture-policy-v0.1.json', import.meta.url), 'utf8'),
) as {
  resolution: Array<
    { name: string; levels: Array<{ capture_content: unknown }>; expected: Json } & NotApplicable
  >;
  invalid: Array<{ name: string; capture_content: unknown } & NotApplicable>;
  invalid_at_call_site: Array<
    { name: string; level: 'interaction' | 'task'; capture_content: unknown } & NotApplicable
  >;
  custom_properties: Array<{
    name: string;
    levels: Array<{ capture_content: unknown }>;
    property: string;
    sent: boolean;
  }>;
};

const camel = (s: string) => s.replace(/_([a-z])/g, (_, c: string) => c.toUpperCase());
/** Snake_case fixture policy to the Node.js option (nested `spans` too). */
export function policyOf(value: unknown): CaptureContent | undefined {
  if (value === null || value === undefined) return undefined;
  if (typeof value !== 'object' || Array.isArray(value)) return value;
  return Object.fromEntries(
    Object.entries(value).map(([k, v]) => [
      camel(k),
      k === 'spans' && typeof v === 'object' && v !== null ? policyOf(v) : v,
    ]),
  );
}

describe('capture-policy-v0.1 resolution', () => {
  it.each(forNode(fixture.resolution).map((c) => [c.name, c] as const))('%s', (_, c) => {
    const r = resolveCapture(c.levels.map((l) => captureContentOf(policyOf(l.capture_content))));
    expect({
      answer_text: r.answerText,
      llm_calls: r.llmCalls,
      feedback_text: r.feedbackText,
      score_explanation: r.scoreExplanation,
      call_reason: r.callReason,
      error_message: r.errorMessage,
      intent_summary: r.intentSummary ?? null,
      spans: { messages: r.spans.messages, tool_calls: r.spans.toolCalls, http: r.spans.http },
    }).toEqual(c.expected);
  });

  it.each(forNode(fixture.invalid).map((c) => [c.name, c] as const))('rejects %s', (_, c) => {
    expect(() => captureContentOf(policyOf(c.capture_content))).toThrow(TypeError);
  });

  it.each(fixture.custom_properties.map((c) => [c.name, c] as const))(
    'custom property %s',
    (_, c) => {
      const r = resolveCapture(c.levels.map((l) => captureContentOf(policyOf(l.capture_content))));
      expect(capturesField(r, c.property)).toBe(c.sent);
    },
  );

  it.each(forNode(fixture.invalid_at_call_site).map((c) => [c.name, c] as const))(
    'throws at the call site: %s',
    async (_, c) => {
      const analytics = setup();
      const captureContent = policyOf(c.capture_content) as never;
      if (c.level === 'interaction')
        expect(() => startInteraction({ userId: 'u', captureContent })).toThrow(TypeError);
      else
        await expect(aiTask('digest', { captureContent }, () => undefined)).rejects.toThrow(
          TypeError,
        );
      expect(analytics.events).toHaveLength(0);
    },
  );
});
