// Node.js driver for the shared cross-SDK conformance fixture (spec/fixtures/conformance-v0.2.json).
// The Python SDK runs the same scenarios with its own driver; see spec/fixtures/FIXTURE-FORMAT.md.
// UPDATE_CONFORMANCE=1 rewrites the expected events from this SDK's output, for review.
import { readFileSync, writeFileSync } from 'node:fs';
import Anthropic from '@anthropic-ai/sdk';
import {
  startMockLlmServer,
  type MockLlmServer,
  type ScriptedReply,
  type ScriptRoute,
} from '@internal/testkit';
import { tool } from '@langchain/core/tools';
import { ChatOpenAI } from '@langchain/openai';
import OpenAI from 'openai';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { z } from 'zod';
import {
  aiContext,
  aiInteraction,
  aiTask,
  clearPrices,
  configure,
  flush,
  registerPrice,
  trackAction,
  type ActionType,
  type ClassifyFn,
  type EventRules,
  type Interaction,
  type ModelPrice,
  type ToolEventRule,
  type Trigger,
} from '../src/index.ts';
import { wrapAnthropic } from '../src/anthropic/index.ts';
import { RudderStackCallbackHandler } from '../src/langchain/index.ts';
import { wrapOpenAI } from '../src/openai/index.ts';
import { setup } from './helpers.ts';

type Json = Record<string, unknown>;
interface Scenario {
  name: string;
  description: string;
  config: {
    capture_content?: boolean;
    emit_llm_calls?: boolean;
    tool_breakdown?: boolean;
    identity_from_cookies?: boolean;
    redact?: boolean;
    event_rules?: { tools: Record<string, string | FixtureToolRule> };
    classifier?: { intents?: string[]; outcomes?: string[]; intent_summary?: boolean };
    classify?: { intent?: string; outcome?: string; intent_summary?: string } | 'throw';
  };
  replies: Partial<Record<ScriptRoute, ScriptedReply[]>>;
  steps: Json[];
  expected: Json[];
}

/** A declared tool rule in fixture form: functions named by behaviour. */
interface FixtureToolRule {
  event: string;
  properties_args?: string[];
  properties?: 'throw';
  when?: 'never' | 'throw';
}

const boom = () => {
  throw new Error('rule failed');
};

/** Fixture tool rules as `configure({ eventRules })` takes them. */
function eventRules(rules: Scenario['config']['event_rules']): EventRules | null {
  if (!rules) return null;
  const tools = Object.entries(rules.tools).map(
    ([name, rule]): [string, string | ToolEventRule] => {
      if (typeof rule === 'string') return [name, rule];
      const keys = rule.properties_args;
      return [
        name,
        {
          event: rule.event,
          properties:
            rule.properties === 'throw'
              ? boom
              : keys
                ? (args: Json) => Object.fromEntries(keys.map((k) => [k, args?.[k]]))
                : undefined,
          when: rule.when === 'throw' ? boom : rule.when === 'never' ? () => false : undefined,
        },
      ];
    },
  );
  return { tools: Object.fromEntries(tools) };
}

/** The fixture's deterministic classify(): a fixed result, or a failure. */
function classifyFn(spec: Scenario['config']['classify']): ClassifyFn | null {
  if (!spec) return null;
  if (spec === 'throw') return boom;
  return () => ({
    intent: spec.intent,
    outcome: spec.outcome,
    intentSummary: spec.intent_summary,
  });
}

const FIXTURE_URL = new URL('../spec/fixtures/conformance-v0.2.json', import.meta.url);
const fixture = JSON.parse(readFileSync(FIXTURE_URL, 'utf8')) as { scenarios: Scenario[] };
const UPDATE = process.env.UPDATE_CONFORMANCE === '1';

let llm: MockLlmServer;
beforeAll(async () => {
  llm = await startMockLlmServer();
});
afterAll(async () => {
  await llm.close();
  if (UPDATE) writeFileSync(FIXTURE_URL, `${JSON.stringify(fixture, null, 2)}\n`);
});

// ------------------------------------------------------------ steps

const camel = (s: string) => s.replace(/_([a-z])/g, (_, c: string) => c.toUpperCase());
const camelKeys = (o: Json | undefined): Json =>
  Object.fromEntries(Object.entries(o ?? {}).map(([k, v]) => [camel(k), v]));
const priceOf = (p: Json): ModelPrice => camelKeys(p) as unknown as ModelPrice;

interface RunState {
  current?: Interaction | undefined;
  last?: Interaction | undefined;
}

/** Runs a step the scenario expects to fail; a step that succeeds fails the scenario. */
async function swallow(fn: () => Promise<unknown>): Promise<void> {
  try {
    await fn();
  } catch {
    return; // the scenario expects this error
  }
  throw new Error('expected the step to raise, but it completed');
}

