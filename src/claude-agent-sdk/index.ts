/**
 * Claude Agent SDK integration: `@rudderstack/ai/claude-agent-sdk`.
 *
 * The SDK already aggregates usage: every `result` message carries per-model
 * `modelUsage` (covering subagents) with the SDK's own cost estimate. This adapter
 * maps those aggregates instead of intercepting individual model calls.
 *
 * @packageDocumentation
 */
import { query as sdkQuery } from '@anthropic-ai/claude-agent-sdk';
import type {
  Options,
  Query,
  SDKMessage,
  SDKResultMessage,
  SDKUserMessage,
} from '@anthropic-ai/claude-agent-sdk';
import { currentInteraction } from '../core/context.js';
import { safe } from '../core/debug.js';
import { errorTypeForError, statusForError } from '../core/errors.js';
import {
  startInteraction,
  type Interaction,
  type StartInteractionOptions,
} from '../core/interaction.js';
import type { AnalyticsClient, ResponseStatus } from '../core/types.js';

/** Tracking options for {@link trackedQuery} and {@link recordClaudeResult}. */
export interface ClaudeTrackingOptions extends Omit<
  StartInteractionOptions,
  'analytics' | 'adapterAnalytics' | 'emitPrompt'
> {
  /** RudderStack client used when no interaction or context names one. */
  analytics?: AnalyticsClient | undefined;
  /** Report into this interaction instead of the active one. */
  interaction?: Interaction | undefined;
}

// ModelUsage.provider -> OpenTelemetry gen_ai.provider.name
const PROVIDERS: Record<string, string> = {
  firstParty: 'anthropic',
  bedrock: 'aws.bedrock',
  anthropicAws: 'aws.bedrock',
  vertex: 'gcp.vertex_ai',
  anthropicGoogleCloud: 'gcp.vertex_ai',
  foundry: 'azure.ai.inference',
};
const INTEGRATION = 'claude-agent-sdk' as const;
const num = (v: unknown): number => (typeof v === 'number' && Number.isFinite(v) ? v : 0);

interface UsageTotals {
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
  cost: number;
  provider: string | undefined;
}

// HTTP status of a failed final API call -> spec error_type (same table as the Python SDK).
const HTTP_ERRORS: Record<number, string> = {
  429: 'rate_limit',
  401: 'auth_error',
  403: 'auth_error',
  400: 'invalid_request',
  422: 'invalid_request',
  408: 'timeout',
  504: 'timeout',
};

function statusOf(result: SDKResultMessage): { status: ResponseStatus; errorType?: string } {
  if (String(result.terminal_reason ?? '').startsWith('aborted')) {
    return { status: 'cancelled', errorType: 'cancelled' };
  }
  if (!result.is_error) return { status: 'success' };
  const subtype = String(result.subtype ?? '');
  // subtype "success" with is_error means the final API call failed
  const errorType = subtype.startsWith('error_')
    ? subtype.slice('error_'.length) || 'api_error'
    : (HTTP_ERRORS[(result as { api_error_status?: number | null }).api_error_status ?? 0] ??
      'api_error');
  return { status: errorType.includes('timeout') ? 'timeout' : 'error', errorType };
}

/**
 * Turns SDK results into calls. `modelUsage` and `total_cost_usd` are cumulative over
 * a session, so each result is recorded as the difference from the previous one.
 */
class ResultRecorder {
  #previous = new Map<string, UsageTotals>();
  #previousCost = 0;
  #callsByModel = new Map<string, number>();
  #seenMessages = new Set<string>();
  #seenTools = new Set<string>();
  #mainModel: string | undefined;
  /** Exact model IDs seen in assistant messages (the API's dated IDs). */
  #apiModels = new Set<string>();

  /** `callsByModel` seeds per-model call counts when no assistant messages are observed. */
  constructor(callsByModel?: Record<string, number>) {
    for (const [model, n] of Object.entries(callsByModel ?? {})) this.#callsByModel.set(model, n);
  }

