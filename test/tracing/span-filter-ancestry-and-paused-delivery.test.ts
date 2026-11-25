import { afterEach, describe, expect, it, vi } from 'vitest';
import { configure, startInteraction, type LlmCall } from '../../src/index.ts';
import { spanSource } from '../../src/tracing/span-source.ts';
import { setup } from '../helpers.ts';
import { fixtureToSpan } from './helpers.ts';

afterEach(() => {
  configure({ limits: null });
  vi.restoreAllMocks();
});

it.each([
  ['parent-response', 'child-response', 2],
  ['shared-response', 'shared-response', 1],
  [undefined, 'child-response', 1],
  ['parent-response', undefined, 2],
] as const)(
  'parent response %s and child response %s count %i nested calls',
  (parentResponseId, childResponseId, count) => {
    const analytics = setup({ emitLlmCalls: true });
    const i = startInteraction({ userId: 'u', emitPrompt: false });
    i.recordSpanAncestry('trace', 'parent');
    i.recordSpanAncestry('trace', 'child', 'parent');
    for (const [id, responseId] of [
      ['child', childResponseId],
      ['parent', parentResponseId],
    ] as const) {
      const recorded = call(id, undefined, id === 'child' ? 'parent' : undefined);
      i.recordCall({
        ...recorded,
        responseId,
        inputTokens: 10,
        outputTokens: 2,
        spanSource: { ...recorded.spanSource!, responseId, usage: true },
      });
    }
    i.end();
    expect(analytics.response()).toMatchObject({
      llm_call_count: count,
      total_input_tokens: count * 10,
      total_output_tokens: count * 2,
    });
    expect(analytics.named('ai_llm_response_received')).toHaveLength(count);
  },
);

it.each([
  ['evicted', 'prep'],
  ['unknown', 'prep'],
  ['evicted', 'nested'],
  ['unknown', 'nested'],
] as const)(
  'keeps A and B when the non-model bridge ancestry is %s under the %s rule',
  (missing, rule) => {
    const errors: string[] = [];
    const analytics = setup({
      emitLlmCalls: true,
      limits: { maxMapEntries: 1 },
      onError: (_error, info) => errors.push(info.where),
    });
    const i = startInteraction({ userId: 'u', emitPrompt: false });
    i.recordSpanAncestry('trace', 'A');
    i.recordCall(call('A', rule === 'nested' ? 'A answer' : undefined));
    if (missing === 'evicted') i.recordSpanAncestry('trace', 'bridge', 'A');
    // With a bound of one, B evicts the bridge -> A edge.
    i.recordSpanAncestry('trace', 'child', 'bridge');
    i.recordCall(call('child', undefined, 'bridge'));
    i.end();
    if (missing === 'evicted') expect(errors).toContain('interaction.spanParents');
    expect(analytics.response()).toMatchObject({ llm_call_count: 2, total_input_tokens: 10 });
    expect(analytics.named('ai_llm_response_received')).toHaveLength(2);
  },
);

function call(id: string, outputText?: string, parentSpanId?: string): LlmCall {
  const now = Date.now();
  return {
    integration: 'tracing',
    provider: 'openai',
    model: 'm',
    outputText,
    startedAt: now - 20,
    endedAt: now - 10,
    spanSource: {
      traceId: 'trace',
      spanId: id,
      parentSpanId,
      requestModel: 'm',
      start: now - 20,
      end: now - 10,
      usage: id === 'child',
      output: outputText !== undefined,
      error: false,
      llm: true,
      ancestors: [],
    },
    ...(id === 'child' ? { inputTokens: 10 } : {}),
  };
}

describe('answer source suppression', () => {
  it.each(['folded span', 'folded wrapper', 'keepAnswer', 'other wrapper'] as const)(
    'preserves the newer answer from %s',
    async (source) => {
      const answers: unknown[] = [];
      const analytics = setup({
        captureContent: true,
        limits: { maxCallsPerInteraction: source.startsWith('folded') ? 2 : 10 },
        classifier: {
          classify: ({ answer }) => {
            answers.push(answer);
            return {};
          },
        },
        evaluator: ({ answer }) => {
          answers.push(answer);
          return { evaluationName: 'quality', evaluator: 'code', scoreValue: 1 };
        },
      });
      const i = startInteraction({ userId: 'u', emitPrompt: false });
      i.recordCall(call('child', 'child answer', 'parent'));
      i.recordCall(call('parent', 'parent answer'));
      if (source === 'keepAnswer') i.keepAnswer('new answer');
      else
        i.recordCall({
          ...call('new', 'new answer'),
          ...(source.includes('wrapper') ? { integration: 'openai', spanSource: undefined } : {}),
          startedAt: Date.now(),
          endedAt: Date.now(),
        });
      i.end();
      await i.classification();
      expect(answers).toEqual(['new answer', 'new answer']);
      expect(analytics.response().response_text).toBe(
        source === 'folded span' ? 'new answer' : 'child answer',
      );
    },
  );
});

