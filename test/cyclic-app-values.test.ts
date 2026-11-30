import { describe, expect, it, vi } from 'vitest';
import {
  aiContext,
  aiInteraction,
  aiTask,
  configure,
  Interaction,
  span,
  startInteraction,
  trackAction,
  trackClassification,
  trackLimitReached,
  trackScore,
  type MessageContext,
  type PausedInteraction,
} from '../src/index.ts';
import { appValues } from '../src/core/normalize.ts';
import * as normalize from '../src/core/normalize.ts';
import { RudderStackSpanExporter } from '../src/tracing/exporter.ts';
import { fixtureToSpan } from './tracing/helpers.ts';
import { setup, type FakeAnalytics } from './helpers.ts';
import type { OtlpAnyValue, OtlpTraceRequest } from '../src/tracing/otlp.ts';

type AppValues = Record<string, unknown>;
const rawJSON = (JSON as typeof JSON & { rawJSON?: (text: string) => unknown }).rawJSON;

function selfCycle(): AppValues {
  const value: AppValues = {};
  value.self = value;
  return value;
}

function arrayCycle(): AppValues {
  const value: AppValues = {};
  value.items = [value];
  return value;
}

function deepValue(): unknown {
  let value: unknown = 'leaf';
  for (let depth = 0; depth < 100_000; depth++) value = { inner: value };
  return value;
}

function cutDeepValue(): unknown {
  let value: unknown = {};
  for (let depth = 0; depth < 62; depth++) value = { inner: value };
  return value;
}

const badValues = [
  { name: 'self-cycle', make: selfCycle, expected: () => ({}) },
  { name: '100,000 levels', make: deepValue, expected: cutDeepValue },
];
const contextValues = [
  ...badValues,
  { name: 'array cycle', make: arrayCycle, expected: () => ({ items: [] }) },
  {
    name: 'nested cycle',
    make: () => ({ inner: selfCycle(), ok: true }),
    expected: () => ({ inner: {}, ok: true }),
  },
];
const identity = { userId: 'u', conversationId: 'c' };
const call = { provider: 'openai', model: 'gpt-4o-mini', inputTokens: 10, outputTokens: 2 };

function complete(interaction: Interaction): void {
  expect(() => interaction.recordCall(call)).not.toThrow();
  expect(() => interaction.end()).not.toThrow();
}

function manualEvents(context?: MessageContext): void {
  const options = { ...identity, interactionId: 'i', context };
  trackAction({ ...options, actionType: 'feedback_given' });
  trackScore({ ...options, evaluationName: 'quality', evaluator: 'human', scoreValue: 1 });
  trackClassification({ ...options, intent: 'question', outcome: 'resolved' });
  trackLimitReached({ ...options, limitType: 'credits' });
}

interface Flow {
  name: string;
  run: (values: AppValues, analytics: FakeAnalytics) => unknown;
  bags: (analytics: FakeAnalytics) => AppValues[];
  llm: boolean;
}

const contexts = (analytics: FakeAnalytics): AppValues[] =>
  analytics.events.map((event) => event.context);
const properties =
  (event: string) =>
  (analytics: FakeAnalytics): AppValues[] =>
    analytics.named(event).map((message) => message.properties);

const startContext: Flow = {
  name: 'startInteraction context and pause snapshot',
  llm: true,
  bags: contexts,
  run: (context) => {
    const interaction = startInteraction({ ...identity, context });
    interaction.recordCall(call);
    const snapshot = interaction.pause();
    // Always finish the second segment before asserting the portable snapshot.
    interaction.resume();
    complete(interaction);
    expect(snapshot, 'pause must return a portable snapshot').toBeDefined();
    expect.soft(snapshot?.context?.keep, 'snapshot retains the sibling').toBe('x');
    expect(snapshot?.context).toEqual(JSON.parse(JSON.stringify(appValues(context))));
    expect(() => JSON.stringify(snapshot), 'snapshot must be serializable').not.toThrow();
  },
};

