import { contentProjection } from '../core/capture-value.js';
/**
 * Anthropic client wrapper: `@rudderstack/ai/anthropic`.
 *
 * Token normalisation (spec v0.4): Anthropic reports cache reads and writes
 * separately from `input_tokens`. Events report input as the total (uncached +
 * cache read + cache write), with cache reads also counted as cached input, so
 * totals mean the same for every provider.
 *
 * @packageDocumentation
 */
import type { GenAiMessage, GenAiPart } from '../core/call-content.js';
import {
  blobPart,
  fileRefPart,
  responseOf,
  message,
  messages,
  otherPart,
  reasoningPart,
  textPart,
  toolCallId,
  toolCallPart,
  toolCalls,
  toolResponsePart,
  uriPart,
} from '../core/genai-messages.js';
import { callOptions, type CallOptions, type Interaction } from '../core/interaction.js';
import { toolResultOutcome, toolResultContent } from '../core/tool-rules.js';
import type { AnalyticsClient } from '../core/types.js';
import {
  BaseStreamObserver,
  buildInterceptor,
  wrapClient,
  type Wrapped,
} from '../internal/intercept.js';

export interface WrapAnthropicOptions extends CallOptions {
  /** RudderStack client for calls made through this wrapper when no interaction or context names one. */
  analytics?: AnalyticsClient | undefined;
  /** Provider label sent as `provider`. Defaults to `anthropic`; use `aws.bedrock` or `gcp.vertex_ai` for those clients. */
  provider?: string | undefined;
}

interface Usage {
  input_tokens?: number | null;
  output_tokens?: number | null;
  cache_read_input_tokens?: number | null;
  cache_creation_input_tokens?: number | null;
  /** Cache writes per TTL; the 1-hour ones are priced at their own rate. */
  cache_creation?: { ephemeral_1h_input_tokens?: number | null } | null;
  /** Extended thinking: the thinking part of output_tokens. */
  output_tokens_details?: { thinking_tokens?: number | null } | null;
  service_tier?: string | null;
  /** `fast` mode is reported here, not in `service_tier`. */
  speed?: string | null;
  /** Server-side tool runs by kind: `web_search_requests`, `web_fetch_requests`, … */
  server_tool_use?: Record<string, unknown> | null;
}
interface Message {
  id?: string;
  model?: string;
  stop_reason?: string | null;
  usage?: Usage | null;
  content?: Array<{
    type?: string;
    id?: string;
    name?: string;
    server_name?: string;
    input?: unknown;
    text?: string;
  }>;
}

const INTEGRATION = 'anthropic' as const;
const TOOL_BLOCKS = new Set(['tool_use', 'server_tool_use', 'mcp_tool_use']);

function normalise(usage: Usage | null | undefined): {
  total: number;
  read: number;
  write: number;
  write1h: number;
} {
  const read = usage?.cache_read_input_tokens ?? 0;
  const write = usage?.cache_creation_input_tokens ?? 0;
  const write1h = usage?.cache_creation?.ephemeral_1h_input_tokens ?? 0;
  return { total: (usage?.input_tokens ?? 0) + read + write, read, write, write1h };
}

const thinkingTokens = (usage: Usage | null | undefined): number | undefined =>
  usage?.output_tokens_details?.thinking_tokens ?? undefined;

const serviceTier = (usage: Usage | null | undefined): string | undefined =>
  usage?.speed === 'fast' ? 'fast' : (usage?.service_tier ?? undefined);

/** `server_tool_use` counts keyed by kind: `web_search_requests` becomes `web_search`. */
function serverToolCalls(usage: Usage | null | undefined): Record<string, number> | undefined {
  const out: Record<string, number> = {};
  for (const [key, n] of Object.entries(usage?.server_tool_use ?? {}))
    if (key.endsWith('_requests') && typeof n === 'number' && n > 0)
      out[key.slice(0, -'_requests'.length)] = n;
  return Object.keys(out).length ? out : undefined;
}

const USAGE_FIELDS = [
  'input_tokens',
  'cache_read_input_tokens',
  'cache_creation_input_tokens',
  'cache_creation',
] as const;

class MessagesObserver extends BaseStreamObserver {
  // Until message_stop arrives, a stream that just stops is a cut-off answer.
  override incomplete = true;
  readonly #usage: Usage = {};

