import { ROOT_CONTEXT } from '@opentelemetry/api';
import { BasicTracerProvider } from '@opentelemetry/sdk-trace-base';
import { describe, expect, it, vi } from 'vitest';
import { Interaction, shutdown } from '../../src/index.ts';
import { openInteraction } from '../../src/core/interaction.ts';
import { createSpanProcessor } from '../../src/tracing/setup.ts';
import { checkedClient, setup } from '../helpers.ts';

const attrs = {
  'gen_ai.operation.name': 'chat',
  'gen_ai.provider.name': 'openai',
  'gen_ai.request.model': 'gpt-mock',
  'gen_ai.usage.input_tokens': 2,
  'gen_ai.usage.output_tokens': 3,
};
const call = {
  provider: 'openai',
  model: 'gpt-before',
  responseId: 'before',
  inputTokens: 7,
  outputTokens: 11,
};

describe.each(['simple', 'batch'] as const)('resumed owner registration %s', (processor) => {
  describe.each([false, true])('emitSpans=%s', (emitSpans) => {
    it.each(['manual', 'model', 'tool'] as const)(
      'retains detached routing after replacement ends (%s resume)',
      async (how) => {
        setup({ emitSpans, emitLlmCalls: true, captureContent: true, redact: false });
        const clientA = checkedClient();
        const clientB = checkedClient();
        const a = new Interaction({
          interactionId: 'resume-reuse',
          userId: 'a',
          analytics: clientA,
        });
        a.pause();
        const b = new Interaction({ interactionId: a.id, userId: 'b', analytics: clientB });
        if (how === 'manual') a.resume();
        if (how === 'model') a.recordCall(call);
        if (how === 'tool') a.recordToolCall(1, [{ id: 'a-tool', name: 'lookup', result: 'OK' }]);
        b.end();
        expect(openInteraction(a.id)).toBe(a);
        const provider = new BasicTracerProvider({
          spanProcessors: [createSpanProcessor({ processor, productEvents: true })],
        });
        try {
          provider
            .getTracer('resumed-owner')
            .startSpan(
              'A after B ends',
              {
                attributes: {
                  ...attrs,
                  'rudderstack.interaction_id': a.id,
                  'gen_ai.completion.0.content': 'A_CONTINUES_AFTER_B_ENDS',
                },
              },
              ROOT_CONTEXT,
            )
            .end();
          await provider.forceFlush();
        } finally {
          a.end();
          await provider.shutdown();
        }
        expect(
          clientA
            .named('ai_llm_response_received')
            .some((e) => e.properties.output_text === 'A_CONTINUES_AFTER_B_ENDS'),
        ).toBe(true);
        expect(JSON.stringify(clientB.events)).not.toContain('A_CONTINUES_AFTER_B_ENDS');
        expect(clientA.named('ai_response_received').at(-1)!.properties.llm_call_count).toBe(
          how === 'model' ? 2 : 1,
        );
      },
    );
  });
});

describe.each(['open', 'ended', 'paused'] as const)(
  'replacement is %s at shutdown',
  (replacementState) => {
    it.each(['manual', 'model', 'tool'] as const)(
      'shutdown finalizes resumed A (%s resume)',
      async (how) => {
        const analytics = setup({ emitLlmCalls: true });
        const a = new Interaction({ interactionId: 'shutdown-reuse', userId: 'a' });
        a.pause();
        const b = new Interaction({ interactionId: a.id, userId: 'b' });
        if (how === 'manual') {
          a.resume();
          a.recordCall(call);
        }
        if (how === 'model') a.recordCall(call);
        if (how === 'tool') a.recordToolCall(1, [{ id: 'a-tool', name: 'lookup', result: 'OK' }]);
        if (replacementState === 'ended') b.end();
        if (replacementState === 'paused') b.pause();
        await shutdown();
        const wasEnded = a.ended;
        const final = analytics
          .named('ai_response_received')
          .filter((e) => e.userId === 'a' && e.properties.end_reason === 'shutdown');
        a.end();
        b.end();
        expect(wasEnded).toBe(true);
        expect(final).toHaveLength(1);
        expect(final[0]!.properties.llm_call_count).toBe(how === 'tool' ? 0 : 1);
      },
    );
  },
);

