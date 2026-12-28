import { nonEmpty as text } from '../core/interaction.js';
import { stripBinary } from '../core/normalize.js';
import { captureValue, contentProjection } from '../core/capture-value.js';
import { readField } from '../core/defensive.js';
/**
 * OpenAI Agents SDK integration: `@rudderstack/ai/openai-agents`.
 *
 * @packageDocumentation
 */
import { checkCaptureContent } from '../core/capture.js';
import { AsyncLocalStorage } from 'node:async_hooks';
import { randomId } from '../core/span.js';
import { Readable } from 'node:stream';
import type { ReadableStream as NodeReadableStream } from 'node:stream/web';
import {
  AgentsError,
  InputGuardrailTripwireTriggered,
  ModelBehaviorError,
  ModelTimeoutError,
  OutputGuardrailTripwireTriggered,
  NoopSpan,
  Span,
  OpenAIResponsesModel,
  OpenAIChatCompletionsModel,
  OpenAIProvider,
  ToolInputGuardrailTripwireTriggered,
  ToolOutputGuardrailTripwireTriggered,
  addTraceProcessor,
  getCurrentSpan,
  getGlobalTraceProvider,
  Agent,
  Runner,
} from '@openai/agents';
import type {
  AgentInputItem,
  MCPToolMetaResolver,
  Model,
  ModelRequest,
  ModelProvider,
  NonStreamRunOptions,
  RunResult,
  RunState,
  SpanData,
  StreamedRunResult,
  StreamRunOptions,
  TracingProcessor,
} from '@openai/agents';
import { beginIntegrationSpan, type IntegrationSpan } from '../core/span.js';
import { continuedInteraction, state } from '../core/state.js';
import { BoundedMap, BoundedSet } from '../core/bounded.js';
import { currentInteraction } from '../core/context.js';
import type { GenAiMessage, GenAiPart, GenAiToolCall } from '../core/call-content.js';
import { debugError, errorKind, safe, warnOnce } from '../core/debug.js';
import {
  answerEnd,
  errorTypeForError,
  markRecorded,
  statusForError,
  statusForErrorType,
  wasRecorded,
} from '../core/errors.js';
import {
  startInteraction,
  recordInteractionCall,
  type Interaction,
  type StartInteractionOptions,
} from '../core/interaction.js';
import {
  audioMime,
  blobPart,
  fileRefPart,
  message,
  messages,
  otherPart,
  reasoningPart,
  textPart,
  toolCallId,
  toolCallPart,
  toolResponsePart,
  uriPart,
} from '../core/genai-messages.js';
import { toolResultOutcome, parseToolValue } from '../core/tool-rules.js';
import type { AnalyticsClient, ResponseStatus } from '../core/types.js';
import { mcpMeta } from '../internal/mcp-meta.js';

const INTEGRATION = 'openai-agents' as const;
// The Agents SDK's default failure text for a function tool that threw (Node.js and Python alike).
const TOOL_ERROR_PREFIX = 'An error occurred while running the tool.';
const GUARDRAIL_ERRORS = [
  InputGuardrailTripwireTriggered,
  OutputGuardrailTripwireTriggered,
  ToolInputGuardrailTripwireTriggered,
  ToolOutputGuardrailTripwireTriggered,
];

const num = (value: unknown): number =>
  typeof value === 'number' && Number.isFinite(value) ? value : 0;
const object = (value: unknown): Record<string, unknown> | undefined =>
  value !== null && typeof value === 'object' ? (value as Record<string, unknown>) : undefined;

/** Tracking identity and product fields for one Agents SDK run. */
export interface OpenAIAgentsTrackingOptions extends Omit<
  StartInteractionOptions,
  'analytics' | 'adapterAnalytics' | 'emitPrompt'
> {
  /** RudderStack client used when no active interaction or context names one. */
  analytics?: AnalyticsClient | undefined;
  /** Report into this interaction instead of the active one. */
  interaction?: Interaction | undefined;
  /** Send `ai_user_prompt_created` when this helper opens an interaction. Defaults to `true`. */
  emitPrompt?: boolean | undefined;
  /** Provider label for every model call, for OpenAI-compatible endpoints. Defaults to `openai`. */
  provider?: string | undefined;
}