const contextFlows: Flow[] = [
  {
    name: 'Interaction constructor context',
    llm: true,
    bags: contexts,
    run: (context) => complete(new Interaction({ ...identity, context })),
  },
  {
    name: 'aiInteraction context',
    llm: true,
    bags: contexts,
    run: (context) => aiInteraction({ ...identity, context }, complete),
  },
  {
    name: 'aiTask context',
    llm: true,
    bags: contexts,
    run: (context) => aiTask('job', { context, flush: false }, complete),
  },
  {
    name: 'aiContext inherited context',
    llm: true,
    bags: contexts,
    run: (context) =>
      aiContext({ ...identity, context }, () => {
        complete(startInteraction({}));
        manualEvents();
      }),
  },
  {
    name: 'startInteraction resume snapshot context',
    llm: true,
    bags: contexts,
    run: (context, analytics) => {
      const source = startInteraction(identity);
      source.recordCall(call);
      const snapshot = source.pause()!;
      // A different token restores the portable form rather than reusing the live owner.
      const restored: PausedInteraction = { ...snapshot, context };
      delete restored.pause_token;
      analytics.events.length = 0;
      complete(startInteraction({ resume: restored }));
    },
  },
  ...[
    {
      name: 'trackAction context',
      send: (context: AppValues) =>
        trackAction({ ...identity, interactionId: 'i', actionType: 'feedback_given', context }),
    },
    {
      name: 'trackScore context',
      send: (context: AppValues) =>
        trackScore({
          ...identity,
          interactionId: 'i',
          evaluationName: 'quality',
          evaluator: 'human',
          scoreValue: 1,
          context,
        }),
    },
    {
      name: 'trackClassification context',
      send: (context: AppValues) =>
        trackClassification({
          ...identity,
          interactionId: 'i',
          intent: 'question',
          outcome: 'resolved',
          context,
        }),
    },
    {
      name: 'trackLimitReached context',
      send: (context: AppValues) =>
        trackLimitReached({ ...identity, limitType: 'credits', context }),
    },
  ].map(({ name, send }): Flow => ({ name, run: send, bags: contexts, llm: false })),
];

const propertyFlows: Flow[] = [
  {
    name: 'tracing exporter extraProperties',
    llm: false,
    bags: properties('ai_otel_span'),
    run: async (extraProperties, analytics) => {
      const exporter = new RudderStackSpanExporter({
        analytics,
        exportAllSpans: true,
        extraProperties,
      });
      const sent = fixtureToSpan({
        traceId: '1'.repeat(32),
        spanId: '2'.repeat(16),
        name: 'op',
        kind: 'internal',
        startTimeUnixNano: '1000000000',
        endTimeUnixNano: '2000000000',
        attributes: {},
      });
      const result = await new Promise<{ code: number }>((resolve) =>
        exporter.export([sent], resolve),
      );
      expect(result.code).toBe(0);
    },
  },
  ...(['end', 'pause'] as const).map((method): Flow => ({
    name: `${method} extraProperties`,
    llm: true,
    bags: properties('ai_response_received'),
    run: (extraProperties) => {
      const interaction = startInteraction(identity);
      interaction.recordCall(call);
      interaction[method]({ extraProperties });
      if (method === 'pause') {
        interaction.resume();
        interaction.end({ extraProperties });
      }
    },
  })),
  {
    name: 'trackAction feedback actionDetails',
    llm: false,
    bags: (analytics) =>
      analytics
        .named('ai_user_action')
        .map((event) => event.properties.action_details as AppValues),
    run: (values) =>
      trackAction({
        ...identity,
        interactionId: 'i',
        actionType: 'feedback_given',
        actionDetails: { ...values, feedback_type: 'thumbs', feedback_value: 1 },
      }),
  },
  {
    name: 'configure tool rule properties',
    llm: true,
    bags: properties('searched'),
    run: (values) => {
      const eventRules = { tools: { search: { event: 'searched', properties: () => values } } };
      configure({ eventRules });
      const interaction = startInteraction(identity);
      interaction.recordCall(call);
      interaction.recordToolCall(1, [{ id: 't', name: 'search', args: {} }]);
      interaction.recordToolResult('t', { result: { found: true }, durationMs: 1 });
      interaction.end();
    },
  },
];