describe.each(['simple', 'batch'] as const)('both runs pause %s', (processor) => {
  describe.each([false, true])('emitSpans=%s', (emitSpans) => {
    it.each(['manual', 'model', 'tool'] as const)(
      'B explicit resume retains B after old A pauses again (%s A resume)',
      async (how) => {
        setup({ emitSpans, emitLlmCalls: true, captureContent: true, redact: false });
        const clientA = checkedClient(),
          clientB = checkedClient();
        const a = new Interaction({
          interactionId: 'both-pause',
          userId: 'tenant-a',
          analytics: clientA,
        });
        a.pause();
        const b = new Interaction({ interactionId: a.id, userId: 'tenant-b', analytics: clientB });
        b.pause();
        if (how === 'manual') a.resume();
        if (how === 'model') a.recordCall(call);
        if (how === 'tool') a.recordToolCall(1, [{ id: 'a-tool', name: 'lookup', result: 'OK' }]);
        a.pause();
        b.resume();
        const provider = new BasicTracerProvider({
          spanProcessors: [createSpanProcessor({ processor, productEvents: true })],
        });
        try {
          provider
            .getTracer('resumed-owner')
            .startSpan(
              'B resumed work',
              {
                attributes: {
                  ...attrs,
                  'rudderstack.interaction_id': b.id,
                  'gen_ai.completion.0.content': 'TENANT_B_AFTER_SECOND_A_PAUSE',
                },
              },
              ROOT_CONTEXT,
            )
            .end();
          await provider.forceFlush();
        } finally {
          b.end();
          a.end();
          await provider.shutdown();
        }
        expect(JSON.stringify(clientA.events)).not.toContain('TENANT_B_AFTER_SECOND_A_PAUSE');
        expect(clientB.named('ai_llm_response_received')).toHaveLength(1);
        expect(clientB.named('ai_response_received').at(-1)!.properties.llm_call_count).toBe(1);
      },
    );
  });
});

it.each(['manual', 'model', 'tool'] as const)(
  'counts the resumed older owner against the open limit (%s resume)',
  (how) => {
    setup({ limits: { maxOpenInteractions: 2 } });
    const a = new Interaction({ interactionId: 'limit-reuse', userId: 'a' });
    a.pause();
    const b = new Interaction({ interactionId: a.id, userId: 'b' });
    if (how === 'manual') a.resume();
    if (how === 'model') a.recordCall(call);
    if (how === 'tool') a.recordToolCall(1);
    const c = new Interaction({ userId: 'c' });
    try {
      expect(c.recordCall(call)).toBe(false);
    } finally {
      a.end();
      b.end();
      c.end();
    }
  },
);

it('expires the resumed older owner while its replacement owns the ID', () => {
  const analytics = setup({ limits: { interactionTtlMs: 1000 } });
  const now = Date.now();
  const a = new Interaction({ interactionId: 'ttl-reuse', userId: 'a' });
  a.pause();
  const b = new Interaction({ interactionId: a.id, userId: 'b' });
  a.recordCall(call);
  vi.useFakeTimers({ toFake: ['Date'] });
  try {
    vi.setSystemTime(now + 5000);
    const c = new Interaction({ userId: 'c' });
    c.end();
    expect(a.ended).toBe(true);
    expect(
      analytics
        .named('ai_response_received')
        .filter((event) => event.userId === 'a')
        .at(-1)!.properties,
    ).toMatchObject({
      end_reason: 'ttl_expired',
      llm_call_count: 1,
    });
  } finally {
    vi.useRealTimers();
    a.end();
    b.end();
  }
});