async function call(step: Json): Promise<void> {
  const params = step.params as Json;
  const timeout = typeof step.timeout_ms === 'number' ? step.timeout_ms : undefined;
  const controller = new AbortController();
  if (typeof step.abort_after_ms === 'number')
    setTimeout(() => controller.abort(), step.abort_after_ms);
  const options = { signal: controller.signal, ...(timeout ? { timeout } : {}) };
  const firstOnly = step.consume === 'first_chunk';
  const drain = async (stream: AsyncIterable<unknown>) => {
    for await (const _ of stream) if (firstOnly) break;
  };
  const openai = wrapOpenAI(
    new OpenAI({ apiKey: 'sk-test', baseURL: llm.openaiBaseUrl, maxRetries: 0 }),
  );
  const anthropic = wrapAnthropic(
    new Anthropic({ apiKey: 'sk-ant-test', baseURL: llm.anthropicBaseUrl, maxRetries: 0 }),
  );
  switch (step.api) {
    case 'openai.chat': {
      const result: unknown = await openai.chat.completions.create(params as never, options);
      if (params.stream) await drain(result as AsyncIterable<unknown>);
      return;
    }
    case 'openai.responses': {
      const result: unknown = await openai.responses.create(params as never, options);
      if (params.stream) await drain(result as AsyncIterable<unknown>);
      return;
    }
    case 'anthropic.messages': {
      const result: unknown = await anthropic.messages.create(params as never, options);
      if (params.stream) await drain(result as AsyncIterable<unknown>);
      return;
    }
    case 'anthropic.messages.stream': {
      const stream = anthropic.messages.stream(params as never, options);
      await drain(stream);
      if (!firstOnly) await stream.finalMessage();
      return;
    }
    default:
      throw new Error(`unknown api ${String(step.api)}`);
  }
}

async function runSteps(steps: Json[], state: RunState): Promise<void> {
  for (const step of steps) await runStep(step, state);
}

async function runStep(step: Json, state: RunState): Promise<void> {
  switch (step.op) {
    case 'call':
      if (step.expect_error) await swallow(() => call(step));
      else await call(step);
      return;
    case 'interaction': {
      const run = () =>
        aiInteraction(camelKeys(step.options as Json), async (interaction) => {
          const outer = state.current;
          state.current = interaction;
          state.last = interaction;
          try {
            await runSteps(step.steps as Json[], state);
          } finally {
            state.current = outer;
          }
        });
      if (step.expect_error) await swallow(run);
      else await run();
      await flush(); // classifications land before the next step
      return;
    }
    case 'task': {
      const run = () =>
        aiTask(step.task_name as string, camelKeys(step.options as Json), async (interaction) => {
          const outer = state.current;
          state.current = interaction;
          state.last = interaction;
          try {
            await runSteps(step.steps as Json[], state);
          } finally {
            state.current = outer;
          }
        });
      if (step.expect_error) await swallow(run);
      else await run();
      await flush();
      return;
    }
    case 'context':
      await aiContext(camelKeys(step.values as Json), () => runSteps(step.steps as Json[], state));
      return;
    case 'raise':
      throw new Error(String(step.message));
    case 'set_intent':
      state.current!.setIntent(step.value as string);
      return;
    case 'set_outcome':
      state.current!.setOutcome(step.value as string);
      return;
    case 'end':
      state.current!.end({
        responseText: step.response_text as string,
        extraProperties: step.extra_properties as Json,
      });
      return;
    case 'track_action': {
      const options = camelKeys(step.options as Json);
      if (options.interactionId === '$last') options.interactionId = state.last?.id;
      trackAction({
        ...options,
        actionType: options.actionType as ActionType,
        interactionId: options.interactionId as string,
      });
      return;
    }
    case 'register_price': {
      const { model, ...price } = step as Json & { model: string };
      delete price.op;
      registerPrice(model, priceOf(price));
      return;
    }
    case 'configure_prices':
      configure({
        prices: Object.fromEntries(
          Object.entries(step.prices as Json).map(([m, p]) => [m, priceOf(p as Json)]),
        ),
      });
      return;
    case 'clear_prices':
      clearPrices();
      return;
    case 'langchain_tool': {
      const fail = step.fail === true;
      const run = tool(
        () => {
          if (fail) throw new Error('tool failed');
          return 'ok';
        },
        { name: step.name as string, description: step.name as string, schema: z.object({}) },
      );
      const callbacks = [new RudderStackCallbackHandler()];
      const input = step.tool_call_id
        ? {
            name: step.name as string,
            args: {},
            id: step.tool_call_id as string,
            type: 'tool_call' as const,
          }
        : {};
      const invoke = () => run.invoke(input, { callbacks });
      if (fail) await swallow(invoke);
      else await invoke();
      return;
    }
    case 'langchain_invoke': {
      const handler = step.handler as
        { emit_prompt?: boolean; trigger?: Trigger; agent_name?: string } | undefined;
      const model = new ChatOpenAI({
        model: step.model as string,
        apiKey: 'sk-test',
        maxRetries: 0,
        configuration: { baseURL: llm.openaiBaseUrl },
      });
      await model.invoke(step.input as string, {
        callbacks: [
          new RudderStackCallbackHandler({
            emitPrompt: handler?.emit_prompt,
            trigger: handler?.trigger,
            agentName: handler?.agent_name,
          }),
        ],
        ...(step.metadata ? { metadata: step.metadata as Json } : {}),
        ...(step.tags ? { tags: step.tags as string[] } : {}),
      });
      return;
    }
    default:
      throw new Error(`unknown op ${String(step.op)}`);
  }
}

