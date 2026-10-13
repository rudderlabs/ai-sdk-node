/**
 * Claude Agent SDK integration: `@rudderstack/ai/claude-agent-sdk`.
 *
 * The SDK already aggregates usage: every `result` message carries per-model
 * `modelUsage` (covering subagents) with the SDK's own cost estimate. This adapter
 * maps those aggregates instead of intercepting individual model calls.
 *
 * @packageDocumentation
 */
import { AsyncLocalStorage } from 'node:async_hooks';
import { query as sdkQuery } from '@anthropic-ai/claude-agent-sdk';
import type {
  ModelUsage,
  Options,
  Query,
  SDKMessage,
  SDKResultMessage,
  SDKUserMessage,
} from '@anthropic-ai/claude-agent-sdk';
import { currentContext, currentInteraction } from '../core/context.js';
import { safe } from '../core/debug.js';
import { errorTypeForError, statusForError } from '../core/errors.js';
import {
  nonEmpty,
  startInteraction,
  type Interaction,
  type StartInteractionOptions,
} from '../core/interaction.js';
import { round8 } from '../core/pricing.js';
import { toolResultValue } from '../core/tool-rules.js';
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

/** Tracking options for {@link trackedQuery}, {@link trackMessages} and {@link recordClaudeResult}. */
export interface ClaudeTrackingOptions extends Omit<
  StartInteractionOptions,
  'analytics' | 'adapterAnalytics' | 'emitPrompt'
