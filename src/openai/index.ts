import { contentProjection } from '../core/capture-value.js';
/**
 * OpenAI client wrapper: `@rudderstack/ai/openai`.
 *
 * @packageDocumentation
 */
import { errorTypeForError, statusForErrorType } from '../core/errors.js';
import {
  callOptions,
  nonEmpty,
  recordInteractionCall,
  type CallOptions,
  type Interaction,
} from '../core/interaction.js';
import type { GenAiMessage, GenAiPart } from '../core/call-content.js';
import {
  audioMime,
  blobPart,
  fileRefPart,
  responseOf,
  message,
  messages,
  otherPart,
  textPart,
  toolCallId,
  toolCallPart,
  toolCalls,
  toolResponsePart,
  uriPart,
} from '../core/genai-messages.js';
import { state } from '../core/state.js';
import { reportedCost } from '../core/pricing.js';
import { toolResultOutcome, parseToolValue } from '../core/tool-rules.js';
import type { AnalyticsClient } from '../core/types.js';
import {
  BaseStreamObserver,
  buildInterceptor,
  wrapClient,
  type StreamEnd,
  type Wrapped,
} from '../internal/intercept.js';

export interface WrapOpenAIOptions extends CallOptions {
  /** RudderStack client for calls made through this wrapper when no interaction or context names one. */
  analytics?: AnalyticsClient | undefined;
  /**
   * Provider label sent as `provider`. Defaults to `openai`; set it for
   * OpenAI-compatible endpoints (`openrouter`, `litellm`, `azure.ai.openai`, `vllm`…).
   */
  provider?: string | undefined;
  /**
   * Ask streamed chat completions for usage (`stream_options.include_usage`), so tokens and cost
   * are known. Default: asked on every host; a request the host rejects (HTTP 400 or 422 naming the
   * parameter, or with no error code) is sent once more without it, and once a host names it this
   * client and its `withOptions()` copies stop adding it there. `true` always adds it
   * (no fallback), `false` never does.
   */
  streamUsage?: boolean | undefined;
}

interface ChatUsage {
  cost?: unknown;
  prompt_tokens?: number;
  completion_tokens?: number;
  prompt_tokens_details?: { cached_tokens?: number } | null;
  completion_tokens_details?: { reasoning_tokens?: number } | null;
}
interface ChatToolCall {
  id?: string;
  function?: { name?: string; arguments?: string };
  custom?: { name?: string; input?: string };
}
interface ChatChoice {
  index?: number;
  finish_reason?: string | null;
  message?: {
    content?: string | null;
    refusal?: string | null;
    tool_calls?: ChatToolCall[] | null;
  };
  delta?: {
    content?: string | null;
    refusal?: string | null;
    tool_calls?: Array<ChatToolCall & { index: number }> | null;
  };
}
interface ChatResponse {
  id?: string;
  model?: string;
  service_tier?: string | null;
  usage?: ChatUsage | null;
  choices?: ChatChoice[];
}
interface ResponsesUsage {
  cost?: unknown;
  input_tokens?: number;
  output_tokens?: number;
  input_tokens_details?: { cached_tokens?: number } | null;
  output_tokens_details?: { reasoning_tokens?: number } | null;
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
  service_tier?: string | null;
  status?: string;
  usage?: ResponsesUsage | null;
  output?: ResponsesItem[];
  incomplete_details?: { reason?: string } | null;
  error?: { code?: string } | null;
}

const INTEGRATION = 'openai' as const;
/** What a gateway reports in its response headers (the LiteLLM proxy). */
interface GatewayHeaders {
  costUsd?: number | undefined;
  /** The deployment that served the call; the body's `model` is the alias the app asked for. */
  model?: string | undefined;
}
const gatewayHeaders = (response: Response | undefined): GatewayHeaders => ({
  costUsd: reportedCost(response?.headers.get('x-litellm-response-cost')),
  model: nonEmpty(response?.headers.get('x-litellm-model-name') ?? undefined),
});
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
// Hosted tools OpenAI bills per call; function, custom, MCP and computer calls are not.
const SERVER_TOOLS: Record<string, string> = {
  web_search_call: 'web_search',
  file_search_call: 'file_search',
  code_interpreter_call: 'code_interpreter',
  image_generation_call: 'image_generation',
};
function serverToolCalls(output: ResponsesItem[]): Record<string, number> | undefined {
  const counts: Record<string, number> = {};
  for (const item of output) {
    const kind = item.type && SERVER_TOOLS[item.type];
    if (kind) counts[kind] = (counts[kind] ?? 0) + 1;
  }
  return Object.keys(counts).length ? counts : undefined;
}
const chatToolName = (tc: ChatToolCall): string | undefined => tc.function?.name ?? tc.custom?.name;
const chatToolArgs = (tc: ChatToolCall): unknown =>
  parseToolValue(tc.function?.arguments ?? tc.custom?.input);
