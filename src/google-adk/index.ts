import { withCallDetails } from '../core/interaction.js';
import { captureValue, contentProjection } from '../core/capture-value.js';
/** Google ADK Runner plugin: `@rudderstack/ai/google-adk`. @packageDocumentation */
import { checkCaptureContent } from '../core/capture.js';
import {
  BasePlugin,
  Gemini,
  GoogleLLMVariant,
  isAgentTool,
  isBaseAgent,
  isLlmAgent,
  StreamingMode,
} from '@google/adk';
import type { BaseAgent, Context, InvocationContext, LlmResponse } from '@google/adk';
import { BoundedMap } from '../core/bounded.js';
import type { GenAiMessage } from '../core/call-content.js';
import { currentInteraction } from '../core/context.js';
import { toolCallId } from '../core/genai-messages.js';
import { safe } from '../core/debug.js';
import { classifyError, errorTypeForError, statusForErrorType } from '../core/errors.js';
import {
  startInteraction,
  type Interaction,
  type StartInteractionOptions,
} from '../core/interaction.js';
import type { AnalyticsClient } from '../core/types.js';
import { inputMessagesOf } from '../internal/google-genai-content.js';
import { finishReasonOf, usageOf } from '../internal/google-genai-normalization.js';

/** Identity and content settings for interactions opened by the plugin. */
export interface RudderStackAdkPluginOptions extends Omit<
  StartInteractionOptions,
  'adapterAnalytics'
> {
  /** Adapter client; interaction, context and global client precedence follows the other adapters. */
  client?: AnalyticsClient | undefined;
  /** Explicit fallback when the iterator is consumed outside an active aiInteraction. */
  interaction?: Interaction | undefined;
}

interface ModelCall {
  startedAt: number;
  model: string | undefined;
  provider: string | undefined;
  agentName: string;
  streaming: boolean;
  firstTokenAt?: number;
  inputMessages?: GenAiMessage[] | undefined;
  capturedValues?: WeakMap<object, unknown> | undefined;
  /** Non-partial responses of this request, merged; SSE sends several (flushes, then usage). */
  response?: LlmResponse;
  /** The same responses as ADK gave them: content is captured through their own serializers. */
  responses?: LlmResponse[];
  /** The latest partial SSE response: the request started streaming. */
  partial?: LlmResponse;
  endedAt?: number;
}
interface ToolCall {
  startedAt: number;
  name: string;
  agentName: string;
  args?: unknown;
  parentTool?: string | undefined;
  agentTool?: AgentToolCall | undefined;
}
/** An AgentTool call. ADK runs its agent in a new Runner, which joins the turn. */
interface AgentToolCall {
  plugin: RudderStackAdkPlugin;
  turn: Turn;
  name: string;
  /** Why the agent's run failed. */
  errorType?: string | undefined;
  /** The interaction's call count after the last call this agent's run recorded. */
  lastCall?: number | undefined;
}
interface Turn {
  interaction: Interaction;
  owned: boolean;
  calls: BoundedMap<object, ModelCall>;
  /** Requests already recorded, so a later model error still fails the answer. */
  recorded: WeakSet<object>;
  tools: BoundedMap<Context, ToolCall>;
  /**
   * Each model request's `artifactDelta`. ADK copies a request's actions into its events but keeps
   * this object, so an error event without one is an error ADK raised, not a model response.
   */
  requests: WeakSet<object>;
  errorType?: string | undefined;
  answer?: string | undefined;
  /** For an AgentTool child run: the AgentTool call in the caller's turn. */
  parent?: AgentToolCall | undefined;
}

type Params<K extends keyof BasePlugin> = BasePlugin[K] extends (params: infer P) => unknown
  ? P
  : never;
const UNKNOWN_ERROR = 'UNKNOWN_ERROR';
const NAME = 'rudderstack';
/**
 * AgentTool's agent, when its callbacks can take one more. ADK's types mark the field private
 * and expose no getter; if it stops being readable, AgentTool runs go uncounted as before.
 */