> {
  /** RudderStack client used when no interaction or context names one. */
  analytics?: AnalyticsClient | undefined;
  /** Report into this interaction instead of the active one. */
  interaction?: Interaction | undefined;
  /**
   * The previous turn's {@link usageSnapshot} when this run continues a session from another
   * process (`options.resume` / `continue`): the SDK restores the session's usage and cost from
   * the transcript, so its first result also counts the earlier turns. Subtracted from it. A
   * session seen earlier in this process needs none.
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
/** A cost the SDK reported, or `undefined` when it reported none (never a placeholder 0). */
const costOf = (v: unknown): number | undefined =>
  typeof v === 'number' && Number.isFinite(v) ? v : undefined;

const MODEL_SUFFIX_PARTS = [
  /[:@][0-9a-z._-]+$/,
  /-[0-9]{4}-[0-9]{2}-[0-9]{2}$/,
  /-[0-9]{8}$/,
  /-[0-9]{3,4}$/,
  /-v[0-9]+(?:\.[0-9]+)*$/,
  /-latest$/,
];

/** Provider-neutral model ID used only to match SDK usage aliases to observed calls. */
function canonicalModelId(model: string): string {
  let value = model.toLowerCase();
  if (value.includes('/')) value = value.slice(value.lastIndexOf('/') + 1);
  return value.replace(/^(?:[a-z0-9-]+\.)*anthropic\./, '');
}

/** A Claude family name with provider prefixes and deploy/version suffixes removed. */
function canonicalModelBase(model: string): string {
  let value = canonicalModelId(model);
  for (;;) {
    const stripped = MODEL_SUFFIX_PARTS.reduce(
      (current, pattern) => (pattern.test(current) ? current.replace(pattern, '') : current),
      value,
    );
    if (stripped === value) return value;
    value = stripped;
  }
}

function modelIdsMatch(a: string, b: string): boolean {
  return canonicalModelBase(a) === canonicalModelBase(b);
}

interface UsageTotals {
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
  cost: number | undefined;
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

// The last result of each session seen in this process (least recently used first), so a
// session's next result (resumed, continued or a later turn) counts its own turn only.
const MAX_SESSIONS = 1000;
const sessions = new Map<string, ClaudeUsageBaseline>();
// The conversation each session's turns were reported under, so resuming it keeps that conversation.
const conversations = new Map<string, string>();

function remember(result: SDKResultMessage, conversationId: string): void {
  const id = result.session_id;
  if (typeof id !== 'string' || !id) return;
  sessions.delete(id);
  sessions.set(id, usageSnapshot(result));
  conversations.delete(id);
  conversations.set(id, conversationId);
  while (sessions.size > MAX_SESSIONS) {
    const oldest = sessions.keys().next().value;
    if (oldest === undefined) break;
    sessions.delete(oldest);
    conversations.delete(oldest);
  }
}

/** No previous cost known to subtract: the result's total is this run's. */
const FRESH = 'fresh';

/**
 * Turns SDK results into calls. `modelUsage` and `total_cost_usd` are cumulative over
 * a session, so each result is recorded as the difference from the previous one (the
 * caller's baseline, the session's last result in this process, or the previous result
 * of the same stream).
 */
class ResultRecorder {
  #previous = new Map<string, UsageTotals>();
  /** Total cost before this result; `undefined` when unknown (the SDK reported none). */
  #previousCost: number | undefined | typeof FRESH = FRESH;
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
  /** Look up the session's last result in this process on the first result. */
  #remembered: boolean;
  #resumed: boolean;
  /** This turn's assistant messages by ID: their usage, for resumed runs without a baseline. */
  #turnMessages = new Map<string, ObservedCall>();
  /** A baseline not yet checked against a result. */
  #baselinePending = false;
  /** A result mapped without its message stream cannot identify CLI-only usage rows. */
  readonly #standalone: boolean;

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
    this.#standalone = callsByModel !== undefined;
    for (const [model, n] of Object.entries(callsByModel ?? {})) this.#callsByModel.set(model, n);
    if (baseline) this.#load(baseline);
    this.#resumed = resumed;
    this.#unknownBaseline = resumed && !baseline;
    this.#remembered = !baseline;
  }

  #load(baseline: ClaudeUsageBaseline): void {
    this.#previous.clear();
    for (const [alias, u] of Object.entries(baseline.modelUsage ?? {})) {
      this.#previous.set(alias, totalsOf(u));
    }
    this.#previousCost = costOf(baseline.total_cost_usd);
    this.#baselinePending = true;
  }

  /**
   * `modelUsage` is keyed by the CLI's model alias (`claude-haiku-4-5`) while assistant
   * messages carry the API's ID (`claude-haiku-4-5-20251001`): report the API ID when one
   * was seen; models never seen in an assistant message keep their alias.
   */
  #matchingApiModel(alias: string): string | undefined {
    if (this.#apiModels.has(alias)) return alias;
    return [...this.#apiModels]
      .filter((model) => modelIdsMatch(alias, model))
      .sort((a, b) => canonicalModelId(a).localeCompare(canonicalModelId(b)))
      .at(-1);
  }

  #apiModelFor(alias: string): string {
    return this.#matchingApiModel(alias) ?? alias;
  }

  #observedUsageByModel(): Map<string, UsageTotals> {
    const rows = new Map<string, UsageTotals>();
    for (const call of this.#turnMessages.values()) {
      if (!call.hasUsage) continue;
      const row = rows.get(call.model) ?? {
        input: 0,
        output: 0,
        cacheRead: 0,
        cacheWrite: 0,
        cost: undefined,
        provider: undefined,
      };
      row.input += call.input;
      row.output += call.output;
      row.cacheRead += call.cacheRead;
      row.cacheWrite += call.cacheWrite;
      rows.set(call.model, row);
    }
    return rows;
  }

  #observedModelByUsage(usage: ModelUsage, rows: Map<string, UsageTotals>): string | undefined {
    const wanted = totalsOf(usage);
    const matches = [...rows.entries()].filter(([, row]) => sameTokenUsage(wanted, row));
    return matches.length === 1 ? matches[0]?.[0] : undefined;
  }

  /** Observes a streamed message; returns true for a result message. */
  observe(interaction: Interaction, message: SDKMessage): boolean {
    if (message.type === 'assistant') {
      const m = message.message;
      const u = (m.usage ?? {}) as unknown as Record<string, unknown>;
      // one API response can arrive as several assistant messages
      if (m.id && !this.#seenMessages.has(m.id)) {
        this.#seenMessages.add(m.id);
        this.#callsByModel.set(m.model, (this.#callsByModel.get(m.model) ?? 0) + 1);
        this.#turnMessages.set(m.id, {
          model: m.model,
          main: !message.parent_tool_use_id,
          input: num(u.input_tokens),
          output: num(u.output_tokens),
          cacheRead: num(u.cache_read_input_tokens),
          cacheWrite: num(u.cache_creation_input_tokens),
          hasUsage: m.usage != null,
        });
      } else if (m.id) {
        // streamed messages carry the message_start usage: keep the highest output count seen
        const seen = this.#turnMessages.get(m.id);
        if (seen) {
          if (m.usage != null) seen.hasUsage = true;
          if (num(u.output_tokens) > seen.output) seen.output = num(u.output_tokens);
        }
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
        } else if (block.type === 'text' && block.text) interaction.firstTokenAt();
      }
    } else if (message.type === 'user') {
      this.#observeToolResults(interaction, message);
    } else if (message.type === 'stream_event' && message.event.type === 'content_block_delta') {
      interaction.firstTokenAt();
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
        result: toolResultValue(block.content),
      });
    }
  }

  /** Records a result into `interaction`. */
  record(interaction: Interaction, result: SDKResultMessage): void {
    if (this.#remembered) {
      this.#remembered = false;
      const previous = sessions.get(result.session_id);
      if (previous) {
        this.#load(previous);
        this.#unknownBaseline = false;
      } else if (!this.#resumed && this.#looksCumulative(result)) this.#unknownBaseline = true;
    }
    if (this.#unknownBaseline) {
      this.#unknownBaseline = false;
      this.#recordFromMessages(interaction, result);
    } else this.#recordDifferences(interaction, result);
    this.#previous.clear();
    for (const [alias, mu] of Object.entries(result.modelUsage ?? {})) {
      this.#previous.set(alias, totalsOf(mu));
    }
    this.#previousCost = costOf(result.total_cost_usd);
    this.#turnMessages.clear();
    this.#callsByModel.clear();
    this.#mainModel = undefined;
    remember(result, interaction.conversationId);
  }

  /**
   * The main model's row holds more input than this turn's main loop (`result.usage`) and its
   * subagents on the same model sent: the result carries restored turns (an unknown session).
   */
  #looksCumulative(result: SDKResultMessage): boolean {
    const u = (result.usage ?? {}) as unknown as Record<string, unknown>;
    if (!Object.keys(u).length || !this.#turnMessages.size || !this.#mainModel) return false;
    const row = Object.entries(result.modelUsage ?? {}).find(
      ([a]) => this.#apiModelFor(a) === this.#mainModel,
    )?.[1];
    if (!row) return false;
    let others = 0;
    for (const c of this.#turnMessages.values())
      if (c.model === this.#mainModel && !c.main) others += c.input + c.cacheRead + c.cacheWrite;
    const t = totalsOf(row);
    const sent =
      num(u.input_tokens) + num(u.cache_read_input_tokens) + num(u.cache_creation_input_tokens);
    return t.input + t.cacheRead + t.cacheWrite > sent + others;
  }

  #recordDifferences(interaction: Interaction, result: SDKResultMessage): void {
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
        this.#previousCost = FRESH;
      }
    }
    // The main model's call is recorded last and carries the result's stop reason.
    const models = Object.entries(result.modelUsage ?? {}).sort(
      ([a], [b]) => Number(a === primaryAlias) - Number(b === primaryAlias),
    );
    const observedCounts = this.#callsByModel;
    const observedUsage = this.#observedUsageByModel();
    const providers = new Map<string, string | undefined>();
    for (const [alias, u] of models) {
      let model = this.#apiModelFor(alias);
      let observedModel: string | undefined;
      if (!this.#standalone && observedCounts.size) {
        observedModel =
          this.#matchingApiModel(alias) ?? this.#observedModelByUsage(u, observedUsage);
        if (!observedModel || !observedCounts.get(observedModel)) continue;
        model = observedModel;
      }
      providers.set(model, u.provider);
      const now = totalsOf(u);
      const before = this.#previous.get(alias);
      // A counter that went down means the session was reset (e.g. /clear): start over.
      const reset =
        !before ||
        now.input < before.input ||
        now.output < before.output ||
        (now.cost !== undefined && before.cost !== undefined && now.cost < before.cost);
      let d: UsageTotals = reset
        ? now
        : {
            ...now,
            input: now.input - before.input,
            output: now.output - before.output,
            cacheRead: Math.max(now.cacheRead - before.cacheRead, 0),
            cacheWrite: Math.max(now.cacheWrite - before.cacheWrite, 0),
            cost:
              now.cost === undefined || before.cost === undefined
                ? undefined
                : now.cost - before.cost,
          };
      if (observedModel) {
        let observed = observedUsage.get(observedModel);
        const turnUsage = (result.usage ?? {}) as unknown as Record<string, unknown>;
        if (observedModel === this.#mainModel && observed && Object.keys(turnUsage).length) {
          observed = {
            input: num(turnUsage.input_tokens),
            output: num(turnUsage.output_tokens),
            cacheRead: num(turnUsage.cache_read_input_tokens),
            cacheWrite: num(turnUsage.cache_creation_input_tokens),
            cost: undefined,
            provider: undefined,
          };
        }
        if (observed && !sameTokenUsage(d, observed)) d = { ...observed, provider: d.provider };
      }
      // Restored from the transcript (or zeroed): no call this turn.
      if (!d.input && !d.output && !d.cacheRead && !d.cacheWrite && !d.cost) continue;
      interaction.recordCall({
        integration: INTEGRATION,
        provider: providerOf(d.provider),
        model,
        // SDK inputTokens excludes cache reads and writes: normalise to spec v0.2
        inputTokens: d.input + d.cacheRead + d.cacheWrite,
        outputTokens: d.output,
        cachedInputTokens: d.cacheRead,
        cacheWriteTokens: d.cacheWrite,
        // SDK-reported cost wins over registered prices; none reported leaves it to them
        costUsd: d.cost === undefined ? undefined : round8(d.cost),
        callCount: this.#callsByModel.get(model) ?? 1,
        finishReason: alias === primaryAlias ? (result.stop_reason ?? undefined) : undefined,
      });
    }
    if (models.length === 0) this.#recordMainLoop(interaction, result);
    const primary = this.#mainModel ?? (top ? this.#apiModelFor(top) : undefined);
    if (primary) interaction.primaryModel(primary, providerOf(providers.get(primary)));
  }

  /** No per-model data (older or crashed runs): the main-loop usage, unless the result is zeroed. */
  #recordMainLoop(interaction: Interaction, result: SDKResultMessage): void {
    const u = (result.usage ?? {}) as Record<string, unknown>;
    const read = num(u.cache_read_input_tokens);
    const write = num(u.cache_creation_input_tokens);
    const input = num(u.input_tokens);
    const output = num(u.output_tokens);
    const known = input > 0 || output > 0 || read > 0 || write > 0;
    const total = costOf(result.total_cost_usd);
    // An interrupted or crashed run reports zeroes although tokens were spent: nothing is known.
    if (!known && !total) return;
    const previous = this.#previousCost;
    const cost =
      total === undefined || previous === undefined
        ? undefined
        : previous === FRESH
          ? round8(total)
          : round8(Math.max(total - previous, 0));
    interaction.recordCall({
      integration: INTEGRATION,
      provider: 'anthropic',
      model: this.#mainModel,
      inputTokens: input + read + write,
      outputTokens: output,
      cachedInputTokens: read,
      cacheWriteTokens: write,
      costUsd: cost,
      callCount: Math.max(num(result.num_turns), 1),
      finishReason: result.stop_reason ?? undefined,
      usageKnown: known,
    });
  }

  /**
   * Whether a result's cumulative usage carries the baseline: a restored main-model counter is
   * at least the baseline plus this run's main-loop tokens (`result.usage`). Unknown counts as yes.
   * SDK versions that do not restore usage on resume report the run alone.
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
    if (this.#mainModel) interaction.primaryModel(this.#mainModel, providerFor(this.#mainModel));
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
  hasUsage: boolean;
}

const tokenCount = (value: number): number => Math.round(Math.max(value, 0));
const sameTokenUsage = (a: UsageTotals, b: UsageTotals): boolean =>
  tokenCount(a.input) === tokenCount(b.input) &&
  tokenCount(a.output) === tokenCount(b.output) &&
  tokenCount(a.cacheRead) === tokenCount(b.cacheRead) &&
  tokenCount(a.cacheWrite) === tokenCount(b.cacheWrite);

const totalsOf = (u: ModelUsage): UsageTotals => ({
  input: num(u.inputTokens),
  output: num(u.outputTokens),
  cacheRead: num(u.cacheReadInputTokens),
  cacheWrite: num(u.cacheCreationInputTokens),
  cost: costOf(u.costUSD),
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
  if (status !== 'success') interaction.hintOutcome(status, errorType);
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
  /**
   * The result comes from a resumed or continued session whose previous turn this process has
   * not seen and no `usageBaseline` is known: its cumulative usage is not reported as this turn's.
   */
  resumed?: boolean | undefined;
}