const itemToolArgs = (item: ResponsesItem): unknown =>
  parseToolValue(nonEmpty(item.arguments) ?? nonEmpty(item.input));

/** A URL or `data:` URI as a part: inline data keeps its kind only. */
function mediaPart(modality: string, url: unknown): GenAiPart[] {
  return uriPart(modality, url);
}

/** An OpenAI file input: by `file_id`, URL, or inline `file_data` (kind only). */
function filePart(part: Record<string, unknown>): GenAiPart[] {
  const file = (part.file ?? part) as Record<string, unknown>;
  if (typeof file.file_id === 'string') return fileRefPart('document', file.file_id);
  if (typeof file.file_url === 'string') return uriPart('document', file.file_url);
  // `file_data` is a `data:` URI or raw base64: either way, kind only.
  return typeof file.file_data === 'string'
    ? /^data:/i.test(file.file_data)
      ? uriPart('document', file.file_data)
      : [blobPart('document')]
    : otherPart(part.type);
}

/** Content of an OpenAI message or Responses item: a string, or typed parts. */
function openaiParts(content: unknown): GenAiPart[] {
  if (typeof content === 'string') return textPart(content);
  if (!Array.isArray(content)) return [];
  return content.flatMap((c: unknown): GenAiPart[] => {
    const part = (c ?? {}) as Record<string, unknown>;
    const type = typeof part.type === 'string' ? part.type : undefined;
    switch (type) {
      case 'text':
      case 'input_text':
      case 'output_text':
        return textPart(part.text);
      case 'refusal':
        return textPart(part.refusal);
      case 'image_url':
        return mediaPart('image', (part.image_url as { url?: unknown } | undefined)?.url);
      case 'input_image':
        return typeof part.file_id === 'string'
          ? fileRefPart('image', part.file_id)
          : mediaPart('image', part.image_url);
      case 'input_audio':
        return [
          blobPart(
            'audio',
            audioMime((part.input_audio as { format?: unknown } | undefined)?.format),
          ),
        ];
      case 'file':
      case 'input_file':
        return filePart(part);
      default:
        return otherPart(type);
    }
  });
}

/** Chat Completions `messages` as GenAI messages (`developer` is `system`). */
function chatInputMessages(params: Record<string, unknown>): GenAiMessage[] {
  if (!Array.isArray(params.messages)) return [];
  return messages(
    (params.messages as Array<Record<string, unknown> | null>).map((m) => {
      if (!m) return undefined;
      if (m.role === 'tool' || m.role === 'function')
        return message('tool', [
          toolResponsePart(m.tool_call_id ?? m.name, textOrParts(m.content)),
        ]);
      const calls = Array.isArray(m.tool_calls) ? (m.tool_calls as ChatToolCall[]) : [];
      const legacy = m.function_call as { name?: unknown; arguments?: unknown } | undefined;
      return message(m.role === 'developer' ? 'system' : String(m.role), [
        ...openaiParts(m.content),
        ...calls.flatMap((t) =>
          toolCallPart(t.id, chatToolName(t), t.function?.arguments ?? t.custom?.input),
        ),
        ...(legacy ? toolCallPart(undefined, legacy.name, legacy.arguments) : []),
      ]);
    }),
  );
}

/** A tool result's content: text as a string, anything else as its parts. */
function textOrParts(content: unknown): unknown {
  if (typeof content === 'string' || content === undefined) return content;
  return responseOf(openaiParts(content));
}

