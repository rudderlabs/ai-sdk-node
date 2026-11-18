import { describe, it, expect } from 'vitest';
import { ROOT_CONTEXT } from '@opentelemetry/api';
import { BasicTracerProvider } from '@opentelemetry/sdk-trace-base';
import { createSpanProcessor } from '../../src/tracing/setup.ts';
import { Interaction } from '../../src/index.ts';
import { openInteraction } from '../../src/core/interaction.ts';
import { checkedClient, setup } from '../helpers.ts';

const call = { provider: 'openai', model: 'gpt-mock', inputTokens: 2, outputTokens: 3 };
const portable = (snapshot: unknown) => JSON.parse(JSON.stringify(snapshot));

it.each(['end-paused', 'resume-end'] as const)('restoring A replaces A after B %s', (how) => {
  setup({ limits: { maxOpenInteractions: 2 } });
  const a = new Interaction({ interactionId: 'snapshot-slot', userId: 'a' });
  const snapshot = portable(a.pause());
  const b = new Interaction({ interactionId: a.id, userId: 'b' });
  b.pause();
  if (how === 'resume-end') b.resume();
  b.end();
  const restored = new Interaction({ resume: snapshot });
  const c = new Interaction({ userId: 'c' });
  const cTracked = c.recordCall(call);
  restored.end();
  const d = new Interaction({ userId: 'd' });
  const dTracked = d.recordCall(call);
  const oldRouted = openInteraction(a.id) === a;
  a.end();
  c.end();
  d.end();
  expect(cTracked, 'restore should replace paused A, leaving one free slot').toBe(true);
  expect(dTracked, 'ended restore should release its slot').toBe(true);
  expect(oldRouted, 'restored original should no longer own the ID').toBe(false);
});

const attributes = (kind: 'model' | 'tool', id: string, text: string) => ({
  'rudderstack.interaction_id': id,
  ...(kind === 'model'
    ? {
        'gen_ai.operation.name': 'chat',
        'gen_ai.provider.name': 'openai',
        'gen_ai.request.model': 'gpt-mock',
        'gen_ai.usage.input_tokens': 2,
        'gen_ai.usage.output_tokens': 3,
        'gen_ai.completion.0.content': text,
      }
    : {
        'gen_ai.operation.name': 'execute_tool',
        'gen_ai.tool.name': 'followup_lookup',
        'gen_ai.tool.call.id': text,
        'gen_ai.tool.call.result': text,
      }),
});

describe.each(['simple', 'batch'] as const)('snapshot sibling %s', (processor) => {
  describe.each([false, true])('emitSpans=%s', (emitSpans) => {
    describe.each(['manual', 'model', 'tool'] as const)('B resumes by %s', (resumeBy) => {
      it.each(['model', 'tool'] as const)(
        'restoring paused A preserves paused B %s privacy',
        async (kind) => {
          setup({
            emitSpans,
            emitLlmCalls: true,
            captureContent: true,
            redact: false,
            toolBreakdown: true,
          });
          const clientA = checkedClient(),
            clientB = checkedClient();
          const a = new Interaction({
            interactionId: 'restore-privacy',
            userId: 'tenant-a',
            analytics: clientA,
          });
          const snapshot = portable(a.pause());
          const b = new Interaction({
            interactionId: a.id,
            userId: 'tenant-b',
            analytics: clientB,
          });
          b.pause();
          const restored = new Interaction({ resume: snapshot, analytics: clientA });
          restored.end();
          if (resumeBy === 'manual') b.resume();
          if (resumeBy === 'model') b.recordCall(call);
          if (resumeBy === 'tool')
            b.recordToolCall(1, [{ name: 'initial', id: 'initial', result: 'ok' }]);
          const provider = new BasicTracerProvider({
            spanProcessors: [createSpanProcessor({ processor, productEvents: true })],
          });
          try {
            provider
              .getTracer('snapshot-review')
              .startSpan(
                'B follow-up',
                { attributes: attributes(kind, b.id, 'TENANT_B_AFTER_RESTORE_PRIVATE') },
                ROOT_CONTEXT,
              )
              .end();
            a.end();
            b.end();
            await provider.forceFlush();
            const aReceivedPrivate = JSON.stringify(clientA.events).includes(
              'TENANT_B_AFTER_RESTORE_PRIVATE',
            );
            const bReceivedPrivate = JSON.stringify(clientB.events).includes(
              'TENANT_B_AFTER_RESTORE_PRIVATE',
            );
            const aTools = clientA
              .named('ai_response_received')
              .reduce((n, e) => n + Number(e.properties.tool_call_count), 0);
            const bTools = clientB
              .named('ai_response_received')
              .reduce((n, e) => n + Number(e.properties.tool_call_count), 0);
            if (kind === 'model') {
              expect(aReceivedPrivate, 'B private output must not be delivered to A').toBe(false);
              expect(bReceivedPrivate, 'duplicate live owners drop detached follow-ups').toBe(
                false,
              );
            } else {
              expect(aTools, 'B tool must not count against A').toBe(0);
              expect(bTools, 'only explicitly recorded tools count').toBe(
                resumeBy === 'tool' ? 1 : 0,
              );
            }
          } finally {
            a.end();
            b.end();
            restored.end();
            await provider.shutdown();
          }
        },
      );
    });
  });
});

it.each(['conversation', 'user', 'anonymous'] as const)(
  'a restored %s identity cannot take another paused object slot',
  (identity) => {
    setup({ limits: { maxOpenInteractions: 1 } });
    const original = new Interaction({
      interactionId: 'restore-admission',
      userId: 'a',
      anonymousId: 'anon-a',
      conversationId: 'conv-a',
    });
    const snapshot = portable(original.pause());
    original.end();
    const unrelated = new Interaction({
      interactionId: original.id,
      userId: identity === 'user' ? 'b' : 'a',
      anonymousId: identity === 'anonymous' ? 'anon-b' : 'anon-a',
      conversationId: identity === 'conversation' ? 'conv-b' : 'conv-a',
    });
    unrelated.pause();
    const restored = new Interaction({ resume: snapshot });
    try {
      expect(restored.recordCall(call)).toBe(false);
      expect(openInteraction(unrelated.id)).toBe(unrelated);
    } finally {
      unrelated.end();
      restored.end();
    }
  },
);