/**
 * Maps a `result` message you already have (from your own `query()` loop) into an
 * interaction: the given one, the active one, or a new one. Returns the
 * `ai_response_received` properties when it ends the interaction.
 *
 * A later result of a session already recorded in this process counts only what happened
 * since. For a session resumed in another process pass the previous turn's
 * {@link usageSnapshot} as `usageBaseline`. A new interaction starts `duration_ms` before the
 * result; its `primary_model` is the CLI's model alias (`claude-haiku-4-5`), since no
 * assistant message (with the API's dated ID) is seen. It is not classified unless you pass
 * `classify: true`.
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
      resumed,
      ...interactionOptions
    } = options;
    let interaction = given ?? currentInteraction();
    if (!interaction || interaction.ended) {
      const duration = num(result.duration_ms);
      interaction = startInteraction({
        classify: false,
        ...interactionOptions,
        emitPrompt: false,
        adapterAnalytics: analytics,
        startedAt: duration > 0 ? Date.now() - duration : undefined,
      });
    }
    interaction.adoptAnalytics(analytics);
    interaction.integration ??= INTEGRATION;
    const top = topModel(result);
    const counts = callsByModel ?? (top ? { [top]: Math.max(num(result.num_turns), 1) } : {});
    new ResultRecorder(counts, { baseline: usageBaseline, resumed: resumed === true }).record(
      interaction,
      result,
    );
    if (end) return endWithResult(interaction, result);
    noteFailure(interaction, result);
    return undefined;
  });
}

/** A user message the app's prompt stream sent: it starts a turn. */
interface SentPrompt {
  text: string | undefined;
  at: number;
}

