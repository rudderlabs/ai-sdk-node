// Node.js driver for the shared cross-SDK conformance fixture (spec/fixtures/conformance-v0.4.json).
// The Python SDK runs the same scenarios with its own driver; see spec/fixtures/FIXTURE-FORMAT.md.
// UPDATE_CONFORMANCE=1 rewrites the expected events from this SDK's output, for review;
// UPDATE_CONFORMANCE=<name>,<name> rewrites only those scenarios.
import type { CaptureContent } from '../src/core/capture.js';
import { randomUUID } from 'node:crypto';
import { readFileSync, writeFileSync } from 'node:fs';
import Anthropic from '@anthropic-ai/sdk';
import * as BedrockSdk from '@aws-sdk/client-bedrock-runtime';
import { ConverseCommand, ConverseStreamCommand } from '@aws-sdk/client-bedrock-runtime';
import { GoogleGenAI } from '@google/genai';
import {
  Agent,
  MemorySession,
  OpenAIProvider,
  Runner,
  setTraceProcessors,
  setTracingDisabled,
  tool as agentTool,
  webSearchTool,
} from '@openai/agents';
import {
  startMockLlmServer,
  type MockLlmServer,
  type ScriptedReply,
  type ScriptRoute,
} from '@internal/testkit';
import type { CallbackManagerForRetrieverRun } from '@langchain/core/callbacks/manager';
import type { DocumentInterface } from '@langchain/core/documents';
import { AIMessage } from '@langchain/core/messages';
import type { BaseChatModel } from '@langchain/core/language_models/chat_models';
import { BaseRetriever } from '@langchain/core/retrievers';
import { RunnableLambda } from '@langchain/core/runnables';
import { tool } from '@langchain/core/tools';
import { ChatAnthropic } from '@langchain/anthropic';
import { ChatOpenAI } from '@langchain/openai';
import { RetryError } from 'ai';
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
  shutdown,
  registerPrice,
  trackAction,
  trackLimitReached,
  trackScore,
  type ActionType,
  type CreditsFn,
  type EvaluateFn,
  type Score,
  type ClassifierOptions,
  type ClassifyFn,
  type EventRules,
  Interaction,
  type ModelPrice,
  type ToolEventRule,
  type Trigger,
} from '../src/index.ts';
import { setDefaultPrices, type DefaultPriceEntry } from '../src/core/pricing.ts';
import { wrapAnthropic } from '../src/anthropic/index.ts';
import { wrapBedrock } from '../src/bedrock/index.ts';
import { trackedQuery } from '../src/claude-agent-sdk/index.ts';
import { RudderStackCallbackHandler } from '../src/langchain/index.ts';
import { wrapGoogleGenAI } from '../src/google-genai/index.ts';
import { trackedRun, trackedRunStreamed } from '../src/openai-agents/index.ts';
import { wrapOpenAI } from '../src/openai/index.ts';
import { setup } from './helpers.ts';
import { expectUsageToMatch } from './interaction-helpers.ts';

type Json = Record<string, unknown>;