  /**
   * `modelUsage` is keyed by the CLI's model alias (`claude-haiku-4-5`) while assistant
   * messages carry the API's ID (`claude-haiku-4-5-20251001`): report the API ID when one
   * was seen; models never seen in an assistant message keep their alias.
   */
  #apiModelFor(alias: string): string {
    if (this.#apiModels.has(alias)) return alias;
    for (const id of this.#apiModels) {
      if (id.startsWith(`${alias}-`) && /^\d{8}$/.test(id.slice(alias.length + 1))) return id;
    }
    return alias;
  }

  /** Observes a streamed message; returns true for a result message. */
  observe(interaction: Interaction, message: SDKMessage): boolean {
    if (message.type === 'assistant') {
      const m = message.message;
      // one API response can arrive as several assistant messages
      if (m.id && !this.#seenMessages.has(m.id)) {
        this.#seenMessages.add(m.id);
        this.#callsByModel.set(m.model, (this.#callsByModel.get(m.model) ?? 0) + 1);
      }
      if (m.model) this.#apiModels.add(m.model);
      if (!message.parent_tool_use_id) this.#mainModel = m.model ?? this.#mainModel;
      for (const block of m.content ?? []) {
        if (
          block.type === 'tool_use' ||
          block.type === 'server_tool_use' ||
          block.type === 'mcp_tool_use'
        ) {
          if (!this.#seenTools.has(block.id)) {
            this.#seenTools.add(block.id);
            interaction.recordToolCall();
          }
        } else if (block.type === 'text' && block.text) interaction.markFirstToken();
      }
    } else if (message.type === 'stream_event' && message.event.type === 'content_block_delta') {
      interaction.markFirstToken();
    }
    return message.type === 'result';
  }

  /** Records an interrupted turn (no result message) as one failed call of the main model. */
  recordInterruption(interaction: Interaction, errorType: string): void {
    interaction.recordCall({
      integration: INTEGRATION,
      provider: 'anthropic',
      model: this.#mainModel ?? null,
      errorType,
    });
  }