const childOf = (tool: unknown): BaseAgent | undefined =>
  safe(() => {
    const agent = isAgentTool(tool) ? (tool as unknown as { agent?: unknown }).agent : undefined;
    if (!isBaseAgent(agent)) return undefined;
    const callbacks: unknown = agent.beforeAgentCallback;
    return Array.isArray(callbacks) && Object.isExtensible(callbacks) ? agent : undefined;
  }, 'google-adk.agentTool');
/**
 * The tool context of the AgentTool call that started a run: AgentTool gives its Runner a
 * ForwardingArtifactService over it, in a field ADK's types mark private.
 */
const toolContextOf = (run: InvocationContext): unknown =>
  safe(() => (run.artifactService as { toolContext?: unknown } | undefined)?.toolContext);

/** Merges a request's non-partial responses: parts in order, the latest usage and finish. */
function mergeResponse(prev: LlmResponse | undefined, next: LlmResponse): LlmResponse {
  if (!prev) return next;
  const parts = [...(prev.content?.parts ?? []), ...(next.content?.parts ?? [])];
  const merged: LlmResponse = {
    ...prev,
    ...Object.fromEntries(Object.entries(next).filter(([, v]) => v !== undefined)),
  };
  if (parts.length)
    merged.content = { role: next.content?.role ?? prev.content?.role ?? 'model', parts };
  return merged;
}

const textOf = (response: { content?: LlmResponse['content'] }): string | undefined => {
  const text = response?.content?.parts
    ?.filter((p) => !p?.thought)
    .map((p) => p?.text ?? '')
    .join('');
  return text === '' ? undefined : text;
};

/**
 * Observes one Runner turn without replacing messages, responses, tool results or errors.
 * Consume runAsync inside aiInteraction to borrow its interaction, or pass interaction explicitly.
 */