interface RunTracking {
  interaction: Interaction;
  finished?: boolean;
  /** Set once the run's own `runner.run` started: a later run started inside it is a plain run. */
  invoked?: boolean;
  /** The activation token the run started under; work under a newer one is not the run's own. */
  activation?: object | undefined;
  /** Successful observed top-level model invocations in this segment. */
  calls: ModelCall[];
  /** Models resolved by an observable provider or supplied directly by the running agent. */
  models: WeakSet<Model>;
  /** A resumed RunState's responses before this segment began. */
  responsesAtStart: number;
  failedModel?: string | undefined;
  provider: string;
  runner: Runner;
  startingAgent: AnyAgent;
  currentAgent: AnyAgent;
  toolStarts: Map<string, number>;
  /** Set when a top-level response was cut off at the output-token limit. */
  truncated?: boolean;
  /** The run's context (its `usage` adds up finished model calls), and that usage when the run began. */
  context?: { usage?: unknown };
  contextStart?: {
    requests: number;
    inputTokens: number;
    outputTokens: number;
    reasoningTokens?: number;
    cachedInputTokens: number;
  };
  /** Calls the interaction held when the run began: any more were recorded by the run's own sources. */
  callsAtStart: number;
  /** Set when the run moved to another agent (a handoff). */
  handedOff?: boolean;
  /**
   * Interactions the app activated inside the run that took model calls from it (a wrapped client
   * or a model span started there): the RunResult's copy of such a call is theirs, not the run's.
   */
  scopedOwners?: Set<Interaction>;
  /** Usage a streamed model call reported so far (raw provider shape), until it finishes. */
  streamUsage?: Record<string, unknown> | undefined;
  /** That call's response ID, which a wrapped client's record of it carries too. */
  streamResponseId?: string | undefined;
  /** Set once the trace processor saw a top-level model call of this run start. */
  modelSpans?: boolean;
  /** A `callModelInputFilter` may rewrite what the model is sent, so the agent's own prompt is not shown. */
  inputFiltered?: boolean;
  /** The last top-level model call, when it failed: the run's error is that call's failure. */
  failedCall?:
    | {
        usage: Record<string, unknown> | undefined;
        responseId: string | undefined;
        startedAt: number | undefined;
        endedAt: number | undefined;
        content: CallContent;
      }
    | undefined;
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any -- Agent's callback types are invariant.
type AnyAgent = Agent<any, any>;
const runs = new AsyncLocalStorage<RunTracking>();
const modelCalls = new AsyncLocalStorage<ModelCall>();
// Whether the app, not a runner, made the model call in progress. Unset for classes we can't patch.
const appCalls = new AsyncLocalStorage<boolean>();
// App listeners can launch work that outlives synchronous event dispatch. Its async resources
// retain this mark; the runner's continuation resumes outside it.
const listeners = new AsyncLocalStorage<boolean>();
// A plain run (not trackedRun) started inside a tracked run, and whether it started under a join
// of another interaction, which then owns its work.
const plainRuns = new AsyncLocalStorage<{ run: RunTracking; joined: boolean }>();

/**
 * Whether work started now is the run's own. An interaction the app activates inside the run
 * (`aiInteraction`, `aiTask`, `interaction.run`; a join alone does not count) owns the work started
 * in it, with its capture policy. Re-activating the run's own interaction keeps it the run's.
 * App listeners and their spawned work, and a plain run started under a join of another
 * interaction, follow the normal ambient ownership rules instead.
 */
function ownedByRun(run: RunTracking): boolean {
  const plain = plainRuns.getStore();
  return (
    !listeners.getStore() &&
    !(plain?.run === run && plain.joined) &&
    (state.activationStore.getStore() === run.activation ||
      currentInteraction() === continuedInteraction(run.interaction))
  );
}

/** The unfinished tracked run whose own work this is, if any. */
function owningRun(): RunTracking | undefined {
  const run = runs.getStore();
  return run && !run.finished && ownedByRun(run) ? run : undefined;
}

/** Independent listener work or an interaction activated inside a run: recorded like a nested run. */
function explicitlyScoped(): boolean {
  const run = runs.getStore();
  return run !== undefined && !ownedByRun(run);
}

/** Agents spans a self-recording provider call (a wrapped client) ran in: a failed nested model span among them is not recorded again. */
const wrappedSpans = new WeakSet<Span<SpanData>>();

/** An interaction activated inside `run` took one of its model calls (see {@link RunTracking.scopedOwners}). */
function noteScopedOwner(run: RunTracking, owner: Interaction): void {
  if (owner === continuedInteraction(run.interaction)) return;
  (run.scopedOwners ??= new BoundedSet<Interaction>('openai-agents.scopedOwners')).add(owner);
}

/** Whether an interaction activated inside the run already recorded the call with this response ID. */
function scopedResponse(run: RunTracking, responseId: string | undefined): boolean {
  if (!responseId || responseId === 'FAKE_ID' || !run.scopedOwners) return false;
  for (const owner of run.scopedOwners) {
    if (
      typeof owner.hasResponse === 'function'
        ? owner.hasResponse(responseId)
        : state.recordedResponseIds.get(owner)?.has(responseId)
    )
      return true;
  }
  return false;
}

/** The run's observed model wrapper is executing, or an Agents model span (generation, response) is current. */
function inModelExecution(run: RunTracking): boolean {
  if (modelCalls.getStore()?.run === run) return true;
  const current: Span<SpanData> | null = getCurrentSpan();
  const type = current?.spanData.type;
  return type === 'generation' || type === 'response';
}

/**
 * The interaction a provider call (a wrapped client, an OpenTelemetry model-call span) starting now
 * belongs to, for the core: the tracked run's own for the run's model execution, even inside
 * `joinInteraction`, so that observer and the run record the call once, in one interaction, under
 * its client and capture policy. Any other call (a tool, a guardrail) follows the ambient owner. Under
 * an interaction the app activated inside the run, `undefined` leaves the call to that one; the run
 * notes it, so the call never counts for the run as well.
 */
function callOwner(records: boolean): Interaction | undefined {
  const run = runs.getStore();
  if (!run || run.finished) return undefined;
  // The caller records this call itself, failed or not (see wrappedSpans).
  const span: Span<SpanData> | null = records ? getCurrentSpan() : null;
  if (span) wrappedSpans.add(span);
  if (ownedByRun(run)) {
    // Only the run's model execution is the run's call: a tool, guardrail or other app code
    // follows the ambient owner, which is the joined interaction inside `joinInteraction`.
    return inModelExecution(run) ? continuedInteraction(run.interaction) : undefined;
  }
  const scoped = currentInteraction();
  if (scoped) noteScopedOwner(run, scoped);
  return undefined;
}

interface ModelCall {
  run: RunTracking;
  model: Model;
  agent: AnyAgent;
  adapter: boolean;
  nested: boolean;
  /** Usage already recorded by a successful adapter invocation. */
  usage?: Record<string, unknown> | undefined;
  span?: Span<SpanData>;
  responseKey?: string;
  recorded?: boolean;
}

/** The configured name is retained for native OpenAI calls, including fine-tuned names. */
function configuredModel(agent: AnyAgent, runner: Runner): string | undefined {
  return text(agent.model) ?? text(runner.config.model);
}

function aiSdkModelName(identifier: string | undefined): string | undefined {
  return identifier?.slice(identifier.indexOf(':') + 1);
}

function adapterModel(call: ModelCall, response?: Record<string, unknown>): string | undefined {
  const data = call.span?.spanData;
  const identifier = data?.type === 'generation' ? text(data.model) : undefined;
  const output = Array.isArray(response?.output) ? response.output : [];
  return (
    aiSdkModelName(
      identifier ??
        output.map((item) => text(object(object(item)?.providerData)?.model)).find(Boolean),
    ) ?? text(object(object(response?.providerData)?.response)?.modelId)
  );
}

const patchedMethods = new WeakSet<object>();
const observationFailures = new WeakMap<object, Set<string>>();

/** Log once per class/reason; even hostile objects and debug hooks must not break the run. */
function observationFailure(instance: object, reason: string, error: unknown): void {
  try {
    const owner = Object.getPrototypeOf(instance) as object | null;
    const key = owner ?? instance;
    let reasons = observationFailures.get(key);
    if (!reasons) observationFailures.set(key, (reasons = new Set()));
    if (reasons.has(reason)) return;
    reasons.add(reason);
    debugError(`Agents class observation skipped: ${reason}`, error);
  } catch {
    // Observation and its logging never escape into the caller.
  }
}

function observeSafely<T>(instance: object, reason: string, fn: () => T): T | undefined {
  try {
    return fn();
  } catch (error) {
    observationFailure(instance, reason, error);
    return undefined;
  }
}

type ObservedMethods = Pick<Model, 'getResponse' | 'getStreamedResponse'> &
  Pick<ModelProvider, 'getModel'> &
  Pick<Runner, 'emit' | 'run'>;

/** Patch only the prototype that owns a method, preserving its descriptor and receiver. */
function patchMethod<K extends keyof ObservedMethods>(
  instance: object,
  name: K,
  wrap: (original: ObservedMethods[K]) => ObservedMethods[K],
): boolean {
  return (
    observeSafely(instance, `${name} cannot be patched`, () => {
      if (Object.hasOwn(instance, name)) {
        observationFailure(instance, `${name} is an own property`, undefined);
        return false;
      }
      let prototype = Object.getPrototypeOf(instance) as object | null;
      while (prototype && !Object.hasOwn(prototype, name))
        prototype = Object.getPrototypeOf(prototype) as object | null;
      const descriptor = prototype && Object.getOwnPropertyDescriptor(prototype, name);
      if (
        !prototype ||
        !descriptor ||
        typeof descriptor.value !== 'function' ||
        !descriptor.writable ||
        !descriptor.configurable
      ) {
        observationFailure(instance, `${name} prototype method is immutable or missing`, undefined);
        return false;
      }
      const original = descriptor.value as ObservedMethods[K];
      if (patchedMethods.has(original)) return true;
      const patched = wrap(original);
      Object.defineProperty(prototype, name, { ...descriptor, value: patched });
      patchedMethods.add(patched);
      return true;
    }) ?? false
  );
}
let observingSpans = false;

/** Keep generation spans, including NoopSpan, to read model IDs absent from getters or empty responses. */
function observeModelSpans(): void {
  if (observingSpans) return;
  const prototype = Object.create(NoopSpan.prototype) as Span<SpanData>;
  observeSafely(prototype, 'NoopSpan.start cannot be patched', () => {
    // eslint-disable-next-line @typescript-eslint/unbound-method -- Forwarded with the original span as receiver.
    const start = NoopSpan.prototype.start;
    NoopSpan.prototype.start = function (this: Span<SpanData>) {
      const call = modelCalls.getStore();
      if (call?.adapter)
        observeSafely(this, 'NoopSpan.start observation', () => {
          // A model run under an interaction activated inside this call is not this call.
          if (this.spanData.type === 'generation' && !explicitlyScoped()) call.span = this;
        });
      return start.call(this);
    };
    observingSpans = true;
  });
}

/** Make a model call with its caller noted. Only a runner sets `_internal`; a call made inside another belongs to that one's caller. */
function noteCaller<T>(request: ModelRequest | undefined, send: () => T): T {
  if (!runs.getStore()) return send();
  const internal = (request as { _internal?: unknown } | undefined)?._internal;
  return appCalls.run(appCalls.getStore() ?? !internal, send);
}

/** The model's own stream, with the caller noted in each step: its span starts on the first `next()`. */
function noteStreamCaller<T extends object>(stream: T, byApp: boolean): T {
  const noted: T = new Proxy(stream, {
    get(target, key) {
      const value: unknown = Reflect.get(target, key, target);
      const own = Reflect.getOwnPropertyDescriptor(target, key);
      // A proxy must return a frozen object's own methods as they are.
      const fixed = own && !own.configurable && !own.writable;
      if (typeof value !== 'function' || fixed) return value;
      return (...args: unknown[]) => {
        const result: unknown = appCalls.run(
          byApp,
          () => Reflect.apply(value, target, args) as unknown,
        );
        if (key !== Symbol.asyncIterator) return result;
        return result === target ? noted : noteStreamCaller(result as object, byApp);
      };
    },
  });
  return noted;
}

function newModelCall(model: Model, run: RunTracking): ModelCall | undefined {
  if (!run.models.has(model)) return undefined;
  // An override may delegate to an already patched superclass method on this same instance.
  const parent = modelCalls.getStore();
  if (parent?.run === run && parent.model === model) return undefined;
  let nested = false;
  for (let span: Span<SpanData> | null = getCurrentSpan(); span; span = span.previousSpan ?? null) {
    if (span.spanData.type === 'function') nested = true;
  }
  if (!nested) run.failedModel = undefined;
  return {
    run,
    model,
    agent: run.currentAgent,
    adapter: model.constructor.name === 'AiSdkModel',
    nested,
  };
}

function completeModelCall(call: ModelCall, response: Record<string, unknown>): void {
  if (call.nested) return;
  call.responseKey = responseKey(response);
  if (!call.adapter) {
    call.run.calls.push(call);
    return;
  }
  const interaction = call.run.interaction;
  const usage = object(response.usage);
  call.usage = usage;
  const provider = object(response.providerData);
  const data = call.span?.spanData;
  const input =
    interaction.capturesCallContent && data?.type === 'generation'
      ? contentProjection(data.input, chatInput)
      : [];
  recordInteractionCall(interaction, {
    integration: INTEGRATION,
    provider: call.run.provider,
    model: adapterModel(call, response),
    ...usageFields(usage),
    ...billing(provider),
    responseId:
      text(response.responseId ?? response.id) === 'FAKE_ID'
        ? undefined
        : text(response.responseId ?? response.id),
    finishReason: finishReason(provider),
    usageKnown: usage !== undefined,
    agentName: call.agent.name,
    startedAt: call.span?.startedAt ? Date.parse(call.span.startedAt) : undefined,
    endedAt: call.span?.endedAt ? Date.parse(call.span.endedAt) : undefined,
    ...(interaction.capturesCallContent
      ? {
          inputMessages: input,
          ...{
            outputText: contentProjection(response, (view) => callOutput(view).outputText),
            outputToolCalls: contentProjection(
              response,
              (view) => callOutput(view).outputToolCalls,
            ),
          },
        }
      : {}),
  });
  call.recorded = true;
  call.run.calls.push(call);
  recordRawToolCalls(interaction, response, call.agent.name);
}

/** Observe the class of the model the runner executes, without writing to that model. */
function observeModel(model: Model, run?: RunTracking): Model {
  const response = patchMethod(
    model,
    'getResponse',
    (original) =>
      function (this: Model, request) {
        const send = () => noteCaller(request, () => original.call(this, request));
        // Not a call of the run when an interaction the app activated inside it owns it.
        const active = owningRun();
        if (!active || active.interaction.ended) return send();
        const call = observeSafely(this, 'getResponse observation', () =>
          newModelCall(this, active),
        );
        if (!call) return send();
        return modelCalls.run(call, async () => {
          try {
            const response = await send();
            observeSafely(this, 'getResponse completion', () =>
              completeModelCall(call, response as unknown as Record<string, unknown>),
            );
            return response;
          } catch (error) {
            observeSafely(this, 'getResponse failure', () => {
              if (call.adapter && !call.nested) call.run.failedModel = adapterModel(call);
            });
            throw error;
          }
        });
      },
  );
  const stream = patchMethod(
    model,
    'getStreamedResponse',
    (original) =>
      function (this: Model, request) {
        const send = (sent = request) =>
          noteCaller(sent, () => {
            const stream = original.call(this, sent);
            const byApp = appCalls.getStore();
            return byApp === undefined ? stream : noteStreamCaller(stream, byApp);
          });
        const active = owningRun();
        if (!active || active.interaction.ended) return send();
        const call = observeSafely(this, 'getStreamedResponse observation', () =>
          newModelCall(this, active),
        );
        if (!call) return send();
        // A disabled adapter stream needs a NoopSpan to retain its model name without exporting data.
        const observedRequest = observeSafely(
          this,
          'getStreamedResponse request',
          (): ModelRequest =>
            call.adapter && request.tracing === false
              ? { ...request, tracing: 'enabled_without_data' }
              : request,
        );
        if (!observedRequest) return send();
        const iterable = modelCalls.run(call, () => send(observedRequest));
        return async function* (this: Model) {
          const iterator = iterable[Symbol.asyncIterator]();
          // Like for await: return() only when the consumer closes early, never after the
          // model's iterator finished or threw.
          let settled = false;
          try {
            while (true) {
              let next: Awaited<ReturnType<typeof iterator.next>>;
              try {
                next = await modelCalls.run(call, () => iterator.next());
              } catch (error) {
                settled = true;
                throw error;
              }
              if (next.done) {
                settled = true;
                return;
              }
              const event = next.value;
              observeSafely(this, 'getStreamedResponse completion', () => {
                if (event.type === 'response_done') completeModelCall(call, event.response);
              });
              yield next.value;
            }
          } catch (error) {
            observeSafely(this, 'getStreamedResponse failure', () => {
              if (call.adapter && !call.nested) call.run.failedModel = adapterModel(call);
            });
            throw error;
          } finally {
            if (!settled) await modelCalls.run(call, () => iterator.return?.());
          }
        }.call(this);
      },
  );
  if (response || stream) run?.models.add(model);
  return model;
}

function observeProvider(provider: ModelProvider): void {
  patchMethod(
    provider,
    'getModel',
    (original) =>
      function (this: ModelProvider, name) {
        const run = owningRun();
        if (!run || run.interaction.ended) return original.call(this, name);
        const model = original.call(this, name);
        const observe = (resolved: Model) =>
          observeSafely(this, 'getModel observation', () => observeModel(resolved, run)) ??
          resolved;
        return model instanceof Promise ? model.then(observe) : observe(model);
      },
  );
}

let eagerModels: Promise<void> | undefined;
async function observeKnownClasses(): Promise<void> {
  // Patch the dispatch boundary, preserving on/once/off identity, ordering, receiver, return
  // value and thrown errors. Both classes inherit it, including agents reached by handoffs.
  for (const emitter of [Agent.prototype, Runner.prototype])
    patchMethod(
      Object.create(emitter) as object,
      'emit',
      (original) =>
        function (this: Runner, ...args) {
          return listeners.run<boolean>(true, () => Reflect.apply(original, this, args));
        },
    );
  // Mark a plain run started inside a tracked run (in a tool or guardrail): its lifecycle events
  // are not the run's, and under a join of another interaction its work follows the join.
  patchMethod(
    Object.create(Runner.prototype) as object,
    'run',
    (original) =>
      function (this: Runner, ...args: unknown[]): ReturnType<typeof original> {
        const start = () =>
          appCalls.exit(() => Reflect.apply(original, this, args) as ReturnType<typeof original>);
        const run = runs.getStore();
        if (!run || run.finished) return start();
        if (this === run.runner && !run.invoked) {
          run.invoked = true;
          return start();
        }
        const joined = currentInteraction() !== continuedInteraction(run.interaction);
        return plainRuns.run({ run, joined }, start);
      },
  );
  for (const modelClass of [OpenAIResponsesModel, OpenAIChatCompletionsModel])
    observeModel(Object.create(modelClass.prototype) as Model);
  observeProvider(Object.create(OpenAIProvider.prototype) as ModelProvider);
  eagerModels ??= (async () => {
    try {
      // Optional peer: loading this integration must work without the AI SDK extension installed.
      const { AiSdkModel } = await import('@openai/agents-extensions/ai-sdk');
      observeModel(Object.create(AiSdkModel.prototype) as Model);
    } catch {
      // The extension is optional; directly supplied classes are still discovered at agent_start.
    }
  })();
  await eagerModels;
}

function usageFields(usage: Record<string, unknown> | undefined): {
  inputTokens: number;
  outputTokens: number;
  reasoningTokens?: number;
  cachedInputTokens: number;
} {
  // A ModelResponse's Usage keeps details as an array of per-request records; span usage is the
  // raw Responses or Chat Completions shape.
  const details =
    usage?.inputTokensDetails ?? usage?.input_tokens_details ?? usage?.prompt_tokens_details;
  const entries = Array.isArray(details) ? details : [details];
  const outDetails =
    usage?.outputTokensDetails ?? usage?.output_tokens_details ?? usage?.completion_tokens_details;
  const reasoning = (Array.isArray(outDetails) ? outDetails : [outDetails])
    .map((entry) => object(entry)?.reasoning_tokens)
    .filter((value) => typeof value === 'number');
  return {
    inputTokens: num(usage?.inputTokens ?? usage?.input_tokens ?? usage?.prompt_tokens),
    outputTokens: num(usage?.outputTokens ?? usage?.output_tokens ?? usage?.completion_tokens),
    // Absent when the provider reports no count; a reported 0 is kept.
    ...(reasoning.length ? { reasoningTokens: reasoning.reduce((a, b) => a + num(b), 0) } : {}),
    cachedInputTokens: entries.reduce<number>(
      (total, entry) => total + num(object(entry)?.cached_tokens),
      0,
    ),
  };
}

// Chat Completions `finish_reason`s kept as sent; the rest of a completed response is `stop`.
const CHAT_FINISH = new Set(['length', 'content_filter']);

/** Completed responses stop; output-token limits yield length; other incomplete reasons/statuses pass through. */
function finishReason(raw: Record<string, unknown> | undefined): string {
  const chat = text(object((Array.isArray(raw?.choices) ? raw.choices : [])[0])?.finish_reason);
  if (chat) return CHAT_FINISH.has(chat) ? chat : 'stop';
  const status = text(raw?.status);
  if (!status || status === 'completed') return 'stop';
  const reason = text(object(raw?.incomplete_details)?.reason);
  return reason === 'max_output_tokens' ? 'length' : (reason ?? status);
}

// Hosted Responses API tools OpenAI bills per call; function, custom, MCP and computer calls are not.
const SERVER_TOOLS: Record<string, string> = {
  web_search_call: 'web_search',
  file_search_call: 'file_search',
  code_interpreter_call: 'code_interpreter',
  image_generation_call: 'image_generation',
};

/** Service tier and per-call billed hosted tools of a raw Responses or Chat Completions response. */
function billing(raw: Record<string, unknown> | undefined): {
  serviceTier: string | undefined;
  serverToolCalls: Record<string, number> | undefined;
} {
  const counts: Record<string, number> = {};
  for (const value of Array.isArray(raw?.output) ? raw.output : []) {
    const kind = SERVER_TOOLS[text(object(value)?.type) ?? ''];
    if (kind) counts[kind] = (counts[kind] ?? 0) + 1;
  }
  return {
    serviceTier: text(raw?.service_tier),
    serverToolCalls: Object.keys(counts).length ? counts : undefined,
  };
}

const isToolCall = (type: string | undefined): boolean =>
  type === 'hosted_tool_call' || (type?.endsWith('_call') ?? false);

/** A function tool's name; a hosted tool's type without `_call` (`web_search`). */
function toolName(item: Record<string, unknown>): string | undefined {
  const type = text(item.type);
  const name = text(item.name) ?? (type === 'hosted_tool_call' ? undefined : type);
  return name?.endsWith('_call') ? name.slice(0, -'_call'.length) : name;
}

/** Retained only for captured model calls. */
interface CallContent {
  inputMessages?: GenAiMessage[] | undefined;
  outputText?: string | undefined;
  outputToolCalls?: GenAiToolCall[] | undefined;
}

const roleOf = (value: unknown): string => {
  const role = text(value);
  return role === 'developer' ? 'system' : (role ?? 'user');
};

/** An image or file by URL, or inline as a data URL (kind only, never the bytes); else its type name. */
function mediaPart(modality: string, value: unknown, type: string): GenAiPart[] {
  const url = text(object(value)?.url) ?? text(value);
  return url && /^(data:|[a-z][a-z\d+.-]*:\/\/)/i.test(url)
    ? uriPart(modality, url)
    : otherPart(type);
}

/** Parts of a Responses or Chat Completions message content. */
function contentParts(content: unknown): GenAiPart[] {
  if (typeof content === 'string') return textPart(content);
  return (Array.isArray(content) ? content : []).flatMap((value): GenAiPart[] => {
    const part = object(value);
    const type = text(part?.type);
    if (!part || !type) return [];
    if (type === 'input_text' || type === 'output_text' || type === 'text')
      return textPart(part.text);
    if (type === 'input_image' || type === 'image') return mediaPart('image', part.image, type);
    if (type === 'image_url') return mediaPart('image', part.image_url, type);
    if (type === 'input_file' || type === 'file')
      return typeof part.file_id === 'string'
        ? fileRefPart('document', part.file_id)
        : mediaPart('document', part.file ?? part.file_data ?? part.file_url, type);
    if (type === 'input_audio' || type === 'audio')
      return [blobPart('audio', audioMime(object(part.input_audio)?.format))];
    return otherPart(type);
  });
}

/** A tool result as the Agents SDK holds it: a text wrapper is its string; images and files keep only their kind. */
function toolOutput(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(toolOutput);
  const output = object(value);
  const type = text(output?.type);
  if (!output || !type) return value;
  return type === 'text' && typeof output.text === 'string' ? output.text : { type };
}

/** The conversation a response span sent (`_input`): text, or message, tool call and result items. */
function responseInput(input: unknown): GenAiMessage[] {
  if (typeof input === 'string') return messages([message('user', textPart(input))]);
  return messages(
    (Array.isArray(input) ? input : []).map((value) => {
      const item = object(value);
      const type = text(item?.type);
      if (!item) return undefined;
      const callId = item.callId ?? item.call_id;
      if (type === 'function_call' || type === 'custom_tool_call')
        return message('assistant', toolCallPart(callId, item.name, item.arguments ?? item.input));
      if (
        type === 'function_call_result' ||
        type === 'function_call_output' ||
        type === 'custom_tool_call_output'
      )
        return message('tool', [toolResponsePart(callId, toolOutput(item.output))]);
      if (type === 'reasoning') {
        const texts = [item.content, item.summary].flatMap((list) =>
          (Array.isArray(list) ? list : []).flatMap((c) => reasoningPart(object(c)?.text)),
        );
        return message('assistant', texts.length ? texts : otherPart(type));
      }
      if (type === undefined || type === 'message')
        return message(roleOf(item.role), contentParts(item.content));
      // Hosted and other tool items keep only their kind.
      return message(
        type.endsWith('_output') || type.endsWith('_result') ? 'tool' : 'assistant',
        otherPart(type),
      );
    }),
  );
}

/** The conversation a generation span sent: Chat Completions messages, system prompt first. */
function chatInput(input: unknown): GenAiMessage[] {
  return messages(
    (Array.isArray(input) ? input : []).map((value) => {
      const item = object(value);
      if (!item) return undefined;
      const role = text(item.role);
      if (role === 'tool' || role === 'function')
        return message('tool', [toolResponsePart(item.tool_call_id, item.content)]);
      const calls = (Array.isArray(item.tool_calls) ? item.tool_calls : []).flatMap((c) => {
        const call = object(c);
        const fn = object(call?.function) ?? object(call?.custom);
        return toolCallPart(call?.id, fn?.name, fn?.arguments ?? fn?.input);
      });
      return message(roleOf(role), [...contentParts(item.content), ...calls]);
    }),
  );
}

/** The model's text and requested tool calls in a raw provider response or a `ModelResponse`. */
function callOutput(raw: Record<string, unknown> | undefined): CallContent {
  const chat = object(object((Array.isArray(raw?.choices) ? raw.choices : [])[0])?.message);
  const answer = [
    typeof chat?.content === 'string' ? chat.content : '',
    ...(Array.isArray(raw?.output) ? raw.output : [])
      .map(object)
      .flatMap((item) =>
        text(item?.type) === 'message' && Array.isArray(item?.content)
          ? item.content.map((c) =>
              text(object(c)?.type) === 'output_text' ? object(c)?.text : '',
            )
          : [],
      ),
  ]
    .filter((part) => typeof part === 'string')
    .join('');
  const calls = rawToolCalls(raw).flatMap((call): GenAiToolCall[] =>
    call.name
      ? [
          {
            ...toolCallId(call.id),
            name: call.name,
            ...(call.args === undefined ? {} : { arguments: call.args }),
          },
        ]
      : [],
  );
  return {
    outputText: answer || undefined,
    outputToolCalls: calls.length ? calls : undefined,
  };
}

/** The agent's own prompt, which a Responses request carries outside its input items. */
function agentPrompt(run: RunTracking): GenAiMessage[] {
  const agent = run.currentAgent;
  if (run.inputFiltered || typeof agent.instructions !== 'string' || agent.prompt) return [];
  return messages([message('system', textPart(agent.instructions))]);
}

/** The agent whose run items came from this response (matched by item or call ID). */
function responseAgent(
  response: Record<string, unknown>,
  items: ReadonlyArray<unknown>,
): AnyAgent | undefined {
  const output = Array.isArray(response.output) ? response.output : [];
  const ids = new Set(
    output.flatMap((value) => {
      const item = object(value);
      return [text(item?.id), text(item?.callId)].filter((id): id is string => id !== undefined);
    }),
  );
  for (const value of items) {
    const item = object(value);
    const raw = object(item?.rawItem);
    if (output.includes(raw) || [text(raw?.id), text(raw?.callId)].some((id) => id && ids.has(id)))
      return object(item?.agent) as AnyAgent | undefined;
  }
  return undefined;
}

/** A stream's ModelResponse is rebuilt by the SDK; use only fields retained by its parser. */
function responseKey(response: Record<string, unknown>): string {
  const id = text(response.responseId ?? response.id);
  const output = (Array.isArray(response.output) ? response.output : []).map((value) => {
    const item = object(value);
    return [text(item?.id), text(item?.callId), text(item?.type), text(item?.role)];
  });
  // Usage and normalized content disambiguate reused item IDs and FAKE_ID/empty adapter turns.
  // Ignore provider metadata and unknown content fields that the SDK's stream parser can strip.
  return JSON.stringify([
    id === 'FAKE_ID' ? undefined : id,
    output,
    callOutput(response),
    usageFields(object(response.usage)),
  ]);
}

/** Records each top-level model response once (repeated response IDs are dropped by the core). */
function recordResponses(
  interaction: Interaction,
  run: RunTracking,
  responses: ReadonlyArray<unknown>,
  items: ReadonlyArray<unknown>,
): void {
  // A response with no run items of its own (an empty turn) belongs to the agent before it.
  let agent = run.startingAgent;
  const segment = responses.slice(run.responsesAtStart);
  // Every response observed: response order is call order, even when the SDK rewrote an output
  // (a tripped output guardrail empties it). Keys only align a run with unobserved calls.
  const positional = segment.length === run.calls.length;
  const remaining = [...run.calls];
  for (const [position, value] of segment.entries()) {
    const response = object(value) ?? {};
    const provider = object(response.providerData);
    let call: ModelCall | undefined;
    if (positional) call = run.calls[position];
    else {
      const key = observeSafely(run.runner, 'response matching', () => responseKey(response));
      const index =
        key === undefined ? -1 : remaining.findIndex((candidate) => candidate.responseKey === key);
      call = index < 0 ? undefined : remaining.splice(index, 1)[0];
    }
    agent = call?.agent ?? responseAgent(response, items) ?? agent;
    const agentName = agent.name;
    const usage = object(response.usage);
    const adapter = call?.recorded ?? false;
    const model =
      adapter && call
        ? adapterModel(call, response)
        : (configuredModel(agent, run.runner) ?? text(provider?.model));
    // Adapter invocations already recorded their responses, independent of tracing and IDs. A call
    // made under an interaction the app activated inside the run was recorded there.
    if (!adapter && !scopedResponse(run, text(response.responseId)))
      recordInteractionCall(interaction, {
        integration: INTEGRATION,
        provider: run.provider,
        model,
        ...usageFields(usage),
        ...billing(provider),
        responseId: text(response.responseId),
        finishReason: finishReason(provider),
        usageKnown: usage !== undefined,
        agentName,
        ...(interaction.capturesCallContent ? callOutput(response) : {}),
      });
    const tools = (Array.isArray(response.output) ? response.output : [])
      .map(object)
      .filter((item): item is Record<string, unknown> => isToolCall(text(item?.type)));
    if (tools.length)
      interaction.recordToolCall(
        tools.length,
        tools.map((item) => ({
          id: text(item.callId) ?? text(item.id),
          name: toolName(item),
          args: parseToolValue(item.arguments ?? item.input),
          agentName,
        })),
      );
  }
}

/**
 * The model responses and items a failed run produced before it raised. `@openai/agents` exposes
 * them only on the error's RunState's private fields, so a shape change skips them quietly.
 */
function partialState(
  error: unknown,
  fallback?: () => { items: readonly unknown[]; responses: readonly unknown[] },
): { items: readonly unknown[]; responses: readonly unknown[] } {
  const state = error instanceof AgentsError ? object(error.state) : undefined;
  // An error without a RunState (a provider error): the streamed result still holds the run's state.
  if (!state && fallback) return fallback();
  return {
    items: Array.isArray(state?._generatedItems) ? state._generatedItems : [],
    responses: Array.isArray(state?._modelResponses) ? state._modelResponses : [],
  };
}

function outcome(error: unknown): { status: ResponseStatus; errorType: string } {
  if (GUARDRAIL_ERRORS.some((type) => error instanceof type))
    return { status: 'error', errorType: 'guardrail_trip' };
  return answerEnd(error);
}

/**
 * Whether the run raised while a model call was in flight: the trace processor saw its last
 * top-level model call fail. Without model spans (tracing disabled, a custom model), an error the
 * Agents SDK did not raise itself, a model timeout, or a response that failed after it started.
 */
function inFlight(run: RunTracking, error: unknown): boolean {
  if (run.modelSpans) return run.failedCall !== undefined;
  return (
    !(error instanceof AgentsError) ||
    error instanceof ModelTimeoutError ||
    object(error)?.responseStarted === true
  );
}

/**
 * Records the model call a run failed in flight, unless a wrapped OpenAI client already recorded
 * that error, and marks the error so the answer keeps the call's error_type.
 */
function recordFailedCall(interaction: Interaction, run: RunTracking, error: unknown): void {
  if (wasRecorded(error) || !inFlight(run, error)) return;
  const errorType = errorTypeForError(error);
  markRecorded(error, errorType);
  recordInteractionCall(interaction, {
    integration: INTEGRATION,
    provider: run.provider,
    model: run.failedModel ?? configuredModel(run.currentAgent, run.runner),
    // usage the call reported before it failed, kept unpriced
    ...usageFields(run.failedCall?.usage ?? run.streamUsage),
    // the same response a wrapped client already recorded is dropped by its ID
    responseId: run.failedCall?.responseId ?? run.streamResponseId,
    startedAt: run.failedCall?.startedAt,
    endedAt: run.failedCall?.endedAt,
    errorType,
    usageKnown: false,
    agentName: run.currentAgent.name,
    ...run.failedCall?.content,
  });
}

/** Without RunState, use context usage only when no native calls were recorded, subtracting adapters.
 * Handoffs and multiple requests stay unpriced because their models/agents cannot be distinguished. */
function recordContextUsage(interaction: Interaction, run: RunTracking): void {
  const usage = object(run.context?.usage);
  const start = run.contextStart;
  const adapters = run.calls.filter((call) => call.adapter);
  if (!usage || !start || interaction.callCount > run.callsAtStart + adapters.length) return;
  const now = usageFields(usage);
  const requests = num(usage.requests) - start.requests - adapters.length;
  if (requests <= 0) return;
  const recorded = adapters.map((call) => usageFields(call.usage));
  const adapterInput = recorded.reduce((sum, value) => sum + value.inputTokens, 0);
  const adapterOutput = recorded.reduce((sum, value) => sum + value.outputTokens, 0);
  const adapterCached = recorded.reduce((sum, value) => sum + value.cachedInputTokens, 0);
  const adapterReasoning = recorded.reduce((sum, value) => sum + (value.reasoningTokens ?? 0), 0);
  const reasoning =
    now.reasoningTokens === undefined
      ? {}
      : { reasoningTokens: now.reasoningTokens - (start.reasoningTokens ?? 0) - adapterReasoning };
  recordInteractionCall(interaction, {
    integration: INTEGRATION,
    provider: run.provider,
    model: run.handedOff ? undefined : configuredModel(run.currentAgent, run.runner),
    inputTokens: now.inputTokens - start.inputTokens - adapterInput,
    outputTokens: now.outputTokens - start.outputTokens - adapterOutput,
    ...reasoning,
    cachedInputTokens: now.cachedInputTokens - start.cachedInputTokens - adapterCached,
    callCount: requests,
    // Several requests summed are not one request's size: priced as one, they could cross a
    // long-context threshold none of them did. Their tokens and count stay; the cost is unknown.
    usageKnown: requests === 1,
    agentName: run.handedOff ? undefined : run.currentAgent.name,
  });
}

/**
 * The MCP server an MCP tool's invoke set on its function span: `{ server }` at runtime, though
 * typed `mcp_data?: string`. The span is still current when `agent_tool_end` fires.
 */
function spanMcpServer(span: Span<SpanData> | null): string | undefined {
  if (span?.spanData.type !== 'function') return undefined;
  const data: unknown = span.spanData.mcp_data;
  return text(data) ?? text(object(data)?.server);
}

const WHERE = 'openai-agents';

const trackedRunners = new WeakSet<Runner>();

/** Runner lifecycle listeners: the active agent, and each local tool's duration and outcome. */
function listen(runner: Runner): void {
  if (trackedRunners.has(runner)) return;
  trackedRunners.add(runner);
  const active = () => {
    const interaction = currentInteraction();
    const run = runs.getStore();
    // A plain run on the same runner, started inside the run, is not the run.
    return interaction &&
      run?.runner === runner &&
      !run.finished &&
      !interaction.ended &&
      plainRuns.getStore()?.run !== run
      ? { interaction, run }
      : undefined;
  };
  runner.on('agent_start', (context, agent) =>
    safe(() => {
      const tracked = active();
      if (!tracked) return;
      if (tracked.run.currentAgent !== agent) tracked.run.handedOff = true;
      tracked.run.currentAgent = agent as AnyAgent;
      if (typeof agent.model === 'object') observeModel(agent.model, tracked.run);
      if (typeof runner.config.model === 'object') observeModel(runner.config.model, tracked.run);
      if (tracked.run.context) return;
      // A resumed run's context already holds earlier runs' usage: only what this run adds counts.
      tracked.run.context = context as { usage?: unknown };
      const usage = object(context.usage);
      tracked.run.contextStart = { requests: num(usage?.requests), ...usageFields(usage) };
    }, WHERE),
  );
  runner.on('agent_tool_start', (_context, agent, _tool, details) =>
    safe(() => {
      const tracked = active();
      const call = object(details?.toolCall);
      const id = text(call?.callId) ?? text(call?.id);
      if (!tracked || !id || !call) return;
      tracked.interaction.recordToolCall(1, [
        {
          id,
          name: toolName(call),
          args: parseToolValue(call.arguments ?? call.input),
          agentName: agent.name,
        },
      ]);
      tracked.run.toolStarts.set(id, performance.now());
    }),
  );
  runner.on('agent_tool_end', (_context, _agent, _tool, result, details) =>
    safe(() => {
      const tracked = active();
      const call = object(details?.toolCall);
      const id = text(call?.callId) ?? text(call?.id);
      if (!tracked || !id) return;
      // Before the result, so the settled call already carries its server.
      const mcpServer = spanMcpServer(getCurrentSpan());
      if (mcpServer) tracked.interaction.recordToolCall(1, [{ id, mcpServer }]);
      const started = tracked.run.toolStarts.get(id);
      tracked.run.toolStarts.delete(id);
      tracked.interaction.recordToolResult(
        id,
        toolResultOutcome(
          {
            error: typeof result === 'string' && result.startsWith(TOOL_ERROR_PREFIX),
            durationMs: started === undefined ? undefined : performance.now() - started,
            result,
          },
          { parseResult: true },
        ),
      );
    }),
  );
}

interface SpanNode {
  sdkSpan?: Span<SpanData>;
  detach?: (() => void) | undefined;
  traceId?: string;
  span?: IntegrationSpan | undefined;
  parentId: string | null;
  type: string;
  agentName: string | undefined;
  interaction: Interaction | undefined;
  run?: RunTracking | undefined;
  call?: ModelCall | undefined;
  /** Started inside joinInteraction, outside any tracked run. */
  joined?: boolean | undefined;
  /** Started inside a tracked run under an interaction the app activated there: not the run's own. */
  scoped?: boolean | undefined;
  /** App listener work can outlive the run and its trace. */
  listener?: boolean | undefined;
  /** Started by the app in the tracked run's own callback, not by the runner's model call. */
  appCall?: boolean | undefined;
  /** A model call of this span's own run reported its token usage. */
  callUsage?: boolean;
}

// Processors are awaited sequentially by Agents, so their callbacks cannot capture
// start provenance themselves. Observe the public synchronous start boundary. Weak
// keys retain no span/content, and reference counting restores the method on shutdown.
const SPAN_START_CAPTURE = Symbol.for('@rudderstack/ai.agents.span-start-capture');
interface StartOwner {
  interaction: Interaction | undefined;
  /** See {@link SpanNode.scoped}. */
  scoped?: boolean | undefined;
  listener?: boolean | undefined;
}
interface StartCapture {
  owners: WeakMap<Span<SpanData>, StartOwner>;
  users: number;
  prototypes: Map<
    typeof Span.prototype,
    {
      original: typeof Span.prototype.start;
      wrapped: typeof Span.prototype.start;
      descriptor: PropertyDescriptor | undefined;
    }
  >;
  retained: Set<object> | undefined;
  setDescriptor: PropertyDescriptor | undefined;
  originalSet: ReturnType<typeof getGlobalTraceProvider>['setProcessors'];
  wrappedSet: ReturnType<typeof getGlobalTraceProvider>['setProcessors'];
  createDescriptor: PropertyDescriptor | undefined;
  originalCreate: ReturnType<typeof getGlobalTraceProvider>['createSpan'];
  wrappedCreate: ReturnType<typeof getGlobalTraceProvider>['createSpan'];
}
function observeSpanStarts(): { capture: StartCapture; release: () => void } {
  // ESM and CommonJS can share a provider while exporting different Span classes.
  const provider = getGlobalTraceProvider() as ReturnType<typeof getGlobalTraceProvider> & {
    [SPAN_START_CAPTURE]?: StartCapture;
  };
  let capture = provider[SPAN_START_CAPTURE];
  if (!capture) {
    const owners = new WeakMap<Span<SpanData>, StartOwner>();
    const prototypes = new Map<
      typeof Span.prototype,
      {
        original: typeof Span.prototype.start;
        wrapped: typeof Span.prototype.start;
        descriptor: PropertyDescriptor | undefined;
      }
    >();
    const observe = (prototype: typeof Span.prototype) => {
      if (prototypes.has(prototype)) return;
      // Preserve the receiver when forwarding to the library method below.
      // eslint-disable-next-line @typescript-eslint/unbound-method
      const original = prototype.start;
      const wrapped: typeof original = function (this: Span<SpanData>) {
        safe(() => {
          if (!this.startedAt && !owners.has(this)) {
            const run = owningRun();
            owners.set(this, {
              interaction: run ? run.interaction : currentInteraction(),
              scoped: explicitlyScoped(),
              listener: listeners.getStore(),
            });
          }
        }, WHERE);
        return original.call(this);
      };
      prototypes.set(prototype, {
        original,
        wrapped,
        descriptor: Object.getOwnPropertyDescriptor(prototype, 'start'),
      });
      prototype.start = wrapped;
    };
    observe(Span.prototype);
    // eslint-disable-next-line @typescript-eslint/unbound-method
    const originalCreate = provider.createSpan;
    const wrappedCreate = function (
      this: ReturnType<typeof getGlobalTraceProvider>,
      ...args: Parameters<typeof originalCreate>
    ) {
      const span = originalCreate.apply(this, args);
      if (span.spanId !== 'no-op')
        safe(() => observe(Object.getPrototypeOf(span) as typeof Span.prototype), WHERE);
      return span;
    } as typeof originalCreate;
    // Agents shuts down every old processor, including ones retained in the new list.
    // Keep their start observers alive across that synchronous replacement.
    // eslint-disable-next-line @typescript-eslint/unbound-method
    const originalSet = provider.setProcessors;
    const wrappedSet: typeof originalSet = function (
      this: ReturnType<typeof getGlobalTraceProvider>,
      processors,
    ) {
      const current = provider[SPAN_START_CAPTURE];
      if (!current) return originalSet.call(this, processors);
      const previous = current.retained;
      current.retained = new Set(processors);
      try {
        return originalSet.call(this, processors);
      } finally {
        current.retained = previous;
      }
    };
    capture = {
      originalSet,
      wrappedSet,
      retained: undefined,
      setDescriptor: Object.getOwnPropertyDescriptor(provider, 'setProcessors'),
      owners,
      prototypes,
      originalCreate,
      wrappedCreate,
      createDescriptor: Object.getOwnPropertyDescriptor(provider, 'createSpan'),
      users: 0,
    };
    Object.defineProperty(provider, SPAN_START_CAPTURE, { value: capture, configurable: true });
    provider.createSpan = wrappedCreate;
    provider.setProcessors = wrappedSet;
  }
  capture.users++;
  const shared = capture;
  let released = false;
  return {
    capture,
    release() {
      if (released) return;
      released = true;
      if (--shared.users === 0) {
        if (provider.createSpan === shared.wrappedCreate) {
          if (shared.createDescriptor)
            Object.defineProperty(provider, 'createSpan', shared.createDescriptor);
          else Reflect.deleteProperty(provider, 'createSpan');
        }
        for (const [prototype, { wrapped, descriptor }] of shared.prototypes)
          if (prototype.start === wrapped) {
            if (descriptor) Object.defineProperty(prototype, 'start', descriptor);
            else Reflect.deleteProperty(prototype, 'start');
          }
        if (provider.setProcessors === shared.wrappedSet) {
          if (shared.setDescriptor)
            Object.defineProperty(provider, 'setProcessors', shared.setDescriptor);
          else Reflect.deleteProperty(provider, 'setProcessors');
        }
        shared.prototypes.clear();
        Reflect.deleteProperty(provider, SPAN_START_CAPTURE);
      }
    },
  };
}

/**
 * Records each model call as its span ends, so calls made before a failure and calls of nested runs
 * (agents used as tools, which never reach the parent's RunResult) are counted. The RunResult then
 * fills in calls whose spans carried no usage; the core drops a response ID it already has.
 * AI SDK adapter calls use the resolved model invocation as their source; their spans supply
 * metadata only. A failed top-level call is recorded from the run error, for its error type.
 * Registered process-wide by the run helpers; needs Agents SDK tracing enabled (the default).
 */
export class RudderStackAgentsTraceProcessor implements TracingProcessor {
  readonly #startCapture = observeSpanStarts();
  #stopped = false;