  // Usage events may carry only some fields (gateways, Bedrock, Vertex): absent ones keep their value.
  #setInput(usage: Usage): void {
    for (const key of USAGE_FIELDS) {
      const value = usage[key];
      if (value != null) (this.#usage as Record<string, unknown>)[key] = value;
    }
    const { total, read, write, write1h } = normalise(this.#usage);
    this.inputTokens = total;
    this.cachedInputTokens = read;
    this.cacheWriteTokens = write;
    this.cacheWrite1hTokens = write1h;
    this.serviceTier = serviceTier(usage) ?? this.serviceTier;
    this.serverToolCalls = serverToolCalls(usage) ?? this.serverToolCalls;
  }

  override onChunk(raw: unknown): boolean {
    const event = raw as {
      type?: string;
      message?: Message;
      index?: number;
      content_block?: {
        type?: string;
        id?: string;
        name?: string;
        server_name?: string;
        input?: unknown;
      };
      delta?: { stop_reason?: string | null; type?: string; partial_json?: string; text?: string };
      usage?: Usage | null;
    };
    switch (event.type) {
      case 'message_start':
        this.model = event.message?.model ?? this.model;
        this.responseId = event.message?.id ?? this.responseId;
        if (event.message?.usage) {
          this.#setInput(event.message.usage);
          this.outputTokens = event.message.usage.output_tokens ?? 0;
          this.reasoningTokens = thinkingTokens(event.message.usage) ?? this.reasoningTokens;
        }
        break;
      case 'content_block_start':
        if (event.content_block?.type && TOOL_BLOCKS.has(event.content_block.type)) {
          const key = String(event.index ?? this.tools.size);
          this.noteProjectedTool(key, event.content_block, (block) =>
            block?.type && TOOL_BLOCKS.has(block.type)
              ? { ...toolCallId(block.id), name: block.name, args: block.input }
              : undefined,
          );
          this.noteTool(
            key,
            event.content_block.id,
            event.content_block.name,
            event.content_block.input,
            event.content_block.type === 'mcp_tool_use'
              ? event.content_block.server_name
              : undefined,
          );
        }
        break;
      case 'content_block_delta':
        this.noteFirstToken();
        if (event.delta?.type === 'input_json_delta') {
          this.noteProjectedToolArgs(
            String(event.index),
            event.delta,
            (delta) => delta?.partial_json,
          );
          this.noteToolArgs(String(event.index), event.delta.partial_json);
        }
        if (event.delta?.type === 'text_delta')
          this.noteProjectedText(event.delta, (delta) =>
            delta?.type === 'text_delta' ? delta.text : undefined,
          );
        break;
      case 'message_delta':
        if (event.usage) {
          // message_delta usage is cumulative
          this.outputTokens = event.usage.output_tokens ?? this.outputTokens;
          this.reasoningTokens = thinkingTokens(event.usage) ?? this.reasoningTokens;
          this.#setInput(event.usage);
        }
        this.finishReason = event.delta?.stop_reason ?? this.finishReason;
        break;
      case 'message_stop':
        this.incomplete = false;
        this.terminalObserved = true;
        break;
      default:
    }
    return true;
  }
}

type Block = Record<string, unknown>;

/** An image or document block: inline data keeps its kind only. */
function sourcePart(modality: string, block: Block): GenAiPart[] {
  const source = block.source as
    | {
        type?: string;
        media_type?: string;
        url?: string;
        file_id?: string;
        data?: string;
        content?: unknown;
      }
    | undefined;
  switch (source?.type) {
    case 'url':
      return uriPart(modality, source.url, source.media_type);
    case 'file':
      return fileRefPart(modality, source.file_id, source.media_type);
    case 'text':
      return textPart(source.data);
    case 'content':
      return Array.isArray(source.content) ? (source.content as Block[]).flatMap(blockParts) : [];
    case 'base64':
      return [blobPart(modality, source.media_type)];
    default:
      return otherPart(block.type);
  }
}

/** Content blocks of one message as parts; `tool_result` blocks are split out by the caller. */
function blockParts(block: Block): GenAiPart[] {
  switch (block.type) {
    case 'text':
      return textPart(block.text);
    case 'thinking':
      return reasoningPart(block.thinking);
    case 'image':
      return sourcePart('image', block);
    case 'document':
      return sourcePart('document', block);
    case 'tool_use':
    case 'server_tool_use':
    case 'mcp_tool_use':
      return toolCallPart(block.id, block.name, block.input);
    default:
      return otherPart(block.type);
  }
}

/** A `tool_result` content: text as a string, anything else as its parts. */
function toolResultResponse(content: unknown): unknown {
  if (!Array.isArray(content)) return content;
  return responseOf((content as Block[]).flatMap(blockParts));
}

/** `system` and `messages` of a request as GenAI messages; a `tool_result` block is a `tool` message. */
function inputMessages(params: Record<string, unknown>): GenAiMessage[] {
  const system = params.system;
  const out = [
    message(
      'system',
      typeof system === 'string'
        ? textPart(system)
        : Array.isArray(system)
          ? (system as Block[]).flatMap(blockParts)
          : [],
    ),
  ];
  for (const m of Array.isArray(params.messages) ? (params.messages as Block[]) : []) {
    const role = String(m.role);
    if (typeof m.content === 'string') {
      out.push(message(role, textPart(m.content)));
      continue;
    }
    let parts: GenAiPart[] = [];
    for (const block of Array.isArray(m.content) ? (m.content as Block[]) : []) {
      if (block?.type !== 'tool_result') {
        parts.push(...blockParts(block ?? {}));
        continue;
      }
      out.push(message(role, parts));
      parts = [];
      out.push(
        message('tool', [toolResponsePart(block.tool_use_id, toolResultResponse(block.content))]),
      );
    }
    out.push(message(role, parts));
  }
  return messages(out);
}

function recordMessage(
  provider: string,
  interaction: Interaction,
  message: Message,
  requestedModel: string | undefined,
  startedAt: number,
): void {
  const usage = message.usage;
  const { total, read, write, write1h } = normalise(usage);
  const tools = (message.content ?? [])
    .filter((b) => b.type && TOOL_BLOCKS.has(b.type))
    .map((b) => ({
      id: b.id,
      name: b.name,
      mcpServer: b.type === 'mcp_tool_use' ? b.server_name : undefined,
      args: b.input,
    }));
  const recorded = interaction.recordCall({
    integration: INTEGRATION,
    provider,
    model: message.model ?? requestedModel,
    requestedModel,
    inputTokens: total,
    outputTokens: usage?.output_tokens ?? 0,
    reasoningTokens: thinkingTokens(usage),
    cachedInputTokens: read,
    cacheWriteTokens: write,
    cacheWrite1hTokens: write1h,
    serviceTier: serviceTier(usage),
    serverToolCalls: serverToolCalls(usage),
    responseId: message.id,
    finishReason: message.stop_reason ?? undefined,
    usageKnown: usage != null,
    startedAt,
    outputText: contentProjection(
      message.content,
      (blocks) =>
        (blocks ?? []).map((b) => (b?.type === 'text' ? (b.text ?? '') : '')).join('') || undefined,
    ),
    outputToolCalls: interaction.capturesWrapperContent
      ? contentProjection(message.content, (blocks) =>
          toolCalls(
            (blocks ?? [])
              .filter((b) => b?.type && TOOL_BLOCKS.has(b.type))
              .map((b) => ({ id: b.id, name: b.name, args: b.input })),
          ),
        )
      : undefined,
  });
  if (recorded && tools.length) interaction.recordToolCall(tools.length, tools);
}

/** Outcomes of earlier tool calls: the `tool_result` blocks the next request sends back. */
function recordToolResults(interaction: Interaction, params: Record<string, unknown>): void {
  const messages = Array.isArray(params.messages) ? (params.messages as unknown[]) : [];
  for (const m of messages) {
    const content = (m as { content?: unknown } | null)?.content;
    if (!Array.isArray(content)) continue;
    for (const block of content as Array<{
      type?: string;
      tool_use_id?: string;
      is_error?: boolean;
      content?: unknown;
    } | null>) {
      if (block?.type === 'tool_result')
        interaction.recordToolResult(
          block.tool_use_id,
          toolResultOutcome(
            {
              error: block.is_error === true,
              result: toolResultContent(block.content),
            },
            { parseResult: true },
          ),
        );
    }
  }
}

function messagesInterceptor(
  provider: string,
  analytics: AnalyticsClient | undefined,
  details: CallOptions,
) {
  return buildInterceptor({
    provider,
    integration: INTEGRATION,
    analytics,
    details,
    onRequest: recordToolResults,
    inputMessages,
    onResponse: (interaction, message, requestedModel, startedAt) =>
      recordMessage(provider, interaction, message as Message, requestedModel, startedAt),
    makeObserver: (interaction, ephemeral, model) =>
      new MessagesObserver(provider, INTEGRATION, interaction, ephemeral, model, model),
  });
}

/**
 * Returns a tracked view of an `@anthropic-ai/sdk` client (also `AnthropicBedrock`
 * and `AnthropicVertex`). The original client is not modified; `wrapped.unwrapped`
 * returns it.
 *
 * Tracks `messages.create` (with or without `stream: true`) and `beta.messages.create`,
 * and the helpers built on them: `messages.stream()`, `messages.parse()` and the beta
 * tool runner. Calls inside `aiInteraction()` report into that interaction; a call
 * outside one emits its own `ai_response_received`.
 *
 * @example
 * ```ts
 * import Anthropic from '@anthropic-ai/sdk';
 * import { wrapAnthropic } from '@rudderstack/ai/anthropic';
 *
 * const anthropic = wrapAnthropic(new Anthropic(), { analytics });
 * ```
 */
export function wrapAnthropic<T extends object>(
  client: T,
  options: WrapAnthropicOptions = {},
): Wrapped<T> {
  const provider = options.provider ?? 'anthropic';
  const interceptor = messagesInterceptor(provider, options.analytics, callOptions(options));
  return wrapClient(
    client,
    {
      'messages.create': interceptor,
      'beta.messages.create': interceptor,
    },
    (copy) => wrapAnthropic(copy, options),
  );
}

export type { Wrapped };