// Decode detached OTLP values so capture's retained edges are checked.
const attributeFlows: Flow[] = (['span attributes', 'SpanHandle.setAttributes'] as const).map(
  (name): Flow => ({
    name,
    llm: true,
    bags: (analytics) =>
      analytics
        .named('ai_otel_span')
        .flatMap((event) =>
          (event.properties.otlp as OtlpTraceRequest).resourceSpans.flatMap((resource) =>
            resource.scopeSpans.flatMap((scope) =>
              scope.spans.map((sent) =>
                Object.fromEntries(
                  sent.attributes.map(({ key, value }) => [key, decodeAttribute(value)]),
                ),
              ),
            ),
          ),
        ),
    run: (attributes) => {
      configure({ emitSpans: true });
      const interaction = startInteraction(identity);
      interaction.run(() => {
        span(
          {
            name: 'lookup',
            operation: 'retrieval',
            ...(name === 'span attributes' ? { attributes } : {}),
          },
          (handle) => {
            if (name === 'SpanHandle.setAttributes') handle.setAttributes(attributes);
          },
        );
      });
      complete(interaction);
    },
  }),
);

function decodeAttribute(value: OtlpAnyValue): unknown {
  if ('stringValue' in value) return value.stringValue;
  if ('boolValue' in value) return value.boolValue;
  if ('intValue' in value) return Number(value.intValue);
  if ('doubleValue' in value) return value.doubleValue;
  if ('arrayValue' in value) return value.arrayValue.values.map(decodeAttribute);
  if ('kvlistValue' in value)
    return Object.fromEntries(
      value.kvlistValue.values.map(({ key, value }) => [key, decodeAttribute(value)]),
    );
  return null;
}

async function run(flow: Flow, values: AppValues): Promise<FakeAnalytics> {
  const analytics = setup({ emitLlmCalls: true, emitTaskStarted: true });
  // The assertion also catches synchronous throws from constructors and context helpers.
  await expect(Promise.resolve().then(() => flow.run(values, analytics))).resolves.toBeUndefined();
  return analytics;
}

async function repro(flow: Flow, make: () => unknown, expected: () => unknown): Promise<void> {
  const baseline = await run(flow, { app: 'plain', keep: 'x' });
  expect(baseline.events.length, 'plain flow must actually emit events').toBeGreaterThan(0);
  expect(flow.bags(baseline).length, 'plain flow must send app values').toBeGreaterThan(0);
  for (const bag of flow.bags(baseline)) expect(bag).toMatchObject({ app: 'plain', keep: 'x' });
  if (flow.llm) {
    expect(baseline.names()).toContain('ai_llm_response_received');
    expect(baseline.names()).toContain('ai_response_received');
  }

  const analytics = await run(flow, { app: make(), keep: 'x' });
  expect
    .soft(analytics.names(), 'all plain-flow events must still be delivered')
    .toEqual(baseline.names());
  expect
    .soft(flow.bags(analytics).length, 'all app-value bags must still be delivered')
    .toBe(flow.bags(baseline).length);
  for (const bag of flow.bags(analytics)) {
    expect(bag?.keep, 'sibling keep must survive').toBe('x');
    expect(Object.hasOwn(bag ?? {}, 'app'), 'the top-level app key survives').toBe(true);
    expect(bag.app).toEqual(expected());
  }
  for (const event of analytics.events)
    expect(
      () => JSON.stringify(event),
      'the analytics client must be able to serialize every event',
    ).not.toThrow();
}

