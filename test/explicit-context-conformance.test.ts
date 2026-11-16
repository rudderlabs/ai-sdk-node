import { readFileSync } from 'node:fs';
import { afterEach, expect, it, vi } from 'vitest';
import { aiInteraction, joinInteraction, span } from '../src/index.ts';
import { wrapOpenAI } from '../src/openai/index.ts';
import { rearmWarning } from '../src/core/debug.ts';
import { state } from '../src/core/state.ts';
import { AIMessage } from '@langchain/core/messages';
import { RudderStackCallbackHandler } from '../src/langchain/index.ts';
import { setup } from './helpers.ts';

interface Step {
  kind: 'interaction' | 'lost' | 'join' | 'manual' | 'wrapper' | 'framework_run';
  label?: string;
  interaction?: string;
  parent?: string;
  model?: boolean;
  children?: Step[];
}
interface Scenario {
  name: string;
  emit_spans: boolean;
  steps: Step[];
  expected: {
    answers: Record<string, number>;
    other_answers: number;
    warnings: number;
    spans: { label: string; parent: string | null; interaction?: string }[];
  };
}
const fixture = JSON.parse(
  readFileSync(new URL('../spec/fixtures/explicit-context-v0.1.json', import.meta.url), 'utf8'),
) as { scenarios: Scenario[] };

afterEach(() => vi.restoreAllMocks());

it.each(fixture.scenarios.map((s) => [s.name, s] as const))('%s', async (_, scenario) => {
  const a = setup({ emitSpans: scenario.emit_spans });
  rearmWarning('join:unknown');
  rearmWarning('join:parent');
  const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
  // LangChain stands in for every framework integration: runs linked by their parent run IDs.
  const handler = new RudderStackCallbackHandler();
  const interactions = new Map<string, string>();
  const spans = new Map<string, string>();
  const all = async (steps: Step[] = []) => {
    for (const step of steps) await run(step);
  };
  const run = async (step: Step): Promise<unknown> => {
    switch (step.kind) {
      case 'interaction':
        return aiInteraction({ userId: step.label }, (i) => {
          interactions.set(step.label!, i.id);
          return all(step.children);
        });
      // A bare worker or callback library: no interaction, context or span.
      case 'lost':
        return state.interactionStore.exit(() =>
          state.spanStore.exit(() => state.contextStore.exit(() => all(step.children))),
        );
      case 'join':
        return joinInteraction(
          {
            interactionId: interactions.get(step.interaction!) ?? 'unknown-id',
            ...(step.parent
              ? { parentSpanId: step.parent === 'invalid' ? 'xyz' : spans.get(step.parent) }
              : {}),
          },
          () => all(step.children),
        );
      case 'manual':
        return span({ name: step.label!, operation: 'execute_tool' }, (h) => {
          spans.set(step.label!, h.spanId);
          return all(step.children);
        });
      case 'framework_run':
        if (step.model) {
          handler.handleChatModelStart({} as never, [], step.label!, step.parent, {}, [], {
            ls_provider: 'openai',
            ls_model_name: step.label,
          });
          handler.handleLLMEnd(
            {
              generations: [[{ text: 'ok', message: new AIMessage('ok') } as never]],
              llmOutput: { tokenUsage: { promptTokens: 1, completionTokens: 1 } },
            },
            step.label!,
          );
          return;
        }
        handler.handleChainStart(
          {} as never,
          {},
          step.label!,
          step.parent,
          [],
          {},
          'chain',
          step.label,
        );
        await all(step.children);
        handler.handleChainEnd({}, step.label!);
        return;
      case 'wrapper':
        return wrapOpenAI({
          chat: {
            completions: {
              create: async (_request: unknown) => ({
                id: `r-${step.label}`,
                model: step.label,
                choices: [{ finish_reason: 'stop', message: { content: 'hi' } }],
                usage: { prompt_tokens: 1, completion_tokens: 1 },
              }),
            },
          },
        }).chat.completions.create({ model: step.label, messages: [] });
    }
  };
  await all(scenario.steps);

  const answers = a.named('ai_response_received');
  const labels = new Map([...interactions].map(([label, id]) => [id, label]));
  const counts = Object.fromEntries(
    Object.keys(scenario.expected.answers).map((label) => [
      label,
      answers
        .filter((e) => labels.get(e.properties.interaction_id as string) === label)
        .reduce((n, e) => n + (e.properties.llm_call_count as number), 0),
    ]),
  );
  expect(counts).toEqual(scenario.expected.answers);
  expect(answers.filter((e) => !labels.has(e.properties.interaction_id as string))).toHaveLength(
    scenario.expected.other_answers,
  );
  expect(warn.mock.calls.filter(([m]) => String(m).includes('joinInteraction'))).toHaveLength(
    scenario.expected.warnings,
  );
  const exported = a.named('ai_otel_span').map((e) => e.properties);
  const label = (name: unknown) => String(name).replace(/^chat /, '');
  const byId = new Map(exported.map((p) => [p.span_id as string, label(p.span_name)]));
  expect(
    exported.map((p) => ({
      label: label(p.span_name),
      parent: p.parent_span_id === null ? null : (byId.get(p.parent_span_id as string) ?? '?'),
    })),
  ).toEqual(
    expect.arrayContaining(scenario.expected.spans.map(({ label, parent }) => ({ label, parent }))),
  );
  expect(exported).toHaveLength(scenario.expected.spans.length);
  for (const p of exported)
    expect(labels.get(p.interaction_id as string)).toBe(
      scenario.expected.spans.find((s) => s.label === label(p.span_name))?.interaction ??
        Object.keys(scenario.expected.answers)[0],
    );
});
