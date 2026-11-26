// The OpenTelemetry side of one provider call in a tracked OpenAI Agents run: a model-call span from
// HTTP-level instrumentation, with product events on, counts for the same owner as the wrapped
// client and the Agents integration (the run's, even inside joinInteraction; an interaction
// activated inside the run otherwise), and with emitSpans it is covered by that owner's SDK span.
import { context, trace } from '@opentelemetry/api';
import { AsyncLocalStorageContextManager } from '@opentelemetry/context-async-hooks';
import { BasicTracerProvider } from '@opentelemetry/sdk-trace-base';
import {
  Agent,
  OpenAIProvider,
  Runner,
  setTraceProcessors,
  setTracingDisabled,
  type Model,
  type ModelRequest,
  type ModelResponse,
  type StreamEvent,
} from '@openai/agents';
import { startMockLlmServer, type MockLlmServer } from '@internal/testkit';
import OpenAI from 'openai';
import { afterAll, beforeAll, expect, it } from 'vitest';
import * as sdk from '../src/index.ts';
import { wrapOpenAI } from '../src/openai/index.ts';
import { registerOpenAIAgentsTracing, trackedRun } from '../src/openai-agents/index.ts';
import { createSpanProcessor } from '../src/tracing/setup.ts';
import { checkedClient, setup } from './helpers.ts';

const PRIVATE = 'private-outer-request';

let llm: MockLlmServer;
beforeAll(async () => {
  context.setGlobalContextManager(new AsyncLocalStorageContextManager().enable());
  llm = await startMockLlmServer();
});
afterAll(async () => {
  context.disable();
  await llm.close();
});

type Scopes = [] | ['join'] | ['child'] | ['join', 'child'] | ['child', 'join'];
const SCOPES: Scopes[] = [[], ['join'], ['child'], ['join', 'child'], ['child', 'join']];
const ownerOf = (scopes: Scopes) =>
  scopes.at(-1) === 'child'
    ? 'child'
    : scopes.at(-1) === 'join' && (scopes as readonly string[]).includes('child')
      ? 'target'
      : 'outer';

it.each(
  (['responses', 'chat'] as const).flatMap((api) =>
    [false, true].flatMap((wrapped) =>
      [false, true].flatMap((emitSpans) =>
        SCOPES.map((scopes) => ({ api, wrapped, emitSpans, scopes })),
      ),
    ),
  ),
)(
  'an OpenTelemetry model-call span counts once for the call’s owner: $api, wrapped=$wrapped, spans=$emitSpans, scopes=$scopes',
  async ({ api, wrapped, emitSpans, scopes }) => {
    const a = setup({ emitSpans, emitLlmCalls: true });
    const targetClient = checkedClient();
    const childClient = checkedClient();
    const otel = new BasicTracerProvider({
      spanProcessors: [
        createSpanProcessor({ analytics: a, processor: 'simple', productEvents: true }),
      ],
    });
    const tracer = otel.getTracer('http-instrumentation');
    // HTTP-level instrumentation: a model-call span around each request, inside any wrapper.
    const tracedFetch: typeof fetch = (input, init) =>
      tracer.startActiveSpan(
        `chat gpt-test`,
        {
          attributes: {
            'gen_ai.operation.name': 'chat',
            'gen_ai.provider.name': 'openai',
            'gen_ai.request.model': 'gpt-test',
          },
        },
        async (span) => {
          try {
            const response = await fetch(input, init);
            const body = (await response.clone().json()) as {
              id?: string;
              usage?: Record<string, number>;
            };
            span.setAttributes({
              'gen_ai.response.id': body.id ?? '',
              'gen_ai.usage.input_tokens':
                body.usage?.input_tokens ?? body.usage?.prompt_tokens ?? 0,
              'gen_ai.usage.output_tokens':
                body.usage?.output_tokens ?? body.usage?.completion_tokens ?? 0,
            });
            return response;
          } finally {
            span.end();
          }
        },
      );
    const processor = registerOpenAIAgentsTracing();
    setTracingDisabled(false);
    setTraceProcessors([processor]);
    const outer = sdk.startInteraction({ userId: 'outer', captureContent: false });
    const target = sdk.startInteraction({
      userId: 'joined',
      captureContent: true,
      analytics: targetClient,
    });
    const child = sdk.startInteraction({
      userId: 'child',
      captureContent: false,
      analytics: childClient,
    });
    const scoped = <T>(fn: () => T): T =>
      [...scopes]
        .reverse()
        .reduce<() => T>(
          (inner, scope) =>
            scope === 'join'
              ? () => sdk.joinInteraction({ interactionId: target.id }, inner)
              : () => child.run(inner),
          fn,
        )();
    const openai = new OpenAI({
      apiKey: 'test',
      baseURL: llm.openaiBaseUrl,
      maxRetries: 0,
      fetch: tracedFetch,
    });
    const provider = new OpenAIProvider({
      openAIClient: wrapped ? wrapOpenAI(openai) : openai,
      useResponses: api === 'responses',
    });
    const delegate = await provider.getModel('gpt-test');
    const model: Model = {
      getResponse: (request: ModelRequest): Promise<ModelResponse> =>
        scoped(() => delegate.getResponse(request)),
      // eslint-disable-next-line require-yield -- the run is not streamed here
      async *getStreamedResponse(): AsyncIterable<StreamEvent> {
        throw new Error('unused');
      },
    };
    try {
      await outer.run(() =>
        trackedRun(new Runner({ model }), new Agent({ name: 'outer-agent', model }), PRIVATE),
      );
      await new Promise<void>((r) => setImmediate(r));
    } finally {
      child.end();
      target.end();
      outer.end();
      setTraceProcessors([]);
      setTracingDisabled(true);
      await processor.shutdown();
      await provider.close();
      await otel.shutdown();
    }
    const ids = { outer: outer.id, target: target.id, child: child.id };
    const owner = ids[ownerOf(scopes)];
    const all = [a, targetClient, childClient].flatMap((x) => x.events);
    const counts = Object.fromEntries(
      Object.entries(ids).map(([name, id]) => [
        name,
        all.find((e) => e.event === 'ai_response_received' && e.properties.interaction_id === id)
          ?.properties.llm_call_count,
      ]),
    );
    expect(counts).toEqual(
      Object.fromEntries(Object.entries(ids).map(([name, id]) => [name, id === owner ? 1 : 0])),
    );
    expect(
      all
        .filter((e) => e.event === 'ai_llm_response_received')
        .map((e) => e.properties.interaction_id),
    ).toEqual([owner]);
    // Only the joined interaction captures content, and gets the request only when it owns the call.
    for (const e of all.filter((e) => JSON.stringify(e).includes(PRIVATE)))
      expect([e.event, e.properties.interaction_id]).toEqual([e.event, target.id]);
    if (owner !== target.id)
      expect(targetClient.events.map((e) => e.event)).not.toContain('ai_llm_response_received');
    // One model-call span for the call (the OTel span is covered by its owner's SDK span).
    const chat = all.filter(
      (e) =>
        e.event === 'ai_otel_span' &&
        (e.properties.gen_ai as { operation_name?: string } | undefined)?.operation_name === 'chat',
    );
    expect(chat.map((e) => e.properties.interaction_id)).toEqual([owner]);
    expect(trace.getActiveSpan()).toBeUndefined();
  },
);