/** User messages of a streaming-input prompt, as the SDK reads them. */
class PromptWatch {
  readonly #pending: SentPrompt[] = [];
  #listener: ((prompt: SentPrompt) => void) | undefined;

  /** The app's prompt stream, unchanged, reporting each message as the SDK reads it. */
  wrap(prompt: AsyncIterable<SDKUserMessage>): AsyncIterable<SDKUserMessage> {
    // eslint-disable-next-line @typescript-eslint/no-this-alias -- generators cannot be arrow functions
    const self = this;
    return (async function* watched() {
      for await (const message of prompt) {
        safe(() => {
          const content = message.message?.content;
          self.#sent({ text: typeof content === 'string' ? content : undefined, at: Date.now() });
        });
        yield message;
      }
    })();
  }

  #sent(prompt: SentPrompt): void {
    if (this.#listener) this.#listener(prompt);
    else this.#pending.push(prompt);
  }

  /** Delivers prompts sent so far, then each one as it is sent. */
  listen(listener: (prompt: SentPrompt) => void): void {
    this.#listener = listener;
    for (const prompt of this.#pending.splice(0)) listener(prompt);
  }
}

/**
 * Drop-in for the SDK's `query({ prompt, options })`: yields the same messages, keeps
 * the `Query` control methods (`interrupt()`, `setPermissionMode()`…) and emits the
 * spec events.
 *
 * Inside `aiInteraction()` it reports into that interaction. Otherwise it owns one
 * interaction per turn: `ai_user_prompt_created` plus one `ai_response_received` per
 * `result` message, all in one conversation (`conversationId`, else the resumed session ID,
 * else one minted for the first turn). With streaming input each user message starts a turn;
 * a turn no user message started (a background task's notification) is `trigger: system`
 * with no prompt event. Cost, tokens and models come from the SDK's result messages.
 * Turns it opens are not classified unless you pass `classify: true`.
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
  const { prompt, options } = params;
  const watch = typeof prompt === 'string' ? undefined : new PromptWatch();
  const messages = sdkQuery(
    watch && typeof prompt !== 'string' ? { ...params, prompt: watch.wrap(prompt) } : params,
  );
  const tracked = track(
    messages,
    {
      ...tracking,
      promptText: tracking.promptText ?? (typeof prompt === 'string' ? prompt : undefined),
      // A resumed session is the same conversation, unless one is named: the one its turns
      // already used in this process, else the session ID.
      conversationId:
        nonEmpty(tracking.conversationId) ??
        nonEmpty(currentContext()?.conversationId) ??
        (options?.resume ? conversations.get(options.resume) : undefined) ??
        nonEmpty(options?.resume),
    },
    {
      resumed: !!options?.resume || options?.continue === true,
      prompt: watch ?? 'string',
      aborted: () => options?.abortController?.signal.aborted === true,
    },
  );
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

/**
 * Passes a Claude Agent SDK message stream through unchanged and emits the spec events, for
 * your own `query()` loop (and the SDK's session APIs). Inside `aiInteraction()` it reports into
 * that interaction; otherwise it opens one interaction per turn (one per `result`), all in one
 * conversation. Each result counts only its turn: the difference from the previous result of the
 * stream or of the same session in this process. Pass `resumed: true` for a stream that continues
 * a session this process has not seen and no `usageBaseline` is known.
 */
export function trackMessages(
  messages: AsyncIterable<SDKMessage>,
  tracking: ClaudeTrackingOptions & { resumed?: boolean | undefined } = {},
): AsyncGenerator<SDKMessage, void, undefined> {
  const { resumed, ...rest } = tracking;
  return track(messages, rest, { resumed: resumed === true, prompt: undefined });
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
    else interaction?.hintOutcome(status, errorType);
  });
}

