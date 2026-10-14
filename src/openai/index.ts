/**
 * OpenAI client wrapper: `@rudderstack/ai/openai`.
 *
 * @packageDocumentation
 */
import { errorTypeForError } from '../core/errors.js';
import { nonEmpty, type Interaction } from '../core/interaction.js';
import { parseToolValue } from '../core/tool-rules.js';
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
   * OpenAI-compatible endpoints (`openrouter`, `litellm`, `azure.ai.openai`, `vllm`…).
   */
  provider?: string | undefined;
  /**
   * Ask streamed chat completions for usage (`stream_options.include_usage`), so tokens and cost
   * are known. Default: only for `api.openai.com`, because some OpenAI-compatible endpoints reject
   * the parameter; set `true` for endpoints that support it, `false` to never add it.
   */
  streamUsage?: boolean | undefined;
}

/** Whether the client talks to the OpenAI API itself (which always accepts `stream_options`). */
function officialHost(client: object): boolean {
  try {
    return new URL(String((client as { baseURL?: unknown }).baseURL)).hostname === 'api.openai.com';
  } catch {
    return false;
  }
}

interface ChatUsage {
  cost?: unknown;
  prompt_tokens?: number;
  completion_tokens?: number;
  prompt_tokens_details?: { cached_tokens?: number } | null;
}
interface ChatToolCall {
  id?: string;
  function?: { name?: string; arguments?: string };
  custom?: { name?: string; input?: string };
}
interface ChatChoice {
  index?: number;
  finish_reason?: string | null;
  message?: { content?: string | null; tool_calls?: ChatToolCall[] | null };
  delta?: {
    content?: string | null;
    refusal?: string | null;
    tool_calls?: Array<ChatToolCall & { index: number }> | null;
  };
}
interface ChatResponse {
  id?: string;
  model?: string;
  usage?: ChatUsage | null;
  choices?: ChatChoice[];
}
interface ResponsesUsage {
  cost?: unknown;
  input_tokens?: number;
  output_tokens?: number;
  input_tokens_details?: { cached_tokens?: number } | null;
}
interface ResponsesItem {
  type?: string;
  id?: string;
  call_id?: string;
  name?: string;
  server_label?: string;
  server_name?: string;
  server?: string;
  arguments?: string;
  input?: string;
  content?: Array<{ type?: string; text?: string }>;
}
interface ResponsesResponse {
  id?: string;
  output_text?: string;
  model?: string;
  status?: string;
  usage?: ResponsesUsage | null;
  output?: ResponsesItem[];
  incomplete_details?: { reason?: string } | null;
  error?: { code?: string } | null;
}

const INTEGRATION = 'openai' as const;
const costOf = (value: unknown): number | undefined => {
  if (typeof value === 'string' && value.trim() === '') return undefined;
  const cost = typeof value === 'number' ? value : typeof value === 'string' ? Number(value) : NaN;
  return Number.isFinite(cost) && cost >= 0 ? cost : undefined;
};
const proxyCost = (response: Response | undefined): number | undefined =>
  costOf(response?.headers.get('x-litellm-response-cost'));
// Every tool the model invoked is an output item named `*_call`: function and custom
// tools plus built-in ones (web_search_call, file_search_call, code_interpreter_call,
// mcp_call, computer_call, image_generation_call...).
const isToolCall = (type: string | undefined): boolean => type?.endsWith('_call') ?? false;
// Built-in tools have no name: `web_search_call` is the `web_search` tool.
const itemToolName = (item: ResponsesItem): string | undefined =>
  item.name ?? item.type?.slice(0, -'_call'.length);
const itemMcpServer = (item: ResponsesItem): string | undefined =>
  item.type === 'mcp_call'
    ? (nonEmpty(item.server_label) ?? nonEmpty(item.server_name) ?? nonEmpty(item.server))
    : undefined;
const chatToolName = (tc: ChatToolCall): string | undefined => tc.function?.name ?? tc.custom?.name;
const chatToolArgs = (tc: ChatToolCall): unknown =>
  parseToolValue(tc.function?.arguments ?? tc.custom?.input);
const itemToolArgs = (item: ResponsesItem): unknown =>
  parseToolValue(nonEmpty(item.arguments) ?? nonEmpty(item.input));

/** Outputs of earlier tool calls the next request sends back (no error flag: outcome unknown). */
function recordChatToolResults(interaction: Interaction, params: Record<string, unknown>): void {
  if (!Array.isArray(params.messages)) return;
  for (const m of params.messages as Array<{
    role?: string;
    tool_call_id?: string;
    content?: unknown;
  } | null>) {
    if (m?.role === 'tool')
      interaction.recordToolResult(m.tool_call_id, { result: parseToolValue(m.content) });
  }
}