it.each(['redactor', 'tool callback'] as const)(
  'filters spans recorded by a pause %s before totals and call events',
  (source) => {
    let added = false;
    const add = () => {
      if (added) return;
      added = true;
      i.recordCall(call('child'));
    };
    const analytics = setup({
      captureContent: true,
      emitLlmCalls: true,
      redact: (text) => {
        if (text === 'pause answer' && source === 'redactor') add();
        // No ID: the pause does not wait on it (SDK-6017), so its rules run at pause.
        if (text === 'pause answer' && source === 'tool callback')
          i.recordToolCall(1, [{ name: 'lookup' }]);
        return text;
      },
      eventRules: {
        tools: {
          lookup: {
            event: 'lookup_done',
            properties: () => {
              add();
              return {};
            },
          },
        },
      },
    });
    const i = startInteraction({ userId: 'u', emitPrompt: false });
    i.recordCall(call('prep'));
    i.pause({ responseText: 'pause answer' });
    expect(analytics.response()).toMatchObject({ llm_call_count: 1, total_input_tokens: 10 });
    expect(analytics.named('ai_llm_response_received')).toHaveLength(1);
    expect(analytics.named('ai_llm_response_received')[0]!.properties.call_index).toBe(1);
    i.end();
  },
);

it.each([
  'ai.response.object',
  'ai.response.files',
  'ai.response.tool_calls',
  'final_result',
  'traceloop.entity.output',
  'ai.response.reasoning',
  'ai.response.providerMetadata',
  'mirascope.trace.output',
  'gen_ai.tool.call.result',
  'tool_response',
  'ai.toolCall.result',
  'ai.value',
  'ai.values',
  'ai.embedding',
  'ai.embeddings',
  'ai.ranking',
  'reranker.output_documents.0.document.content',
])('protects non-text output in %s from prep suppression', (key) => {
  const analytics = setup({ emitLlmCalls: true });
  const i = startInteraction({ userId: 'u', emitPrompt: false });
  const outputCall = call('output');
  const span = fixtureToSpan({
    traceId: 'trace',
    spanId: 'output',
    name: 'output',
    kind: 'client',
    startTimeUnixNano: String(BigInt(Date.now() - 20) * 1_000_000n),
    endTimeUnixNano: String(BigInt(Date.now() - 10) * 1_000_000n),
    attributes: { 'openinference.span.kind': 'LLM', [key]: '{}' },
  });
  i.recordCall({ ...outputCall, spanSource: spanSource(span, {}) });
  i.recordCall(call('child'));
  i.end();
  expect(analytics.response().llm_call_count).toBe(2);
  expect(analytics.named('ai_llm_response_received')).toHaveLength(2);
});

it('redacts the surviving inferred answer when a pause callback suppresses its parent', () => {
  let pausing = false;
  let added = false;
  const redacted: string[] = [];
  const analytics = setup({
    captureContent: true,
    emitLlmCalls: true,
    redact: (text) => {
      redacted.push(text);
      if (pausing && !added && text === 'parent answer') {
        added = true;
        i.recordCall(call('child', 'child answer', 'parent'));
      }
      return `masked ${text}`;
    },
  });
  const i = startInteraction({ userId: 'u', emitPrompt: false });
  i.recordCall(call('parent', 'parent answer'));
  pausing = true;
  i.pause();
  expect(redacted).toContain('child answer');
  expect(analytics.response()).toMatchObject({
    response_text: 'masked child answer',
    llm_call_count: 1,
    total_input_tokens: 10,
  });
  expect(analytics.named('ai_llm_response_received')).toHaveLength(1);
  i.end();
});

it('filters nested spans recorded during paused call delivery before sending their events', () => {
  // Keep the parent and child windows overlapping even if the scheduler delays the callback.
  vi.spyOn(Date, 'now').mockReturnValue(1_700_000_000_000);
  const analytics = setup({ emitLlmCalls: true });
  const i = startInteraction({ userId: 'u', emitPrompt: false });
  // A held span: pause delivers its call event, whose callback reports one nested model call.
  i.recordCall({ ...call('first'), inputTokens: 5 });
  let entered = false;
  const track = analytics.track.bind(analytics);
  analytics.track = (m) => {
    track(m);
    if (m.event !== 'ai_llm_response_received' || entered) return;
    entered = true;
    i.recordCall(call('prep'));
    i.recordCall(call('child', undefined, 'prep'));
  };
  i.pause();
  expect(entered).toBe(true);
  expect(analytics.response()).toMatchObject({ llm_call_count: 2, total_input_tokens: 15 });
  expect(analytics.named('ai_llm_response_received')).toHaveLength(2);
});
