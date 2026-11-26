import { readFileSync } from 'node:fs';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { span, startInteraction } from '../src/index.ts';
import { RudderStackSpanExporter } from '../src/tracing/exporter.ts';
import { boundedClient, setup, unlimitedErrors } from './helpers.ts';
import { fixtureToSpan } from './tracing/helpers.ts';

interface Case {
  name: string;
  path: 'interaction' | 'span' | 'tracing';
  capacity: number;
  expected: { delivered: string[]; errors: string[] };
}

const fixture = JSON.parse(
  readFileSync(new URL('../spec/fixtures/client-queue-full-v0.1.json', import.meta.url), 'utf8'),
) as { cases: Case[] };

afterEach(() => {
  vi.useRealTimers();
});

async function send(path: Case['path']): Promise<void> {
  if (path === 'interaction') {
    startInteraction({ userId: 'u', promptText: 'hello' }).end({ responseText: 'answer' });
  } else if (path === 'span') {
    span({ name: 'step', operation: 'execute_tool' }, () => undefined);
  } else {
    const exporter = new RudderStackSpanExporter({ exportAllSpans: true });
    const step = fixtureToSpan({
      traceId: '1'.repeat(32),
      spanId: '2'.repeat(16),
      name: 'step',
      kind: 'internal',
      startTimeUnixNano: '1000000000',
      endTimeUnixNano: '2000000000',
    });
    await new Promise((resolve) => exporter.export([step], resolve));
  }
}

describe('client-queue-full fixture', () => {
  it.each(fixture.cases.map((c) => [c.name, c] as const))('%s', async (_name, c) => {
    const { reports, onError } = unlimitedErrors();
    const client = boundedClient(c.capacity);
    setup({ analytics: client, emitSpans: c.path === 'span', onError });
    await send(c.path);
    expect(client.names()).toEqual(c.expected.delivered);
    expect(reports.map((r) => r.info.kind)).toEqual(c.expected.errors);
    for (const r of reports) expect(r.info.where).toBe('track');
  });
});