/** Responses `instructions` and `input` as GenAI messages. */
function responsesInputMessages(params: Record<string, unknown>): GenAiMessage[] {
  const input = params.input;
  const items = Array.isArray(input) ? (input as Array<Record<string, unknown> | null>) : [];
  return messages([
    typeof params.instructions === 'string'
      ? message('system', textPart(params.instructions))
      : undefined,
    typeof input === 'string' ? message('user', textPart(input)) : undefined,
    ...items.map((item) => {
      if (!item) return undefined;
      const type = typeof item.type === 'string' ? item.type : 'message';
      if (type === 'function_call' || type === 'custom_tool_call')
        return message(
          'assistant',
          toolCallPart(item.call_id ?? item.id, item.name, item.arguments ?? item.input),
        );
      if (type.endsWith('_call_output'))
        return message('tool', [toolResponsePart(item.call_id, textOrParts(item.output))]);
      if (type === 'message')
        return message(
          item.role === 'developer' ? 'system' : String(item.role),
          openaiParts(item.content),
        );
      return message('assistant', otherPart(type));
    }),
  ]);
}

/** Parse helpers throw on length or filtering after a billed response, so the answer fails. */
function parseThrows(response: ChatResponse, options: unknown): string | undefined {
  const opts = options as
    | { __metadata?: { helperMethod?: unknown }; headers?: Record<string, unknown> }
    | null
    | undefined;
  // Early openai 7.x marks the helper with a header instead of `__metadata`.
  const helper = opts?.__metadata?.helperMethod ?? opts?.headers?.['X-Stainless-Helper-Method'];
  if (helper !== 'chat.completions.parse') return undefined;
  return (
    (response.choices ?? [])
      .map((c) => c.finish_reason)
      .find((r) => r === 'length' || r === 'content_filter') ?? undefined
  );
}

// Responses API incomplete reasons in Chat Completions' finish_reason terms.
const INCOMPLETE: Record<string, string> = { max_output_tokens: 'length' };

/** Outputs of earlier tool calls the next request sends back (no error flag: outcome unknown). */
function recordChatToolResults(interaction: Interaction, params: Record<string, unknown>): void {
  if (!Array.isArray(params.messages)) return;
  for (const m of params.messages as Array<{
    role?: string;
    tool_call_id?: string;
    content?: unknown;
  } | null>) {
    if (m?.role === 'tool')
      interaction.recordToolResult(
        m.tool_call_id,
        toolResultOutcome({ result: m.content }, { parseResult: true }),
      );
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
      interaction.recordToolResult(
        item.call_id,
        toolResultOutcome({ result: item.output }, { parseResult: true }),
      );
  }
}