  /** Records a result into `interaction`. */
  record(interaction: Interaction, result: SDKResultMessage): void {
    const top = topModel(result);
    const primaryAlias =
      [...Object.keys(result.modelUsage ?? {})].find(
        (a) => this.#apiModelFor(a) === this.#mainModel,
      ) ?? top;
    // The main model's call is recorded last and carries the result's stop reason; for an
    // error result it also carries the error type, so the answer fails (the last call decides).
    const { status, errorType } = statusOf(result);
    const failed = status !== 'success' ? errorType : undefined;
    const models = Object.entries(result.modelUsage ?? {}).sort(
      ([a], [b]) => Number(a === primaryAlias) - Number(b === primaryAlias),
    );
    let costCovered = false;
    let failedRecorded = false;
    const providers = new Map<string, string | undefined>();
    for (const [alias, u] of models) {
      const model = this.#apiModelFor(alias);
      providers.set(model, u.provider);
      const now: UsageTotals = {
        input: num(u.inputTokens),
        output: num(u.outputTokens),
        cacheRead: num(u.cacheReadInputTokens),
        cacheWrite: num(u.cacheCreationInputTokens),
        cost: num(u.costUSD),
        provider: u.provider,
      };
      const before = this.#previous.get(alias);
      this.#previous.set(alias, now);
      // A counter that went down means the session was reset (e.g. /clear): start over.
      const reset =
        !before || now.input < before.input || now.output < before.output || now.cost < before.cost;
      const d = reset
        ? now
        : {
            ...now,
            input: now.input - before.input,
            output: now.output - before.output,
            cacheRead: Math.max(now.cacheRead - before.cacheRead, 0),
            cacheWrite: Math.max(now.cacheWrite - before.cacheWrite, 0),
            cost: now.cost - before.cost,
          };
      if (!d.input && !d.output && !d.cacheRead && !d.cacheWrite && !d.cost) continue;
      costCovered = true;
      interaction.recordCall({
        integration: INTEGRATION,
        provider: providerOf(d.provider),
        model,
        // SDK inputTokens excludes cache reads and writes: normalise to spec v0.2
        inputTokens: d.input + d.cacheRead + d.cacheWrite,
        outputTokens: d.output,
        cachedInputTokens: d.cacheRead,
        cacheWriteTokens: d.cacheWrite,
        // SDK-reported cost wins over registered prices
        costUsd: Math.round(d.cost * 1e8) / 1e8,
        callCount: this.#callsByModel.get(model) ?? 1,
        errorType: alias === primaryAlias ? failed : undefined,
        finishReason: alias === primaryAlias ? (result.stop_reason ?? undefined) : undefined,
      });
      if (alias === primaryAlias) failedRecorded = true;
    }
    if (failed !== undefined && !failedRecorded && models.length > 0 && primaryAlias) {
      // The failing turn produced no new usage: still record it, so the answer fails.
      const model = this.#apiModelFor(primaryAlias);
      interaction.recordCall({
        integration: INTEGRATION,
        provider: providerOf(providers.get(model) ?? result.modelUsage?.[primaryAlias]?.provider),
        model,
        errorType: failed,
      });
    }
    const totalCost = num(result.total_cost_usd);
    if (!costCovered && models.length === 0) {
      // No per-model data (older or crashed runs): fall back to the main-loop usage.
      const u = (result.usage ?? {}) as Record<string, unknown>;
      const read = num(u.cache_read_input_tokens);
      const write = num(u.cache_creation_input_tokens);
      interaction.recordCall({
        integration: INTEGRATION,
        provider: 'anthropic',
        model: this.#mainModel,
        inputTokens: num(u.input_tokens) + read + write,
        outputTokens: num(u.output_tokens),
        cachedInputTokens: read,
        cacheWriteTokens: write,
        costUsd: Math.max(totalCost - this.#previousCost, 0),
        errorType: failed,
        callCount: Math.max(num(result.num_turns), 1),
        usageKnown: Object.keys(u).length > 0,
      });
    }
    this.#previousCost = totalCost;

    const primary = this.#mainModel ?? (top ? this.#apiModelFor(top) : undefined);
    if (primary) interaction.setPrimaryModel(primary, providerOf(providers.get(primary)));
    this.#callsByModel.clear();
    this.#mainModel = undefined;
  }
}

const providerOf = (p: string | undefined): string => (p ? (PROVIDERS[p] ?? p) : 'anthropic');

function topModel(result: SDKResultMessage): string | undefined {
  let best: [string, number] | undefined;
  for (const [model, u] of Object.entries(result.modelUsage ?? {})) {
    if (!best || num(u.costUSD) > best[1]) best = [model, num(u.costUSD)];
  }
  return best?.[0];
}

function endWithResult(
  interaction: Interaction,
  result: SDKResultMessage,
): Record<string, unknown> | undefined {
  const { status, errorType } = statusOf(result);
  return interaction.end({
    status,
    errorType,
    responseText: result.subtype === 'success' && !result.is_error ? result.result : undefined,
  });
}

/** Options for {@link recordClaudeResult}. */
export interface RecordClaudeResultOptions extends ClaudeTrackingOptions {
  /** End the interaction with this result (emits `ai_response_received`). Defaults to `true`. */
  end?: boolean | undefined;
  /**
   * API calls per model (`modelUsage` key). Defaults to `num_turns` for the most
   * expensive model and 1 for the others, since a standalone result carries no per-call detail.
   */
  callsByModel?: Record<string, number> | undefined;
}

/**
 * Maps a `result` message you already have (from your own `query()` loop) into an
 * interaction: the given one, the active one, or a new one. Returns the
 * `ai_response_received` properties when it ends the interaction.
 *
 * Values are read as the totals of a single-prompt run. For streaming-input
 * sessions use {@link trackedQuery}, which reports each turn's difference.
 */
export function recordClaudeResult(
  result: SDKResultMessage,
  options: RecordClaudeResultOptions = {},
): Record<string, unknown> | undefined {
  return safe(() => {
    const {
      interaction: given,
      end = true,
      analytics,
      callsByModel,
      ...interactionOptions
    } = options;
    let interaction = given ?? currentInteraction();
    if (!interaction || interaction.ended) {
      interaction = startInteraction({
        ...interactionOptions,
        emitPrompt: false,
        adapterAnalytics: analytics,
      });
    }
    interaction.useAdapterAnalytics(analytics);
    const top = topModel(result);
    const counts = callsByModel ?? (top ? { [top]: Math.max(num(result.num_turns), 1) } : {});
    new ResultRecorder(counts).record(interaction, result);
    return end ? endWithResult(interaction, result) : undefined;
  });
}

/**
 * Drop-in for the SDK's `query({ prompt, options })`: yields the same messages, keeps
 * the `Query` control methods (`interrupt()`, `setPermissionMode()`…) and emits the
 * spec events.
 *
 * Inside `aiInteraction()` it reports into that interaction. Otherwise it owns one
 * interaction per turn: `ai_user_prompt_created` plus one `ai_response_received` per
 * `result` message. Cost, tokens and models come from the SDK's result messages.
 *
 * @example
 * ```ts
 * import { trackedQuery } from '@rudderstack/ai/claude-agent-sdk';
 *
 * for await (const message of trackedQuery({ prompt, options }, { analytics, userId, conversationId })) {
 *   // same messages as query()
 * }
 * ```
 */
export function trackedQuery(
  params: { prompt: string | AsyncIterable<SDKUserMessage>; options?: Options },
  tracking: ClaudeTrackingOptions = {},
): Query {
  const messages = sdkQuery(params);
  const promptText =
    tracking.promptText ?? (typeof params.prompt === 'string' ? params.prompt : undefined);
  const tracked = trackMessages(messages, { ...tracking, promptText });
  // Keep the Query control methods available on the returned object.
  return new Proxy(tracked, {
    get(target, prop) {
      const source: object = prop in target ? target : messages;
      const value: unknown = Reflect.get(source, prop, source);
      return typeof value === 'function'
        ? (value as (...a: unknown[]) => unknown).bind(source)
        : value;
    },
  }) as unknown as Query;
}

async function* trackMessages(
  messages: AsyncIterable<SDKMessage>,
  tracking: ClaudeTrackingOptions,
): AsyncGenerator<SDKMessage, void, undefined> {
  const { interaction: given, analytics, ...interactionOptions } = tracking;
  const outer = given ?? currentInteraction();
  const owned = !outer || outer.ended;
  const recorder = new ResultRecorder();
  let turns = 0;
  const start = (): Interaction => {
    turns += 1;
    // Only the first turn's prompt is known; later turns of a streaming-input session send no text.
    return startInteraction({
      ...interactionOptions,
      promptText: turns === 1 ? interactionOptions.promptText : undefined,
      adapterAnalytics: analytics,
    });
  };
  let interaction: Interaction | undefined = owned ? start() : outer;
  if (!owned) outer.useAdapterAnalytics(analytics);
  let completed = false;
  let turnOpen = true;
  try {
    for await (const message of messages) {
      safe(() => {
        // A new turn of a streaming-input session starts with its first reply.
        if (
          owned &&
          !interaction &&
          (message.type === 'assistant' || message.type === 'stream_event')
        ) {
          interaction = start();
        }
        if (!interaction) return;
        if (message.type !== 'result') turnOpen = true;
        if (recorder.observe(interaction, message)) {
          turnOpen = false;
          const result = message as SDKResultMessage;
          recorder.record(interaction, result);
          if (owned) {
            endWithResult(interaction, result);
            interaction = undefined;
          }
        }
      });
      yield message;
    }
    completed = true;
  } catch (err) {
    if (owned) {
      interaction?.end({ status: statusForError(err), errorType: errorTypeForError(err) });
    } else if (turnOpen) {
      safe(() => recorder.recordInterruption(outer, errorTypeForError(err)));
      turnOpen = false;
    }
    throw err;
  } finally {
    // No result for the current turn: stopped early (cancelled) or the run ended without one.
    if (owned) interaction?.end(completed ? undefined : { status: 'cancelled' });
    // Inside an enclosing interaction, an interrupted turn is a cancelled call there.
    else if (!completed && turnOpen) safe(() => recorder.recordInterruption(outer, 'cancelled'));
  }
}
