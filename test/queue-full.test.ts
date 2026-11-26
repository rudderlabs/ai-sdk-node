import { afterEach, describe, expect, it, vi } from 'vitest';
import { span, startInteraction } from '../src/index.ts';
import { state } from '../src/core/state.ts';
import { RudderStackSpanExporter } from '../src/tracing/exporter.ts';
import { boundedClient, FakeAnalytics, setup, unlimitedErrors } from './helpers.ts';
import { fixtureToSpan } from './tracing/helpers.ts';

afterEach(() => {
  vi.useRealTimers();
});

const ended = () =>
  fixtureToSpan({
    traceId: '1'.repeat(32),
    spanId: '2'.repeat(16),
    name: 'step',
    kind: 'internal',
    startTimeUnixNano: '1000000000',
    endTimeUnixNano: '2000000000',
  });
const exportOne = (exporter: RudderStackSpanExporter) =>
  new Promise<{ code: number }>((resolve) => exporter.export([ended()], resolve));

const interaction = (): void => {
  startInteraction({ userId: 'u', promptText: 'hello' }).end({ responseText: 'answer' });
};

describe('events refused by a full client queue', () => {
  it('interaction: reports each refused event as limit_reached, none for an accepted one', async () => {
    const { reports, onError } = unlimitedErrors();
    const client = boundedClient(1);
    setup({ analytics: client, onError });
    interaction();
    expect(client.names()).toEqual(['ai_user_prompt_created']);
    expect(reports.map((r) => r.info)).toEqual([{ kind: 'limit_reached', where: 'track' }]);
    expect(String((reports[0]!.error as Error).message)).toBe(
      "the RudderStack client's queue is full; events are dropped",
    );
    interaction();
    expect(reports).toHaveLength(3);
    expect(client.queue).toHaveLength(1);
  });

  it('a refused event still arms the exit flush, since the full queue holds events', () => {
    const client = boundedClient(0);
    setup({ analytics: client, onError: () => undefined });
    state.unflushed = false;
    interaction();
    expect(state.unflushed).toBe(true);
  });

  it('span: reports each refused span', () => {
    const { reports, onError } = unlimitedErrors();
    const client = boundedClient(1);
    setup({ analytics: client, emitSpans: true, onError });
    for (let n = 0; n < 3; n++) span({ name: 's', operation: 'execute_tool' }, () => undefined);
    expect(client.names()).toEqual(['ai_otel_span']);
    expect(reports.map((r) => r.info)).toEqual(
      Array(2).fill({ kind: 'limit_reached', where: 'track' }),
    );
  });

  it('tracing exporter: reports each refused span and still succeeds', async () => {
    const { reports, onError } = unlimitedErrors();
    const client = boundedClient(1);
    setup({ analytics: client, onError });
    const exporter = new RudderStackSpanExporter({ exportAllSpans: true });
    expect((await exportOne(exporter)).code).toBe(0);
    expect((await exportOne(exporter)).code).toBe(0);
    expect((await exportOne(exporter)).code).toBe(0);
    expect(client.names()).toEqual(['ai_otel_span']);
    expect(reports.map((r) => r.info)).toEqual(
      Array(2).fill({ kind: 'limit_reached', where: 'track' }),
    );
  });

  it('keeps onError at once a minute', async () => {
    const reports: unknown[] = [];
    const client = boundedClient(0);
    setup({ analytics: client, onError: (e, info) => reports.push(info) });
    interaction();
    expect(reports).toHaveLength(1);
  });

  const unusable: Array<[string, Record<string, unknown>]> = [
    ['no queue', { maxInternalQueueSize: 0 }],
    ['no maxInternalQueueSize', { queue: [], queueBytes: 0 }],
    ['a non-numeric maxInternalQueueSize', { queue: [], queueBytes: 0, maxInternalQueueSize: '0' }],
    ['a NaN maxInternalQueueSize', { queue: [], queueBytes: 0, maxInternalQueueSize: Number.NaN }],
    ['a non-array queue', { queue: 'full', queueBytes: 0, maxInternalQueueSize: 0 }],
    [
      'a throwing maxInternalQueueSize getter',
      {
        queue: [],
        queueBytes: 0,
        get maxInternalQueueSize(): number {
          throw new Error('boom');
        },
      },
    ],
  ];
  it.each(unusable)('%s: no report, no throw', async (_name, fields) => {
    const { reports, onError } = unlimitedErrors();
    const client = Object.defineProperties(
      new FakeAnalytics(),
      Object.getOwnPropertyDescriptors(fields),
    );
    setup({ analytics: client, emitSpans: true, onError });
    interaction();
    span({ name: 's', operation: 'execute_tool' }, () => undefined);
    await exportOne(new RudderStackSpanExporter({ exportAllSpans: true }));
    expect(client.names()).toEqual([
      'ai_user_prompt_created',
      'ai_response_received',
      'ai_otel_span',
      'ai_otel_span',
    ]);
    expect(reports).toEqual([]);
  });
});