// ------------------------------------------------------------ normalisation and comparison

/** Applies the fixture's normalisation rules to one emitted track message. */
function normalise(events: Json[]): Json[] {
  const ids = new Map<string, string>();
  const counters = { int: 0, conv: 0 };
  const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
  const symbol = (value: unknown, kind: 'int' | 'conv') => {
    if (typeof value !== 'string' || !UUID.test(value)) return value;
    const key = `${kind}:${value}`;
    if (!ids.has(key)) ids.set(key, `$${kind}${String(++counters[kind])}`);
    return ids.get(key);
  };
  return events.map((e) => {
    const out: Json = { event: e.event };
    if (e.userId) out.userId = e.userId;
    if (e.anonymousId) out.anonymousId = e.anonymousId;
    const props = { ...(e.properties as Json) };
    props.interaction_id = symbol(props.interaction_id, 'int');
    if ('parent_interaction_id' in props)
      props.parent_interaction_id = symbol(props.parent_interaction_id, 'int');
    props.conversation_id = symbol(props.conversation_id, 'conv');
    const measured = (v: unknown) => (typeof v === 'number' && v >= 0 ? '<number>' : v);
    for (const k of [
      'latency_ms',
      'time_to_first_token_ms',
      'tool_duration_ms',
      'classifier_duration_ms',
    ]) {
      if (k in props) props[k] = measured(props[k]);
    }
    if (Array.isArray(props.tool_breakdown)) {
      props.tool_breakdown = (props.tool_breakdown as Json[]).map((entry) =>
        'duration_ms' in entry ? { ...entry, duration_ms: measured(entry.duration_ms) } : entry,
      );
    }
    out.properties = props;
    const context = { ...(e.context as Json) };
    delete context.library;
    const { name: _name, version: _version, ...wrapper } = context.wrapperLibrary as Json;
    context.wrapperLibrary = wrapper;
    out.context = context;
    return out;
  });
}

/** Paths where `actual` differs from `expected`; numbers compare by value. */
function differences(expected: unknown, actual: unknown, path = ''): string[] {
  if (typeof expected === 'number' && typeof actual === 'number') {
    return Math.abs(expected - actual) <= 1e-9 * Math.max(1, Math.abs(expected))
      ? []
      : [`${path}: expected ${expected}, got ${actual}`];
  }
  if (Array.isArray(expected) && Array.isArray(actual)) {
    if (expected.length !== actual.length)
      return [`${path}: expected ${expected.length} items, got ${actual.length}`];
    return expected.flatMap((v, i) => differences(v, actual[i], `${path}[${i}]`));
  }
  if (expected && actual && typeof expected === 'object' && typeof actual === 'object') {
    const keys = new Set([...Object.keys(expected), ...Object.keys(actual)]);
    return [...keys].flatMap((k) =>
      differences((expected as Json)[k], (actual as Json)[k], path ? `${path}.${k}` : k),
    );
  }
  return Object.is(expected, actual)
    ? []
    : [`${path}: expected ${JSON.stringify(expected)}, got ${JSON.stringify(actual)}`];
}

describe('cross-SDK conformance fixture', () => {
  it.each(fixture.scenarios.map((s) => [s.name, s] as const))('%s', async (_name, scenario) => {
    const analytics = setup({
      captureContent: scenario.config.capture_content ?? false,
      emitLlmCalls: scenario.config.emit_llm_calls ?? false,
      toolBreakdown: scenario.config.tool_breakdown ?? false,
      identityFromCookies: scenario.config.identity_from_cookies ?? true,
      redact: scenario.config.redact ?? true,
      eventRules: eventRules(scenario.config.event_rules),
      classifier: scenario.config.classifier
        ? {
            intents: scenario.config.classifier.intents,
            outcomes: scenario.config.classifier.outcomes,
            intentSummary: scenario.config.classifier.intent_summary,
          }
        : null,
      classify: classifyFn(scenario.config.classify),
    });
    llm.reset();
    for (const [route, replies] of Object.entries(scenario.replies))
      llm.script(route as ScriptRoute, ...replies);
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      await runSteps(scenario.steps, {});
    } finally {
      warn.mockRestore();
    }
    const actual = normalise(analytics.events as unknown as Json[]);
    if (UPDATE) scenario.expected = actual;
    expect(differences(scenario.expected, actual), scenario.description).toEqual([]);
  });
});
