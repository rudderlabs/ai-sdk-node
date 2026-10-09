/**
 * OpenAI client wrapper: `@rudderstack/ai/openai`.
 *
 * @packageDocumentation
 */
import type { Interaction } from '../core/interaction.js';
import type { AnalyticsClient } from '../core/types.js';
import {
  BaseStreamObserver,
  buildInterceptor,
  wrapClient,
  type StreamEnd,
  type Wrapped,
} from '../internal/intercept.js';

/** Options for {@link wrapOpenAI}. */
export interface WrapOpenAIOptions {
  /** RudderStack client for calls made through this wrapper when no interaction or context names one. */
  analytics?: AnalyticsClient | undefined;
  /**
   * Provider label sent as `provider`. Defaults to `openai`; set it for
   * OpenAI-compatible endpoints (`openrouter`, `azure.ai.openai`, `vllm`…).
   */
  provider?: string | undefined;
}

interface ChatUsage {
  prompt_tokens?: number;
  completion_tokens?: number;
  prompt_tokens_details?: { cached_tokens?: number } | null;
}
interface ChatChoice {
  index?: number;
  finish_reason?: string | null;
  message?: { tool_calls?: unknown[] | null };
  delta?: {
    content?: string | null;
    refusal?: string | null;
    tool_calls?: Array<{ index: number }> | null;
  };
}
interface ChatResponse {
  id?: string;
  model?: string;
  usage?: ChatUsage | null;
  choices?: ChatChoice[];
}
interface ResponsesUsage {
  input_tokens?: number;
  output_tokens?: number;
  input_tokens_details?: { cached_tokens?: number } | null;
}
interface ResponsesResponse {
  id?: string;
  model?: string;
  status?: string;
  usage?: ResponsesUsage | null;
  output?: Array<{ type?: string }>;
  incomplete_details?: { reason?: string } | null;
}

const INTEGRATION = 'openai' as const;
// Every tool the model invoked is an output item named `*_call`: function and custom
// tools plus built-in ones (web_search_call, file_search_call, code_interpreter_call,
// mcp_call, computer_call, image_generation_call...).
const isToolCall = (type: string | undefined): boolean => type?.endsWith('_call') ?? false;

