import { ROOT_CONTEXT } from '@opentelemetry/api';
import { BasicTracerProvider } from '@opentelemetry/sdk-trace-base';
import { describe, expect, it } from 'vitest';
import { Interaction } from '../../src/index.ts';
import { createSpanProcessor } from '../../src/tracing/setup.ts';
import { checkedClient, setup } from '../helpers.ts';

describe.each(['simple', 'batch'] as const)('%s span product owner', (processor) => {
  describe.each([false, true])('emitSpans=%s', (emitSpans) => {
    describe.each(['none', 'foreign'] as const)('ambient=%s', (ambient) => {
      it.each(['paused', 'ended', 'open'] as const)(
        'keeps tenant A output out of tenant B when A is %s',
        async (lifecycle) => {
          setup({ emitSpans, emitLlmCalls: true, captureContent: true, redact: false });
          const clientA = checkedClient();
          const clientB = checkedClient();
          const clientForeign = checkedClient();
          const owner = new Interaction({
            interactionId: 'shared',
            userId: 'tenant-a',
            conversationId: 'conversation-a',
            analytics: clientA,
          });
          const foreign = new Interaction({
            userId: 'foreign',
            analytics: clientForeign,
          });
          const provider = new BasicTracerProvider({
            spanProcessors: [createSpanProcessor({ processor, productEvents: true })],
          });
          const start = () =>
            provider.getTracer('span-owner').startSpan(
              'detached model call',
              {
                attributes: {
                  'rudderstack.interaction_id': 'shared',
                  'user.id': 'tenant-a',
                  'gen_ai.conversation.id': 'conversation-a',
                  'gen_ai.operation.name': 'chat',
                  'gen_ai.provider.name': 'openai',
                  'gen_ai.request.model': 'gpt-mock',
                  'gen_ai.usage.input_tokens': 2,
                  'gen_ai.usage.output_tokens': 3,
                  'gen_ai.completion.0.content': 'TENANT_A_PRIVATE_OUTPUT',
                },
              },
              ROOT_CONTEXT,
            );
          const span = ambient === 'foreign' ? foreign.run(start) : start();
          if (lifecycle === 'paused') owner.pause();
          if (lifecycle === 'ended') owner.end();
          const replacement = new Interaction({
            interactionId: 'shared',
            userId: 'tenant-b',
            conversationId: 'conversation-b',
            analytics: clientB,
          });
          try {
            replacement.run(() => span.end());
            await provider.forceFlush();
          } finally {
            replacement.end();
            owner.end();
            foreign.end();
            await provider.shutdown();
          }
          expect(JSON.stringify(clientB.events)).not.toContain('TENANT_A_PRIVATE_OUTPUT');
          expect(clientB.named('ai_llm_response_received')).toHaveLength(0);
          expect(clientB.response()).toMatchObject({ llm_call_count: 0 });
          expect(clientA.named('ai_llm_response_received')).toHaveLength(
            lifecycle === 'ended' ? 0 : 1,
          );
          if (lifecycle !== 'ended') {
            expect(clientA.named('ai_llm_response_received')[0]).toMatchObject({
              userId: 'tenant-a',
              properties: { conversation_id: 'conversation-a' },
            });
            expect(JSON.stringify(clientA.events)).toContain('TENANT_A_PRIVATE_OUTPUT');
          }
          expect(clientForeign.named('ai_llm_response_received')).toHaveLength(0);
        },
      );
    });
  });
});

describe.each(['simple', 'batch'] as const)('%s late span attributes', (processor) => {
  it.each(['owned', 'unknown', 'unrouted'] as const)(
    'records late AI attributes with an %s start',
    async (routing) => {
      setup({ emitLlmCalls: true, captureContent: true, redact: false });
      const analytics = checkedClient();
      const options = { interactionId: 'late', userId: 'tenant-a', analytics };
      let owner = routing === 'owned' ? new Interaction(options) : undefined;
      const provider = new BasicTracerProvider({
        spanProcessors: [createSpanProcessor({ processor, productEvents: true })],
      });
      const span = provider.getTracer('span-owner').startSpan(
        'initially plain',
        {
          attributes: routing === 'unrouted' ? {} : { 'rudderstack.interaction_id': 'late' },
        },
        ROOT_CONTEXT,
      );
      owner ??= new Interaction(options);
      try {
        span.setAttributes({
          'rudderstack.interaction_id': 'late',
          'gen_ai.operation.name': 'chat',
          'gen_ai.provider.name': 'openai',
          'gen_ai.request.model': 'gpt-mock',
          'gen_ai.completion.0.content': 'LATE_OUTPUT',
        });
        span.end();
        await provider.forceFlush();
      } finally {
        owner.end();
        await provider.shutdown();
      }
      expect(analytics.named('ai_llm_response_received')).toHaveLength(1);
      expect(analytics.response()).toMatchObject({
        llm_call_count: 1,
        response_text: 'LATE_OUTPUT',
      });
    },
  );
});