export class RudderStackAdkPlugin extends BasePlugin {
  /** AgentTool calls in flight across plugins, by their tool context. */
  static readonly #agentTools = new WeakMap<object, AgentToolCall>();
  /** AgentTool agents in flight, including agents whose callbacks cannot be adopted. */
  readonly #observedAgentTools = new WeakMap<object, BaseAgent>();
  // Share one adoption callback: AgentTool's Runner starts without plugins.
  static readonly #adopt = (ctx: Context): undefined => {
    safe(() => {
      const run = ctx.invocationContext;
      if (run.pluginManager.getPlugin(NAME)) return;
      const call = RudderStackAdkPlugin.#callerOf(run);
      if (!call) return;
      call.plugin.#nest(run, call);
      run.pluginManager.registerPlugin(call.plugin);
    }, 'google-adk.adopt');
    return undefined;
  };

  static #callerOf(run: InvocationContext): AgentToolCall | undefined {
    const ctx = toolContextOf(run);
    return typeof ctx === 'object' && ctx !== null
      ? RudderStackAdkPlugin.#agentTools.get(ctx)
      : undefined;
  }

  /**
   * Appends the shared callback to an AgentTool's agent and its sub-agents: ADK can start a later
   * AgentTool run at the sub-agent that answered last. Appended, so a run already iterating the
   * callbacks neither skips nor repeats one.
   */
  static #watch(agent: BaseAgent): void {
    const callbacks: unknown = agent.beforeAgentCallback;
    if (
      Array.isArray(callbacks) &&
      Object.isExtensible(callbacks) &&
      !callbacks.includes(RudderStackAdkPlugin.#adopt)
    )
      callbacks.push(RudderStackAdkPlugin.#adopt);
    for (const sub of agent.subAgents) RudderStackAdkPlugin.#watch(sub);
  }

  readonly #finishedTools = new WeakSet<Context>();
  readonly #options: RudderStackAdkPluginOptions;
  readonly #turns = new BoundedMap<string, Turn>('google-adk.turns', undefined, (turn) => {
    if (turn.owned) turn.interaction.end({ status: 'cancelled', errorType: 'cancelled' });
  });

  constructor(options: RudderStackAdkPluginOptions = {}) {
    super(NAME);
    checkCaptureContent(options);
    this.#options = options;
  }

  override beforeRunCallback(params: Params<'beforeRunCallback'>): Promise<undefined> {
    safe(() => {
      const { invocationContext: ctx } = params;
      if (this.#turns.has(ctx.invocationId)) return;
      // An AgentTool run, if ADK forwards this plugin to its Runner.
      const caller = RudderStackAdkPlugin.#callerOf(ctx);
      if (caller?.plugin === this) return this.#nest(ctx, caller);
      // ADK 2.6 forwards plugins even when the child's callbacks cannot be adopted.
      // Such a child must stay uncounted instead of opening a separate answer.
      const toolContext = toolContextOf(ctx);
      const agent =
        typeof toolContext === 'object' && toolContext !== null
          ? this.#observedAgentTools.get(toolContext)
          : undefined;
      if (agent && ctx.agent && agent.findAgent(ctx.agent.name) === ctx.agent) return;
      const options = this.#options;
      const ambient = currentInteraction();
      const active = ambient && !ambient.ended ? ambient : options.interaction;
      const borrowed = active && !active.ended ? active : undefined;
      const interaction =
        borrowed ??
        startInteraction({
          ...options,
          adapterAnalytics: options.client ?? options.analytics,
          userId: options.userId ?? ctx.userId,
          conversationId: options.conversationId ?? ctx.session.id,
          promptText:
            options.promptText ??
            (ctx.userContent?.role === 'user' ? textOf({ content: ctx.userContent }) : undefined),
          parentInteractionId:
            options.parentInteractionId ?? (ambient?.ended ? ambient.id : undefined),
        });
      interaction.adoptAnalytics(options.client ?? options.analytics);
      interaction.integration ??= 'google-adk';
      this.#turns.set(ctx.invocationId, {
        interaction,
        owned: !borrowed,
        calls: new BoundedMap('google-adk.calls'),
        recorded: new WeakSet(),
        requests: new WeakSet(),
        tools: new BoundedMap('google-adk.tools'),
      });
    }, 'google-adk.beforeRun');
    return Promise.resolve(undefined);
  }

  #nest(run: InvocationContext, caller: AgentToolCall): void {
    this.#turns.set(run.invocationId, {
      interaction: caller.turn.interaction,
      owned: false,
      calls: new BoundedMap('google-adk.calls'),
      recorded: new WeakSet(),
      requests: new WeakSet(),
      tools: new BoundedMap('google-adk.tools'),
      parent: caller,
    });
  }

  override beforeModelCallback(params: Params<'beforeModelCallback'>): Promise<undefined> {
    safe(() => {
      const { callbackContext: ctx, llmRequest } = params;
      const turn = this.#turns.get(ctx.invocationId);
      if (!turn || turn.interaction.ended) return;
      this.#settle(turn, ctx.agentName);
      // ADK constructs fresh Context objects for each hook, but shares the request event's
      // eventActions. Identity pairs a request even across parallel agents and reused names.
      const agent = ctx.invocationContext.agent;
      const model = agent && isLlmAgent(agent) ? agent.canonicalModel : undefined;
      turn.interaction.callStarted('google-adk');
      const capturedValues = new WeakMap<object, unknown>();
      turn.calls.set(ctx.eventActions, {
        capturedValues,
        startedAt: Date.now(),
        model: llmRequest.model ?? model?.model,
        provider:
          model && model instanceof Gemini
            ? model.apiBackend === GoogleLLMVariant.VERTEX_AI
              ? 'gcp.vertex_ai'
              : 'gcp.gemini'
            : undefined,
        agentName: ctx.agentName,
        streaming: ctx.invocationContext.runConfig?.streamingMode === StreamingMode.SSE,
        inputMessages: turn.interaction.capturesCallContent
          ? turn.interaction.captureCallback(() =>
              captureValue(
                contentProjection(
                  [llmRequest.config?.systemInstruction, llmRequest.contents],
                  (sources) => inputMessagesOf(...sources),
                ),
                undefined,
                [],
                capturedValues,
              ),
            )
          : undefined,
      });
      if (ctx.eventActions.artifactDelta) turn.requests.add(ctx.eventActions.artifactDelta);
    }, 'google-adk.beforeModel');
    return Promise.resolve(undefined);
  }

  override afterModelCallback(params: Params<'afterModelCallback'>): Promise<undefined> {
    safe(() => {
      const { callbackContext: ctx, llmResponse } = params;
      const turn = this.#turns.get(ctx.invocationId);
      const call = turn?.calls.get(ctx.eventActions);
      if (!turn || !call) return;
      if (
        call.streaming &&
        call.firstTokenAt === undefined &&
        llmResponse.content?.parts?.some(
          (p) => Boolean(p.text) || p.functionCall !== undefined || p.inlineData !== undefined,
        )
      ) {
        call.firstTokenAt = Date.now();
        turn.interaction.firstTokenAt(call.firstTokenAt);
      }
      // Partial SSE responses carry running totals and are never recorded. ADK then sends one or
      // more non-partial responses (text and tool flushes, then usage); they are merged and the
      // request is recorded when the agent moves on (next request, a tool, or the run's end).
      if (llmResponse.partial) {
        call.partial = llmResponse;
        return;
      }
      call.response = mergeResponse(call.response, llmResponse);
      call.responses = [...(call.responses ?? []), llmResponse];
      call.endedAt = Date.now();
      if (!call.streaming) this.#record(turn, ctx.eventActions, call, call.response);
    }, 'google-adk.afterModel');
    return Promise.resolve(undefined);
  }

  #record(
    turn: Turn,
    key: object,
    call: ModelCall,
    response: LlmResponse = {},
    errorType?: string,
  ): void {
    turn.calls.delete(key);
    turn.recorded.add(key);
    const usage = usageOf(response.usageMetadata);
    const tools = response.content?.parts?.flatMap((p) =>
      p.functionCall?.name ? [{ name: p.functionCall.name, arguments: p.functionCall.args }] : [],
    );
    // ADK copies a non-STOP finish reason into errorCode (MAX_TOKENS, SAFETY): that is a finish,
    // not a failure. Without a finish reason, errorCode is a prompt block reason or UNKNOWN_ERROR.
    const blocked =
      !response.finishReason &&
      response.errorCode !== undefined &&
      response.errorCode !== UNKNOWN_ERROR;
    const finishReason = finishReasonOf(
      {
        candidates: response.finishReason ? [{ finishReason: response.finishReason }] : [],
        ...(blocked && response.errorCode
          ? { promptFeedback: { blockReason: response.errorCode } }
          : {}),
      },
      Boolean(tools?.length),
    );
    const failure =
      errorType ??
      (response.errorCode && !blocked && response.errorCode !== String(response.finishReason)
        ? errorTypeForError({ code: response.errorCode, message: response.errorMessage })
        : undefined);
    if (failure) turn.errorType = failure;
    // The merged response rebuilds `content`; capture reads the responses ADK gave.
    const sources = response === call.response && call.responses ? call.responses : [response];
    const partsOf = (views: Array<LlmResponse | undefined> | undefined) =>
      (views ?? []).flatMap((view) => view?.content?.parts ?? []);
    withCallDetails({ capturedValues: call.capturedValues }, () =>
      turn.interaction.recordCall({
        integration: 'google-adk',
        model: response.modelVersion ?? call.model,
        requestedModel: call.model,
        provider: call.provider,
        agentName: call.agentName,
        ...usage,
        usageKnown: usage !== undefined && !failure,
        errorType: failure,
        finishReason,
        startedAt: call.startedAt,
        endedAt: call.endedAt,
        firstTokenAt: call.firstTokenAt,
        inputMessages: call.inputMessages,
        outputText: contentProjection(sources, (views) =>
          textOf({ content: { parts: partsOf(views) } }),
        ),
        outputToolCalls: turn.interaction.capturesCallContent
          ? contentProjection(sources, (views) =>
              partsOf(views).flatMap((p) =>
                p?.functionCall?.name
                  ? [
                      {
                        ...toolCallId(p.functionCall.id),
                        name: p.functionCall.name,
                        arguments: p.functionCall.args,
                      },
                    ]
                  : [],
              ),
            )
          : undefined,
      }),
    );
    for (let nested = turn.parent; nested; nested = nested.turn.parent)
      nested.lastCall = turn.interaction.callCount;
  }

  override onModelErrorCallback(params: Params<'onModelErrorCallback'>): Promise<undefined> {
    safe(() => {
      const { callbackContext: ctx, error } = params;
      const turn = this.#turns.get(ctx.invocationId);
      if (!turn) return;
      const call = turn.calls.get(ctx.eventActions);
      if (call) this.#record(turn, ctx.eventActions, call, call.response, errorTypeForError(error));
      // An agent's own afterModelCallback threw after the response was recorded: ADK turns it
      // into an error event, not a run error, so the answer fails here.
      else if (turn.recorded.has(ctx.eventActions)) turn.errorType ??= classifyError(error);
    }, 'google-adk.modelError');
    return Promise.resolve(undefined);
  }

  override beforeToolCallback(params: Params<'beforeToolCallback'>): Promise<undefined> {
    safe(() => {
      const { tool, toolArgs, toolContext: ctx } = params;
      if (isAgentTool(tool)) {
        const agent = safe(
          () => (tool as unknown as { agent?: unknown }).agent,
          'google-adk.agentTool',
        );
        if (isBaseAgent(agent)) this.#observedAgentTools.set(ctx, agent);
      }
      const turn = this.#turns.get(ctx.invocationId);
      if (!turn) return;
      this.#settle(turn, ctx.agentName);
      const agent = childOf(tool);
      let agentTool: AgentToolCall | undefined;
      if (agent) {
        agentTool = { plugin: this, turn, name: tool.name };
        RudderStackAdkPlugin.#agentTools.set(ctx, agentTool);
        RudderStackAdkPlugin.#watch(agent);
      }
      turn.tools.set(ctx, {
        startedAt: Date.now(),
        name: tool.name,
        agentName: ctx.agentName,
        args: toolArgs,
        parentTool: turn.parent?.name,
        agentTool,
      });
    }, 'google-adk.beforeTool');
    return Promise.resolve(undefined);
  }

  #tool(ctx: Context, name: string, result: unknown, error?: Error): void {
    this.#observedAgentTools.delete(ctx);
    const turn = this.#turns.get(ctx.invocationId);
    if (!turn || this.#finishedTools.has(ctx)) return;
    this.#finishedTools.add(ctx);
    const key = ctx;
    const call = turn.tools.get(key);
    turn.tools.delete(key);
    const agentTool = call?.agentTool;
    RudderStackAdkPlugin.#agentTools.delete(ctx);
    const failed =
      error !== undefined ||
      agentTool?.errorType !== undefined ||
      (result !== null &&
        typeof result === 'object' &&
        (result as Record<string, unknown>).error != null);
    turn.interaction.recordToolCall(1, [
      {
        id: ctx.functionCallId,
        name,
        agentName: call?.agentName ?? ctx.agentName,
        parentTool: call?.parentTool ?? turn.parent?.name,
        durationMs: call ? Math.max(0, Date.now() - call.startedAt) : undefined,
        error: failed,
        errorType: error
          ? classifyError(error)
          : (agentTool?.errorType ?? (failed ? 'app_error' : undefined)),
        args: call?.args,
        result,
      },
    ]);
    // When the agent's run made the answer's latest call, that call doesn't decide the answer:
    // the caller's run does, also when it answers without another call (a before-model cache).
    if (agentTool?.lastCall !== undefined && agentTool.lastCall === turn.interaction.callCount)
      turn.interaction.hintOutcome('success');
  }

  override afterToolCallback(params: Params<'afterToolCallback'>): Promise<undefined> {
    safe(() => {
      const { tool, toolContext, result } = params;
      this.#tool(toolContext, tool.name, result);
    }, 'google-adk.afterTool');
    return Promise.resolve(undefined);
  }

  override onToolErrorCallback(params: Params<'onToolErrorCallback'>): Promise<undefined> {
    safe(() => {
      const { tool, toolContext, error } = params;
      this.#tool(toolContext, tool.name, undefined, error);
    }, 'google-adk.toolError');
    return Promise.resolve(undefined);
  }

  override onAgentErrorCallback(params: Params<'onAgentErrorCallback'>): Promise<void> {
    safe(() => {
      const { callbackContext, error } = params;
      const turn = this.#turns.get(callbackContext.invocationId);
      if (turn) turn.errorType = turn.errorType ?? classifyError(error);
    }, 'google-adk.agentError');
    return Promise.resolve();
  }

  override onEventCallback(params: Params<'onEventCallback'>): Promise<undefined> {
    safe(() => {
      const { invocationContext, event } = params;
      const turn = this.#turns.get(invocationContext.invocationId);
      // From ADK 2.7 a throw in the agent's own afterModelCallback ends the step with an error
      // event and no onModelErrorCallback, so the answer fails here. A model response's errorCode
      // (a finish or block reason) comes on its request's event and is left to #record.
      const request = event.actions?.artifactDelta;
      if (turn && event.errorCode && !event.partial && request && !turn.requests.has(request))
        turn.errorType ??= classifyError({ code: event.errorCode, message: event.errorMessage });
      // A child run's text is the AgentTool result, not the answer.
      if (
        !turn ||
        turn.parent ||
        event.partial ||
        !(turn.interaction.capture.answerText || turn.interaction.keepsText)
      )
        return;
      const text = textOf(event);
      if (text) {
        turn.answer = text;
        turn.interaction.keepAnswer(text);
      }
    }, 'google-adk.event');
    return Promise.resolve(undefined);
  }

  #end(ctx: InvocationContext, error?: Error): void {
    const turn = this.#turns.get(ctx.invocationId);
    if (!turn) return;
    this.#turns.delete(ctx.invocationId);
    const calls = [...turn.calls];
    // A request that started streaming but never finished: the consumer closed runAsync early.
    const unfinished = calls.some(([, call]) => !call.response && call.partial);
    const errorType = ctx.abortSignal?.aborted
      ? 'cancelled'
      : (turn.errorType ?? (error ? classifyError(error) : unfinished ? 'cancelled' : undefined));
    for (const [key, call] of calls) {
      if (call.response) this.#record(turn, key, call, call.response);
      else if (call.partial) this.#record(turn, key, call, call.partial, 'cancelled');
      // No response at all: in flight when the run failed, or a before-model callback answered
      // from a cache and the model was never called.
      else if (errorType) this.#record(turn, key, call, undefined, errorType);
      else turn.calls.delete(key);
    }
    if (turn.owned)
      turn.interaction.end({
        responseText: turn.answer,
        ...(errorType ? { errorType, status: statusForErrorType(errorType) } : {}),
      });
    // A child run's failure fails its AgentTool call; the caller's run decides the answer.
    else if (turn.parent) turn.parent.errorType ??= errorType;
    else if (errorType) turn.interaction.hintOutcome(statusForErrorType(errorType), errorType);
  }

  #settle(turn: Turn, agentName: string): void {
    for (const [key, call] of turn.calls)
      if (call.streaming && call.response && call.agentName === agentName)
        this.#record(turn, key, call, call.response);
  }

  override afterRunCallback(params: Params<'afterRunCallback'>): Promise<void> {
    safe(() => {
      const { invocationContext } = params;
      this.#end(invocationContext);
    }, 'google-adk.afterRun');
    return Promise.resolve();
  }

  override onRunErrorCallback(params: Params<'onRunErrorCallback'>): Promise<void> {
    safe(() => {
      const { invocationContext, error } = params;
      this.#end(invocationContext, error);
    }, 'google-adk.runError');
    return Promise.resolve();
  }
}
