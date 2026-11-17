import { context } from '@opentelemetry/api';
import { AsyncLocalStorageContextManager } from '@opentelemetry/context-async-hooks';
import { BasicTracerProvider } from '@opentelemetry/sdk-trace-base';
import { afterAll, expect, it } from 'vitest';
import { aiInteraction, startInteraction } from '../src/index.ts';
import { wrapOpenAI } from '../src/openai/index.ts';
import { beginIntegrationSpan, withWrapperSpan } from '../src/core/span.ts';
import { createSpanProcessor } from '../src/tracing/setup.ts';
import { setup } from './helpers.ts';

context.setGlobalContextManager(new AsyncLocalStorageContextManager().enable());
afterAll(() => context.disable());

const cases = [false, true].flatMap((outer) =>
  (['simple', 'batch'] as const).flatMap((processor) =>
    (['wrapper', 'integration'] as const).flatMap((kind) =>
      (['foreign', 'unknown', 'ended', 'paused', 'ambient', 'absent'] as const).flatMap((route) =>
        (route === 'ambient' || route === 'absent' ? [true] : [false, true]).map((emitSpans) => ({
          outer,
          processor,
          kind,
          route,
          emitSpans,
        })),
      ),
    ),
  ),
);

it.each(cases)(
  'interaction routing: outer=$outer $processor $kind route=$route spans=$emitSpans',
  async ({ outer, processor, kind, route, emitSpans }) => {
    const analytics = setup({ emitSpans, emitLlmCalls: true });
    const provider = new BasicTracerProvider({
      spanProcessors: [createSpanProcessor({ analytics, processor, productEvents: true })],
    });
    const tracer = provider.getTracer('app');
    const foreign = startInteraction({
      userId: 'foreign-user',
      conversationId: 'foreign-conversation',
    });
    if (route === 'ended') foreign.end();
    if (route === 'paused') foreign.pause();
    const response = {
      id: 'local-response',
      model: 'local-model',
      choices: [],
      usage: { prompt_tokens: 1, completion_tokens: 2 },
    };
    let localId: string | undefined;
    try {
      await aiInteraction({ userId: 'local-user' }, async (interaction) => {
        localId = interaction.id;
        const id =
          route === 'unknown'
            ? 'unknown-interaction'
            : route === 'ambient'
              ? interaction.id
              : foreign.id;
        const attributes = {
          'gen_ai.operation.name': 'chat',
          'gen_ai.provider.name': 'openai',
          'gen_ai.request.model': 'foreign-model',
          'gen_ai.response.id': 'foreign-response',
          'gen_ai.usage.input_tokens': 7,
          'gen_ai.usage.output_tokens': 3,
          ...(route === 'absent' ? {} : { 'rudderstack.interaction_id': id }),
          ...(route === 'foreign'
            ? {
                'user.id': 'foreign-user',
                'gen_ai.conversation.id': 'foreign-conversation',
              }
            : {}),
        };
        const inner = () => {
          if (!outer) tracer.startSpan('routed-call', { attributes }).end();
        };
        const client = wrapOpenAI({
          chat: {
            completions: {
              create: async (_req: unknown) => {
                inner();
                return response;
              },
            },
          },
        });
        const work = () => {
          if (kind === 'wrapper')
            return client.chat.completions.create({
              model: 'local-model',
              messages: [],
            });
          const sdk = beginIntegrationSpan(interaction, 'local-model', 'chat');
          withWrapperSpan(sdk?.ctx, inner);
          sdk?.end();
        };
        if (outer)
          await tracer.startActiveSpan('routed-call', { attributes }, async (span) => {
            try {
              await work();
            } finally {
              span.end();
            }
          });
        else await work();
      });
      foreign.end();
      await provider.forceFlush();
      const spans = analytics.named('ai_otel_span');
      const foreignRoute = route !== 'ambient' && route !== 'absent';
      const routedId = route === 'unknown' ? 'unknown-interaction' : foreign.id;
      expect(spans.filter((event) => event.properties.interaction_id === routedId)).toHaveLength(
        foreignRoute ? 1 : 0,
      );
      expect(spans.filter((event) => event.properties.interaction_id === localId)).toHaveLength(
        emitSpans ? 1 : 0,
      );
      expect(spans).toHaveLength((foreignRoute ? 1 : 0) + (emitSpans ? 1 : 0));
      if (foreignRoute)
        expect(spans.find((event) => event.properties.interaction_id === routedId)).toMatchObject({
          properties: {
            span_name: 'routed-call',
            gen_ai: { request_model: 'foreign-model' },
          },
        });
      if (route === 'foreign') {
        expect(spans.find((event) => event.properties.interaction_id === foreign.id)).toMatchObject(
          {
            userId: 'foreign-user',
            properties: {
              span_name: 'routed-call',
              gen_ai: { request_model: 'foreign-model' },
            },
          },
        );
      }
      const summaries = analytics.named('ai_response_received');
      const foreignSummary = summaries.findLast((event) => event.userId === 'foreign-user');
      expect(foreignSummary?.properties.llm_call_count ?? 0).toBe(
        route === 'foreign' || route === 'paused' ? 1 : 0,
      );
      if (route === 'foreign') expect(foreignSummary?.properties.total_tokens).toBe(10);
      const localSummary = summaries.find((event) => event.userId === 'local-user');
      const spanCall = route === 'ambient' || route === 'absent';
      // Different response IDs remain separate product calls, regardless of span dedup.
      const localCalls = spanCall ? (kind === 'wrapper' ? 2 : 1) : kind === 'wrapper' ? 1 : 0;
      expect(localSummary?.properties.llm_call_count ?? 0).toBe(localCalls);
      if (localCalls > 0)
        expect(localSummary?.properties.total_tokens).toBe(
          spanCall ? (kind === 'wrapper' ? 13 : 10) : 3,
        );
    } finally {
      foreign.end();
      await provider.shutdown();
    }
  },
);