// claude_messages: the Claude Agent SDK's query() replays scripted CLI frames instead of starting the CLI.
const claude = vi.hoisted(() => ({ frames: [] as Array<Record<string, unknown>> }));
vi.mock('@anthropic-ai/claude-agent-sdk', () => ({
  query: ({ prompt }: { prompt: string | AsyncIterable<unknown> }) =>
    (async function* replay() {
      const input = typeof prompt === 'string' ? undefined : prompt[Symbol.asyncIterator]();
      for (const frame of claude.frames) {
        // The CLI reads the app's next user message here.
        if (frame.type === 'prompt') await input?.next();
        else yield frame;
      }
    })(),
}));
interface Scenario {
  name: string;
  description: string;
  config: {
    capture_content?: boolean | Json;
    emit_llm_calls?: boolean;
    emit_spans?: boolean;
    emit_task_started?: boolean;
    tool_breakdown?: boolean;
    identity_from_cookies?: boolean;
    default_prices?: boolean;
    prefer_registered_prices?: boolean;
    redact?: boolean;
    event_rules?: { tools: Record<string, string | FixtureToolRule> };
    azure_deployment_models?: Record<string, string>;
    classifier?: {
      intents?: string[];
      outcomes?: string[];
      classify: { intent?: string; outcome?: string; intent_summary?: string } | 'throw';
      delay_ms?: number;
    };
    server_feedback?: boolean;
    evaluator?: { scores: Json[] } | 'throw';
    credits?: { by_model: Record<string, number> } | 'throw';
  };
  /** The default price table; absent, the scenario runs with an empty one. */
  default_prices?: DefaultPriceEntry[];
  replies: Partial<Record<ScriptRoute, ScriptedReply[]>>;
  steps: Json[];
  expected: Json[];
  exact_numbers?: boolean;
  exact_call_timing?: boolean;
  per_call_content?: boolean;
  exact_tool_call_ids?: boolean;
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

/** The fixture's classifier: a deterministic classify() (a fixed result, or a failure), maybe delayed. */
function classifier(spec: Scenario['config']['classifier']): ClassifierOptions | null {
  if (!spec) return null;
  const result = spec.classify;
  const run: ClassifyFn = () => {
    if (result === 'throw') return boom();
    return { intent: result.intent, outcome: result.outcome, intentSummary: result.intent_summary };
  };
  const classify: ClassifyFn = spec.delay_ms
    ? async (turn) => {
        await new Promise((r) => setTimeout(r, spec.delay_ms));
        return run(turn);
      }
    : run;
  return { intents: spec.intents, outcomes: spec.outcomes, classify };
}

/** The fixture's evaluator: returns fixed scores (snake_case keys), or throws. */
function evaluator(spec: Scenario['config']['evaluator']): EvaluateFn | null {
  if (!spec) return null;
  if (spec === 'throw') return boom;
  return () => spec.scores.map((score) => camelKeys(score) as unknown as Score);
}

/** The fixture's credits hook: a fixed amount per model, or one that throws. */
function credits(spec: Scenario['config']['credits']): CreditsFn | null {
  if (!spec) return null;
  if (spec === 'throw') return boom;
  return (call) => (call.model ? spec.by_model[call.model] : undefined);
}

const FIXTURE_URL = new URL('../spec/fixtures/conformance-v0.4.json', import.meta.url);
const fixture = JSON.parse(readFileSync(FIXTURE_URL, 'utf8')) as { scenarios: Scenario[] };
const UPDATE_ENV = process.env.UPDATE_CONFORMANCE;
const UPDATE = UPDATE_ENV === '1';
const UPDATE_ONLY = new Set(UPDATE_ENV && !UPDATE ? UPDATE_ENV.split(',') : []);
const updated = new Map<string, Json[]>();

let llm: MockLlmServer;
beforeAll(async () => {
  llm = await startMockLlmServer();
  // Agents SDK tracing on (off by default under NODE_ENV=test) but never exported: the run
  // helpers add RudderStack's processor.
  setTracingDisabled(false);
  setTraceProcessors([]);
});
afterAll(async () => {
  await llm.close();
  if (UPDATE) writeFileSync(FIXTURE_URL, `${JSON.stringify(fixture, null, 2)}\n`);
  if (updated.size) {
    // Re-read, so only the named scenarios change even if the file changed meanwhile.
    const current = JSON.parse(readFileSync(FIXTURE_URL, 'utf8')) as { scenarios: Scenario[] };
    for (const s of current.scenarios) s.expected = updated.get(s.name) ?? s.expected;
    writeFileSync(FIXTURE_URL, `${JSON.stringify(current, null, 2)}\n`);
  }
});

// ------------------------------------------------------------ steps

const camel = (s: string) => s.replace(/_([a-z0-9])/g, (_, c: string) => c.toUpperCase());
const camelKeys = (o: Json | undefined): Json =>
  Object.fromEntries(Object.entries(o ?? {}).map(([k, v]) => [camel(k), v]));
/** A snake_case capture_content policy (nested spans too) as the Node.js option. */
const policyOf = (v: unknown): CaptureContent | undefined =>
  v === null || v === undefined || typeof v !== 'object'
    ? (v as boolean | undefined)
    : Object.fromEntries(
        Object.entries(v).map(([k, x]) => [camel(k), k === 'spans' ? policyOf(x) : x]),
      );
// Nested keys: long_context rates are camelCased; tier and tool kind names are kept.
const priceOf = (p: Json): ModelPrice => {
  const price = camelKeys(p);
  if (price.longContext) price.longContext = camelKeys(price.longContext as Json);
  return price as unknown as ModelPrice;
};

/** An AWS SDK exception class by name (`ThrottlingException`), built as the SDK builds it. */
function bedrockError(spec: Json, $metadata: Json): Error {
  const Exception = (BedrockSdk as unknown as Record<string, new (o: object) => Error>)[
    String(spec.code)
  ];
  if (!Exception) throw new Error(`unknown Bedrock exception ${String(spec.code)}`);
  return new Exception({ message: spec.message, $metadata });
}

/** An in-memory v3 client: `send` answers the step's `response` / `stream`, or raises its `error`. */
class FixtureBedrock {
  readonly step: Json;
  constructor(step: Json) {
    this.step = step;
  }
  send(command: unknown): Promise<unknown> {
    const { step } = this;
    if (!(command instanceof ConverseCommand) && !(command instanceof ConverseStreamCommand))
      throw new Error('expected a Converse command');
    const error = step.error as Json | undefined;
    if (error) return Promise.reject(bedrockError(error, { httpStatusCode: error.status }));
    const $metadata = step.request_id ? { requestId: step.request_id } : {};
    if (command instanceof ConverseCommand)
      return Promise.resolve({ ...(step.response as Json), $metadata });
    const events = step.stream as unknown[];
    const streamError = step.stream_error as Json | undefined;
    const stream = (async function* () {
      yield* events;
      if (streamError) throw bedrockError(streamError, {});
    })();
    return Promise.resolve({ stream, $metadata });
  }
}

interface RunState {
  current?: Interaction | undefined;
  last?: Interaction | undefined;
  /** Pause snapshots by `save_as` name, kept as JSON as a store would. */
  saved?: Map<string, string>;
}

/** Interaction or task options, with `resume` naming a saved pause snapshot. */
function runOptions(options: Json, state: RunState): Json {
  const out = camelKeys(options);
  if ('captureContent' in out) out.captureContent = policyOf(out.captureContent);
  if (typeof out.resume === 'string') out.resume = JSON.parse(state.saved!.get(out.resume)!);
  return out;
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

/** openai_agents_run: real Agents SDK agents and OpenAI model classes against the mock's replies. */
async function openaiAgentsRun(step: Json): Promise<void> {
  const specs = step.agents as Json[];
  // eslint-disable-next-line @typescript-eslint/no-explicit-any -- agents of any context/output.
  const agents = new Map<string, Agent<any, any>>();
  const named = (names: unknown) =>
    ((names as string[] | undefined) ?? []).map((n) => agents.get(n)!);
  // Referenced agents come later in the list, so build from the end.
  for (const spec of [...specs].reverse()) {
    const functionTools = ((spec.tools as string[] | undefined) ?? []).map((name) =>
      agentTool({
        name,
        description: 'Conformance fixture tool',
        parameters: z.object({}),
        // raise_: the error leaves the run instead of going back to the model.
        ...(name.startsWith('raise_') ? { errorFunction: null } : {}),
        execute: () => {
          if (name.startsWith('fail_') || name.startsWith('raise_')) throw new Error('tool failed');
          return JSON.stringify({ tool: name, ok: true });
        },
      }),
    );
    const hostedTools = ((spec.hosted_tools as string[] | undefined) ?? []).map(() =>
      webSearchTool(),
    );
    const agentTools = named(spec.agent_tools).map((agent) =>
      agent.asTool({ toolName: agent.name, toolDescription: `Ask ${agent.name}` }),
    );
    agents.set(
      String(spec.name),
      new Agent({
        name: String(spec.name),
        instructions: 'Conformance fixture agent.',
        model: String(spec.model),
        tools: [...functionTools, ...hostedTools, ...agentTools],
        handoffs: named(spec.handoffs),
        inputGuardrails:
          spec.input_guardrail === 'trip'
            ? [
                {
                  name: 'fixture_guardrail',
                  runInParallel: false,
                  execute: async () => ({ outputInfo: null, tripwireTriggered: true }),
                },
              ]
            : [],
      }),
    );
  }
  const client = new OpenAI({ apiKey: 'sk-test', baseURL: llm.openaiBaseUrl, maxRetries: 0 });
  const runner = new Runner({
    modelProvider: new OpenAIProvider({ openAIClient: client, useResponses: step.api !== 'chat' }),
    tracingDisabled: false,
  });
  const start = agents.get(String(specs[0]!.name))!;
  const options = step.session_id
    ? { session: new MemorySession({ sessionId: String(step.session_id) }) }
    : {};
  const tracking = camelKeys(step.tracking as Json | undefined);
  const run = async () => {
    if (!step.stream) {
      await trackedRun(runner, start, String(step.input), options, tracking);
      return;
    }
    const result = await trackedRunStreamed(runner, start, String(step.input), options, tracking);
    for await (const _ of result);
    await result.completed;
  };
  if (step.expect_error) await swallow(run);
  else await run();
  // A streamed run ends its interaction when `completed` settles.
  await new Promise((resolve) => setImmediate(resolve));
}

async function call(step: Json, run: RunState): Promise<void> {
  const params = step.params as Json;
  const timeout = typeof step.timeout_ms === 'number' ? step.timeout_ms : undefined;
  const controller = new AbortController();
  if (typeof step.abort_after_ms === 'number')
    setTimeout(() => controller.abort(), step.abort_after_ms);
  const options = { signal: controller.signal, ...(timeout ? { timeout } : {}) };
  const firstOnly = step.consume === 'first_chunk';
  const during = step.during as Json[] | undefined;
  const drain = async (stream: AsyncIterable<unknown>) => {
    let first = true;
    for await (const _ of stream) {
      if (first && during) await runSteps(during, run);
      first = false;
      if (firstOnly) break;
    }
  };
  const callOptions = camelKeys(step.call_options as Json | undefined);
  const provider = typeof step.provider === 'string' ? step.provider : undefined;
  let openai = wrapOpenAI(
    new OpenAI({ apiKey: 'sk-test', baseURL: llm.openaiBaseUrl, maxRetries: 0 }),
    { ...callOptions, provider },
  );
  let anthropic = wrapAnthropic(
    new Anthropic({ apiKey: 'sk-ant-test', baseURL: llm.anthropicBaseUrl, maxRetries: 0 }),
    { ...callOptions, provider },
  );
  // Vertex AI express mode (API key, no project) needs no Google Cloud credentials.
  const google = wrapGoogleGenAI(
    new GoogleGenAI({
      vertexai: String(step.api).startsWith('google.vertex.'),
      apiKey: 'sk-google-test',
      httpOptions: { baseUrl: llm.googleBaseUrl },
    }),
    callOptions,
  );
  // A library wrapping a client the app already wrapped.
  if (step.wrap_twice) {
    openai = wrapOpenAI(openai);
    anthropic = wrapAnthropic(anthropic);
  }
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
    case 'google.generate':
    case 'google.vertex.generate':
      await google.models.generateContent(params as never);
      return;
    case 'google.stream':
    case 'google.vertex.stream':
      await drain(await google.models.generateContentStream(params as never));
      return;
    case 'bedrock.converse': {
      await wrapBedrock(new FixtureBedrock(step), callOptions).send(
        new ConverseCommand(params as never),
      );
      return;
    }
    case 'bedrock.converse_stream': {
      const result = await wrapBedrock(new FixtureBedrock(step), callOptions).send(
        new ConverseStreamCommand(params as never),
      );
      await drain((result as { stream: AsyncIterable<unknown> }).stream);
      return;
    }
    default:
      throw new Error(`unknown api ${String(step.api)}`);
  }
}

/** The fixture's LangChain model on the mock: ChatOpenAI (maybe reporting another LangSmith provider) or ChatAnthropic. */
function langchainModel(step: Json): BaseChatModel {
  if (step.provider === 'anthropic')
    return new ChatAnthropic({
      model: step.model as string,
      apiKey: 'sk-ant-test',
      maxRetries: 0,
      anthropicApiUrl: llm.anthropicBaseUrl,
    });
  const lsProvider = step.ls_provider as string | undefined;
  // A model that reports another LangSmith provider, as AzureChatOpenAI or ChatBedrock do.
  class FixtureChat extends ChatOpenAI {
    override getLsParams(options: this['ParsedCallOptions']) {
      const params = super.getLsParams(options);
      return lsProvider ? { ...params, ls_provider: lsProvider } : params;
    }
  }
  return new FixtureChat({
    model: step.model as string,
    apiKey: 'sk-test',
    maxRetries: 0,
    configuration: { baseURL: llm.openaiBaseUrl },
  });
}

/** One handler (options from `handler`) plus the step's run metadata and tags. */
function langchainConfig(step: Json) {
  const handler = step.handler as
    { emit_prompt?: boolean; trigger?: Trigger; agent_name?: string } | undefined;
  return {
    callbacks: [
      new RudderStackCallbackHandler({
        emitPrompt: handler?.emit_prompt,
        trigger: handler?.trigger,
        agentName: handler?.agent_name,
      }),
    ],
    ...(step.metadata ? { metadata: step.metadata as Json } : {}),
    ...(step.tags ? { tags: step.tags as string[] } : {}),
  };
}

async function runSteps(steps: Json[], state: RunState): Promise<void> {
  for (const step of steps) await runStep(step, state);
}

async function runStep(step: Json, state: RunState): Promise<void> {
  switch (step.op) {
    case 'call':
      if (step.expect_error) await swallow(() => call(step, state));
      else await call(step, state);
      return;
    case 'interaction': {
      const run = () =>
        aiInteraction(runOptions(step.options as Json, state), async (interaction) => {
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
        aiTask(
          step.task_name as string,
          runOptions(step.options as Json, state),
          async (interaction) => {
            const outer = state.current;
            state.current = interaction;
            state.last = interaction;
            try {
              await runSteps(step.steps as Json[], state);
            } finally {
              state.current = outer;
            }
          },
        );
      if (step.expect_error) await swallow(run);
      else await run();
      await flush();
      return;
    }
    case 'context':
      await aiContext(camelKeys(step.values as Json), () => runSteps(step.steps as Json[], state));
      if (!state.current) await flush();
      return;
    case 'raise': {
      const retry = step.retry_error as { status: number } | undefined;
      if (!retry) throw new Error(String(step.message));
      // A retry wrapper that gave up: the provider's error is only its last attempt.
      const attempt = Object.assign(new Error('provider error'), { status: retry.status });
      throw new RetryError({
        message: String(step.message),
        reason: 'maxRetriesExceeded',
        errors: [attempt],
      });
    }
    case 'set_intent':
      state.current!.setIntent(step.value as string);
      return;
    case 'set_outcome':
      state.current!.setOutcome(step.value as string);
      return;
    case 'set_confidence':
      state.current!.setConfidence(step.value as never);
      return;
    case 'record_compaction':
      state.current!.recordCompaction(typeof step.count === 'number' ? step.count : undefined);
      return;
    case 'end':
      state.current!.end({
        responseText: step.response_text as string,
        extraProperties: step.extra_properties as Json,
        status: step.status as never,
        errorType: step.error_type as string,
        pauseReason: step.pause_reason as never,
        blockReason: step.block_reason as never,
        clientDisconnected: step.client_disconnected as boolean,
      });
      return;
    case 'shutdown':
      await shutdown();
      return;
    case 'pause': {
      const paused = state.current!.pause({
        reason: step.reason as never,
        responseText: step.response_text as string,
        extraProperties: step.extra_properties as Json,
      });
      if (typeof step.save_as === 'string') {
        const snapshot: Json = { ...paused };
        for (const key of (step.drop_keys as string[] | undefined) ?? [])
          Reflect.deleteProperty(snapshot, key);
        (state.saved ??= new Map()).set(step.save_as, JSON.stringify(snapshot));
      }
      return;
    }
    case 'resume':
      state.current!.resume();
      return;
    case 'record_call': {
      const { op: _op, timing, ...fields } = step;
      const call = camelKeys(fields);
      if (timing) {
        // A call the integration timed: it ended now, after duration_ms.
        const { duration_ms, first_token_ms } = timing as Json;
        call.endedAt = Date.now();
        call.startedAt = (call.endedAt as number) - (duration_ms as number);
        if (typeof first_token_ms === 'number')
          call.firstTokenAt = (call.startedAt as number) + first_token_ms;
      }
      state.current!.recordCall(call);
      return;
    }
    case 'buffer_call': {
      const { op: _op, reenter_end: reenter, ...fields } = step;
      const interaction = state.current!;
      interaction.beforeEnd(() => {
        interaction.recordCall(camelKeys(fields));
        if (reenter) interaction.end({ status: 'error' });
      });
      return;
    }
    case 'bind_paused': {
      const interaction = state.current!;
      for await (const _ of interaction.bind(
        (async function* () {
          interaction.pause();
          yield 'approval';
        })(),
      ));
      return;
    }
    case 'pause_on_shutdown_selection': {
      const interaction = state.current!;
      interaction.beforeEnd(() => interaction.pause());
      return;
    }
    case 'record_tool_call': {
      const calls = (step.calls as Json[] | undefined)?.map(camelKeys);
      state.current!.recordToolCall(typeof step.count === 'number' ? step.count : 1, calls);
      return;
    }
    case 'record_tool_result':
      state.current!.recordToolResult(String(step.id), camelKeys(step.result as Json));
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
    case 'track_score': {
      const options = camelKeys(step.options as Json);
      if (options.interactionId === '$last') options.interactionId = state.last?.id;
      if (options.conversationId === '$last') options.conversationId = state.last?.conversationId;
      trackScore(options as never);
      return;
    }
    case 'track_limit_reached':
      trackLimitReached(camelKeys(step.options as Json) as never);
      return;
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
      const inner = step.inner as { name: string; agent_name?: string } | undefined;
      const nested = inner
        ? tool(() => 'ok', { name: inner.name, description: inner.name, schema: z.object({}) })
        : undefined;
      const run = tool(
        async (_input, config) => {
          if (fail) throw new Error('tool failed');
          if (nested)
            await nested.invoke(
              {},
              { ...config, metadata: inner?.agent_name ? { lc_agent_name: inner.agent_name } : {} },
            );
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
    case 'langchain_late_callbacks': {
      // A root run with one model call ends; callbacks of its descendants keep arriving.
      const handler = new RudderStackCallbackHandler();
      const serialized = { lc: 1 as const, type: 'not_implemented' as const, id: ['fixture'] };
      const modelRun = (runId: string, parentRunId: string, input: number, output: number) => {
        handler.handleChatModelStart(serialized, [[]], runId, parentRunId, undefined, undefined, {
          ls_provider: 'openai',
          ls_model_name: step.model,
        });
        handler.handleLLMEnd(
          {
            generations: [
              [
                {
                  text: 'ok',
                  message: new AIMessage({
                    content: 'ok',
                    usage_metadata: {
                      input_tokens: input,
                      output_tokens: output,
                      total_tokens: input + output,
                    },
                  } as never),
                } as never,
              ],
            ],
          },
          runId,
        );
      };
      handler.handleChainStart(serialized, {}, 'root', undefined, [], step.metadata as Json);
      modelRun('model', 'root', 10, 2);
      handler.handleChainEnd({}, 'root');
      modelRun('late-model', 'root', 5, 1);
      handler.handleChainStart(serialized, {}, 'late-chain', 'root');
      modelRun('late-grandchild', 'late-chain', 5, 1);
      handler.handleChainEnd({}, 'late-chain');
      return;
    }
    case 'langchain_multi_prompt_run': {
      // One model run over several prompts, as a batching integration reports it: one start, one end.
      const handler = new RudderStackCallbackHandler();
      const prompts = step.prompts as Array<{
        input_tokens: number;
        output_tokens: number;
        total_tokens?: number;
        reasoning?: number;
      }>;
      const candidates = typeof step.candidates === 'number' ? step.candidates : 1;
      const runId = randomUUID();
      handler.handleChatModelStart(
        { lc: 1, type: 'not_implemented', id: ['fixture'] },
        prompts.map(() => []),
        runId,
        undefined,
        undefined,
        undefined,
        { ls_provider: step.ls_provider ?? 'openai', ls_model_name: step.model },
      );
      handler.handleLLMEnd(
        {
          generations: prompts.map((p) =>
            Array.from({ length: candidates }, () => ({
              text: 'ok',
              message: new AIMessage({
                content: 'ok',
                usage_metadata: {
                  input_tokens: p.input_tokens,
                  output_tokens: p.output_tokens,
                  total_tokens: p.total_tokens ?? p.input_tokens + p.output_tokens,
                  ...(p.reasoning === undefined
                    ? {}
                    : { output_token_details: { reasoning: p.reasoning } }),
                },
              } as never),
            })),
          ),
        },
        runId,
      );
      return;
    }
    case 'langchain_invoke':
    case 'langchain_stream':
    case 'langchain_retrieve': {
      const model = langchainModel(step);
      const config = langchainConfig(step);
      if (step.op === 'langchain_invoke' && step.run_name)
        // the model inside a named root runnable, as in a LangGraph graph or Deep Agents agent
        await RunnableLambda.from((input: string, inner) => model.invoke(input, inner))
          .withConfig({ runName: step.run_name as string })
          .invoke(step.input as string, config);
      else if (step.op === 'langchain_invoke') await model.invoke(step.input as string, config);
      else if (step.op === 'langchain_retrieve') {
        const calls = typeof step.model_calls === 'number' ? step.model_calls : 1;
        // A retriever that asks the model, as multi-query and self-query retrievers do.
        class FixtureRetriever extends BaseRetriever {
          lc_namespace = ['rudderstack', 'conformance'];
          override async _getRelevantDocuments(
            query: string,
            runManager?: CallbackManagerForRetrieverRun,
          ): Promise<DocumentInterface[]> {
            for (let i = 0; i < calls; i++)
              await model.invoke(query, runManager ? { callbacks: runManager.getChild() } : {});
            return [];
          }
        }
        await new FixtureRetriever().invoke(step.input as string, config);
      } else {
        const controller = new AbortController();
        if (typeof step.abort_after_ms === 'number')
          setTimeout(() => controller.abort(), step.abort_after_ms);
        try {
          for await (const _ of await model.stream(step.input as string, {
            ...config,
            signal: controller.signal,
          }))
            if (step.consume === 'first_chunk') break;
        } catch (err) {
          if (!controller.signal.aborted) throw err; // an abort ends the run: swallowed
        }
      }
      return;
    }
    case 'openai_agents_run':
      await openaiAgentsRun(step);
      return;
    case 'claude_messages': {
      const frames = step.frames as Array<Record<string, unknown>>;
      claude.frames = frames;
      const prompts = frames.filter((f) => f.type === 'prompt');
      const prompt =
        typeof step.prompt === 'string'
          ? step.prompt
          : (async function* () {
              for (const p of prompts)
                yield {
                  type: 'user' as const,
                  message: { role: 'user' as const, content: String(p.text) },
                  parent_tool_use_id: null,
                  session_id: '',
                };
            })();
      const { usage_baseline: usageBaseline, ...tracking } = (step.tracking ?? {}) as Json;
      const options = camelKeys(step.options as Json | undefined);
      for await (const _ of trackedQuery(
        { prompt: prompt as never, options: options },
        {
          ...camelKeys(tracking),
          ...(usageBaseline ? { usageBaseline: usageBaseline as never } : {}),
        },
      ));
      return;
    }
    default:
      throw new Error(`unknown op ${String(step.op)}`);
  }
}

// ------------------------------------------------------------ normalisation and comparison

/** Applies the fixture's normalisation rules to one emitted track message. */
function normalise(
  events: Json[],
  exactCallTiming = false,
  perCallContent = false,
  exactToolCallIds = false,
): Json[] {
  const ids = new Map<string, string>();
  const counters = { int: 0, conv: 0 };
  const spanIds = new Map<unknown, string>();
  const traceIds = new Map<unknown, string>();
  const spanSymbol = (id: unknown) => {
    if (id === null || id === undefined) return null;
    if (!spanIds.has(id)) spanIds.set(id, `$span${spanIds.size + 1}`);
    return spanIds.get(id);
  };
  const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
  const symbol = (value: unknown, kind: 'int' | 'conv') => {
    if (typeof value !== 'string' || !UUID.test(value)) return value;
    // a one-shot interaction's conversation_id is its interaction_id
    if (kind === 'conv' && ids.has(`int:${value}`)) return ids.get(`int:${value}`);
    const key = `${kind}:${value}`;
    if (!ids.has(key)) ids.set(key, `$${kind}${String(++counters[kind])}`);
    return ids.get(key);
  };
  return events.map((e) => {
    if (e.event === 'ai_otel_span') {
      const props = e.properties as Json;
      if (!traceIds.has(props.trace_id)) traceIds.set(props.trace_id, `$trace${traceIds.size + 1}`);
      const otlp = props.otlp as {
        resourceSpans: Array<{
          scopeSpans: Array<{
            spans: Array<{ attributes: Array<{ key: string; value: { stringValue?: string } }> }>;
          }>;
        }>;
      };
      const source = otlp.resourceSpans[0]!.scopeSpans[0]!.spans[0]!.attributes.find(
        (a) => a.key === 'rudderstack.span_source',
      )?.value.stringValue;
      return {
        event: e.event,
        ...(e.userId ? { userId: e.userId } : {}),
        properties: {
          interaction_id: symbol(props.interaction_id, 'int'),
          conversation_id: symbol(props.conversation_id, 'conv'),
          trace_id: traceIds.get(props.trace_id),
          span_id: spanSymbol(props.span_id),
          parent_span_id: spanSymbol(props.parent_span_id),
          span_name: props.span_name,
          span_kind: props.span_kind,
          status_code: props.status_code,
          duration_ms: '<number>',
          gen_ai: props.gen_ai,
          span_source: source,
        },
      };
    }
    const out: Json = { event: e.event };
    if (e.userId) out.userId = e.userId;
    if (e.anonymousId) out.anonymousId = e.anonymousId;
    const props = { ...(e.properties as Json) };
    if (props.span_id) props.span_id = spanSymbol(props.span_id);
    props.interaction_id = symbol(props.interaction_id, 'int');
    if ('parent_interaction_id' in props)
      props.parent_interaction_id = symbol(props.parent_interaction_id, 'int');
    props.conversation_id = symbol(props.conversation_id, 'conv');
    // Only per_call_content scenarios include call_index.
    if (!perCallContent && e.event === 'ai_llm_response_received') delete props.call_index;
    // Mock providers mint random tool-call IDs.
    if (!exactToolCallIds && Array.isArray(props.output_tool_calls))
      props.output_tool_calls = (props.output_tool_calls as Json[]).map((t) =>
        typeof t.id === 'string' && t.id !== '' ? { ...t, id: '<id>' } : t,
      );
    const measured = (v: unknown) => (typeof v === 'number' && v >= 0 ? '<number>' : v);
    for (const k of [
      'latency_ms',
      'time_to_first_token_ms',
      'tool_duration_ms',
      'classifier_duration_ms',
      'total_paused_ms',
    ]) {
      if (
        exactCallTiming &&
        e.event === 'ai_llm_response_received' &&
        (k === 'latency_ms' || k === 'time_to_first_token_ms')
      )
        continue;
      if (k in props) props[k] = measured(props[k]);
    }
    if (Array.isArray(props.tool_breakdown)) {
      props.tool_breakdown = (props.tool_breakdown as Json[]).map((entry) => {
        if (!('duration_ms' in entry)) return entry;
        return {
          ...entry,
          duration_ms: measured(entry.duration_ms),
          max_duration_ms: measured(entry.max_duration_ms),
        };
      });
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

/** Paths where `actual` differs from `expected`; numbers compare by value (exactly with `exact`). */
function differences(expected: unknown, actual: unknown, exact: boolean, path = ''): string[] {
  if (typeof expected === 'number' && typeof actual === 'number') {
    const tolerance = exact ? 0 : 1e-9 * Math.max(1, Math.abs(expected));
    return Math.abs(expected - actual) <= tolerance
      ? []
      : [`${path}: expected ${expected}, got ${actual}`];
  }
  if (Array.isArray(expected) && Array.isArray(actual)) {
    if (expected.length !== actual.length)
      return [`${path}: expected ${expected.length} items, got ${actual.length}`];
    return expected.flatMap((v, i) => differences(v, actual[i], exact, `${path}[${i}]`));
  }
  if (expected && actual && typeof expected === 'object' && typeof actual === 'object') {
    const keys = new Set([...Object.keys(expected), ...Object.keys(actual)]);
    return [...keys].flatMap((k) =>
      differences((expected as Json)[k], (actual as Json)[k], exact, path ? `${path}.${k}` : k),
    );
  }
  return Object.is(expected, actual)
    ? []
    : [`${path}: expected ${JSON.stringify(expected)}, got ${JSON.stringify(actual)}`];
}

describe('cross-SDK conformance fixture', () => {
  it.each(fixture.scenarios.map((s) => [s.name, s] as const))('%s', async (_name, scenario) => {
    const analytics = setup({
      captureContent: policyOf(scenario.config.capture_content) ?? false,
      emitLlmCalls: scenario.config.emit_llm_calls ?? false,
      emitSpans: scenario.config.emit_spans ?? false,
      emitTaskStarted: scenario.config.emit_task_started ?? false,
      toolBreakdown: scenario.config.tool_breakdown ?? false,
      identityFromCookies: scenario.config.identity_from_cookies ?? true,
      defaultPrices: scenario.config.default_prices ?? true,
      preferRegisteredPrices: scenario.config.prefer_registered_prices ?? false,
      redact: scenario.config.redact ?? true,
      eventRules: eventRules(scenario.config.event_rules),
      classifier: classifier(scenario.config.classifier),
      evaluator: evaluator(scenario.config.evaluator),
      credits: credits(scenario.config.credits),
      serverFeedback: scenario.config.server_feedback ?? true,
      ...(scenario.config.azure_deployment_models
        ? { azureDeploymentModels: scenario.config.azure_deployment_models }
        : {}),
    });
    setDefaultPrices(scenario.default_prices ?? []);
    llm.reset();
    for (const [route, replies] of Object.entries(scenario.replies))
      llm.script(route as ScriptRoute, ...replies);
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const ended = new Map<string, Interaction>();
    const end = Interaction.prototype.end;
    const spy = vi.spyOn(Interaction.prototype, 'end').mockImplementation(function (
      this: Interaction,
      options,
    ) {
      const result = end.call(this, options);
      if (this.ended) ended.set(this.id, this);
      return result;
    });
    try {
      await runSteps(scenario.steps, {});
    } finally {
      spy.mockRestore();
      warn.mockRestore();
    }
    for (const { properties } of analytics.named('ai_response_received')) {
      if (properties.response_status === 'paused') continue;
      // The app, not the SDK, supplies `total_credits` here.
      if (scenario.name === 'v04_review_extra_fallback') continue;
      expectUsageToMatch(ended.get(String(properties.interaction_id))!, properties);
    }
    const actual = normalise(
      analytics.events as unknown as Json[],
      scenario.exact_call_timing,
      scenario.per_call_content,
      scenario.exact_tool_call_ids,
    );
    if (UPDATE) scenario.expected = actual;
    if (UPDATE_ONLY.has(scenario.name)) {
      updated.set(scenario.name, actual);
      scenario.expected = actual;
    }
    expect(
      differences(scenario.expected, actual, scenario.exact_numbers === true),
      scenario.description,
    ).toEqual([]);
  });
});
