import { readFileSync } from 'node:fs';
import { context } from '@opentelemetry/api';
import { AsyncLocalStorageContextManager } from '@opentelemetry/context-async-hooks';
import {
  BasicTracerProvider,
  InMemorySpanExporter,
  SimpleSpanProcessor,
} from '@opentelemetry/sdk-trace-base';
import { afterAll, expect, it } from 'vitest';
import { aiInteraction, span } from '../src/index.ts';
import { wrapOpenAI } from '../src/openai/index.ts';
import { beginIntegrationSpan, withWrapperSpan, type IntegrationSpan } from '../src/core/span.ts';
import { currentInteraction } from '../src/core/context.ts';
import { createSpanProcessor } from '../src/tracing/setup.ts';
import { setup } from './helpers.ts';

interface Node {
  kind: 'interaction' | 'wrapper' | 'otel' | 'manual' | 'integration' | 'agents_delayed_model';
  label: string;
  operation?: string;
  child_state?: string;
  end_before_children?: boolean;
  legacy?: boolean;
  framework_parent?: string;
  children?: Node[];
}
interface Scenario {
  name: string;
  emit_spans: boolean;
  requires?: 'integration';
  tree: Node;
  expected_spans: { label: string; parent: string | null; replaces?: string }[];
  call_span: string | string[] | null;
  other_processors_see: string[];
}
const fixture = JSON.parse(
  readFileSync(new URL('../spec/fixtures/span-dedup-v0.1.json', import.meta.url), 'utf8'),
) as { scenarios: Scenario[] };

context.setGlobalContextManager(new AsyncLocalStorageContextManager().enable());
afterAll(() => {
  context.disable();
});

it.each(fixture.scenarios.map((s) => [s.name, s] as const))('%s', async (_, scenario) => {
  const a = setup({ emitSpans: scenario.emit_spans, emitLlmCalls: true });
  const apm = new InMemorySpanExporter();
  const provider = new BasicTracerProvider({
    spanProcessors: [
      createSpanProcessor({ analytics: a, processor: 'simple' }),
      new SimpleSpanProcessor(apm),
    ],
  });
  const tracer = provider.getTracer('app');
  const integrations = new Map<string, IntegrationSpan>();
  const all = async (nodes: Node[] = []) => {
    for (const node of nodes) await run(node);
  };
  const run = async (node: Node): Promise<unknown> => {
    switch (node.kind) {
      case 'interaction':
        return aiInteraction({ userId: node.label }, () => all(node.children));
      case 'manual':
        return span({ name: node.label, operation: node.operation as 'execute_tool' }, () =>
          all(node.children),
        );
      case 'integration': {
        const s = beginIntegrationSpan(
          currentInteraction()!,
          node.label,
          node.operation as IntegrationSpan['operation'],
          node.framework_parent ? integrations.get(node.framework_parent) : undefined,
        )!;
        integrations.set(node.label, s);
        await withWrapperSpan(s.ctx, () => all(node.children));
        s.end();
        return;
      }
      case 'agents_delayed_model': {
        const {
          setTracingDisabled,
          setTraceProcessors,
          withTrace,
          withGenerationSpan,
          withResponseSpan,
          withFunctionSpan,
        } = await import('@openai/agents');
        const { RudderStackAgentsTraceProcessor } = await import('../src/openai-agents/index.ts');
        let release!: () => void;
        const gate = new Promise<void>((resolve) => {
          release = resolve;
        });
        const processor = new RudderStackAgentsTraceProcessor();
        setTracingDisabled(false);
        setTraceProcessors([
          {
            onTraceStart: async () => {},
            onTraceEnd: async () => {},
            onSpanStart: async (s) => {
              if (s.spanData.type === node.label) await gate;
            },
            onSpanEnd: async () => {},
            forceFlush: async () => {},
            shutdown: async () => {},
          },
          processor,
        ]);
        try {
          await withTrace('run', () => {
            const fn = async () => {
              const child = (name: string, unlock: boolean) =>
                withFunctionSpan(
                  async () => {
                    if (unlock) release();
                    await new Promise((resolve) => setImmediate(resolve));
                  },
                  { data: { name } },
                );
              await child('lookup', node.child_state === 'unsent');
              if (node.child_state === 'mixed') await child('second', true);
              release();
              await new Promise((resolve) => setImmediate(resolve));
            };
            return node.label === 'generation'
              ? withGenerationSpan(fn, { data: { model: 'm' } })
              : withResponseSpan(fn, { data: {} });
          });
          await new Promise((resolve) => setImmediate(resolve));
        } finally {
          release();
          setTracingDisabled(true);
          await processor.shutdown();
        }
        return;
      }
      case 'otel':
        return tracer.startActiveSpan(
          node.label,
          {
            attributes: node.legacy
              ? { 'llm.request.type': node.operation! }
              : { 'gen_ai.operation.name': node.operation!, 'gen_ai.system': 'openai' },
          },
          async (s) => {
            if (node.end_before_children) s.end();
            await all(node.children);
            s.end();
          },
        );
      case 'wrapper':
        return wrapOpenAI({
          chat: {
            completions: {
              create: async (_request: unknown) => {
                await all(node.children);
                return {
                  id: `r-${node.label}`,
                  model: node.label,
                  choices: [{ finish_reason: 'stop', message: { content: 'hi' } }],
                  usage: { prompt_tokens: 1, completion_tokens: 1 },
                };
              },
            },
          },
        }).chat.completions.create({ model: node.label, messages: [] });
    }
  };
  await run(scenario.tree);
  await provider.forceFlush();

  const ids = new Map<string, string>();
  for (const s of apm.getFinishedSpans()) ids.set(s.spanContext().spanId, s.name);
  const exported = a.named('ai_otel_span').map((e) => e.properties);
  const label = (name: unknown) => String(name).replace(/^chat /, '');
  for (const p of exported) ids.set(p.span_id as string, label(p.span_name));
  expect(
    exported.map((p) => ({
      label: label(p.span_name),
      parent: p.parent_span_id === null ? null : (ids.get(p.parent_span_id as string) ?? '?'),
    })),
  ).toEqual(
    expect.arrayContaining(scenario.expected_spans.map(({ label, parent }) => ({ label, parent }))),
  );
  for (const expected of scenario.expected_spans) {
    if (!expected.replaces) continue;
    const original = apm.getFinishedSpans().find((span) => span.name === expected.replaces)!;
    const replacement = exported.find((span) => label(span.span_name) === expected.label)!;
    expect(replacement).toMatchObject({
      trace_id: original.spanContext().traceId,
      span_id: original.spanContext().spanId,
      parent_span_id: original.parentSpanContext?.spanId ?? null,
    });
  }
  expect(exported).toHaveLength(scenario.expected_spans.length);
  expect(
    apm
      .getFinishedSpans()
      .map((s) => s.name)
      .sort(),
  ).toEqual([...scenario.other_processors_see].sort());
  const calls = a.named('ai_llm_response_received');
  for (const [index, call] of calls.entries()) {
    const id = call.properties.span_id as string | undefined;
    expect(id === undefined ? null : ids.get(id)).toBe(
      Array.isArray(scenario.call_span) ? scenario.call_span[index] : scenario.call_span,
    );
  }
  await provider.shutdown();
});