describe('cyclic and deeply nested app values', () => {
  it.each(contextValues)(
    'startInteraction context and pause snapshot: $name',
    async ({ make, expected }) => {
      await repro(startContext, make, expected);
    },
  );

  for (const flow of [...contextFlows, ...propertyFlows, ...attributeFlows])
    it.each(badValues)(`${flow.name}: $name`, async ({ make, expected }) => {
      await repro(flow, make, expected);
    });

  it('preserves a shared non-cyclic map under both keys at every context/property entry point', async () => {
    for (const flow of [startContext, ...contextFlows, ...propertyFlows]) {
      const shared = { inner: { ok: true }, items: ['a', 'b'] };
      const analytics = await run(flow, { first: shared, second: shared, keep: 'x' });
      expect(flow.bags(analytics).length, flow.name).toBeGreaterThan(0);
      for (const bag of flow.bags(analytics))
        expect(bag, flow.name).toMatchObject({ first: shared, second: shared, keep: 'x' });
    }
  });
});

describe('app map merge and encoding', () => {
  it('preserves exporter extras with independent feedback and span capture', async () => {
    const analytics = setup();
    const read = vi.fn(() => {
      throw new Error('SDK-owned span value was walked');
    });
    const extraProperties: AppValues = {
      feedback_text: 'feedback text',
      prompt_text: 'prompt text',
      explanation: 'explanation text',
      spanName: 'custom alias',
      span_name: {
        get value() {
          return read();
        },
      },
      keep: 'x',
    };
    extraProperties.self = extraProperties;
    const exporter = new RudderStackSpanExporter({
      analytics,
      exportAllSpans: true,
      captureContent: { feedbackText: true, spans: false },
      extraProperties,
    });
    const testSpan = fixtureToSpan({
      traceId: '1'.repeat(32),
      spanId: '2'.repeat(16),
      name: 'op',
      kind: 'internal',
      startTimeUnixNano: '1000000000',
      endTimeUnixNano: '2000000000',
      attributes: {},
    });
    await new Promise<void>((resolve) =>
      exporter.export([testSpan], (result) => {
        expect(result.code).toBe(0);
        resolve();
      }),
    );
    expect(read).not.toHaveBeenCalled();
    expect(analytics.one('ai_otel_span').properties).toMatchObject({
      feedback_text: 'feedback text',
      prompt_text: 'prompt text',
      explanation: 'explanation text',
      spanName: 'custom alias',
      span_name: 'op',
      keep: 'x',
    });
    expect(analytics.one('ai_otel_span').properties).not.toHaveProperty('self');
  });

  it('preserves proxy JSON serializer lookup in context and extras', () => {
    const serialize = vi.fn(() => 'serialized');
    const app = new Proxy(
      { keep: 'nested' },
      {
        get(target, key, receiver) {
          return key === 'toJSON' ? serialize : Reflect.get(target, key, receiver);
        },
      },
    );
    expect(appValues({ app }).app).toBe(app);
    expect(serialize).not.toHaveBeenCalled();
    const analytics = setup();
    trackLimitReached({ ...identity, limitType: 'credits', context: { app } });
    expect(analytics.one('ai_limit_reached').context.app).toBe('serialized');
    expect(serialize).toHaveBeenCalledTimes(1);
    expect(serialize).toHaveBeenLastCalledWith('app');
    startInteraction(identity).end({ extraProperties: { app, keep: 'x' } });
    expect(JSON.parse(JSON.stringify(analytics.response()))).toMatchObject({
      app: 'serialized',
      keep: 'x',
    });
  });

  it.each(['end', 'pause'] as const)(
    'filters fields added by response construction before walking %s extras',
    (method) => {
      const onError = vi.fn();
      const analytics = setup({ onError });
      const read = vi.fn(() => {
        throw new Error('SDK-owned value was walked');
      });
      const hidden = {
        get value() {
          return read();
        },
      };
      const interaction = startInteraction(identity);
      interaction.setConfidence('high');
      interaction.recordCompaction();
      const extraProperties: AppValues = {
        confidence: hidden,
        compaction_count: hidden,
        compactionCount: hidden,
        keep: 'x',
      };
      extraProperties.self = extraProperties;
      if (method === 'end') {
        extraProperties.block_reason = hidden;
        extraProperties.blockReason = hidden;
      }
      interaction[method]({
        ...(method === 'end' ? ({ status: 'blocked', blockReason: 'guardrail' } as const) : {}),
        extraProperties,
      });
      expect(read).not.toHaveBeenCalled();
      expect(onError).not.toHaveBeenCalled();
      expect(analytics.response()).toMatchObject({
        keep: 'x',
        confidence: 'high',
        compaction_count: 1,
      });
      expect(analytics.response()).not.toHaveProperty('compactionCount');
      expect(analytics.response()).not.toHaveProperty('self');
      if (method === 'end') {
        expect(analytics.response().block_reason).toBe('guardrail');
        expect(analytics.response()).not.toHaveProperty('blockReason');
      } else {
        interaction.resume();
        interaction.end();
      }
    },
  );

  it.each(['feedback_type', 'card_kind', 'target_type', 'feedback_text'])(
    'drops invalid action %s before walking its value',
    (key) => {
      const analytics = setup({ captureContent: true });
      const read = vi.fn(() => {
        throw new Error('invalid action field was walked');
      });
      const details: AppValues = {
        [key]: {
          get value() {
            return read();
          },
        },
        keep: 'x',
      };
      details.self = details;
      trackAction({
        ...identity,
        interactionId: 'i',
        actionType: 'feedback_given',
        actionDetails: details,
      });
      expect(read).not.toHaveBeenCalled();
      expect(analytics.one('ai_user_action').properties.action_details).toEqual({ keep: 'x' });
    },
  );

  it.each([null, 'plain', 0, false])('walks cycles with non-callable toJSON: %s', (toJSON) => {
    const analytics = setup();
    const app: AppValues = { toJSON, keep: 'x' };
    app.self = app;
    trackLimitReached({ ...identity, limitType: 'credits', context: { app } });
    expect(analytics.one('ai_limit_reached').context.app).toEqual({ toJSON, keep: 'x' });
  });

  it('walks cycles when a non-callable toJSON shadows an inherited method', () => {
    const analytics = setup();
    const method = vi.fn(() => 'unused');
    const app = Object.assign(Object.create({ toJSON: method }) as AppValues, {
      toJSON: null,
      keep: 'x',
    });
    app.self = app;
    trackLimitReached({ ...identity, limitType: 'credits', context: { app } });
    expect(method).not.toHaveBeenCalled();
    expect(analytics.one('ai_limit_reached').context.app).toEqual({ toJSON: null, keep: 'x' });
  });

  it.each(['data', 'getter', 'method'] as const)(
    'checks inherited toJSON descriptors: %s',
    (kind) => {
      const analytics = setup();
      let reads = 0;
      const serializer = vi.fn((key: string) => ({ keep: 'x', key }));
      const prototype = Object.defineProperty(
        {},
        'toJSON',
        kind === 'getter'
          ? {
              get: () => {
                reads++;
                return serializer;
              },
            }
          : { value: kind === 'method' ? serializer : null },
      );
      const app = Object.assign(Object.create(prototype) as AppValues, { keep: 'x' });
      app.self = app;
      trackLimitReached({ ...identity, limitType: 'credits', context: { app } });
      expect(reads).toBe(kind === 'getter' ? 1 : 0);
      expect(serializer).toHaveBeenCalledTimes(kind === 'data' ? 0 : 1);
      expect(analytics.one('ai_limit_reached').context.app).toEqual(
        kind === 'data' ? { keep: 'x' } : { keep: 'x', key: 'app' },
      );
    },
  );

  it.skipIf(!rawJSON)('preserves raw JSON encoding in context and custom properties', async () => {
    for (const flow of [
      startContext,
      ...contextFlows.filter((flow) => flow.name !== 'startInteraction resume snapshot context'),
      ...propertyFlows.filter((flow) => flow.name !== 'configure tool rule properties'),
    ]) {
      const analytics = await run(flow, { app: rawJSON!('123'), keep: 'x' });
      expect(flow.bags(analytics).length, flow.name).toBeGreaterThan(0);
      for (const bag of flow.bags(analytics))
        expect(JSON.parse(JSON.stringify(bag)).app, flow.name).toBe(123);
    }
  });

  it.each(['end', 'pause'] as const)(
    'filters optional SDK names before walking %s extras',
    (method) => {
      const analytics = setup();
      let reads = 0;
      const hidden = {
        get value() {
          reads++;
          throw new Error('SDK-owned value was read');
        },
      };
      const interaction = startInteraction({ ...identity, agentVersion: 'sdk' });
      interaction[method]({
        extraProperties: { agent_version: hidden, agentVersion: hidden, keep: 'x' },
      });
      expect(reads).toBe(0);
      expect(analytics.response()).toMatchObject({ agent_version: 'sdk', keep: 'x' });
      expect(analytics.response()).not.toHaveProperty('agentVersion');
      if (method === 'pause') {
        interaction.resume();
        interaction.end();
      }
    },
  );

  for (const original of propertyFlows.filter(
    (flow) => flow.name !== 'configure tool rule properties',
  )) {
    const flow = original.name.includes('actionDetails')
      ? {
          ...original,
          run: (actionDetails: AppValues) =>
            trackAction({
              ...identity,
              interactionId: 'i',
              actionType: 'feedback_given',
              actionDetails,
            }),
        }
      : original;
    const reserved = flow.name.startsWith('tracing')
      ? ['span_name']
      : flow.name.includes('actionDetails')
        ? []
        : ['response_status', 'responseStatus'];
    const filtered = flow.name.startsWith('tracing')
      ? reserved
      : ['feedback_text', 'feedbackText', ...reserved];
    it.each(filtered)(`${flow.name}: never reads a getter under filtered %s`, async (key) => {
      const baseline = await run(flow, { keep: 'x' });
      let reads = 0;
      const hidden = {
        get value() {
          reads++;
          throw new Error('filtered value was read');
        },
      };
      const values: AppValues = { [key]: hidden, keep: 'x' };
      values.self = values;
      const analytics = await run(flow, values);
      expect(reads).toBe(0);
      expect(analytics.names()).toEqual(baseline.names());
      expect(flow.bags(analytics).length).toBeGreaterThan(0);
      for (const bag of flow.bags(analytics)) {
        expect(bag.keep).toBe('x');
        expect(bag).not.toHaveProperty('self');
        if (key !== 'response_status' && key !== 'span_name') expect(bag).not.toHaveProperty(key);
      }
    });
  }

  it.each(['inherited', 'snapshot fill'] as const)(
    'keeps a cross-root reference without a cycle: %s',
    (kind) => {
      const analytics = setup({ emitLlmCalls: true });
      const own: AppValues = { own: { ok: true } };
      const other: AppValues = { inherited: { refersToOwn: own }, keep: 'x' };
      other.self = other;
      if (kind === 'inherited') {
        aiContext({ ...identity, context: other }, () => {
          complete(startInteraction({ context: own }));
          manualEvents();
        });
        const inherited = analytics.one('ai_user_action').context;
        expect(inherited.inherited).toEqual({ refersToOwn: { own: { ok: true } } });
        expect(inherited).not.toHaveProperty('self');
      } else {
        const source = startInteraction(identity);
        const snapshot = source.pause()!;
        delete snapshot.pause_token;
        snapshot.context = other;
        const restored = startInteraction({ resume: snapshot, context: own });
        complete(restored);
        expect(analytics.named('ai_response_received').at(-1)?.context).toMatchObject({
          inherited: { refersToOwn: { own: { ok: true } } },
          own: { ok: true },
          keep: 'x',
        });
        expect(analytics.named('ai_response_received').at(-1)?.context).not.toHaveProperty('self');
      }
    },
  );

  it('keeps a reference from the own context to the snapshot root', () => {
    const analytics = setup();
    const snapshot = startInteraction(identity).pause()!;
    delete snapshot.pause_token;
    const fill = { snap: { ok: true } };
    snapshot.context = fill;
    const own: AppValues = { own: { refersToFill: fill } };
    own.self = own;
    startInteraction({ resume: snapshot, context: own }).end();
    const context = analytics.named('ai_response_received').at(-1)!.context;
    expect(context.own).toEqual({ refersToFill: { snap: { ok: true } } });
    expect(context).not.toHaveProperty('self');
  });

  it('reads nested getters once per copy and leaves the app maps unchanged', () => {
    const analytics = setup();
    let reads = 0;
    const app = {
      get value() {
        reads++;
        return { ok: true };
      },
    };
    const context: AppValues = { app };
    context.self = context;
    trackLimitReached({ ...identity, limitType: 'credits', context });
    expect(reads).toBe(1);
    expect(analytics.one('ai_limit_reached').context.app).toEqual({ value: { ok: true } });
    expect(context.self).toBe(context);
    expect(Object.getOwnPropertyDescriptor(app, 'value')?.get).toBeDefined();
  });

  it('sends happy-path app values with the same JSON bytes as the original encoding', async () => {
    const rawFlows = [
      startContext,
      ...contextFlows.filter((flow) => flow.name !== 'startInteraction resume snapshot context'),
      ...propertyFlows.filter((flow) => flow.name !== 'configure tool rule properties'),
    ];
    for (const flow of rawFlows) {
      const keys: string[] = [];
      class Serialized {
        toJSON(key: string): unknown {
          keys.push(key);
          return { serializer: key };
        }
      }
      const shared = { items: [1, true, null, 'text'] };
      const values = {
        app: {
          first: shared,
          second: shared,
          date: new Date(0),
          bytes: Buffer.from([0, 255]),
          typed: new Uint8Array([1, 2]),
          map: new Map([['x', 1]]),
          set: new Set([1]),
          boxed: new Number(2),
          serializer: new Serialized(),
          unsupported: [undefined, () => 1, Symbol('x')],
          absent: undefined,
          media: { mime_type: 'image/png', data: 'base64' },
          uri: 'data:image/png;base64,YQ==',
        },
        keep: 'x',
      };
      const before = JSON.stringify(values);
      keys.length = 0;
      const bypass = vi.spyOn(normalize, 'appValues').mockImplementation((value) => value);
      let baseline: FakeAnalytics;
      try {
        baseline = await run(flow, values);
      } finally {
        bypass.mockRestore();
      }
      const baselineCalls = [...keys];
      keys.length = 0;
      const analytics = await run(flow, values);
      const calls = [...keys];
      expect(calls, flow.name).toEqual(baselineCalls);
      const bytes = (events: FakeAnalytics) =>
        flow
          .bags(events)
          .map((bag) =>
            JSON.stringify(Object.fromEntries(Object.keys(values).map((key) => [key, bag[key]]))),
          );
      expect(bytes(analytics), flow.name).toEqual(bytes(baseline));
      for (const bag of flow.bags(analytics)) {
        const sent = Object.fromEntries(Object.keys(values).map((key) => [key, bag[key]]));
        expect(JSON.stringify(sent), flow.name).toBe(before);
      }
      expect(calls.length, flow.name).toBeGreaterThan(0);
      expect(
        calls.every((key) => key === 'serializer'),
        flow.name,
      ).toBe(true);
    }
  });
});

