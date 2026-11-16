/** Google ADK Runner plugin: `@rudderstack/ai/google-adk`. @packageDocumentation */
import { BasePlugin, Gemini, GoogleLLMVariant, isLlmAgent, StreamingMode } from '@google/adk';
import type { Context, InvocationContext, LlmResponse } from '@google/adk';
import { BoundedMap } from '../core/bounded.js';
import type { GenAiMessage } from '../core/call-content.js';
import { currentInteraction } from '../core/context.js';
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
  response?: LlmResponse;
}
interface ToolCall {
  startedAt: number;
  name: string;
  agentName: string;
  args?: unknown;
}
interface Turn {
  interaction: Interaction;
  owned: boolean;
  calls: BoundedMap<object, ModelCall>;
  tools: BoundedMap<Context, ToolCall>;
  errorType?: string | undefined;
  answer?: string | undefined;
}

type Params<K extends keyof BasePlugin> = BasePlugin[K] extends (params: infer P) => unknown
  ? P
  : never;
const textOf = (response: { content?: LlmResponse['content'] }): string | undefined => {
  const text = response.content?.parts
    ?.filter((p) => !p.thought)
    .map((p) => p.text ?? '')
    .join('');
  return text === '' ? undefined : text;
};

/**
 * Observes one Runner turn without replacing messages, responses, tool results or errors.
 * Consume runAsync inside aiInteraction to borrow its interaction, or pass interaction explicitly.
 */
export class RudderStackAdkPlugin extends BasePlugin {
  readonly #finishedTools = new WeakSet<Context>();
  readonly #options: RudderStackAdkPluginOptions;
  readonly #turns = new BoundedMap<string, Turn>('google-adk.turns', undefined, (turn) => {
    if (turn.owned) turn.interaction.end({ status: 'cancelled', errorType: 'cancelled' });
  });

  constructor(options: RudderStackAdkPluginOptions = {}) {
    super('rudderstack');
    this.#options = options;
  }

  override beforeRunCallback(params: Params<'beforeRunCallback'>): Promise<undefined> {
    safe(() => {
      const { invocationContext: ctx } = params;
      if (this.#turns.has(ctx.invocationId)) return;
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
        tools: new BoundedMap('google-adk.tools'),
      });
    }, 'google-adk.beforeRun');
    return Promise.resolve(undefined);
  }

  override beforeModelCallback(params: Params<'beforeModelCallback'>): Promise<undefined> {
    safe(() => {
      const { callbackContext: ctx, llmRequest } = params;
      const turn = this.#turns.get(ctx.invocationId);
      if (!turn || turn.interaction.ended) return;
      // ADK constructs fresh Context objects for each hook, but shares the request event's
      // eventActions. Identity pairs a request even across parallel agents and reused names.
      const agent = ctx.invocationContext.agent;
      const model = agent && isLlmAgent(agent) ? agent.canonicalModel : undefined;
      turn.interaction.callStarted('google-adk');
      turn.calls.set(ctx.eventActions, {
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
          ? inputMessagesOf(llmRequest.config?.systemInstruction, llmRequest.contents)
          : undefined,
      });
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
      // Usage on partial SSE responses is a running total. ADK supplies an aggregated final
      // response; only that response records the request, with its final usage (never a sum).
      call.response = llmResponse;
      if (llmResponse.partial) return;
      this.#record(turn, ctx.eventActions, call, llmResponse);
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
    const usage = usageOf(response.usageMetadata);
    const tools = response.content?.parts?.flatMap((p) =>
      p.functionCall?.name ? [{ name: p.functionCall.name, arguments: p.functionCall.args }] : [],
    );
    const finishReason = finishReasonOf(
      {
        candidates: response.finishReason ? [{ finishReason: response.finishReason }] : [],
        ...(response.errorCode && !response.finishReason
          ? { promptFeedback: { blockReason: response.errorCode } }
          : {}),
      },
      Boolean(tools?.length),
    );
    const failure =
      errorType ??
      (response.errorCode && finishReason !== 'content_filter'
        ? errorTypeForError({ code: response.errorCode, message: response.errorMessage })
        : undefined);
    if (failure) turn.errorType = failure;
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
      firstTokenAt: call.firstTokenAt,
      inputMessages: call.inputMessages,
      outputText: textOf(response),
      outputToolCalls: turn.interaction.capturesCallContent ? tools : undefined,
    });
  }

  override onModelErrorCallback(params: Params<'onModelErrorCallback'>): Promise<undefined> {
    safe(() => {
      const { callbackContext: ctx, error } = params;
      const turn = this.#turns.get(ctx.invocationId);
      const call = turn?.calls.get(ctx.eventActions);
      if (turn && call)
        this.#record(turn, ctx.eventActions, call, call.response, errorTypeForError(error));
    }, 'google-adk.modelError');
    return Promise.resolve(undefined);
  }

  override beforeToolCallback(params: Params<'beforeToolCallback'>): Promise<undefined> {
    safe(() => {
      const { tool, toolArgs, toolContext: ctx } = params;
      const turn = this.#turns.get(ctx.invocationId);
      if (!turn) return;
      turn.tools.set(ctx, {
        startedAt: Date.now(),
        name: tool.name,
        agentName: ctx.agentName,
        args: toolArgs,
      });
    }, 'google-adk.beforeTool');
    return Promise.resolve(undefined);
  }

  #tool(ctx: Context, name: string, result: unknown, error?: Error): void {
    const turn = this.#turns.get(ctx.invocationId);
    if (!turn || this.#finishedTools.has(ctx)) return;
    this.#finishedTools.add(ctx);
    const key = ctx;
    const call = turn.tools.get(key);
    turn.tools.delete(key);
    const failed =
      error !== undefined || (result !== null && typeof result === 'object' && 'error' in result);
    turn.interaction.recordToolCall(1, [
      {
        id: ctx.functionCallId,
        name,
        agentName: call?.agentName ?? ctx.agentName,
        durationMs: call ? Math.max(0, Date.now() - call.startedAt) : undefined,
        error: failed,
        errorType: error ? classifyError(error) : failed ? 'app_error' : undefined,
        args: call?.args,
        result,
      },
    ]);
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
      if (
        !turn ||
        event.partial ||
        !(turn.interaction.captureContent || turn.interaction.keepsText)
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
    const errorType = ctx.abortSignal?.aborted
      ? 'cancelled'
      : (turn.errorType ?? (error ? classifyError(error) : undefined));
    for (const [key, call] of turn.calls)
      this.#record(turn, key, call, call.response, errorType ?? 'cancelled');
    if (turn.owned)
      turn.interaction.end({
        responseText: turn.answer,
        ...(errorType ? { errorType, status: statusForErrorType(errorType) } : {}),
      });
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