async function* track(
  messages: AsyncIterable<SDKMessage>,
  tracking: ClaudeTrackingOptions,
  {
    resumed,
    prompt,
    aborted = () => false,
  }: {
    resumed: boolean;
    /** How turns start: `string` (one prompt), a watched prompt stream, or unknown. */
    prompt: 'string' | PromptWatch | undefined;
    aborted?: () => boolean;
  },
): AsyncGenerator<SDKMessage, void, undefined> {
  const { interaction: given, analytics, usageBaseline, ...interactionOptions } = tracking;
  const outer = given ?? currentInteraction();
  const owned = !outer || outer.ended;
  const recorder = new ResultRecorder(undefined, { baseline: usageBaseline, resumed });
  const options = { ...interactionOptions, classify: interactionOptions.classify ?? false };
  // Turns started and not yet answered, oldest first.
  const turns: Interaction[] = [];
  let first = true;
  const start = (
    sent: SentPrompt | undefined,
    trigger: 'user' | 'system' = 'user',
  ): Interaction => {
    const interaction = startInteraction({
      ...options,
      // A turn's own user message text, else the first turn's known prompt.
      promptText: sent?.text ?? (first ? options.promptText : undefined),
      ...(trigger === 'system' ? { trigger, emitPrompt: false } : {}),
      startedAt: sent?.at,
      adapterAnalytics: analytics,
    });
    first = false;
    interaction.integration ??= INTEGRATION;
    // Later turns stay in the first turn's conversation.
    options.conversationId = interaction.conversationId;
    turns.push(interaction);
    return interaction;
  };
  if (owned) {
    if (prompt instanceof PromptWatch) {
      // Turns start as the app's prompt stream sends each user message, in this context.
      const snapshot = AsyncLocalStorage.snapshot();
      prompt.listen((sent) => safe(() => snapshot(() => start(sent))));
    } else start(undefined);
  } else {
    outer.adoptAnalytics(analytics);
    outer.integration ??= INTEGRATION;
    outer.keepPrompt(interactionOptions.promptText);
  }
  let completed = false;
  let sawResult = false;
  try {
    for await (const message of messages) {
      safe(() => {
        const replying = message.type === 'assistant' || message.type === 'stream_event';
        let interaction = owned ? turns[0] : outer;
        // A turn no user message started (a background task's notification) starts with its
        // first reply; with a known prompt it is the system's, not the person's.
        if (owned && !interaction && replying)
          interaction = start(undefined, prompt === undefined ? 'user' : 'system');
        if (!interaction) return;
        if (replying) interaction.callStarted(INTEGRATION);
        if (recorder.observe(interaction, message)) {
          sawResult = true;
          const result = message as SDKResultMessage;
          interaction.keepAnswer((result as { result?: unknown }).result);
          recorder.record(interaction, result);
          if (owned) {
            endWithResult(interaction, result);
            turns.shift();
          } else noteFailure(interaction, result);
        }
      });
      yield message;
    }
    completed = true;
  } catch (err) {
    const [status, errorType]: [ResponseStatus, string] = aborted()
      ? ['cancelled', 'cancelled']
      : [statusForError(err), errorTypeForError(err)];
    if (owned) for (const turn of turns.splice(0)) finish(turn, true, status, errorType);
    else if (!sawResult) finish(outer, false, status, errorType);
    sawResult = true;
    throw err;
  } finally {
    // Stopped early (cancelled), or the CLI exited without a result for a turn.
    const [status, errorType]: [ResponseStatus, string] =
      completed && !aborted() ? ['error', 'no_result'] : ['cancelled', 'cancelled'];
    if (owned) for (const turn of turns.splice(0)) finish(turn, true, status, errorType);
    else if (!sawResult) finish(outer, false, status, errorType);
  }
}