  /** @internal A removed processor is replaced by the registration helper. */
  get stopped(): boolean {
    return this.#stopped;
  }

  readonly #spans = new BoundedMap<string, SpanNode>('openai-agents.spans');
  readonly #traces = new BoundedMap<string, Set<string>>('openai-agents.traces');
  readonly #ids = new BoundedMap<
    string,
    {
      id: string;
      interaction: Interaction | undefined;
      span?: IntegrationSpan;
      parentId?: string | null;
      startParent?: {
        ctx: { traceId: string; spanId: string; ended: boolean };
        interactionId?: string | undefined;
      };
    }
  >('openai-agents.spanIds');
  readonly #traceParents = new BoundedMap<
    string,
    { ctx: { traceId: string; spanId: string; ended: boolean }; interactionId?: string | undefined }
  >('openai-agents.traceParents');
  readonly #retired = new WeakSet<Span<SpanData>>();
  readonly #activeTraces = new BoundedSet<string>('openai-agents.activeTraces');
  readonly #pendingEnds = new BoundedMap<string, Span<SpanData>>('openai-agents.pendingEnds');
  readonly #endedTraces = new BoundedSet<string>('openai-agents.endedTraces');
  readonly #interactions = new BoundedMap<string, Interaction>('openai-agents.interactions');