function recordResponsesToolResults(
  interaction: Interaction,
  params: Record<string, unknown>,
): void {
  if (!Array.isArray(params.input)) return;
  for (const item of params.input as Array<{
    type?: string;
    call_id?: string;
    output?: unknown;
  } | null>) {
    if (item?.type?.endsWith('_call_output'))
      interaction.recordToolResult(item.call_id, { result: parseToolValue(item.output) });
  }
}

function chatInterceptor(
  provider: string,
  analytics: AnalyticsClient | undefined,
  streamUsage: boolean,
) {
  class ChatObserver extends BaseStreamObserver {
    readonly #injected: boolean;

    constructor(
      interaction: Interaction,
      ephemeral: boolean,
      model: string | undefined,
      injected: boolean,
    ) {
      super(provider, INTEGRATION, interaction, ephemeral, model, model);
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
        this.costUsd = costOf(chunk.usage.cost) ?? this.costUsd;
      }
      const choices = chunk.choices ?? [];
      for (const choice of choices) {
        if (choice.delta?.content || choice.delta?.refusal || choice.delta?.tool_calls?.length) {
          this.interaction.firstTokenAt();
        }
        if ((choice.index ?? 0) === 0) this.noteText(choice.delta?.content);
        // Tool indices are per choice: key by choice and tool index so n > 1 is not undercounted.
        for (const tc of choice.delta?.tool_calls ?? []) {
          const key = `${String(choice.index ?? 0)}:${String(tc.index)}`;
          this.noteTool(key, tc.id, chatToolName(tc));
          this.noteToolArgs(key, tc.function?.arguments ?? tc.custom?.input);
        }
        // the answer's finish reason is the first choice's
        if (choice.finish_reason && (choice.index ?? 0) === 0)
          this.finishReason = choice.finish_reason;
      }
      // Hide the usage-only chunk we asked for, so the caller sees exactly what they requested.
      return !(this.#injected && choices.length === 0 && chunk.usage);
    }
  }

  return buildInterceptor({
    provider,
    integration: INTEGRATION,
    analytics,
    onRequest: recordChatToolResults,
    onResponse(interaction, raw, requestedModel, startedAt, httpResponse) {
      const response = raw as ChatResponse;
      const usage = response.usage;
      const choice = response.choices?.[0];
      const recorded = interaction.recordCall({
        integration: INTEGRATION,
        provider,
        model: response.model ?? requestedModel,
        ...(response.model && response.model !== requestedModel ? { requestedModel } : {}),
        inputTokens: usage?.prompt_tokens ?? 0, // includes cached tokens
        outputTokens: usage?.completion_tokens ?? 0,
        cachedInputTokens: usage?.prompt_tokens_details?.cached_tokens ?? 0,
        costUsd: costOf(usage?.cost) ?? proxyCost(httpResponse),
        responseId: response.id,
        finishReason: choice?.finish_reason ?? undefined,
        usageKnown: usage != null,
        startedAt,
        outputText: choice?.message?.content ?? undefined,
      });
      // every returned choice was generated: count the tool calls of all of them
      const tools = (response.choices ?? []).flatMap((c) =>
        (c.message?.tool_calls ?? []).map((t) => ({
          id: t.id,
          name: chatToolName(t),
          args: chatToolArgs(t),
        })),
      );
      // a repeated response (same ID) must not add its tool calls again
      if (recorded && tools.length) interaction.recordToolCall(tools.length, tools);
    },
    // Ask for usage in the final chunk, without mutating the caller's params.
    prepareStream(params) {
      const options = params.stream_options as { include_usage?: boolean } | null | undefined;
      if (options?.include_usage || !streamUsage) return { params, state: false };
      return {
        params: {
          ...params,
          stream_options: { ...(options ?? {}), include_usage: true },
        },
        state: true,
      };
    },
    makeObserver: (interaction, ephemeral, model, injected, httpResponse) => {
      const observer = new ChatObserver(interaction, ephemeral, model, injected === true);
      observer.costUsd = proxyCost(httpResponse);
      return observer;
    },
  });
}

/** Text of a Responses API output (`output_text` is only on SDK-parsed responses). */
function responsesText(response: ResponsesResponse): string | undefined {
  const parts = (response.output ?? []).flatMap((item) =>
    item.type === 'message' && Array.isArray(item.content)
      ? item.content.flatMap((c) => (c.type === 'output_text' && c.text ? [c.text] : []))
      : [],
  );
  return parts.length ? parts.join('') : undefined;
}

