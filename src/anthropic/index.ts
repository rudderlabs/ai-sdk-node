/**
 * Anthropic client wrapper: `@rudderstack/ai/anthropic`.
 *
 * Token normalisation (spec v0.3): Anthropic reports cache reads and writes
 * separately from `input_tokens`. Events report input as the total (uncached +
 * cache read + cache write), with cache reads also counted as cached input, so
 * totals mean the same for every provider.
 *
 * @packageDocumentation
 */
import { callOptions, type CallOptions, type Interaction } from '../core/interaction.js';
import { toolResultValue } from '../core/tool-rules.js';
import type { AnalyticsClient } from '../core/types.js';
import {
  BaseStreamObserver,
  buildInterceptor,
  wrapClient,
  type Wrapped,
} from '../internal/intercept.js';

/** Options for {@link wrapAnthropic}. */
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
          this.noteTool(
            String(event.index ?? this.tools.size),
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
        if (event.delta?.type === 'input_json_delta')
          this.noteToolArgs(String(event.index), event.delta.partial_json);
        if (event.delta?.type === 'text_delta') this.noteText(event.delta.text);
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
        break;
      default:
    }
    return true;
  }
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
    outputText:
      (message.content ?? []).map((b) => (b.type === 'text' ? (b.text ?? '') : '')).join('') ||
      undefined,
  });
  const tools = (message.content ?? [])
    .filter((b) => b.type && TOOL_BLOCKS.has(b.type))
    .map((b) => ({
      id: b.id,
      name: b.name,
      mcpServer: b.type === 'mcp_tool_use' ? b.server_name : undefined,
      args: b.input,
    }));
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
        interaction.recordToolResult(block.tool_use_id, {
          error: block.is_error === true,
          result: toolResultValue(block.content),
        });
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