  /** @internal Bounded reservations retained for delayed SDK callbacks. */
  get reservedIds(): number {
    return this.#ids.size;
  }
  readonly #resolve = () => {
    if (this.#stopped) return undefined;
    const current = getCurrentSpan();
    if (!current || current.spanId === 'no-op') return undefined;
    // Other SDK processors may await before forwarding onSpanStart. Resolve the
    // active SDK span synchronously so an immediately invoked wrapper can join it.
    if (!this.#spans.has(current.spanId)) {
      void this.#onSpanStartWithSpans(current as Span<SpanData>, currentInteraction());
    }
    return this.#spans.get(current.spanId)?.span?.ctx;
  };

  /** @internal Bind lazily for wrappers even when SDK processors dispatch asynchronously. */
  enableSpanContext(): void {
    if (this.#stopped) return;
    if (state.config.emitSpans) state.integrationSpanResolvers.add(this.#resolve);
  }

  /** @internal End callbacks awaiting their authoritative start scope. */
  get pendingEndCount(): number {
    return this.#pendingEnds.size;
  }

  /** @internal Entries held, for tests. */
  get sizes(): { spans: number; traces: number } {
    return { spans: this.#spans.size, traces: this.#traces.size };
  }

  onTraceStart(trace: { traceId: string }): Promise<void> {
    if (this.#stopped) return Promise.resolve();
    if (state.config.emitSpans)
      safe(() => {
        // Register before the trace body starts, even if every span start is delayed.
        this.#activeTraces.add(trace.traceId);
        state.integrationSpanResolvers.add(this.#resolve);
        const parent = state.spanStore.getStore();
        if (parent)
          this.#traceParents.set(trace.traceId, {
            ctx: { traceId: parent.traceId, spanId: parent.spanId, ended: true },
            interactionId: parent.interactionId,
          });
      }, WHERE);
    return Promise.resolve();
  }
  onTraceEnd(trace: { traceId: string }): Promise<void> {
    if (this.#stopped) return Promise.resolve();
    if (
      !state.config.emitSpans &&
      !this.#pendingEnds.size &&
      !this.#activeTraces.has(trace.traceId)
    ) {
      safe(() => {
        const ids = this.#traces.get(trace.traceId);
        for (const id of ids ?? []) {
          const node = this.#spans.get(id);
          if (node?.listener && !node.sdkSpan?.endedAt) continue;
          if (node?.listener && node.sdkSpan) this.#record(node.sdkSpan);
          this.#spans.delete(id);
          ids?.delete(id);
        }
        if (!ids?.size) this.#traces.delete(trace.traceId);
        this.#endedTraces.add(trace.traceId);
      }, WHERE);
      return Promise.resolve();
    }
    return this.#onTraceEndWithSpans(trace);
  }
  onSpanStart(span: Span<SpanData>): Promise<void> {
    if (this.#stopped || this.#retired.has(span)) return Promise.resolve();
    if (!state.config.emitSpans) {
      safe(() => {
        if (span.type === 'trace.span' && !this.#startCapture.capture.owners.has(span)) return;
        // Work of a tracked run counts for that run, even inside joinInteraction, except a plain run
        // started there; an interaction the app activated inside the run owns work started in it.
        const origin = this.#startCapture.capture.owners.get(span);
        const run = owningRun();
        const interaction =
          origin?.interaction ?? (run ? run.interaction : state.interactionStore.getStore());
        const scoped = origin?.scoped ?? explicitlyScoped();
        const call = scoped ? undefined : modelCalls.getStore();
        if (call?.adapter && span.spanData.type === 'generation') call.span = span;
        this.#spans.set(span.spanId, {
          sdkSpan: span,
          parentId: span.parentId,
          type: span.spanData.type,
          agentName: span.spanData.type === 'agent' ? span.spanData.name : undefined,
          interaction: interaction && runs.getStore() ? interaction : undefined,
          run: runs.getStore(),
          call,
          scoped,
          listener: origin?.listener ?? listeners.getStore(),
        });
        this.#modelCallStarted(span);
        const ids =
          this.#traces.get(span.traceId) ?? new BoundedSet<string>('openai-agents.traceSpans');
        ids.add(span.spanId);
        this.#traces.set(span.traceId, ids);
      });
      return Promise.resolve();
    }
    // Genuine start callbacks retain their physical start scope, even when a JSON
    // continuation has replaced that scope while another processor awaited.
    return this.#onSpanStartWithSpans(span, state.interactionStore.getStore());
  }
  onSpanEnd(span: Span<SpanData>): Promise<void> {
    if (this.#stopped || this.#retired.has(span)) return Promise.resolve();
    if (!state.config.emitSpans) {
      safe(() => {
        this.#record(span);
        if (this.#endedTraces.has(span.traceId)) {
          this.#spans.delete(span.spanId);
          this.#traces.get(span.traceId)?.delete(span.spanId);
          if (!this.#traces.get(span.traceId)?.size) this.#traces.delete(span.traceId);
        }
      });
      return Promise.resolve();
    }
    return this.#onSpanEndWithSpans(span);
  }
  shutdown(): Promise<void> {
    if (!this.#startCapture.capture.retained?.has(this)) {
      this.#stopped = true;
      this.#startCapture.release();
    }
    if (
      !state.config.emitSpans &&
      !this.#pendingEnds.size &&
      !this.#activeTraces.size &&
      !this.#ids.size
    ) {
      this.#spans.clear();
      this.#traces.clear();
      return Promise.resolve();
    }
    return this.#shutdownWithSpans();
  }
  forceFlush(): Promise<void> {
    return Promise.resolve();
  }

  #onTraceEndWithSpans(trace: { traceId: string }): Promise<void> {
    safe(() => {
      this.#activeTraces.delete(trace.traceId);
      this.#traceParents.delete(trace.traceId);
      for (const [id, span] of this.#pendingEnds)
        if (span.traceId === trace.traceId) this.#pendingEnds.delete(id);
      for (const id of this.#traces.get(trace.traceId) ?? []) {
        const node = this.#spans.get(id);
        // Independent provider work launched by a listener settles under its original scope,
        // even after the run closes its trace. Maps remain bounded if that work never settles.
        if (node?.listener && !node.sdkSpan?.endedAt) continue;
        if (node?.listener && node.sdkSpan) this.#record(node.sdkSpan);
        if (node?.sdkSpan?.endedAt) this.#recordIntegrationSpan(node.sdkSpan);
        else node?.span?.end('cancelled');
        node?.detach?.();
        if (node?.sdkSpan) this.#retired.add(node.sdkSpan);
        this.#spans.delete(id);
        this.#traces.get(trace.traceId)?.delete(id);
      }
      if (!this.#spans.size && !this.#activeTraces.size)
        state.integrationSpanResolvers.delete(this.#resolve);
      if (!this.#traces.get(trace.traceId)?.size) this.#traces.delete(trace.traceId);
      // Late callbacks reuse the reserved IDs and destination until bounded eviction.
      this.#endedTraces.add(trace.traceId);
    }, WHERE);
    return Promise.resolve();
  }
  #onSpanStartWithSpans(
    span: Span<SpanData>,
    startedInteraction: Interaction | undefined,
  ): Promise<void> {
    safe(() => {
      if (this.#stopped || this.#retired.has(span)) return;
      const origin = this.#startCapture.capture.owners.get(span);
      // Public replay bypasses start(). Its callback scope cannot establish ownership;
      // an end waits boundedly for an authoritative start, or is dropped on cleanup.
      if (!origin && span.type === 'trace.span') return;
      if (this.#spans.has(span.spanId)) return;
      if (origin) startedInteraction = origin.interaction;
      const reserved = this.#ids.get(`${span.traceId}:${span.spanId}`);
      if (reserved?.span?.ctx.ended) return;
      // Work of a tracked run counts for that run, unless the app activated an interaction inside
      // it (that one owns its work). Other spans started inside joinInteraction (a plain run's
      // too) count there, without moving their trace's owner.
      const runInteraction = owningRun()?.interaction;
      const scoped = origin?.scoped ?? explicitlyScoped();
      const scope = state.joinStore.getStore();
      const joined = scope?.interaction;
      const joins =
        !reserved?.interaction &&
        !runInteraction &&
        joined !== undefined &&
        startedInteraction === joined &&
        !joined.ended;
      // The trace keeps its owner: a joined span seen first takes the interaction it was entered from.
      const traceOwner = this.#interactions.get(span.traceId) ?? (joins ? scope?.outer : undefined);
      const interaction = joins
        ? joined
        : origin
          ? startedInteraction
          : (reserved?.interaction ?? runInteraction ?? startedInteraction ?? traceOwner);
      const owner = joins ? traceOwner : interaction;
      if (owner) this.#interactions.set(span.traceId, owner);
      const call = scoped ? undefined : modelCalls.getStore();
      if (call?.adapter && span.spanData.type === 'generation') call.span = span;
      this.#spans.set(span.spanId, {
        sdkSpan: span,
        traceId: span.traceId,
        parentId: span.parentId,
        type: span.spanData.type,
        agentName: span.spanData.type === 'agent' ? span.spanData.name : undefined,
        interaction,
        run: runs.getStore(),
        call,
        appCall: appCalls.getStore(),
        joined: joins,
        scoped,
        listener: origin?.listener ?? listeners.getStore(),
      });
      const data = span.spanData;
      const operation =
        data.type === 'generation' || data.type === 'response'
          ? 'chat'
          : data.type === 'function'
            ? 'execute_tool'
            : 'invoke_agent';
      const attrs = data as unknown as Record<string, unknown>;
      const node = this.#spans.get(span.spanId);
      if (!node) return;
      // Preserve the complete SDK tree, including task/turn/custom and guardrail nodes.
      if (interaction)
        node.span = beginIntegrationSpan(
          interaction,
          text(attrs.name) ?? text(attrs.to_agent) ?? data.type,
          operation,
          span.parentId
            ? (this.#spans.get(span.parentId)?.span ?? null)
            : reserved?.startParent?.interactionId === interaction.id
              ? reserved.startParent
              : undefined,
          {
            'gen_ai.request.model': text(attrs.model),
            'gen_ai.provider.name':
              operation === 'chat' ? (runs.getStore()?.provider ?? 'openai') : undefined,
            'gen_ai.tool.name': data.type === 'function' ? text(attrs.name) : undefined,
            'gen_ai.agent.name': data.type === 'agent' ? text(attrs.name) : undefined,
            ...(interaction.capturesSpanContent && attrs.input !== undefined
              ? { 'gen_ai.input.messages': attrs.input }
              : {}),
          },
          span.startedAt ? Date.parse(span.startedAt) : Date.now(),
          true,
        );
      if (node.span) {
        // Reserve W3C IDs by SDK trace/span identity. A late parent's start uses
        // the same ID, so lazy descendants never fall back to the active span.
        const key = `${span.traceId}:${span.spanId}`;
        // A model span joined to an OTel span keeps that span's ID. A child that started first
        // reserved another one: point the reservation, and children not yet sent, at the OTel ID.
        if (node.span.ctx.otelReplaced) {
          const reserved = this.#ids.get(key);
          if (reserved) {
            // Reservations outlive finished nodes, so a sent child's link survives trace cleanup.
            const sentChild = [...this.#ids.entries()].some(
              ([childKey, child]) =>
                childKey.startsWith(`${span.traceId}:`) &&
                child.parentId === span.spanId &&
                child.span?.ctx.sent,
            );
            if (sentChild) {
              node.span.ctx.parentSpanId = node.span.ctx.spanId;
              node.span.ctx.spanId = reserved.id;
              if (node.span.ctx.otelReplacement) node.span.ctx.otelReplacement.replaced = false;
              node.span.ctx.otelReplaced = false;
              node.span.ctx.otelReplacement = undefined;
            } else {
              for (const child of this.#spans.values())
                if (child.traceId === span.traceId && child.parentId === span.spanId && child.span)
                  child.span.ctx.parentSpanId = node.span.ctx.spanId;
              reserved.id = node.span.ctx.spanId;
            }
          } else this.#ids.set(key, { id: node.span.ctx.spanId, interaction });
        } else node.span.ctx.spanId = this.#spanId(span.traceId, span.spanId, interaction);
        const reservation = this.#ids.get(key);
        if (reservation) {
          reservation.span = node.span;
          reservation.parentId = span.parentId;
        }
        // An adopted OTel identity takes precedence over the unseen framework parent's trace.
        if (
          joins &&
          traceOwner &&
          span.parentId &&
          !this.#spans.get(span.parentId)?.span &&
          !node.span.ctx.otelReplaced
        )
          node.span.ctx.traceId = traceOwner.sdkTraceId;
        // A delayed end callback can follow interaction end; inspect SDK completion first.
        node.span.detachFromInteraction();
        node.detach = interaction?.beforeEnd(() => {
          if (span.endedAt) this.#recordIntegrationSpan(span);
          else node.span?.end('cancelled');
        });
        // Framework roots retain the active SDK parent captured at start. A model span joined to
        // an OTel span keeps the adopted parent. A
        // joined span never decides its not-yet-seen parent's interaction.
        if (span.parentId && !node.span.ctx.otelReplaced)
          node.span.ctx.parentSpanId = this.#spanId(
            span.traceId,
            span.parentId,
            node.joined ? undefined : interaction,
          );
        for (const child of this.#spans.values())
          if (child.traceId === span.traceId && child.parentId === span.spanId && child.span)
            child.span.ctx.parent = node.span.ctx;
      }
      state.integrationSpanResolvers.add(this.#resolve);
      this.#modelCallStarted(span);
      const ids =
        this.#traces.get(span.traceId) ?? new BoundedSet<string>('openai-agents.traceSpans');
      ids.add(span.spanId);
      this.#traces.set(span.traceId, ids);
      if (
        this.#pendingEnds.delete(span.spanId) ||
        (this.#endedTraces.has(span.traceId) && span.endedAt)
      )
        void this.#onSpanEndWithSpans(span);
    });
    return Promise.resolve();
  }
  #onSpanEndWithSpans(span: Span<SpanData>): Promise<void> {
    safe(() => {
      // End callbacks run independently of start callbacks. Their ambient scope cannot
      // establish ownership (even the trace owner may differ from a joined span's owner).
      if (!this.#spans.has(span.spanId)) {
        if (!this.#endedTraces.has(span.traceId)) {
          this.#pendingEnds.set(span.spanId, span);
          // A root's SDK parent was present at trace start. Preserve only its IDs;
          // it never determines this span's interaction or capture policy.
          const parent = !span.parentId ? this.#traceParents.get(span.traceId) : undefined;
          if (parent) {
            this.#spanId(span.traceId, span.spanId);
            const reserved = this.#ids.get(`${span.traceId}:${span.spanId}`);
            if (reserved) reserved.startParent = parent;
          }
        }
        return;
      }
      this.#recordIntegrationSpan(span);
      this.#record(span);
      if (this.#endedTraces.has(span.traceId)) {
        this.#spans.delete(span.spanId);
        this.#traces.get(span.traceId)?.delete(span.spanId);
        if (!this.#traces.get(span.traceId)?.size) this.#traces.delete(span.traceId);
        if (!this.#spans.size && !this.#activeTraces.size)
          state.integrationSpanResolvers.delete(this.#resolve);
      }
    });
    return Promise.resolve();
  }
  #shutdownWithSpans(): Promise<void> {
    for (const node of this.#spans.values()) {
      node.span?.end('cancelled');
      node.detach?.();
      if (node.sdkSpan) this.#retired.add(node.sdkSpan);
    }
    state.integrationSpanResolvers.delete(this.#resolve);
    this.#spans.clear();
    this.#traces.clear();
    this.#ids.clear();
    this.#pendingEnds.clear();
    this.#traceParents.clear();
    this.#activeTraces.clear();
    this.#endedTraces.clear();
    this.#interactions.clear();
    return Promise.resolve();
  }

  #spanId(traceId: string, spanId: string, interaction?: Interaction): string {
    const key = `${traceId}:${spanId}`;
    let reserved = this.#ids.get(key);
    if (!reserved) {
      reserved = { id: randomId(8), interaction };
      this.#ids.set(key, reserved);
    }
    return reserved.id;
  }

  #recordIntegrationSpan(span: Span<SpanData>): void {
    const node = this.#spans.get(span.spanId);
    if (!node?.span) return;
    const data = span.spanData as unknown as Record<string, unknown>;
    const raw =
      data.type === 'response' ? object(data._response) : object((data.output as unknown[])?.[0]);
    let usage = object(raw?.usage) ?? object(data.usage);
    // Task and turn spans carry totals that include sub-agents. They repeat what their run's model
    // calls reported, and are kept only when none did (without sensitive trace data, for example).
    if (data.type === 'generation' || data.type === 'response') {
      let above = usage && !node.appCall ? this.#spans.get(node.parentId ?? '') : undefined;
      // Stop at a tool call or guardrail, or once the run's own task span is marked: a nested run's
      // usage says nothing about its parent's own calls.
      while (
        above &&
        !['function', 'guardrail'].includes(above.type) &&
        !above.callUsage &&
        !(node.scoped && !above.scoped)
      ) {
        above.callUsage = true;
        if (above.type === 'task') break;
        above = this.#spans.get(above.parentId ?? '');
      }
    } else if (node.callUsage) usage = undefined;
    node.span.setAttributes({
      ...(usage
        ? {
            'gen_ai.usage.input_tokens': usageFields(usage).inputTokens,
            'gen_ai.usage.output_tokens': usageFields(usage).outputTokens,
          }
        : {}),
      'gen_ai.response.model': text(raw?.model),
      'gen_ai.response.id': text(raw?.id) ?? text(data.response_id),
      ...(node.interaction?.capturesSpanContent
        ? {
            'gen_ai.input.messages': data._input ?? data.input,
            'gen_ai.output.messages': data._response ?? data.output,
          }
        : {}),
    });
    const toolFailed =
      data.type === 'function' &&
      typeof data.output === 'string' &&
      data.output.startsWith(TOOL_ERROR_PREFIX);
    node.detach?.();
    node.span.end(
      readField(() => span.error?.message) ??
        (span.error ? 'error' : toolFailed ? 'tool_error' : undefined),
      span.endedAt ? Date.parse(span.endedAt) : undefined,
    );
  }

  /** A function span among the ancestors: a nested run's call (an agent used as a tool). */
  #nested(parentId: string | null): boolean {
    for (let id = parentId; id; id = this.#spans.get(id)?.parentId ?? null)
      if (this.#spans.get(id)?.type === 'function') return true;
    return false;
  }

  /** A top-level model call starts: the run's earlier failed call, if any, was not its last. */
  #modelCallStarted(span: Span<SpanData>): void {
    const type = span.spanData.type;
    const node = this.#spans.get(span.spanId);
    const run = node?.run;
    if (
      (type !== 'generation' && type !== 'response') ||
      !run ||
      node.scoped ||
      this.#nested(span.parentId)
    )
      return;
    run.modelSpans = true;
    run.failedCall = undefined;
  }

  #record(span: Span<SpanData>): void {
    const data = span.spanData;
    const node = this.#spans.get(span.spanId);
    const interaction = node?.interaction;
    const run = node?.run;
    if ((data.type !== 'generation' && data.type !== 'response') || !interaction || !run) return;
    if (interaction.ended) return;
    // Work of an interaction the app activated inside the run is recorded like a nested run's.
    let inTool = false;
    let agentName: string | undefined;
    for (let id = node.parentId; id; id = this.#spans.get(id)?.parentId ?? null) {
      const parent = this.#spans.get(id);
      if (parent?.type === 'function') inTool = true;
      agentName ??= parent?.agentName;
    }
    const nested = inTool || node.scoped === true;
    // Response spans carry the response only while sensitive trace data is on (the default).
    const raw = data.type === 'response' ? object(data._response) : object(data.output?.[0]);
    // The Agents SDK raises on a response cut off at the token limit: still a billed call.
    const truncated = Boolean(span.error) && raw !== undefined && finishReason(raw) === 'length';
    const failed = Boolean(span.error) && !truncated;
    if (truncated && !nested) run.truncated = true;
    const usage =
      object(raw?.usage) ?? (data.type === 'generation' ? object(data.usage) : undefined);
    // The span holds the request (only with sensitive trace data on) and what came back.
    const input = interaction.capturesCallContent
      ? contentProjection(
          {
            input: data.type === 'generation' ? data.input : undefined,
            responseInput: data.type === 'response' ? data._input : undefined,
          },
          (view) => [
            ...(data.type === 'response' && !nested ? agentPrompt(run) : []),
            ...(data.type === 'response'
              ? responseInput(view.responseInput)
              : chatInput(view.input)),
          ],
        )
      : [];
    let capturedRaw = node.span?.ctx.spanAttributes?.['gen_ai.output.messages'];
    const projectedRaw =
      capturedRaw === undefined
        ? raw
        : object(
            data.type === 'generation' && Array.isArray(capturedRaw)
              ? (capturedRaw[0] as unknown)
              : capturedRaw,
          );
    const projectedInput = node.span?.ctx.spanAttributes?.['gen_ai.input.messages'];
    const content: CallContent = interaction.capturesCallContent
      ? {
          inputMessages:
            projectedInput === undefined
              ? input
              : contentProjection(projectedInput, (view) => [
                  ...(data.type === 'response' && !nested ? agentPrompt(run) : []),
                  ...(data.type === 'response' ? responseInput(view) : chatInput(view)),
                ]),
          ...{
            outputText: contentProjection(projectedRaw, (view) => {
              capturedRaw = stripBinary(view);
              return callOutput(view).outputText;
            }),
            outputToolCalls: contentProjection(projectedRaw, (view) => {
              capturedRaw = stripBinary(view);
              return callOutput(view).outputToolCalls;
            }),
          },
        }
      : {};
    // The run's own turn failed under an interaction activated inside it (a scope in the run's
    // model or a guardrail): that one records the failure, so the run's error does not again.
    if (failed && node.scoped && !node.listener && !inTool) {
      run.modelSpans = true;
      run.failedCall = undefined;
    }
    // A wrapped client in this span recorded its call, failed or not, in the same interaction.
    if (failed && nested && wrappedSpans.has(span)) return;
    if (failed && !nested) {
      // Recorded with the run's error, which this failure raises: keep what the span held now.
      const shared = new WeakMap<object, unknown>();
      const detach = <T>(value: T): T =>
        interaction.captureCallback(() => captureValue<T>(value, undefined, shared, shared));
      for (const key of ['inputMessages', 'outputText', 'outputToolCalls'] as const)
        if (content[key] !== undefined)
          (content as Record<string, unknown>)[key] = detach(content[key]);
      run.failedCall = {
        usage,
        responseId: data.type === 'response' ? (data.response_id ?? text(raw?.id)) : text(raw?.id),
        startedAt: span.startedAt ? Date.parse(span.startedAt) : undefined,
        endedAt: span.endedAt ? Date.parse(span.endedAt) : undefined,
        content,
      };
      return;
    }
    if (!failed && !usage) return;
    // The resolved adapter invocation is the sole source for top-level successful calls.
    const adapter =
      data.type === 'generation' && object(data.model_config)?.model_impl === 'ai-sdk';
    if (adapter && !nested && node.call?.adapter) return;
    const spanModel = data.type === 'generation' ? text(data.model) : text(raw?.model);
    const model =
      (adapter ? aiSdkModelName(spanModel) : undefined) ??
      (nested ? undefined : configuredModel(run.currentAgent, run.runner)) ??
      spanModel;
    // The run's RunResult may hold this response too (a scope inside the run's own model).
    if (node.scoped) noteScopedOwner(run, interaction);
    recordInteractionCall(interaction, {
      integration: INTEGRATION,
      provider: run.provider,
      // The configured name for the run's own agents, as the RunResult reports them.
      model,
      ...usageFields(usage),
      ...billing(raw),
      responseId:
        data.type === 'response'
          ? (data.response_id ?? text(raw?.id))
          : adapter
            ? text(object(raw?.providerData)?.responseId)
            : text(raw?.id),
      finishReason: failed ? undefined : finishReason(raw),
      errorType:
        failed && span.error ? errorTypeForError(span.error.data ?? span.error) : undefined,
      usageKnown: usage !== undefined,
      agentName,
      startedAt: span.startedAt ? Date.parse(span.startedAt) : undefined,
      endedAt: span.endedAt ? Date.parse(span.endedAt) : undefined,
      ...content,
    });
    // The run's own tool calls as the model makes them (a nested run's tools are not tracked).
    if (!nested && !failed)
      recordRawToolCalls(
        interaction,
        raw,
        agentName,
        capturedRaw as Record<string, unknown> | undefined,
      );
  }
}

/** Tool calls in a raw provider response: Responses `*_call` items or Chat Completions `tool_calls`. */
function rawToolCalls(
  raw: Record<string, unknown> | undefined,
): Array<{ id: string | undefined; name: string | undefined; args: unknown }> {
  const message = object(object((Array.isArray(raw?.choices) ? raw.choices : [])[0])?.message);
  return [
    ...(Array.isArray(raw?.output) ? raw.output : [])
      .map(object)
      .filter((item): item is Record<string, unknown> => isToolCall(text(item?.type)))
      .map((item) => ({
        id: text(item.call_id) ?? text(item.callId) ?? text(item.id),
        name: toolName(item),
        args: parseToolValue(item.arguments ?? item.input),
      })),
    ...(Array.isArray(message?.tool_calls) ? message.tool_calls : []).map((value) => {
      const call = object(value);
      const fn = object(call?.function) ?? object(call?.custom);
      return {
        id: text(call?.id),
        name: text(fn?.name),
        args: parseToolValue(fn?.arguments ?? fn?.input),
      };
    }),
  ];
}

function recordRawToolCalls(
  interaction: Interaction,
  raw: Record<string, unknown> | undefined,
  agentName: string | undefined,
  capturedRaw?: Record<string, unknown>,
): void {
  const calls = rawToolCalls(raw);
  const capturedCalls = capturedRaw === undefined ? undefined : rawToolCalls(capturedRaw);
  if (calls.length)
    interaction.recordToolCall(
      calls.length,
      calls.map((call, index) => ({
        ...call,
        agentName,
        ...(capturedCalls ? { capturedArgs: capturedCalls[index]?.args } : {}),
      })),
    );
}

let registered: RudderStackAgentsTraceProcessor | undefined;
/** Registers and returns the process-wide RudderStack trace processor. Idempotent. */
export function registerOpenAIAgentsTracing(): RudderStackAgentsTraceProcessor {
  if (!registered || registered.stopped) {
    registered = new RudderStackAgentsTraceProcessor();
    addTraceProcessor(registered);
  }
  if (state.config.emitSpans) registered.enableSpanContext();
  return registered;
}

async function resolveInteraction(
  options: OpenAIAgentsTrackingOptions,
  runOptions: { conversationId?: string; session?: { getSessionId(): Promise<string> } },
  input: unknown,
): Promise<{ interaction: Interaction; owned: boolean }> {
  const { interaction: given, analytics, provider: _provider, ...rest } = options;
  const active = given ?? currentInteraction();
  if (active && !active.ended) {
    active.adoptAnalytics(analytics);
    active.integration ??= INTEGRATION;
    return { interaction: active, owned: false };
  }
  const sessionId = runOptions.session ? await runOptions.session.getSessionId() : undefined;
  const interaction = startInteraction({
    ...rest,
    conversationId: rest.conversationId ?? runOptions.conversationId ?? sessionId,
    promptText: rest.promptText ?? (typeof input === 'string' ? input : undefined),
    emitPrompt: rest.emitPrompt ?? true,
    classify: rest.classify ?? false,
    adapterAnalytics: analytics,
  });
  interaction.integration = INTEGRATION;
  return { interaction, owned: true };
}

/** {@link begin}, or `undefined` (with a warning) when tracking cannot start: the run then goes untracked. */
async function beginOrSkip(
  ...args: Parameters<typeof begin>
): Promise<Awaited<ReturnType<typeof begin>> | undefined> {
  try {
    return await begin(...args);
  } catch (err) {
    warnOnce(
      'agents-tracking',
      `could not track the run (${errorKind(err)}); running it untracked`,
    );
    debugError('tracking setup failed', err);
    return undefined;
  }
}

async function begin(
  runner: Runner,
  agent: AnyAgent,
  input: unknown,
  runOptions: { conversationId?: string; session?: { getSessionId(): Promise<string> } },
  tracking: OpenAIAgentsTrackingOptions,
): Promise<{ interaction: Interaction; owned: boolean; run: RunTracking }> {
  registerOpenAIAgentsTracing();
  // Wrapped provider calls in the run follow the run's ownership (see callOwner).
  state.callOwnerResolvers.add(callOwner);
  listen(runner);
  observeModelSpans();
  await observeKnownClasses();
  observeProvider(runner.config.modelProvider);
  const { interaction, owned } = await resolveInteraction(tracking, runOptions, input);
  const previousResponses = object(input)?._modelResponses;
  const run: RunTracking = {
    interaction,
    calls: [],
    models: new WeakSet(),
    responsesAtStart: Array.isArray(previousResponses) ? previousResponses.length : 0,
    provider: text(tracking.provider) ?? 'openai',
    runner,
    startingAgent: agent,
    currentAgent: agent,
    toolStarts: new BoundedMap('openai-agents.toolStarts'),
    callsAtStart: interaction.callCount,
    inputFiltered:
      runner.config.callModelInputFilter !== undefined ||
      object(runOptions)?.callModelInputFilter !== undefined,
  };
  interaction.callStarted(INTEGRATION);
  return { interaction, owned, run };
}

/** Runs `fn` as the run's own work: an interaction activated later inside it owns its work. */
function runIn<T>(interaction: Interaction, run: RunTracking, fn: () => T): T {
  return interaction.run(() => {
    run.activation = state.activationStore.getStore();
    // A nested tracked run started by a listener owns its models and its own listeners.
    return listeners.run(false, () => modelCalls.exit(() => runs.run(run, fn)));
  });
}

function finishOk(
  interaction: Interaction,
  owned: boolean,
  result: { finalOutput?: unknown; interruptions?: unknown[] },
  run: RunTracking,
): void {
  run.finished = true;
  // A run stopped for human approval of a tool call resumes later from its RunState.
  if (result.interruptions?.length) {
    interaction.hintOutcome('paused', undefined, 'approval');
    if (owned) interaction.end({ status: 'paused', pauseReason: 'approval' });
    return;
  }
  const { finalOutput } = result;
  if (owned)
    interaction.end({ responseText: typeof finalOutput === 'string' ? finalOutput : undefined });
}

function finishError(
  interaction: Interaction,
  owned: boolean,
  run: RunTracking,
  error: unknown,
  streamed?: () => { items: readonly unknown[]; responses: readonly unknown[] },
): void {
  const { items, responses } = partialState(error, streamed);
  recordResponses(interaction, run, responses, items);
  if (!streamed && !(error instanceof AgentsError)) recordContextUsage(interaction, run);
  recordFailedCall(interaction, run, error);
  run.finished = true;
  // A run that raised because its last response hit the token limit is incomplete, not an error.
  const { status, errorType } =
    run.truncated && error instanceof ModelBehaviorError
      ? { status: statusForErrorType('length'), errorType: 'length' }
      : outcome(error);
  interaction.hintOutcome(status, errorType);
  if (owned) interaction.end({ status, errorType });
}

/** Keeps the usage the current streamed model call reported, until that call finishes. */
function noteStreamUsage(run: RunTracking, event: unknown): void {
  const outer = object(event);
  if (text(outer?.type) !== 'raw_model_stream_event') return;
  const data = object(outer?.data);
  const type = text(data?.type);
  if (type === 'response_started' || type === 'response_done') {
    run.streamUsage = undefined;
    run.streamResponseId = undefined;
  }
  if (type !== 'model') return;
  const raw = object(data?.event);
  // A Chat Completions chunk's usage and ID, or a Responses event's response usage and ID.
  const response = object(raw?.response);
  const usage = object(raw?.usage) ?? object(response?.usage);
  if (usage) run.streamUsage = usage;
  run.streamResponseId = text(response?.id) ?? text(raw?.id) ?? run.streamResponseId;
}

function streamEventHasOutput(event: unknown): boolean {
  const data = object(object(event)?.data);
  if (text(data?.type)?.includes('delta')) return true;
  const raw = object(data?.event);
  if (text(raw?.type)?.includes('delta')) return true;
  const choices = Array.isArray(raw?.choices) ? raw.choices : [];
  return choices.some((choice) => {
    const delta = object(object(choice)?.delta);
    return Boolean(delta?.content ?? delta?.refusal ?? delta?.tool_calls);
  });
}

function wrapStreamedRunResult<TAgent extends AnyAgent, TContext>(
  result: StreamedRunResult<TContext, TAgent>,
  onEvent: (event: unknown) => void,
  finalize: (status?: ResponseStatus, error?: unknown) => void,
): StreamedRunResult<TContext, TAgent> {
  // Observation never changes what the caller reads: events pass through, errors as is.
  const observe = (event: unknown) => safe(() => onEvent(event), WHERE);
  const fail = (error: unknown) => safe(() => finalize(statusForError(error), error), WHERE);
  const wrapIterable = (iterable: AsyncIterable<unknown>) =>
    (async function* observed() {
      let completed = false;
      try {
        for await (const event of iterable) {
          observe(event);
          yield event;
        }
        completed = true;
      } catch (error) {
        fail(error);
        throw error;
      } finally {
        if (!completed) safe(() => finalize('cancelled'), WHERE);
      }
    })();

  return new Proxy(result, {
    get(target, prop, receiver) {
      if (prop === Symbol.asyncIterator) return () => wrapIterable(target);
      if (prop === 'toStream') {
        return () => {
          const stream = target.toStream() as unknown as globalThis.ReadableStream<unknown>;
          const reader = stream.getReader();
          return new ReadableStream({
            async pull(controller) {
              try {
                const { done, value } = await reader.read();
                if (done) {
                  controller.close();
                  return;
                }
                observe(value);
                controller.enqueue(value);
              } catch (error) {
                fail(error);
                controller.error(error);
              }
            },
            async cancel(reason) {
              safe(() => finalize('cancelled', reason), WHERE);
              await reader.cancel(reason);
            },
          });
        };
      }
      if (prop === 'toTextStream') {
        return (options?: { compatibleWithNodeStreams?: boolean }) => {
          const stream = (
            receiver as StreamedRunResult<TContext, TAgent>
          ).toStream() as unknown as globalThis.ReadableStream<unknown>;
          const textStream = stream.pipeThrough(
            new TransformStream<unknown, string>({
              transform(event, controller) {
                const data = object(object(event)?.data);
                if (text(data?.type) === 'output_text_delta')
                  controller.enqueue(String(data?.delta));
              },
            }),
          );
          if (options?.compatibleWithNodeStreams)
            return Readable.fromWeb(textStream as unknown as NodeReadableStream<string>);
          return textStream;
        };
      }
      // Accessors on the SDK result read private fields, so they must execute
      // with the original result as their receiver rather than this proxy.
      const value: unknown = Reflect.get(target, prop, target);
      const method = value as (...args: unknown[]) => unknown;
      return typeof value === 'function' ? method.bind(target) : value;
    },
  });
}

/**
 * Runs one non-streamed Agents SDK workflow (`runner.run`) as one RudderStack interaction: every
 * model call with its agent, function and hosted tools, handoffs, guardrail trips and failures.
 * Inside an active interaction it reports into that one instead.
 */
export async function trackedRun<TAgent extends AnyAgent, TContext = undefined>(
  runner: Runner,
  agent: TAgent,
  input: string | AgentInputItem[] | RunState<TContext, TAgent>,
  runOptions: NonStreamRunOptions<TContext, TAgent> = {},
  tracking: OpenAIAgentsTrackingOptions = {},
): Promise<RunResult<TContext, TAgent>> {
  checkCaptureContent(tracking);
  const begun = await beginOrSkip(runner, agent, input, runOptions, tracking);
  if (!begun) return runner.run(agent, input, runOptions);
  const { interaction, owned, run } = begun;
  let result: RunResult<TContext, TAgent>;
  try {
    result = await runIn(interaction, run, () => runner.run(agent, input, runOptions));
  } catch (error) {
    safe(() => finishError(interaction, owned, run, error));
    throw error;
  }
  safe(() => {
    recordResponses(interaction, run, result.rawResponses, result.newItems);
    finishOk(interaction, owned, result, run);
  });
  return result;
}

/**
 * Starts one streamed Agents SDK workflow (`runner.run(..., { stream: true })`). The interaction
 * ends when the run completes, fails, or the caller stops consuming the stream (`cancelled`).
 */
export async function trackedRunStreamed<TAgent extends AnyAgent, TContext = undefined>(
  runner: Runner,
  agent: TAgent,
  input: string | AgentInputItem[] | RunState<TContext, TAgent>,
  runOptions: Omit<StreamRunOptions<TContext, TAgent>, 'stream'> = {},
  tracking: OpenAIAgentsTrackingOptions = {},
): Promise<StreamedRunResult<TContext, TAgent>> {
  checkCaptureContent(tracking);
  const options: StreamRunOptions<TContext, TAgent> = { ...runOptions, stream: true };
  const begun = await beginOrSkip(runner, agent, input, options, tracking);
  if (!begun) return runner.run(agent, input, options);
  const { interaction, owned, run } = begun;
  let result: StreamedRunResult<TContext, TAgent>;
  try {
    result = await runIn(interaction, run, () => runner.run(agent, input, options));
  } catch (error) {
    safe(() => finishError(interaction, owned, run, error));
    throw error;
  }

  // Tracking that cannot be set up hands back the SDK's result untouched.
  return safe(() => observeStreamedRun(interaction, owned, run, result), WHERE) ?? result;
}

function observeStreamedRun<TAgent extends AnyAgent, TContext>(
  interaction: Interaction,
  owned: boolean,
  run: RunTracking,
  result: StreamedRunResult<TContext, TAgent>,
): StreamedRunResult<TContext, TAgent> {
  const closeStream = interaction.streamOpened();
  let finalized = false;
  const finalize = (status?: ResponseStatus, error?: unknown) =>
    safe(() => {
      if (finalized) return;
      finalized = true;
      try {
        if (error !== undefined && status !== 'cancelled') {
          finishError(interaction, owned, run, error, () => ({
            responses: result.rawResponses,
            items: result.newItems,
          }));
          return;
        }
        recordResponses(interaction, run, result.rawResponses, result.newItems);
        if (status === 'cancelled' || result.cancelled) {
          run.finished = true;
          interaction.hintOutcome('cancelled', 'cancelled');
          if (owned) interaction.end({ status: 'cancelled', errorType: 'cancelled' });
        } else finishOk(interaction, owned, result, run);
      } finally {
        closeStream();
      }
    });
  interaction.beforeEnd(() => finalize('cancelled'));
  void result.completed.then(
    () => finalize(result.cancelled ? 'cancelled' : undefined),
    (error: unknown) => safe(() => finalize(statusForError(error), error), WHERE),
  );
  return wrapStreamedRunResult(
    result,
    (event) => {
      if (streamEventHasOutput(event)) interaction.firstTokenAt();
      noteStreamUsage(run, event);
    },
    finalize,
  );
}

/**
 * An MCP server `toolMetaResolver` that adds `com.rudderstack/interaction_id` to each `tools/call`
 * `_meta` made inside a tracked run, plus `com.rudderstack/trace_id` when the interaction has a
 * trace id and the W3C `traceparent` only when a `linkTraceId` span processor linked it. Keys from
 * `resolver`, the app's own, win.
 *
 * @example
 * ```ts
 * new MCPServerStreamableHttp({ url, toolMetaResolver: rudderStackMcpToolMeta() });
 * ```
 */
export function rudderStackMcpToolMeta<TContext = unknown>(
  resolver?: MCPToolMetaResolver<TContext>,
): MCPToolMetaResolver<TContext> {
  return async (context) => {
    const existing = resolver ? await resolver(context) : undefined;
    const interaction = currentInteraction();
    const tracked = interaction && runs.getStore() && !interaction.ended;
    return safe(() => mcpMeta(tracked ? interaction : undefined, existing)) ?? existing;
  };
}