function recordResponse(
  provider: string,
  interaction: Interaction,
  response: ResponsesResponse,
  requestedModel: string | undefined,
  startedAt: number | undefined,
  usageKnown = true,
  httpResponse?: Response,
  reportedCost?: number,
): boolean {
  // A background response (queued / in_progress) is not a finished call; responses.retrieve
  // polling is not tracked, so report nothing rather than a false successful answer.
  if (response.status === 'queued' || response.status === 'in_progress') return false;
  const usage = response.usage;
  const failed = response.status === 'failed';
  const tools = (response.output ?? [])
    .filter((o) => isToolCall(o.type))
    .map((o) => ({
      id: o.call_id ?? o.id,
      name: itemToolName(o),
      mcpServer: itemMcpServer(o),
      args: itemToolArgs(o),
    }));
  const recorded = interaction.recordCall({
    integration: INTEGRATION,
    provider,
    model: response.model ?? requestedModel,
    ...(response.model && response.model !== requestedModel ? { requestedModel } : {}),
    inputTokens: usage?.input_tokens ?? 0, // includes cached tokens
    outputTokens: usage?.output_tokens ?? 0,
    cachedInputTokens: usage?.input_tokens_details?.cached_tokens ?? 0,
    costUsd: costOf(usage?.cost) ?? reportedCost ?? proxyCost(httpResponse),
    responseId: response.id,
    finishReason:
      response.status === 'completed'
        ? 'stop'
        : (response.incomplete_details?.reason ?? response.status),
    // A failed response arrives as a normal object, not an exception: keep its usage, record the error.
    errorType: failed
      ? errorTypeForError({ code: response.error?.code })
      : response.status === 'cancelled'
        ? 'cancelled'
        : undefined,
    usageKnown: usageKnown && usage != null,
    startedAt,
    outputText: response.output_text ?? responsesText(response),
  });
  // a repeated response (same ID) must not add its tool calls again
  if (recorded && tools.length) interaction.recordToolCall(tools.length, tools);
  return true;
}

function responsesInterceptor(provider: string, analytics: AnalyticsClient | undefined) {
  class ResponsesObserver extends BaseStreamObserver {
    #final: ResponsesResponse | undefined;
    // Until a terminal event arrives, a stream that just stops is a cut-off answer.
    override incomplete = true;

    override onChunk(raw: unknown): boolean {
      const event = raw as {
        type?: string;
        response?: ResponsesResponse;
        item?: ResponsesItem;
        delta?: unknown;
      };
      if (event.type?.endsWith('.delta')) this.interaction.firstTokenAt();
      if (event.type === 'response.output_text.delta') this.noteText(event.delta);
      // tool items count as they arrive, so a stream that fails later still reports them
      if (event.item && isToolCall(event.item.type)) {
        const id = event.item.call_id ?? event.item.id;
        this.noteTool(
          event.item.id ?? id ?? String(this.tools.size),
          id,
          itemToolName(event.item),
          itemToolArgs(event.item),
          itemMcpServer(event.item),
        );
      }
      if (event.response) {
        this.model = event.response.model ?? this.model;
        this.responseId = event.response.id ?? this.responseId;
      }
      if (
        event.type === 'response.completed' ||
        event.type === 'response.incomplete' ||
        event.type === 'response.failed' ||
        event.type === 'response.cancelled'
      ) {
        this.#final = event.response;
        this.incomplete = false;
      }
      return true;
    }

    override finish(end: StreamEnd, err?: unknown): void {
      if (this.#final && end !== 'error') {
        recordResponse(
          provider,
          this.interaction,
          this.#final,
          this.requestedModel,
          this.startedAt,
          true,
          undefined,
          this.costUsd,
        );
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
    onRequest: recordResponsesToolResults,
    onResponse: (interaction, raw, requestedModel, startedAt, httpResponse) =>
      recordResponse(
        provider,
        interaction,
        raw as ResponsesResponse,
        requestedModel,
        startedAt,
        true,
        httpResponse,
      ),
    makeObserver: (interaction, ephemeral, model, _state, httpResponse) => {
      const observer = new ResponsesObserver(
        provider,
        INTEGRATION,
        interaction,
        ephemeral,
        model,
        model,
      );
      observer.costUsd = proxyCost(httpResponse);
      return observer;
    },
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
  const responses = responsesInterceptor(provider, options.analytics);
  return wrapClient(
    client,
    {
      'chat.completions.create': chatInterceptor(
        provider,
        options.analytics,
        options.streamUsage ?? officialHost(client),
      ),
      'responses.create': responses,
      'beta.responses.create': responses,
    },
    (copy) => wrapOpenAI(copy, options),
  );
}

export type { Wrapped };