function chatInterceptor(provider: string, analytics: AnalyticsClient | undefined) {
  class ChatObserver extends BaseStreamObserver {
    readonly #injected: boolean;
    // Tool indices are per choice: key by choice and tool index so n > 1 is not undercounted.
    readonly #toolIndices = new Set<string>();

    constructor(
      interaction: Interaction,
      ephemeral: boolean,
      model: string | undefined,
      injected: boolean,
    ) {
      super(provider, INTEGRATION, interaction, ephemeral, model);
      this.#injected = injected;
    }

    override onChunk(raw: unknown): boolean {
      const chunk = raw as ChatResponse;
      this.model = chunk.model ?? this.model;
      this.responseId = chunk.id ?? this.responseId;
      if (chunk.usage) {
        this.inputTokens = chunk.usage.prompt_tokens ?? 0;
        this.outputTokens = chunk.usage.completion_tokens ?? 0;
        this.cachedInputTokens = chunk.usage.prompt_tokens_details?.cached_tokens ?? 0;
      }
      const choices = chunk.choices ?? [];
      for (const choice of choices) {
        if (choice.delta?.content || choice.delta?.refusal || choice.delta?.tool_calls?.length) {
          this.interaction.markFirstToken();
        }
        for (const tc of choice.delta?.tool_calls ?? []) {
          this.#toolIndices.add(`${String(choice.index ?? 0)}:${String(tc.index)}`);
        }
        if (choice.finish_reason) this.finishReason = choice.finish_reason;
      }
      this.toolCalls = this.#toolIndices.size;
      // Hide the usage-only chunk we asked for, so the caller sees exactly what they requested.
      return !(this.#injected && choices.length === 0 && chunk.usage);
    }
  }

  return buildInterceptor({
    provider,
    integration: INTEGRATION,
    analytics,
    onResponse(interaction, raw, requestedModel) {
      const response = raw as ChatResponse;
      const usage = response.usage;
      const choice = response.choices?.[0];
      const recorded = interaction.recordCall({
        integration: INTEGRATION,
        provider,
        model: response.model ?? requestedModel,
        inputTokens: usage?.prompt_tokens ?? 0, // includes cached tokens
        outputTokens: usage?.completion_tokens ?? 0,
        cachedInputTokens: usage?.prompt_tokens_details?.cached_tokens ?? 0,
        responseId: response.id,
        finishReason: choice?.finish_reason ?? undefined,
        usageKnown: usage != null,
      });
      // every returned choice was generated: count the tool calls of all of them
      const toolCalls = (response.choices ?? []).reduce(
        (n, c) => n + (c.message?.tool_calls?.length ?? 0),
        0,
      );
      // a repeated response (same ID) must not add its tool calls again
      if (recorded && toolCalls) interaction.recordToolCall(toolCalls);
    },
    // Ask for usage in the final chunk, without mutating the caller's params.
    prepareStream(params) {
      const options = params.stream_options as { include_usage?: boolean } | null | undefined;
      if (options?.include_usage) return { params, state: false };
      return {
        params: {
          ...params,
          stream_options: { ...(options ?? {}), include_usage: true },
        },
        state: true,
      };
    },
    makeObserver: (interaction, ephemeral, model, injected) =>
      new ChatObserver(interaction, ephemeral, model, injected === true),
  });
}

function recordResponse(
  provider: string,
  interaction: Interaction,
  response: ResponsesResponse,
  requestedModel: string | undefined,
  usageKnown = true,
): boolean {
  // A background response (queued / in_progress) is not a finished call; responses.retrieve
  // polling is not tracked, so report nothing rather than a false successful answer.
  if (response.status === 'queued' || response.status === 'in_progress') return false;
  const usage = response.usage;
  const failed = response.status === 'failed';
  const toolCalls = (response.output ?? []).filter((o) => isToolCall(o.type)).length;
  const recorded = interaction.recordCall({
    integration: INTEGRATION,
    provider,
    model: response.model ?? requestedModel,
    inputTokens: usage?.input_tokens ?? 0, // includes cached tokens
    outputTokens: usage?.output_tokens ?? 0,
    cachedInputTokens: usage?.input_tokens_details?.cached_tokens ?? 0,
    responseId: response.id,
    finishReason:
      response.status === 'completed'
        ? 'stop'
        : (response.incomplete_details?.reason ?? response.status),
    // A failed response arrives as a normal object, not an exception: keep its usage, record the error.
    errorType: failed ? 'api_error' : undefined,
    usageKnown: usageKnown && usage != null,
  });
  // a repeated response (same ID) must not add its tool calls again
  if (recorded && toolCalls) interaction.recordToolCall(toolCalls);
  return true;
}

function responsesInterceptor(provider: string, analytics: AnalyticsClient | undefined) {
  class ResponsesObserver extends BaseStreamObserver {
    #final: ResponsesResponse | undefined;

    override onChunk(raw: unknown): boolean {
      const event = raw as { type?: string; response?: ResponsesResponse };
      if (event.type?.endsWith('.delta')) this.interaction.markFirstToken();
      if (event.response) {
        this.model = event.response.model ?? this.model;
        this.responseId = event.response.id ?? this.responseId;
      }
      if (
        event.type === 'response.completed' ||
        event.type === 'response.incomplete' ||
        event.type === 'response.failed'
      ) {
        this.#final = event.response;
      }
      return true;
    }

    override finish(end: StreamEnd, err?: unknown): void {
      if (this.#final && end !== 'error') {
        recordResponse(provider, this.interaction, this.#final, this.model);
        if (this.ephemeral) this.interaction.end();
        return;
      }
      super.finish(end, err);
    }
  }

  return buildInterceptor({
    provider,
    integration: INTEGRATION,
    analytics,
    onResponse: (interaction, raw, requestedModel) =>
      recordResponse(provider, interaction, raw as ResponsesResponse, requestedModel),
    makeObserver: (interaction, ephemeral, model) =>
      new ResponsesObserver(provider, INTEGRATION, interaction, ephemeral, model),
  });
}

/**
 * Returns a tracked view of an `openai` client. The original client is not modified;
 * `wrapped.unwrapped` returns it.
 *
 * Tracks `chat.completions.create` and `responses.create`, streaming or not, and the
 * helpers built on them (`chat.completions.parse` / `stream` / `runTools`,
 * `responses.parse` / `stream`). `.withResponse()` keeps working. Calls inside
 * `aiInteraction()` report into that interaction; a call outside one emits its own
 * `ai_response_received`.
 *
 * @example
 * ```ts
 * import OpenAI from 'openai';
 * import { wrapOpenAI } from '@rudderstack/ai/openai';
 *
 * const openai = wrapOpenAI(new OpenAI(), { analytics });
 * ```
 */
export function wrapOpenAI<T extends object>(
  client: T,
  options: WrapOpenAIOptions = {},
): Wrapped<T> {
  const provider = options.provider ?? 'openai';
  return wrapClient(client, {
    'chat.completions.create': chatInterceptor(provider, options.analytics),
    'responses.create': responsesInterceptor(provider, options.analytics),
  });
}

export type { Wrapped };