it('preserves special-value JSON bytes in a pause snapshot and its JSON restore', () => {
  const analytics = setup({ emitLlmCalls: true });
  let calls = 0;
  const shared = { date: new Date(0), bytes: Buffer.from([1, 2]) };
  const context = {
    first: shared,
    second: shared,
    serializer: {
      toJSON(key: string) {
        calls++;
        return { key };
      },
    },
  };
  const before = JSON.stringify(context);
  calls = 0;
  const interaction = startInteraction({ ...identity, context });
  interaction.recordCall(call);
  const snapshot = interaction.pause()!;
  expect(JSON.stringify(snapshot.context)).toBe(before);
  const atPause = calls;
  const portable = JSON.parse(JSON.stringify(snapshot)) as PausedInteraction;
  startInteraction({ resume: portable }).end();
  expect(calls).toBe(atPause);
  for (const event of analytics.events) {
    const { wrapperLibrary: _wrapper, ...app } = event.context;
    expect(JSON.stringify(app)).toBe(before);
  }
});

it('reads a serializer getter once and gives its method the original receiver and JSON key', () => {
  const analytics = setup();
  let reads = 0;
  let calls = 0;
  const receiver = {
    value: 'kept',
    get toJSON() {
      reads++;
      return function (this: typeof receiver, key: string) {
        calls++;
        expect(this).toBe(receiver);
        return { value: this.value, key };
      };
    },
  };
  trackLimitReached({ ...identity, limitType: 'credits', context: { app: receiver } });
  expect(reads).toBe(1);
  expect(calls).toBe(1);
  expect(analytics.one('ai_limit_reached').context.app).toEqual({ value: 'kept', key: 'app' });
});