function chatInterceptor(
  provider: string,
  analytics: AnalyticsClient | undefined,
  streamUsage: boolean | undefined,
  usage: { rejected: boolean },
  details: CallOptions,
) {
  class ChatObserver extends BaseStreamObserver {
    override incomplete = state.config.emitSpans;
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

    /** The served model a gateway named in its headers, which wins over the chunks' alias. */
    servedModel: string | undefined;

    override onChunk(raw: unknown): boolean {
      const chunk = raw as ChatResponse;
      // Azure OpenAI sends chunks with an empty model and id (prompt_filter_results).
      this.model = this.servedModel ?? nonEmpty(chunk.model) ?? this.model;
      this.responseId = nonEmpty(chunk.id) ?? this.responseId;
      this.serviceTier = chunk.service_tier ?? this.serviceTier;
      if (chunk.usage) {
        this.inputTokens = chunk.usage.prompt_tokens ?? 0;
        this.outputTokens = chunk.usage.completion_tokens ?? 0;
        this.reasoningTokens = chunk.usage.completion_tokens_details?.reasoning_tokens;
        this.cachedInputTokens = chunk.usage.prompt_tokens_details?.cached_tokens ?? 0;
        this.costUsd = reportedCost(chunk.usage.cost) ?? this.costUsd;
      }
      const choices = chunk.choices ?? [];
      for (const choice of choices) {
        if (choice.delta?.content || choice.delta?.refusal || choice.delta?.tool_calls?.length) {
          this.noteFirstToken();
        }
        if ((choice.index ?? 0) === 0) {
          this.noteProjectedText(choice.delta, (delta) => delta?.content);
        }
        // Tool indices are per choice: key by choice and tool index so n > 1 is not undercounted.
        for (const tc of choice.delta?.tool_calls ?? []) {
          const key = `${String(choice.index ?? 0)}:${String(tc.index)}`;
          this.noteTool(key, tc.id, chatToolName(tc));
          this.noteProjectedTool(key, choice.delta, (delta) => {
            const call = delta?.tool_calls?.find((call) => call?.index === tc.index);
            return call ? { ...toolCallId(call.id), name: chatToolName(call) } : undefined;
          });
          this.noteProjectedToolArgs(key, choice.delta, (delta) => {
            const call = delta?.tool_calls?.find((call) => call?.index === tc.index);
            return call?.function?.arguments ?? call?.custom?.input;
          });
          this.noteToolArgs(key, tc.function?.arguments ?? tc.custom?.input);
        }
        // the answer's finish reason is the first choice's
        if (choice.finish_reason && (choice.index ?? 0) === 0) {
          this.finishReason = choice.finish_reason;
          this.incomplete = false;
          this.terminalObserved = true;
        }
      }
      // Hide the usage-only chunk we asked for, so the caller sees exactly what they requested.
      return !(this.#injected && choices.length === 0 && chunk.usage);
    }
  }

  return buildInterceptor({
    provider,
    integration: INTEGRATION,
    analytics,
    details,
    onRequest: recordChatToolResults,
    inputMessages: chatInputMessages,
    onResponse(interaction, raw, requestedModel, startedAt, options, httpResponse) {
      const gateway = gatewayHeaders(httpResponse);
      const response = raw as ChatResponse;
      const usage = response.usage;
      const choice = response.choices?.[0];
      // A refusal (structured outputs) finishes with stop on the wire; name it as Anthropic does.
      const finishReason = choice?.message?.refusal
        ? 'refusal'
        : (choice?.finish_reason ?? undefined);
      // every returned choice was generated: count the tool calls of all of them
      const tools = (response.choices ?? []).flatMap((c) =>
        (c?.message?.tool_calls ?? [])
          .filter((t) => t != null)
          .map((t) => ({
            id: t.id,
            name: chatToolName(t),
            args: chatToolArgs(t),
          })),
      );
      const recorded = recordInteractionCall(interaction, {
        integration: INTEGRATION,
        provider,
        model: gateway.model ?? response.model ?? requestedModel,
        requestedModel,
        inputTokens: usage?.prompt_tokens ?? 0, // includes cached tokens
        outputTokens: usage?.completion_tokens ?? 0,
        reasoningTokens: usage?.completion_tokens_details?.reasoning_tokens,
        cachedInputTokens: usage?.prompt_tokens_details?.cached_tokens ?? 0,
        costUsd: reportedCost(usage?.cost) ?? gateway.costUsd,
        serviceTier: response.service_tier,
        responseId: response.id,
        finishReason,
        usageKnown: usage != null,
        startedAt,
        outputText: contentProjection(choice?.message, (message) => message?.content ?? undefined),
        outputToolCalls: interaction.capturesWrapperContent
          ? contentProjection(response.choices, (choices) =>
              toolCalls(
                (choices ?? []).flatMap((c) =>
                  (c?.message?.tool_calls ?? [])
                    .filter((t) => t != null)
                    .map((t) => ({
                      id: t.id,
                      name: chatToolName(t),
                      args: chatToolArgs(t),
                    })),
                ),
              ),
            )
          : undefined,
      });
      // a repeated response (same ID) must not add its tool calls again
      if (recorded && tools.length) interaction.recordToolCall(tools.length, tools);
      const thrown = parseThrows(response, options);
      // length is a cap (incomplete), content_filter a failure (error).
      if (recorded && thrown) interaction.hintOutcome(statusForErrorType(thrown), thrown);
    },
    // Ask for usage in the final chunk, without mutating the caller's params.
    prepareStream(params) {
      const options = params.stream_options as { include_usage?: boolean } | null | undefined;
      if (options?.include_usage || streamUsage === false || usage.rejected)
        return { params, state: false };
      return {
        params: { ...params, stream_options: { ...(options ?? {}), include_usage: true } },
        state: true,
        // Some OpenAI-compatible hosts reject stream_options: never break the caller's request.
        fallback:
          streamUsage === true
            ? undefined
            : {
                params,
                state: false,
                accepted: () => {
                  usage.rejected = true;
                },
                names: ['stream_options', 'include_usage'],
              },
      };
    },
    makeObserver: (interaction, ephemeral, model, injected, httpResponse) => {
      const observer = new ChatObserver(interaction, ephemeral, model, injected === true);
      const gateway = gatewayHeaders(httpResponse);
      observer.costUsd = gateway.costUsd;
      observer.servedModel = gateway.model;
      return observer;
    },
  });
}

/** Text of a Responses API output (`output_text` is only on SDK-parsed responses). */
function responsesText(response: ResponsesResponse): string | undefined {
  const parts = (response.output ?? []).flatMap((item) =>
    item?.type === 'message' && Array.isArray(item.content)
      ? item.content.flatMap((c) => (c?.type === 'output_text' && c.text ? [c.text] : []))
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
  gateway: GatewayHeaders = {},
  streamedText?: string,
): boolean {
  // A background response (queued / in_progress) is not a finished call; responses.retrieve
  // polling is not tracked, so report nothing rather than a false successful answer.
  if (response.status === 'queued' || response.status === 'in_progress') return false;
  const usage = response.usage;
  const failed = response.status === 'failed';
  const output = response.output ?? [];
  const tools = output
    .filter((o) => isToolCall(o.type))
    .map((o) => ({
      id: o.call_id ?? o.id,
      name: itemToolName(o),
      mcpServer: itemMcpServer(o),
      args: itemToolArgs(o),
    }));
  const messages = output.filter((o) => o.type === 'message');
  const errorType = failed
    ? errorTypeForError({ code: response.error?.code })
    : response.status === 'cancelled'
      ? 'cancelled'
      : undefined;
  let finishReason: string | undefined;
  if (response.status === 'completed') {
    if (messages.some((m) => m.content?.some((c) => c.type === 'refusal')))
      finishReason = 'refusal';
    // Only tool calls: the model handed over to the app, as Chat Completions' tool_calls says.
    else finishReason = tools.length && !messages.length ? 'tool_calls' : 'stop';
  } else {
    const reason = response.incomplete_details?.reason;
    finishReason = (reason && INCOMPLETE[reason]) ?? reason ?? response.status;
  }
  const recorded = recordInteractionCall(interaction, {
    integration: INTEGRATION,
    provider,
    model: gateway.model ?? response.model ?? requestedModel,
    requestedModel,
    inputTokens: usage?.input_tokens ?? 0, // includes cached tokens
    outputTokens: usage?.output_tokens ?? 0,
    reasoningTokens: usage?.output_tokens_details?.reasoning_tokens,
    cachedInputTokens: usage?.input_tokens_details?.cached_tokens ?? 0,
    costUsd: errorType === 'cancelled' ? undefined : (reportedCost(usage?.cost) ?? gateway.costUsd),
    serviceTier: response.service_tier,
    serverToolCalls: serverToolCalls(output),
    responseId: response.id,
    finishReason,
    // A failed response arrives as a normal object, not an exception: keep its usage, record the error.
    errorType,
    usageKnown: usageKnown && usage != null,
    startedAt,
    outputText:
      streamedText ??
      (response.output == null
        ? response.output_text
        : // The SDK's `output_text` copies the original output, so derive it from the resolved one.
          contentProjection(
            response.output,
            (resolved) =>
              responsesText({ output: resolved }) ??
              (typeof response.output_text === 'string' ? '' : undefined),
          )),
    outputToolCalls: interaction.capturesWrapperContent
      ? contentProjection(output, (items) =>
          toolCalls(
            (items ?? [])
              .filter((item) => item && isToolCall(item.type))
              .map((item) => ({
                id: item.call_id ?? item.id,
                name: itemToolName(item),
                args: parseToolValue(item.arguments ?? item.input),
              })),
          ),
        )
      : undefined,
  });
  // a repeated response (same ID) must not add its tool calls again
  if (recorded && tools.length) interaction.recordToolCall(tools.length, tools);
  return true;
}

function responsesInterceptor(
  provider: string,
  analytics: AnalyticsClient | undefined,
  details: CallOptions,
) {
  class ResponsesObserver extends BaseStreamObserver {
    #final: ResponsesResponse | undefined;
    #textObserved = false;
    gateway: GatewayHeaders = {};
    // Until a terminal event arrives, a stream that just stops is a cut-off answer.
    override incomplete = true;

    override onChunk(raw: unknown): boolean {
      const event = raw as {
        type?: string;
        response?: ResponsesResponse;
        item?: ResponsesItem;
        delta?: unknown;
      };
      if (event.type?.endsWith('.delta')) this.noteFirstToken();
      if (event.type === 'response.output_text.delta') {
        if (this.needsText) this.#textObserved = true;
        this.noteProjectedText(event, (view) => view?.delta);
      }
      // tool items count as they arrive, so a stream that fails later still reports them
      if (event.item && isToolCall(event.item.type)) {
        const id = event.item.call_id ?? event.item.id;
        const key = event.item.id ?? id ?? String(this.tools.size);
        // A stream that fails or is cut off reports these items, so they keep their serializer.
        this.noteProjectedTool(key, event.item, (item) =>
          item && isToolCall(item.type)
            ? {
                ...toolCallId(item.call_id ?? item.id),
                name: itemToolName(item),
                args: itemToolArgs(item),
              }
            : undefined,
        );
        this.noteTool(
          key,
          id,
          itemToolName(event.item),
          itemToolArgs(event.item),
          itemMcpServer(event.item),
        );
      }
      if (event.response) {
        this.model = this.gateway.model ?? event.response.model ?? this.model;
        this.responseId = event.response.id ?? this.responseId;
        this.serviceTier = event.response.service_tier ?? this.serviceTier;
      }
      if (
        event.type === 'response.completed' ||
        event.type === 'response.incomplete' ||
        event.type === 'response.failed' ||
        event.type === 'response.cancelled'
      ) {
        this.#final = event.response;
        this.incomplete = false;
        this.terminalObserved = true;
      }
      return true;
    }

    override finish(end: StreamEnd, err?: unknown): void {
      if (
        this.#final &&
        (end !== 'error' || (this.details?.wrapperSpan && errorTypeForError(err) === 'cancelled'))
      ) {
        recordResponse(
          provider,
          this.interaction,
          this.#final,
          this.requestedModel,
          this.startedAt,
          true,
          this.gateway,
          this.#textObserved ? this.text : undefined,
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
    details,
    onRequest: recordResponsesToolResults,
    inputMessages: responsesInputMessages,
    // A non-streamed background response is only queued: its outcome comes from polling, which is
    // not tracked, so the call passes through rather than leave an answer that never ends.
    untracked: (params) => params.background === true && params.stream !== true,
    onResponse: (interaction, raw, requestedModel, startedAt, _options, httpResponse) =>
      recordResponse(
        provider,
        interaction,
        raw as ResponsesResponse,
        requestedModel,
        startedAt,
        true,
        gatewayHeaders(httpResponse),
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
      observer.gateway = gatewayHeaders(httpResponse);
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
  return wrap(client, options, new Map());
}

/** `rejected`: per base URL, whether the host rejected stream_options, shared with `withOptions()` copies. */
function wrap<T extends object>(
  client: T,
  options: WrapOpenAIOptions,
  rejected: Map<string, { rejected: boolean }>,
): Wrapped<T> {
  const provider = options.provider ?? 'openai';
  const details = callOptions(options);
  const responses = responsesInterceptor(provider, options.analytics, details);
  const host = String((client as { baseURL?: unknown }).baseURL);
  const usage = rejected.get(host) ?? { rejected: false };
  rejected.set(host, usage);
  return wrapClient(
    client,
    {
      'chat.completions.create': chatInterceptor(
        provider,
        options.analytics,
        options.streamUsage,
        usage,
        details,
      ),
      'responses.create': responses,
      'beta.responses.create': responses,
    },
    // Apps often call withOptions() per request: a copy must not pay a rejected request again.
    (copy) => wrap(copy, options, rejected),
  );
}

export type { Wrapped };
