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
  ModelUsage,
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

/**
 * The session's cumulative usage after a turn: `modelUsage` and `total_cost_usd` of its
 * last `result` message. JSON-serialisable, so it can be stored with the session ID.
 */
export type ClaudeUsageBaseline = Pick<SDKResultMessage, 'modelUsage' | 'total_cost_usd'>;

/** The cumulative usage snapshot of a `result` message, to pass as the next turn's `usageBaseline`. */
export function usageSnapshot(result: SDKResultMessage): ClaudeUsageBaseline {
  return { modelUsage: result.modelUsage ?? {}, total_cost_usd: result.total_cost_usd };
}

/** Tracking options for {@link trackedQuery} and {@link recordClaudeResult}. */
export interface ClaudeTrackingOptions extends Omit<
  StartInteractionOptions,
  'analytics' | 'adapterAnalytics' | 'emitPrompt'
> {
  /** RudderStack client used when no interaction or context names one. */
  analytics?: AnalyticsClient | undefined;
  /** Report into this interaction instead of the active one. */
  interaction?: Interaction | undefined;
  /**
   * The previous turn's {@link usageSnapshot} when this run resumes a session
   * (`options.resume`): the SDK restores the session's usage and cost from the
   * transcript, so its first result also counts the earlier turns. Subtracted from it.
   */
  usageBaseline?: ClaudeUsageBaseline | undefined;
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
  /** When each tool_use was seen (`performance.now()`), to time it to its tool_result. */
  #toolStarts = new Map<string, number>();
  #mainModel: string | undefined;
  /** Exact model IDs seen in assistant messages (the API's dated IDs). */
  #apiModels = new Set<string>();
  /** Resumed without a baseline: the next result's cumulative figures include restored turns. */
  #unknownBaseline: boolean;
  /** This turn's assistant messages by ID, for {@link ResultRecorder.#unknownBaseline}. */
  #turnMessages = new Map<string, ObservedCall>();
  /** A caller's baseline not yet checked against a result. */
  #baselinePending: boolean;

  /**
   * `callsByModel` seeds per-model call counts when no assistant messages are observed.
   * `baseline` is the session's usage before this run; `resumed` says the run resumes a session.
   */
  constructor(
    callsByModel?: Record<string, number>,
    {
      baseline,
      resumed = false,
    }: { baseline?: ClaudeUsageBaseline | undefined; resumed?: boolean } = {},
  ) {
    for (const [model, n] of Object.entries(callsByModel ?? {})) this.#callsByModel.set(model, n);
    for (const [alias, u] of Object.entries(baseline?.modelUsage ?? {})) {
      this.#previous.set(alias, totalsOf(u));
    }
    this.#previousCost = num(baseline?.total_cost_usd);
    this.#unknownBaseline = resumed && !baseline;
    this.#baselinePending = !!baseline;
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
        if (this.#unknownBaseline) {
          const u = (m.usage ?? {}) as unknown as Record<string, unknown>;
          this.#turnMessages.set(m.id, {
            model: m.model,
            main: !message.parent_tool_use_id,
            input: num(u.input_tokens),
            output: num(u.output_tokens),
            cacheRead: num(u.cache_read_input_tokens),
            cacheWrite: num(u.cache_creation_input_tokens),
          });
        }
      } else if (m.id && this.#unknownBaseline) {
        // streamed messages carry the message_start usage: keep the highest output count seen
        const seen = this.#turnMessages.get(m.id);
        const out = num((m.usage as unknown as Record<string, unknown> | undefined)?.output_tokens);
        if (seen && out > seen.output) seen.output = out;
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
            this.#toolStarts.set(block.id, performance.now());
            interaction.recordToolCall(1, [{ id: block.id, name: block.name, args: block.input }]);
          }
        } else if (block.type === 'text' && block.text) interaction.markFirstToken();
      }
    } else if (message.type === 'user') {
      this.#observeToolResults(interaction, message);
    } else if (message.type === 'stream_event' && message.event.type === 'content_block_delta') {
      interaction.markFirstToken();
    }
    return message.type === 'result';
  }

  /** A tool_result answers a tool_use seen earlier in this run: its outcome and how long it took. */
  #observeToolResults(interaction: Interaction, message: SDKUserMessage): void {
    // A detached call is still running; its result arrives in a later turn.
    if ((message.tool_use_result as { detachedToolCall?: unknown } | undefined)?.detachedToolCall)
      return;
    const content = message.message.content;
    if (!Array.isArray(content)) return;
    for (const block of content) {
      if (block.type !== 'tool_result') continue;
      const started = this.#toolStarts.get(block.tool_use_id);
      if (started === undefined) continue;
      this.#toolStarts.delete(block.tool_use_id);
      interaction.recordToolResult(block.tool_use_id, {
        error: block.is_error === true,
        durationMs: performance.now() - started,
        result: block.content,
      });
    }
  }

  /** Records a result into `interaction`. */
  record(interaction: Interaction, result: SDKResultMessage): void {
    if (this.#unknownBaseline) {
      this.#unknownBaseline = false;
      this.#recordFromMessages(interaction, result);
      return;
    }
    const top = topModel(result);
    const primaryAlias =
      [...Object.keys(result.modelUsage ?? {})].find(
        (a) => this.#apiModelFor(a) === this.#mainModel,
      ) ?? top;
    if (this.#baselinePending) {
      this.#baselinePending = false;
      if (primaryAlias && !this.#includesBaseline(result, primaryAlias)) {
        // SDK versions that don't restore usage on resume report this run only: drop the baseline
        this.#previous.clear();
        this.#previousCost = 0;
      }
    }
    // The main model's call is recorded last and carries the result's stop reason.
    const models = Object.entries(result.modelUsage ?? {}).sort(
      ([a], [b]) => Number(a === primaryAlias) - Number(b === primaryAlias),
    );
    let costCovered = false;
    const providers = new Map<string, string | undefined>();
    for (const [alias, u] of models) {
      const model = this.#apiModelFor(alias);
      providers.set(model, u.provider);
      const now = totalsOf(u);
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
        finishReason: alias === primaryAlias ? (result.stop_reason ?? undefined) : undefined,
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

  /**
   * Whether a result's cumulative usage carries the baseline: a restored main-model counter is
   * at least the baseline plus this run's main-loop tokens (`result.usage`). Unknown counts as yes.
   */
  #includesBaseline(result: SDKResultMessage, alias: string): boolean {
    const before = this.#previous.get(alias);
    const now = result.modelUsage?.[alias];
    const u = (result.usage ?? {}) as unknown as Record<string, unknown>;
    if (!before || !now) return true;
    const tokens = (t: UsageTotals) => t.input + t.cacheRead + t.cacheWrite + t.output;
    const run =
      num(u.input_tokens) +
      num(u.cache_read_input_tokens) +
      num(u.cache_creation_input_tokens) +
      num(u.output_tokens);
    return tokens(totalsOf(now)) >= tokens(before) + run;
  }

  /**
   * First result of a resumed run with no baseline: its `modelUsage` and `total_cost_usd`
   * include the restored turns, so tokens come from this run instead (the main loop from
   * `result.usage`, which is per turn; subagents from their assistant messages) and cost
   * from registered prices, never from the SDK's cumulative figures. Models seen only in
   * `modelUsage` (no assistant message in this run) cannot be split and are not reported.
   */
  #recordFromMessages(interaction: Interaction, result: SDKResultMessage): void {
    const providerFor = (model: string) =>
      providerOf(
        Object.entries(result.modelUsage ?? {}).find(([a]) => this.#apiModelFor(a) === model)?.[1]
          ?.provider,
      );
    const groups = new Map<string, ObservedCall & { calls: number }>();
    for (const c of this.#turnMessages.values()) {
      const key = JSON.stringify([c.main, c.model]);
      const g = groups.get(key) ?? {
        ...c,
        input: 0,
        output: 0,
        cacheRead: 0,
        cacheWrite: 0,
        calls: 0,
      };
      g.input += c.input;
      g.output += c.output;
      g.cacheRead += c.cacheRead;
      g.cacheWrite += c.cacheWrite;
      g.calls += 1;
      groups.set(key, g);
    }
    const u = (result.usage ?? {}) as unknown as Record<string, unknown>;
    const main = groups.get(JSON.stringify([true, this.#mainModel]));
    if (main && Object.keys(u).length) {
      // result.usage covers every main-loop call of the turn with final output counts
      main.input = num(u.input_tokens);
      main.output = num(u.output_tokens);
      main.cacheRead = num(u.cache_read_input_tokens);
      main.cacheWrite = num(u.cache_creation_input_tokens);
    }
    // The main model's call is recorded last and carries the result's stop reason.
    for (const g of [...groups.values()].sort((a, b) => Number(a === main) - Number(b === main))) {
      interaction.recordCall({
        integration: INTEGRATION,
        provider: providerFor(g.model),
        model: g.model,
        inputTokens: g.input + g.cacheRead + g.cacheWrite,
        outputTokens: g.output,
        cachedInputTokens: g.cacheRead,
        cacheWriteTokens: g.cacheWrite,
        callCount: g.calls,
        finishReason: g === main ? (result.stop_reason ?? undefined) : undefined,
      });
    }
    // Later results of this run (streaming input) are differences from this one.
    for (const [alias, mu] of Object.entries(result.modelUsage ?? {})) {
      this.#previous.set(alias, totalsOf(mu));
    }
    this.#previousCost = num(result.total_cost_usd);
    if (this.#mainModel) interaction.setPrimaryModel(this.#mainModel, providerFor(this.#mainModel));
    this.#turnMessages.clear();
    this.#callsByModel.clear();
    this.#mainModel = undefined;
  }
}

interface ObservedCall {
  model: string;
  /** Main loop (no `parent_tool_use_id`) rather than a subagent. */
  main: boolean;
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
}

const totalsOf = (u: ModelUsage): UsageTotals => ({
  input: num(u.inputTokens),
  output: num(u.outputTokens),
  cacheRead: num(u.cacheReadInputTokens),
  cacheWrite: num(u.cacheCreationInputTokens),
  cost: num(u.costUSD),
  provider: u.provider,
});

const providerOf = (p: string | undefined): string => (p ? (PROVIDERS[p] ?? p) : 'anthropic');

function topModel(result: SDKResultMessage): string | undefined {
  let best: [string, number] | undefined;
  for (const [model, u] of Object.entries(result.modelUsage ?? {})) {
    if (!best || num(u.costUSD) > best[1]) best = [model, num(u.costUSD)];
  }
  return best?.[0];
}

/** Inside a caller's interaction, a failed result sets the status its end() reports. */
function noteFailure(interaction: Interaction, result: SDKResultMessage): void {
  const { status, errorType } = statusOf(result);
  if (status !== 'success') interaction.noteOutcome(status, errorType);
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
 * sessions use {@link trackedQuery}, which reports each turn's difference; for a
 * resumed session pass the previous turn's {@link usageSnapshot} as `usageBaseline`.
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
      usageBaseline,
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
    new ResultRecorder(counts, { baseline: usageBaseline }).record(interaction, result);
    if (end) return endWithResult(interaction, result);
    noteFailure(interaction, result);
    return undefined;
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
  const tracked = trackMessages(messages, { ...tracking, promptText }, !!params.options?.resume);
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

/** Ends an interaction this adapter opened, or leaves the outcome for the caller who owns it. */
function finish(
  interaction: Interaction | undefined,
  owned: boolean,
  status: ResponseStatus,
  errorType: string,
): void {
  safe(() => {
    if (owned) interaction?.end({ status, errorType });
    else interaction?.noteOutcome(status, errorType);
  });
}

async function* trackMessages(
  messages: AsyncIterable<SDKMessage>,
  tracking: ClaudeTrackingOptions,
  resumed: boolean,
): AsyncGenerator<SDKMessage, void, undefined> {
  const { interaction: given, analytics, usageBaseline, ...interactionOptions } = tracking;
  const outer = given ?? currentInteraction();
  const owned = !outer || outer.ended;
  const recorder = new ResultRecorder(undefined, { baseline: usageBaseline, resumed });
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
  if (!owned) {
    outer.useAdapterAnalytics(analytics);
    outer.notePrompt(interactionOptions.promptText);
  }
  let completed = false;
  let sawResult = false;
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
        if (recorder.observe(interaction, message)) {
          sawResult = true;
          const result = message as SDKResultMessage;
          interaction.noteAnswer((result as { result?: unknown }).result);
          recorder.record(interaction, result);
          if (owned) {
            endWithResult(interaction, result);
            interaction = undefined;
          } else noteFailure(interaction, result);
        }
      });
      yield message;
    }
    completed = true;
  } catch (err) {
    if (!sawResult) {
      finish(owned ? interaction : outer, owned, statusForError(err), errorTypeForError(err));
      sawResult = true;
    }
    throw err;
  } finally {
    if (!sawResult) {
      // Stopped early (cancelled), or the CLI exited without a result.
      const [status, errorType]: [ResponseStatus, string] = completed
        ? ['error', 'no_result']
        : ['cancelled', 'cancelled'];
      finish(owned ? interaction : outer, owned, status, errorType);
    }
    if (owned) interaction?.end();
  }
}