it('keeps a root serializer getter bound by JSON to the assembled message context', () => {
  const analytics = setup();
  let reads = 0;
  const context = {
    keep: 'x',
    get toJSON() {
      reads++;
      return function (this: MessageContext, key: string) {
        expect(key).toBe('context');
        expect(this === context).toBe(false);
        return { keep: this.keep, wrapperLibrary: this.wrapperLibrary };
      };
    },
  };
  trackLimitReached({ ...identity, limitType: 'credits', context });
  expect(reads).toBe(1);
  expect(analytics.one('ai_limit_reached').context.keep).toBe('x');
});

describe('cookie session with an app sessionId key that the walk cuts', () => {
  const cookies = {
    rl_anonymous_id: 'RS_ENC_v3_IjlmN2UxYzJhLTRiM2QtNGU1Zi04YTZiLTdjOGQ5ZTBmMWEyYiI%3D',
    rl_session:
      'RS_ENC_v3_eyJpZCI6MTc2MDM0MjQwMDEyMywiZXhwaXJlc0F0Ijo0MTAyNDQ0ODAwMDAwLCJ0aW1lb3V0IjoxODAwMDAwLCJhdXRvVHJhY2siOnRydWUsInNlc3Npb25TdGFydCI6dHJ1ZX0%3D',
  };
  const COOKIE_SESSION = 1760342400123;
  const cyclicSession = (): MessageContext => {
    const context: AppValues = { keep: 'x' };
    context.sessionId = context;
    return context;
  };
  const flows = {
    'in-process': (p: PausedInteraction) => p,
    'JSON round trip': (p: PausedInteraction) => JSON.parse(JSON.stringify(p)) as PausedInteraction,
  };

  it.each(Object.keys(flows) as Array<keyof typeof flows>)(
    'restore-time own context with a cut sessionId keeps the cookie session out (%s)',
    (flow) => {
      const analytics = setup();
      const paused = startInteraction({ ...identity, cookies }).pause()!;
      expect(paused.session_id).toBe(COOKIE_SESSION);
      analytics.events.length = 0;
      const second = startInteraction({ resume: flows[flow](paused), context: cyclicSession() });
      expect(second.pause()!.session_id).toBeUndefined();
      second.resume();
      second.end();
      expect(analytics.events.length).toBeGreaterThan(0);
      for (const event of analytics.events) expect(event.context).not.toHaveProperty('sessionId');
    },
  );

  it('an in-memory snapshot context with a cut sessionId keeps the cookie session out', () => {
    const analytics = setup();
    const paused = startInteraction({ ...identity, cookies }).pause()!;
    paused.context = cyclicSession();
    analytics.events.length = 0;
    const second = startInteraction({ resume: paused });
    const again = second.pause()!;
    expect(again.session_id).toBeUndefined();
    second.resume();
    second.end();
    expect(analytics.events.length).toBeGreaterThan(0);
    for (const event of analytics.events) {
      expect(event.context).not.toHaveProperty('sessionId');
      expect(event.context.keep).toBe('x');
    }
    expect(JSON.parse(JSON.stringify(again)).session_id).toBeUndefined();
  });
});
