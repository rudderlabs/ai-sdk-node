import { captureValue } from '../core/capture-value.js';
/**
 * Claude Agent SDK integration: `@rudderstack/ai/claude-agent-sdk`.
 *
 * The SDK already aggregates usage: every `result` message carries per-model
 * `modelUsage` (covering subagents) with the SDK's own cost estimate. This adapter
 * maps those aggregates instead of intercepting individual model calls.
 *
 * @packageDocumentation
 */
import { checkCaptureContent } from '../core/capture.js';
import { resolveCapture } from '../core/capture.js';
import { ClaudeIntegrationSpans } from './spans.js';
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
import { BoundedMap, BoundedSet } from '../core/bounded.js';
import type { GenAiMessage, GenAiPart, GenAiToolCall } from '../core/call-content.js';
import { currentContext, currentInteraction } from '../core/context.js';
import { reportError, RudderStackAiError, safe, warnOnce } from '../core/debug.js';
import {
  errorTypeForError,
  markRecorded,
  statusForError,
  statusForErrorType,
  wasRecorded,
} from '../core/errors.js';
import {
  nonEmpty,
  startInteraction,
  type Interaction,
  type LlmCall,
  type StartInteractionOptions,
} from '../core/interaction.js';
import {
  blobPart,
  fileRefPart,
  message,
  messages,
  otherPart,
  reasoningPart,
  textPart,
  toolCallPart,
  toolResponsePart,
  uriPart,
} from '../core/genai-messages.js';
import { round8 } from '../core/pricing.js';
import { state } from '../core/state.js';
import { normalizeProvider } from '../core/provider-normalization.js';
import { toolResultOutcome, toolResultContent } from '../core/tool-rules.js';
import type { AnalyticsClient, PauseReason, ResponseStatus } from '../core/types.js';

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
  /** Default agent name for this run's calls and tools. Claude subagent names take precedence. */
  agentName?: string | undefined;
  /** Use this successful run's main model as the interaction's primary model. Default false. */
  primary?: boolean | undefined;
  /**
   * The previous turn's {@link usageSnapshot} when this run continues a session from another
   * process (`options.resume` / `continue`): the SDK restores the session's usage and cost from
   * the transcript, so its first result also counts the earlier turns. Subtracted from it. A
   * session seen earlier in this process needs none.
   */
  usageBaseline?: ClaudeUsageBaseline | undefined;
  /**
   * Called once at stream close, after unfinished-turn cleanup: save the latest fresh result's
   * snapshot, or delete your persisted baseline on null when the run ends without a result,
   * or its last result is cancelled or empty; an error result that reports usage is still a valid
   * baseline. Accepted prompts without results keep the snapshot stale, as does a run that throws.
   * Async callbacks run without delaying stream close.
   * Callback failures go to `onError` as `user_callback` and never interrupt the stream.
   */
  onUsageSnapshot?: ((snapshot: ClaudeUsageBaseline | null) => unknown) | undefined;
  /**
   * Require an active or explicitly supplied interaction. Default false: without an outer
   * interaction each run opens its own interactions, one per turn. When true, a run without
   * an interaction warns once and passes through untracked.
   */
  requireInteraction?: boolean | undefined;
}

const INTEGRATION = 'claude-agent-sdk' as const;
// Marked runs are ordered at creation, independently of result/cleanup ordering.
let primaryRunOrder = 0;
const primarySelections = new WeakMap<Interaction, number>();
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

/** A model ID's snapshot date (YYYYMMDD), '' when it has none. */
const snapshotDate = (id: string): string =>
  /[-@](\d{8}|\d{4}-\d{2}-\d{2})(?!\d)/.exec(id)?.[1]?.replaceAll('-', '') ?? '';

/** Oldest snapshot first, ties in code-unit order (never locale collation, so Python sorts alike). */
function byRecency(a: string, b: string): number {
  const x = canonicalModelId(a);
  const y = canonicalModelId(b);
  const dx = snapshotDate(x);
  const dy = snapshotDate(y);
  if (dx !== dy) return dx < dy ? -1 : 1;
  return x < y ? -1 : x > y ? 1 : 0;
}

/** A result reporting no models, no cost and no tokens: nothing is known about its calls. */
function zeroed(result: SDKResultMessage): boolean {
  const u = (result.usage ?? {}) as unknown as Record<string, unknown>;
  return (
    !Object.keys(result.modelUsage ?? {}).length &&
    !num(result.total_cost_usd) &&
    ![
      'input_tokens',
      'output_tokens',
      'cache_read_input_tokens',
      'cache_creation_input_tokens',
    ].some((k) => num(u[k]))
  );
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

/** Tools that run a subagent (`Agent` is the newer name of `Task`). */
const SUBAGENT_TOOLS = new Set(['Task', 'Agent']);

function modelIdsMatch(a: string, b: string): boolean {
  return canonicalModelBase(a) === canonicalModelBase(b);
}

/** An alias stands for any deployed ID of its family; a dated ID only for its own snapshot. */
function covers(alias: string, model: string): boolean {
  const snapshot = snapshotDate(canonicalModelId(alias));
  return (
    modelIdsMatch(alias, model) && (!snapshot || snapshot === snapshotDate(canonicalModelId(model)))
  );
}

/**
 * Relative token prices shared by every Claude model (input 1, cache read 0.1, cache write 1.25,
 * output 5): the SDK prices each model, not each agent, so a model's cost is split by these.
 */
const PRICE_WEIGHTS = { input: 1, cacheRead: 0.1, cacheWrite: 1.25, output: 5 } as const;

interface UsageTotals {
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
  /** `thinkingTokens`, part of `output`; undefined when the CLI did not record it. */
  thinking?: number | undefined;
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

function statusOf(result: SDKResultMessage): {
  status: ResponseStatus;
  errorType?: string;
  pauseReason?: PauseReason;
} {
  if (String(result.terminal_reason ?? '').startsWith('aborted')) {
    return { status: 'cancelled', errorType: 'cancelled' };
  }
  // A PreToolUse hook deferred a tool call: the turn waits for the app to resume it.
  if (
    result.terminal_reason === 'tool_deferred' ||
    (result as { deferred_tool_use?: unknown }).deferred_tool_use
  ) {
    return { status: 'paused', pauseReason: 'deferred_tool' };
  }
  if (!result.is_error) {
    // The last answer was cut off at the output-token cap: incomplete, as `length` elsewhere.
    if (result.stop_reason === 'max_tokens') return { status: 'incomplete', errorType: 'length' };
    return { status: 'success' };
  }
  const subtype = String(result.subtype ?? '');
  // subtype "success" with is_error means the final API call failed
  const errorType = subtype.startsWith('error_')
    ? subtype.slice('error_'.length) || 'api_error'
    : (HTTP_ERRORS[(result as { api_error_status?: number | null }).api_error_status ?? 0] ??
      'api_error');
  // error_max_turns / error_max_budget_usd stopped at a cap: incomplete, not failed
  return {
    status: errorType.includes('timeout') ? 'timeout' : statusForErrorType(errorType),
    errorType,
  };
}

// The last result of each session seen in this process (least recently used first), so a
// session's next result (resumed, continued or a later turn) counts its own turn only.
const MAX_SESSIONS = 1000;
const sessions = new Map<string, ClaudeUsageBaseline>();
// The conversation each session's turns were reported under, so resuming it keeps that conversation
// (least recently used first).
const conversations = new Map<string, string>();

/** @internal The session caches, for tests: their limit, sizes and a session's conversation. */
export const sessionCache = {
  limit: MAX_SESSIONS,
  sizes: () => ({ sessions: sessions.size, conversations: conversations.size }),
  conversation: (sessionId: string) => conversations.get(sessionId),
};

function remember(result: SDKResultMessage, conversationId: string): void {
  const id = result.session_id;
  if (typeof id !== 'string' || !id) return;
  sessions.delete(id);
  sessions.set(id, usageSnapshot(result));
  conversations.delete(id);
  conversations.set(id, conversationId);
  // Every remembered session has a conversation, so bounding them (oldest first) bounds both:
  // a session whose baseline was dropped still holds its conversation.
  while (conversations.size > sessionCache.limit) {
    const oldest = conversations.keys().next().value;
    if (oldest === undefined) break;
    conversations.delete(oldest);
    sessions.delete(oldest);
  }
}

/** No previous cost known to subtract: the result's total is this run's. */
const FRESH = 'fresh';

const subagentName = (value: unknown): string | undefined =>
  typeof value === 'string' ? nonEmpty(value.trim()) : undefined;

/** The prompt each turn's interaction was started with, as the first user message of its history. */
const turnPrompts = new WeakMap<Interaction, string>();

/**
 * What the message stream shows of one API call: the conversation up to it (this stream's prompt,
 * assistant messages and tool results; the CLI's own system prompt, memory files, tool definitions
 * and history from before the stream are never exposed) and what the model answered.
 */
interface CallDraft {
  input: GenAiMessage[];
  parts: GenAiPart[];
  text: string;
  tools: GenAiToolCall[];
}

/** One conversation: the main loop, or a subagent (its launching tool-use ID). */
interface Thread {
  history: GenAiMessage[];
  /** The latest call, added to the history once something follows it. */
  pending?: CallDraft | undefined;
}

const isObject = (v: unknown): v is Record<string, unknown> =>
  v !== null && typeof v === 'object' && !Array.isArray(v);

/** An image or document block: its kind, URL or media type, never the bytes. */
function sourcePart(modality: string, block: Record<string, unknown>): GenAiPart[] {
  const source = isObject(block.source) ? block.source : {};
  if (source.type === 'url') return uriPart(modality, source.url);
  if (source.type === 'file') return fileRefPart(modality, source.file_id, source.media_type);
  if (source.type === 'text') return textPart(source.data);
  return source.type === 'base64' || source.data !== undefined
    ? [blobPart(modality, source.media_type)]
    : otherPart(block.type);
}

/** User-side blocks as GenAI messages: tool results become `tool` messages, the rest `user`. */
function userMessages(content: unknown): GenAiMessage[] {
  if (typeof content === 'string') return messages([message('user', textPart(content))]);
  const out: Array<GenAiMessage | undefined> = [];
  let parts: GenAiPart[] = [];
  const flush = (): void => {
    out.push(message('user', parts));
    parts = [];
  };
  for (const value of Array.isArray(content) ? content : []) {
    if (!isObject(value)) continue;
    const { type } = value;
    if (type === 'tool_result') {
      flush();
      out.push(message('tool', [toolResponsePart(value.tool_use_id, withoutBytes(value.content))]));
    } else if (type === 'text') parts.push(...textPart(value.text));
    else if (type === 'image') parts.push(...sourcePart('image', value));
    else if (type === 'document') parts.push(...sourcePart('document', value));
    else parts.push(...otherPart(type));
  }
  flush();
  return messages(out);
}

/** A tool result as the CLI sent it, with inline image and file bytes left out. */
function withoutBytes(content: unknown): unknown {
  if (!Array.isArray(content)) return content;
  return content.map((block: unknown) => {
    if (!isObject(block) || !isObject(block.source) || block.source.data === undefined)
      return block;
    const { data: _data, ...source } = block.source;
    return { ...block, source };
  });
}

/** Adds an assistant message's blocks to the call's answer. */
function draftBlocks(
  draft: CallDraft,
  content: unknown,
  launched?: (id: string, prompt: string) => void,
): void {
  for (const value of Array.isArray(content) ? content : []) {
    if (!isObject(value)) continue;
    const { type } = value;
    if (type === 'text') {
      if (typeof value.text === 'string') draft.text += value.text;
      draft.parts.push(...textPart(value.text));
    } else if (type === 'thinking') draft.parts.push(...reasoningPart(value.thinking));
    else if (type === 'tool_use' || type === 'server_tool_use' || type === 'mcp_tool_use') {
      if (typeof value.name === 'string' && value.name)
        draft.tools.push({ name: value.name, arguments: value.input });
      draft.parts.push(...toolCallPart(value.id, value.name, value.input));
      // the subagent's first message comes from the serialized block, like output_tool_calls
      const prompt = isObject(value.input) ? value.input.prompt : undefined;
      if (
        type === 'tool_use' &&
        typeof value.id === 'string' &&
        typeof value.name === 'string' &&
        SUBAGENT_TOOLS.has(value.name) &&
        typeof prompt === 'string'
      )
        launched?.(value.id, prompt);
    } else draft.parts.push(...otherPart(type));
  }
}

/** A call's content for `recordCall`; nothing for a call the stream did not show. */
const draftContent = (
  call: ObservedCall,
): Pick<LlmCall, 'inputMessages' | 'outputText' | 'outputToolCalls'> => ({
  inputMessages: call.draft?.input.length ? call.draft.input : undefined,
  outputText: nonEmpty(call.draft?.text),
  outputToolCalls: call.draft?.tools.length ? call.draft.tools : undefined,
});

/** The system prompt the app gave the CLI, when it is plain text (a preset's text is not exposed). */
function systemPromptText(value: unknown): string | undefined {
  const prompt = isObject(value) && value.type === 'custom' ? value.prompt : value;
  return typeof prompt === 'string' && prompt ? prompt : undefined;
}

/**
 * Turns SDK results into calls. `modelUsage` and `total_cost_usd` are cumulative over
 * a session, so each result is recorded as the difference from the previous one (the
 * caller's baseline, the session's last result in this process, or the previous result
 * of the same stream).
 */
/** @internal Exported for tests. */
export class ResultRecorder {
  /** Message-level spans reuse the draft's synchronous capture pass. @internal */
  captureSpans?: (interaction: Interaction, resolve: (value: unknown) => unknown) => void;
  #previous = new BoundedMap<string, UsageTotals>('claude-agent-sdk.previous');
  /** Total cost before this result; `undefined` when unknown (the SDK reported none). */
  #previousCost: number | undefined | typeof FRESH = FRESH;
  #callsByModel = new BoundedMap<string, number>('claude-agent-sdk.callsByModel');
  #seenMessages = new BoundedSet<string>('claude-agent-sdk.seenMessages');
  #seenTools = new BoundedSet<string>('claude-agent-sdk.seenTools');
  /** When each tool_use was seen (`performance.now()`), to time it to its tool_result. */
  #toolStarts = new BoundedMap<string, number>('claude-agent-sdk.toolStarts');
  /**
   * Tool-use ID to tool name, and subagent tool-use ID to its `subagent_type`: a subagent's
   * messages name their launching call. Kept for the stream, as background subagents outlive turns.
   */
  #toolNamesById = new BoundedMap<string, string>('claude-agent-sdk.toolNamesById');
  #taskAgents = new BoundedMap<string, string>('claude-agent-sdk.taskAgents');
  #mainModel: string | undefined;
  /** The session the observed messages belong to. */
  #sessionId: string | undefined;
  /** Exact model IDs seen in assistant messages (the API's dated IDs). */
  #apiModels = new BoundedSet<string>('claude-agent-sdk.apiModels');
  /** Resumed without a baseline: the next result's cumulative figures include restored turns. */
  #unknownBaseline: boolean;
  /** Look up the session's last result in this process on the first result. */
  #remembered: boolean;
  /** This turn's assistant messages by ID: their usage, for resumed runs without a baseline. */
  #turnMessages = new BoundedMap<string, ObservedCall>('claude-agent-sdk.turnMessages');
  /** A baseline not yet checked against a result. */
  #baselinePending = false;
  /** Conversations seen on the stream (main loop `''`, subagents by launching tool-use ID), for per-call input. */
  #threads = new BoundedMap<string, Thread>('claude-agent-sdk.threads');
  /** Prompts subagents were launched with: the first message of their conversation. */
  #taskPrompts = new BoundedMap<string, string>('claude-agent-sdk.taskPrompts');
  #prompted = new WeakSet<Interaction>();
  readonly #system: GenAiMessage[];
  /** A result mapped without its message stream cannot identify CLI-only usage rows. */
  readonly #standalone: boolean;
  readonly #agentName: string | undefined;
  readonly #env: NodeJS.ProcessEnv;
  #seenProvider: string | undefined;

  /** Explicit model/usage hints win; short aliases fall back to this run's query environment. */
  #providerOf(provider: string | undefined, model?: string): string {
    const inferred =
      model && /^(?:[a-z0-9-]+\.)*anthropic\./i.test(model)
        ? 'aws.bedrock'
        : model?.includes('@')
          ? 'gcp.vertex_ai'
          : normalizeProvider(provider);
    if (inferred) this.#seenProvider = inferred;
    return (
      inferred ??
      this.#seenProvider ??
      (this.#env.CLAUDE_CODE_USE_BEDROCK === '1'
        ? 'aws.bedrock'
        : this.#env.CLAUDE_CODE_USE_VERTEX === '1'
          ? 'gcp.vertex_ai'
          : 'anthropic')
    );
  }
  #selection: { model: string; provider: string } | undefined;
  #primarySelection: { model: string; provider: string } | undefined;

  /** @internal Applies this run's last successful main-model selection persistently. */
  markPrimary(interaction: Interaction): boolean {
    if (!this.#primarySelection) return false;
    interaction.primaryModel(this.#primarySelection.model, this.#primarySelection.provider, true);
    return true;
  }

  #selectPrimary(interaction: Interaction, model: string, provider: string): void {
    this.#selection = { model, provider };
    interaction.primaryModel(model, provider);
  }
  /** This turn's subagent tool calls, those whose model is known, and the models they ran on. */
  #subagentLaunches = new BoundedSet<string>('claude-agent-sdk.subagentLaunches');
  #subagentsResolved = new BoundedSet<string>('claude-agent-sdk.subagentsResolved');
  #subagentModels = new BoundedSet<string>('claude-agent-sdk.subagentModels');
  /** Subagent tool-use ID to the ID of its last streamed assistant message. */
  #lastSubagentMessage = new BoundedMap<string, string>('claude-agent-sdk.lastSubagentMessage');

  /** @internal Assistant messages and tool calls held, for tests. */
  get sizes(): { seenMessages: number; seenTools: number; turnMessages: number } {
    return {
      seenMessages: this.#seenMessages.size,
      seenTools: this.#seenTools.size,
      turnMessages: this.#turnMessages.size,
    };
  }

  /**
   * `callsByModel` seeds per-model call counts when no assistant messages are observed.
   * `baseline` is the session's usage before this run; `resumed` says the run resumes a session.
   * `remembered: false` (a fresh `trackedQuery`) skips the session lookup and restored-usage check:
   * a new session has no earlier turns.
   */
  constructor(
    callsByModel?: Record<string, number>,
    {
      baseline,
      resumed = false,
      remembered = true,
      agentName,
      env = process.env,
      systemPrompt,
    }: {
      baseline?: ClaudeUsageBaseline | undefined;
      resumed?: boolean;
      remembered?: boolean;
      agentName?: string | undefined;
      env?: NodeJS.ProcessEnv | undefined;
      systemPrompt?: string | undefined;
    } = {},
  ) {
    this.#system = messages([message('system', textPart(systemPrompt))]);
    this.#agentName = nonEmpty(agentName);
    this.#env = env;
    this.#standalone = callsByModel !== undefined;
    for (const [model, n] of Object.entries(callsByModel ?? {})) this.#callsByModel.set(model, n);
    if (baseline) this.#load(baseline);
    this.#unknownBaseline = resumed && !baseline;
    this.#remembered = remembered && !baseline;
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
      .filter((model) => covers(alias, model))
      .sort(byRecency)
      .at(-1);
  }

  #apiModelFor(alias: string): string {
    return this.#matchingApiModel(alias) ?? alias;
  }

  /** The main model's `modelUsage` key: the row reported as it, else its family's costliest. */
  #mainRow(result: SDKResultMessage): string | undefined {
    const main = this.#mainModel;
    if (!main) return undefined;
    return (
      Object.keys(result.modelUsage ?? {}).find((a) => this.#apiModelFor(a) === main) ??
      topModel(result, (a) => modelIdsMatch(a, main))
    );
  }

  /**
   * A `modelUsage` row is the CLI's own bookkeeping call (e.g. its small-model haiku call) when
   * this turn's stream shows no assistant message and no subagent on that model. Unknowable while
   * a subagent's model is unknown, or without a stream: then every row is kept.
   */
  #isInternalRow(alias: string): boolean {
    if (this.#standalone || !this.#callsByModel.size) return false;
    if ([...this.#subagentLaunches].some((id) => !this.#subagentsResolved.has(id))) return false;
    return ![...this.#apiModels, ...this.#subagentModels].some((m) => modelIdsMatch(alias, m));
  }

  /** Observes a streamed message; returns true for a result message. */
  observe(interaction: Interaction, message: SDKMessage): boolean {
    if (typeof message.session_id === 'string' && message.session_id)
      this.#sessionId = message.session_id;
    if (message.type === 'assistant') {
      const m = message.message;
      const u = (m.usage ?? {}) as unknown as Record<string, unknown>;
      const hasUsage = typeof m.usage === 'object' && m.usage !== null;
      const parentId = message.parent_tool_use_id ?? undefined;
      // The launching call's subagent_type (as the Python SDK sees it), else the message's own.
      const agentName =
        (parentId
          ? (this.#taskAgents.get(parentId) ?? subagentName(message.subagent_type))
          : undefined) ?? this.#agentName;
      const parentTool = parentId ? this.#toolNamesById.get(parentId) : undefined;
      // one API response can arrive as several assistant messages
      if (m.id && !this.#seenMessages.has(m.id)) {
        this.#seenMessages.add(m.id);
        this.#callsByModel.set(m.model, (this.#callsByModel.get(m.model) ?? 0) + 1);
        this.#turnMessages.set(m.id, {
          model: m.model,
          main: !message.parent_tool_use_id,
          agentName,
          input: num(u.input_tokens),
          output: num(u.output_tokens),
          cacheRead: num(u.cache_read_input_tokens),
          cacheWrite: num(u.cache_creation_input_tokens),
          usageKnown: hasUsage,
          draft: interaction.capturesCallContent
            ? this.#startDraft(interaction, parentId)
            : undefined,
        });
      } else if (m.id) {
        // streamed messages carry the message_start usage: keep the highest output count seen
        const seen = this.#turnMessages.get(m.id);
        if (seen && num(u.output_tokens) > seen.output) seen.output = num(u.output_tokens);
        if (seen && hasUsage && seen.usageKnown === false) {
          Object.assign(seen, {
            input: num(u.input_tokens),
            cacheRead: num(u.cache_read_input_tokens),
            cacheWrite: num(u.cache_creation_input_tokens),
            usageKnown: true,
          });
        }
      }
      const draft = m.id ? this.#turnMessages.get(m.id)?.draft : undefined;
      if (draft)
        interaction.captureCallback(() =>
          captureValue(m.content, (resolved, resolve) => {
            draftBlocks(draft, resolved, (id, prompt) => {
              if (!this.#taskPrompts.has(id)) this.#taskPrompts.set(id, prompt);
            });
            this.captureSpans?.(interaction, resolve);
          }),
        );
      if (message.parent_tool_use_id) {
        this.#subagentsResolved.add(message.parent_tool_use_id);
        if (m.id) this.#lastSubagentMessage.set(message.parent_tool_use_id, m.id);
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
            if (block.type === 'tool_use' && SUBAGENT_TOOLS.has(block.name))
              this.#subagentLaunches.add(block.id);
            this.#toolStarts.set(block.id, performance.now());
            const mcpServer =
              block.type === 'mcp_tool_use'
                ? nonEmpty((block as { server_name?: unknown }).server_name)
                : undefined;
            interaction.recordToolCall(1, [
              {
                id: block.id,
                name: block.name,
                mcpServer,
                args: block.input,
                agentName,
                parentTool,
              },
            ]);
            const toolName = nonEmpty(block.name);
            if (toolName) this.#toolNamesById.set(block.id, toolName);
            const subagent =
              block.type === 'tool_use' && SUBAGENT_TOOLS.has(block.name)
                ? subagentName((block.input as { subagent_type?: unknown } | null)?.subagent_type)
                : undefined;
            if (subagent) this.#taskAgents.set(block.id, subagent);
          }
        } else if (block.type === 'text' && block.text) interaction.firstTokenAt();
      }
    } else if (message.type === 'user') {
      this.#observeInput(interaction, message);
      this.#observeToolResults(interaction, message);
    } else if (message.type === 'stream_event' && message.event.type === 'content_block_delta') {
      interaction.firstTokenAt();
    }
    return message.type === 'result';
  }

  /** A call starts: its input is the conversation so far, led by the app's system prompt on the main loop. */
  #startDraft(interaction: Interaction, parentId: string | undefined): CallDraft {
    const thread = this.#thread(parentId);
    this.#commit(thread);
    if (!parentId && !this.#prompted.has(interaction)) {
      this.#prompted.add(interaction);
      const prompt = turnPrompts.get(interaction);
      if (prompt) thread.history.push(...messages([message('user', textPart(prompt))]));
    } else if (parentId && !thread.history.length) {
      const launched = this.#taskPrompts.get(parentId);
      if (launched) thread.history.push(...messages([message('user', textPart(launched))]));
    }
    const draft: CallDraft = {
      input: [...(parentId ? [] : this.#system), ...thread.history],
      parts: [],
      text: '',
      tools: [],
    };
    thread.pending = draft;
    return draft;
  }

  #thread(parentId: string | undefined): Thread {
    const key = parentId ?? '';
    let thread = this.#threads.get(key);
    if (!thread) {
      thread = { history: [] };
      this.#threads.set(key, thread);
    }
    return thread;
  }

  /** The latest call joins the history once something follows it. */
  #commit(thread: Thread): void {
    const { pending } = thread;
    thread.pending = undefined;
    if (pending) thread.history.push(...messages([message('assistant', pending.parts)]));
    const max = state.config.limits.maxMapEntries;
    if (thread.history.length > max) thread.history.splice(0, thread.history.length - max);
  }

  /** User-side messages (tool results, extra prompts) join their conversation's history. */
  #observeInput(interaction: Interaction, user: SDKUserMessage): void {
    if (!interaction.capturesCallContent) return;
    // A detached call is still running: nothing was sent for it yet.
    if ((user.tool_use_result as { detachedToolCall?: unknown } | undefined)?.detachedToolCall)
      return;
    const thread = this.#thread(user.parent_tool_use_id ?? undefined);
    this.#commit(thread);
    thread.history.push(
      ...interaction.captureCallback(() => userMessages(captureValue(user.message.content))),
    );
  }

  /** A tool_result answers a tool_use seen earlier in this run: its outcome and how long it took. */
  #observeToolResults(interaction: Interaction, message: SDKUserMessage): void {
    // A detached call is still running; its result arrives in a later turn.
    if ((message.tool_use_result as { detachedToolCall?: unknown } | undefined)?.detachedToolCall)
      return;
    const content = message.message.content;
    if (!Array.isArray(content)) return;
    // A finished subagent's result names the model it ran on; its calls are not streamed.
    const resolved = (message.tool_use_result as { resolvedModel?: unknown } | undefined)
      ?.resolvedModel;
    if (typeof resolved === 'string' && resolved) this.#subagentModels.add(resolved);
    for (const block of content) {
      if (block.type !== 'tool_result') continue;
      if (typeof resolved === 'string' && resolved) {
        this.#subagentsResolved.add(block.tool_use_id);
        this.#observeSubagentAnswer(block.tool_use_id, resolved, message.tool_use_result);
      }
      const started = this.#toolStarts.get(block.tool_use_id);
      if (started === undefined) continue;
      this.#toolStarts.delete(block.tool_use_id);
      interaction.recordToolResult(
        block.tool_use_id,
        toolResultOutcome(
          {
            error: block.is_error === true,
            durationMs: performance.now() - started,
            result: toolResultContent(block.content),
          },
          { parseResult: true },
        ),
      );
    }
  }

  /**
   * A finished subagent's last call (its answer) is not streamed; its tool result carries that
   * call's usage. Recorded as one more call of the subagent, unless it was streamed after all.
   */
  #observeSubagentAnswer(toolUseId: string, resolvedModel: string, detail: unknown): void {
    if (!this.#subagentLaunches.has(toolUseId)) return;
    const d = detail as { usage?: unknown; agentType?: unknown } | undefined;
    if (typeof d?.usage !== 'object' || d.usage === null) return;
    const u = d.usage as Record<string, unknown>;
    const call: ObservedCall = {
      model: this.#apiModelFor(resolvedModel),
      main: false,
      agentName: this.#taskAgents.get(toolUseId) ?? subagentName(d.agentType) ?? this.#agentName,
      input: num(u.input_tokens),
      output: num(u.output_tokens),
      cacheRead: num(u.cache_read_input_tokens),
      cacheWrite: num(u.cache_creation_input_tokens),
    };
    const last = this.#turnMessages.get(this.#lastSubagentMessage.get(toolUseId) ?? '');
    // The same call: a request's input side is known from its first streamed message.
    if (
      last?.input === call.input &&
      last.cacheRead === call.cacheRead &&
      last.cacheWrite === call.cacheWrite
    ) {
      last.output = Math.max(last.output, call.output);
      return;
    }
    this.#turnMessages.set(`result:${toolUseId}`, call);
    this.#callsByModel.set(call.model, (this.#callsByModel.get(call.model) ?? 0) + 1);
  }

  /** Records a result into `interaction`. */
  record(interaction: Interaction, result: SDKResultMessage): void {
    for (const [model, usage] of Object.entries(result.modelUsage ?? {})) {
      if (usage.provider) this.#providerOf(usage.provider, model);
    }
    const callsBefore = interaction.callCount;
    this.#selection = undefined;
    if (this.#remembered) {
      this.#remembered = false;
      const previous = sessions.get(result.session_id);
      if (previous) {
        this.#load(previous);
        this.#unknownBaseline = false;
      } else if (!this.#standalone && this.#looksRestored(result)) this.#unknownBaseline = true;
    }
    if (zeroed(result)) {
      // An interrupted or empty turn: no call whatever was streamed; the model that answered stays primary.
      this.#unknownBaseline = false;
      if (this.#mainModel)
        this.#selectPrimary(
          interaction,
          this.#mainModel,
          this.#providerOf(undefined, this.#mainModel),
        );
    } else if (this.#unknownBaseline) {
      this.#unknownBaseline = false;
      this.#recordFromMessages(interaction, result);
    } else this.#recordDifferences(interaction, result);
    if (statusOf(result).status === 'success' && interaction.callCount > callsBefore)
      this.#primarySelection = this.#selection;
    this.#previous.clear();
    for (const [alias, mu] of Object.entries(result.modelUsage ?? {})) {
      this.#previous.set(alias, totalsOf(mu));
    }
    this.#previousCost = costOf(result.total_cost_usd);
    this.#turnMessages.clear();
    this.#callsByModel.clear();
    this.#subagentLaunches.clear();
    this.#subagentsResolved.clear();
    this.#subagentModels.clear();
    this.#lastSubagentMessage.clear();
    this.#mainModel = undefined;
    remember(result, interaction.conversationId);
  }

  #looksRestored(result: SDKResultMessage): boolean {
    if (!this.#mainModel) return false;
    const calls = [...this.#turnMessages.values()].filter((c) => c.model === this.#mainModel);
    const first = calls.find((c) => c.main);
    if (!first || calls.some((c) => c.usageKnown === false)) return false;
    const row = result.modelUsage?.[this.#mainRow(result) ?? ''];
    if (!row) return false;
    const input = (c: Pick<UsageTotals, 'input' | 'cacheRead' | 'cacheWrite'>): number =>
      c.input + c.cacheRead + c.cacheWrite;
    // Prior history carries another prompt/context; allow one small title call up to first-call input.
    return input(totalsOf(row)) - calls.reduce((sum, c) => sum + input(c), 0) > input(first);
  }

  #recordDifferences(interaction: Interaction, result: SDKResultMessage): void {
    const top = topModel(result);
    const primaryAlias = this.#mainRow(result) ?? top;
    if (this.#baselinePending) {
      this.#baselinePending = false;
      if (primaryAlias && !this.#includesBaseline(result, primaryAlias)) {
        // SDK versions that don't restore usage on resume report this run only: drop the baseline
        this.#previous.clear();
        this.#previousCost = FRESH;
      }
    }
    const { byModel: observedByModel } = this.#messageGroups(result);
    // The main model's call is recorded last and carries the result's stop reason.
    const models = Object.entries(result.modelUsage ?? {}).sort(
      ([a], [b]) => Number(a === primaryAlias) - Number(b === primaryAlias),
    );
    const observedByAlias = new Map<string, ObservedGroup[]>();
    for (const [rawModel, groups] of observedByModel) {
      // An alias row can cover several deployed IDs, but each observed call belongs to one row.
      const alias =
        models.find(([a]) => a === rawModel)?.[0] ??
        models.find(([a]) => this.#apiModelFor(a) === rawModel)?.[0] ??
        models.find(([a]) => modelIdsMatch(a, rawModel))?.[0];
      if (alias) observedByAlias.set(alias, [...(observedByAlias.get(alias) ?? []), ...groups]);
    }
    const providers = new Map<string, string | undefined>();
    const rows: Array<{
      alias: string;
      model: string;
      d: UsageTotals;
      sorted?: ObservedGroup[] | undefined;
      group?: ObservedGroup;
    }> = [];
    for (const [alias, u] of models) {
      // The primary row is never dropped, whatever its alias looks like.
      if (alias !== primaryAlias && this.#isInternalRow(alias)) continue;
      const model = this.#apiModelFor(alias);
      providers.set(model, u.provider);
      const now = totalsOf(u);
      const before = this.#previous.get(alias);
      // A counter that went down means the session was reset (e.g. /clear): start over.
      const reset =
        !before ||
        now.input < before.input ||
        now.output < before.output ||
        (now.cost !== undefined && before.cost !== undefined && now.cost < before.cost);
      const d: UsageTotals = reset
        ? now
        : {
            ...now,
            input: now.input - before.input,
            output: now.output - before.output,
            cacheRead: Math.max(now.cacheRead - before.cacheRead, 0),
            cacheWrite: Math.max(now.cacheWrite - before.cacheWrite, 0),
            thinking:
              now.thinking === undefined
                ? undefined
                : Math.max(now.thinking - (before.thinking ?? 0), 0),
            cost:
              now.cost === undefined || before.cost === undefined
                ? undefined
                : now.cost - before.cost,
          };
      // Restored from the transcript (or zeroed): no call this turn.
      if (!d.input && !d.output && !d.cacheRead && !d.cacheWrite && !d.cost) continue;

      const observed = observedByAlias.get(alias);
      rows.push({
        alias,
        model,
        d,
        sorted:
          observed && splitModelTotals(observed, d).sort((a, b) => Number(a.main) - Number(b.main)),
      });
    }
    // Turn extras cover the whole main loop, whichever deployed-ID rows its calls landed in.
    const mainGroups = rows.flatMap((r) => r.sorted?.filter((g) => g.main) ?? []);
    // No main-loop call observed (a standalone result): the main model's family rows share them.
    if (!mainGroups.length && primaryAlias)
      for (const r of rows)
        if (!r.sorted && modelIdsMatch(r.alias, primaryAlias)) {
          r.group = { ...r.d, model: r.model, main: true, calls: 1, msgs: [] };
          mainGroups.push(r.group);
        }
    const extras = allocateMainLoopExtras(mainGroups, result);
    for (const { alias, model, d, sorted, group } of rows) {
      if (sorted) {
        const weights = sorted.map(priceWeight);
        const totalWeight = weights.reduce((a, w) => a + w, 0);
        // The model's thinking tokens follow each group's output tokens.
        const thinking =
          d.thinking === undefined
            ? undefined
            : allocate(
                d.thinking,
                sorted.map((g) => g.output),
                sorted.map((g) => g.calls),
              );
        let allocated = 0;
        sorted.forEach((g, i) => {
          // The last entry takes the rest, so the entries add up to the SDK's cost for the model.
          const costUsd =
            d.cost === undefined
              ? undefined
              : i === sorted.length - 1
                ? round8(Math.max(d.cost - allocated, 0))
                : round8(totalWeight ? (d.cost * (weights[i] ?? 0)) / totalWeight : 0);
          if (costUsd !== undefined) allocated = round8(allocated + costUsd);
          recordGroup(
            interaction,
            {
              integration: INTEGRATION,
              provider: this.#providerOf(d.provider, g.model),
              model: g.model,
              inputTokens: g.input + g.cacheRead + g.cacheWrite,
              outputTokens: g.output,
              ...(thinking ? { reasoningTokens: Math.min(thinking[i] ?? 0, g.output) } : {}),
              cachedInputTokens: g.cacheRead,
              cacheWriteTokens: g.cacheWrite,
              costUsd,
              callCount: g.calls,
              agentName: g.agentName,
              finishReason:
                g.main && alias === primaryAlias ? (result.stop_reason ?? undefined) : undefined,
              ...extras.get(g),
            },
            g,
          );
        });
        continue;
      }

      interaction.recordCall({
        integration: INTEGRATION,
        provider: this.#providerOf(d.provider, model),
        model,
        // SDK inputTokens excludes cache reads and writes: normalise to spec v0.4
        inputTokens: d.input + d.cacheRead + d.cacheWrite,
        outputTokens: d.output,
        ...(d.thinking === undefined ? {} : { reasoningTokens: Math.min(d.thinking, d.output) }),
        cachedInputTokens: d.cacheRead,
        cacheWriteTokens: d.cacheWrite,
        // SDK-reported cost wins over registered prices; none reported leaves it to them
        costUsd: d.cost === undefined ? undefined : round8(d.cost),
        callCount: this.#callsByModel.get(model) ?? 1,
        agentName: this.#agentName,
        finishReason: alias === primaryAlias ? (result.stop_reason ?? undefined) : undefined,
        ...(group && extras.get(group)),
      });
    }
    if (models.length === 0) this.#recordMainLoop(interaction, result);
    const primary = this.#mainModel ?? (top ? this.#apiModelFor(top) : undefined);
    if (primary)
      this.#selectPrimary(interaction, primary, this.#providerOf(providers.get(primary), primary));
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
    const { groups } = this.#messageGroups();
    const mainCalls = [...groups.values()].reduce((sum, g) => sum + (g.main ? g.calls : 0), 0);
    interaction.recordCall({
      integration: INTEGRATION,
      provider: this.#providerOf(undefined, this.#mainModel),
      model: this.#mainModel,
      inputTokens: input + read + write,
      outputTokens: output,
      cachedInputTokens: read,
      cacheWriteTokens: write,
      costUsd: cost,
      callCount: mainCalls || Math.max(num(result.num_turns), 1),
      agentName: this.#agentName,
      finishReason: result.stop_reason ?? undefined,
      usageKnown: known,
      ...mainLoopExtras(result),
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
      this.#providerOf(
        Object.entries(result.modelUsage ?? {}).find(([a]) => this.#apiModelFor(a) === model)?.[1]
          ?.provider,
        model,
      );
    const { groups, main } = this.#messageGroups(result);
    const extras = allocateMainLoopExtras(
      [...groups.values()].filter((g) => g.main),
      result,
    );
    // The main model's call is recorded last and carries the result's stop reason.
    for (const g of [...groups.values()].sort((a, b) => Number(a === main) - Number(b === main))) {
      recordGroup(
        interaction,
        {
          integration: INTEGRATION,
          provider: providerFor(g.model),
          model: g.model,
          inputTokens: g.input + g.cacheRead + g.cacheWrite,
          outputTokens: g.output,
          cachedInputTokens: g.cacheRead,
          cacheWriteTokens: g.cacheWrite,
          callCount: g.calls,
          agentName: g.agentName,
          finishReason: g === main ? (result.stop_reason ?? undefined) : undefined,
          ...extras.get(g),
        },
        g,
      );
    }
    if (this.#mainModel)
      this.#selectPrimary(interaction, this.#mainModel, providerFor(this.#mainModel));
  }

  /**
   * A run that ends without a result (it failed, was cancelled or the CLI exited): the calls of
   * the assistant messages seen this turn, one per message ID with the usage it carried. They
   * finished, so they count as successful calls; only the answer carries the run's error.
   */
  recordUnfinished(interaction: Interaction): void {
    if (this.#turnMessages.size) {
      // The session's next result is cumulative and includes these calls: subtracting the last
      // result's snapshot would count them again, so that result is read from its own messages.
      this.#unknownBaseline = true;
      if (this.#sessionId) sessions.delete(this.#sessionId);
    }
    // One call per message: each is priced against its own input (long-context thresholds).
    for (const c of this.#turnMessages.values())
      interaction.recordCall({
        integration: INTEGRATION,
        provider: this.#providerOf(undefined, c.model),
        model: c.model,
        inputTokens: c.input + c.cacheRead + c.cacheWrite,
        outputTokens: c.output,
        cachedInputTokens: c.cacheRead,
        cacheWriteTokens: c.cacheWrite,
        agentName: c.agentName,
        // a message without usage: tokens unknown, so the call stays unpriced
        usageKnown: c.usageKnown !== false,
        ...(interaction.capturesCallContent ? draftContent(c) : {}),
      });
    if (this.#mainModel)
      interaction.primaryModel(this.#mainModel, this.#providerOf(undefined, this.#mainModel));
    this.#turnMessages.clear();
    this.#callsByModel.clear();
  }

  #messageGroups(result?: SDKResultMessage): {
    groups: Map<string, ObservedGroup>;
    byModel: Map<string, ObservedGroup[]>;
    main: ObservedGroup | undefined;
  } {
    const groups = new Map<string, ObservedGroup>();
    for (const c of this.#turnMessages.values()) {
      // Account and price each deployed ID before Interaction groups emitted canonical names.
      const key = JSON.stringify([c.agentName ?? '', c.main, c.model]);
      const g = groups.get(key) ?? {
        ...c,
        draft: undefined,
        msgs: [],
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
      g.msgs.push(c);
      groups.set(key, g);
    }
    const u = (result?.usage ?? {}) as unknown as Record<string, unknown>;
    const mainGroups = [...groups.values()].filter(
      (g) => g.main && modelIdsMatch(g.model, this.#mainModel ?? ''),
    );
    const main = mainGroups.find((g) => g.model === this.#mainModel);
    if (main && Object.keys(u).length) {
      // result.usage covers every main-loop call of the turn with final output counts
      const allocated = splitModelTotals(mainGroups, {
        input: num(u.input_tokens),
        output: num(u.output_tokens),
        cacheRead: num(u.cache_read_input_tokens),
        cacheWrite: num(u.cache_creation_input_tokens),
        cost: undefined,
        provider: undefined,
      });
      mainGroups.forEach((group, i) => Object.assign(group, allocated[i], { exact: true }));
    }
    const byModel = new Map<string, ObservedGroup[]>();
    for (const group of groups.values()) {
      const sameModel = byModel.get(group.model) ?? [];
      sameModel.push(group);
      byModel.set(group.model, sameModel);
    }
    return { groups, byModel, main };
  }
}

/**
 * Records a group's call. With per-call content captured it is recorded as the calls it adds up
 * (the SDK reports totals per model; each call's share follows its own streamed usage, and the
 * shares add up to the group's totals), so every call carries its own input and output.
 */
function recordGroup(interaction: Interaction, call: LlmCall, g: ObservedGroup): void {
  const calls = g.msgs;
  if (!interaction.capturesCallContent || !calls.length) {
    interaction.recordCall(call);
    return;
  }
  const [only] = calls;
  if (only && calls.length === 1) {
    interaction.recordCall({ ...call, ...draftContent(only) });
    return;
  }
  const even = calls.map(() => 1);
  const cacheRead = allocate(
    call.cachedInputTokens ?? 0,
    calls.map((c) => c.cacheRead),
    even,
  );
  const cacheWrite = allocate(
    call.cacheWriteTokens ?? 0,
    calls.map((c) => c.cacheWrite),
    even,
  );
  const fresh = allocate(
    Math.max(
      (call.inputTokens ?? 0) - (call.cachedInputTokens ?? 0) - (call.cacheWriteTokens ?? 0),
      0,
    ),
    calls.map((c) => c.input),
    even,
  );
  const output = allocate(
    call.outputTokens ?? 0,
    calls.map((c) => c.output),
    even,
  );
  const thinking =
    call.reasoningTokens === undefined ? undefined : allocate(call.reasoningTokens, output, even);
  const oneHour = allocate(call.cacheWrite1hTokens ?? 0, cacheWrite, even);
  const weights = calls.map(priceWeight);
  const totalWeight = weights.reduce((a, w) => a + w, 0);
  let allocated = 0;
  calls.forEach((c, i) => {
    const last = i === calls.length - 1;
    const costUsd =
      call.costUsd === undefined
        ? undefined
        : last
          ? round8(Math.max(call.costUsd - allocated, 0))
          : round8(totalWeight ? (call.costUsd * (weights[i] ?? 0)) / totalWeight : 0);
    if (costUsd !== undefined) allocated = round8(allocated + costUsd);
    interaction.recordCall({
      ...call,
      inputTokens: (fresh[i] ?? 0) + (cacheRead[i] ?? 0) + (cacheWrite[i] ?? 0),
      outputTokens: output[i] ?? 0,
      reasoningTokens: thinking ? Math.min(thinking[i] ?? 0, output[i] ?? 0) : undefined,
      cachedInputTokens: cacheRead[i] ?? 0,
      cacheWriteTokens: cacheWrite[i] ?? 0,
      cacheWrite1hTokens: oneHour[i] ?? 0,
      costUsd,
      callCount: 1,
      // the SDK reports hosted tool runs per turn, not per call: the first call carries them
      serverToolCalls: i === 0 ? call.serverToolCalls : undefined,
      finishReason: last ? call.finishReason : undefined,
      ...draftContent(c),
    });
  });
}

interface ObservedCall {
  model: string;
  /** Main loop (no `parent_tool_use_id`) rather than a subagent. */
  main: boolean;
  agentName?: string | undefined;
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
  /** `false` when the message reported no usage. */
  usageKnown?: boolean;
  /** What the stream showed of the call, kept only while per-call content is captured. */
  draft?: CallDraft | undefined;
}

interface ObservedGroup extends ObservedCall {
  calls: number;
  /** The calls this group adds up, in order. */
  msgs: ObservedCall[];
  /** Tokens known exactly (the main loop's, from `result.usage`). */
  exact?: boolean;
}

function splitModelTotals(groups: readonly ObservedGroup[], totals: UsageTotals): ObservedGroup[] {
  if (sameUsageTotals(groups, totals)) return groups.map((g) => ({ ...g }));
  // The main loop's tokens are exact: the other groups (subagents) share the rest.
  const exact = groups.filter((g) => g.exact);
  const rest = groups.filter((g) => !g.exact);
  if (exact.length && rest.length) {
    const left: UsageTotals = {
      ...totals,
      input: totals.input - exact.reduce((a, g) => a + g.input, 0),
      output: totals.output - exact.reduce((a, g) => a + g.output, 0),
      cacheRead: totals.cacheRead - exact.reduce((a, g) => a + g.cacheRead, 0),
      cacheWrite: totals.cacheWrite - exact.reduce((a, g) => a + g.cacheWrite, 0),
    };
    if (left.input >= 0 && left.output >= 0 && left.cacheRead >= 0 && left.cacheWrite >= 0) {
      return [...exact.map((g) => ({ ...g })), ...splitModelTotals(rest, left)];
    }
  }
  const calls = groups.map((g) => g.calls);
  const input = allocate(
    totals.input,
    groups.map((g) => g.input),
    calls,
  );
  const output = allocate(
    totals.output,
    groups.map((g) => g.output),
    calls,
  );
  const cacheRead = allocate(
    totals.cacheRead,
    groups.map((g) => g.cacheRead),
    calls,
  );
  const cacheWrite = allocate(
    totals.cacheWrite,
    groups.map((g) => g.cacheWrite),
    calls,
  );
  return groups.map((g, i) => ({
    ...g,
    input: input[i] ?? 0,
    output: output[i] ?? 0,
    cacheRead: cacheRead[i] ?? 0,
    cacheWrite: cacheWrite[i] ?? 0,
  }));
}

const priceWeight = (
  g: Pick<ObservedCall, 'input' | 'output' | 'cacheRead' | 'cacheWrite'>,
): number =>
  g.input * PRICE_WEIGHTS.input +
  g.cacheRead * PRICE_WEIGHTS.cacheRead +
  g.cacheWrite * PRICE_WEIGHTS.cacheWrite +
  g.output * PRICE_WEIGHTS.output;

function sameUsageTotals(groups: readonly ObservedGroup[], totals: UsageTotals): boolean {
  const sum = (key: 'input' | 'output' | 'cacheRead' | 'cacheWrite') =>
    groups.reduce((a, g) => a + g[key], 0);
  return (
    sum('input') === totals.input &&
    sum('output') === totals.output &&
    sum('cacheRead') === totals.cacheRead &&
    sum('cacheWrite') === totals.cacheWrite
  );
}

function allocate(total: number, preferredWeights: number[], fallbackWeights: number[]): number[] {
  const rounded = Math.max(Math.round(total), 0);
  if (!rounded || !preferredWeights.length) return preferredWeights.map(() => 0);
  const weights = preferredWeights.some((w) => w > 0) ? preferredWeights : fallbackWeights;
  const weightTotal = weights.reduce((a, w) => a + Math.max(w, 0), 0);
  if (!weightTotal) {
    const out = preferredWeights.map(() => 0);
    out[0] = rounded;
    return out;
  }
  const shares = weights.map((w, index) => {
    const exact = (rounded * Math.max(w, 0)) / weightTotal;
    return { index, value: Math.floor(exact), remainder: exact - Math.floor(exact) };
  });
  let remaining = rounded - shares.reduce((a, s) => a + s.value, 0);
  for (const share of [...shares].sort((a, b) => b.remainder - a.remainder || a.index - b.index)) {
    if (remaining <= 0) break;
    share.value += 1;
    remaining -= 1;
  }
  return shares.sort((a, b) => a.index - b.index).map((s) => s.value);
}

// `thinkingTokens` is only on CLI versions that record it: absent means no count, never 0.
const thinkingOf = (u: ModelUsage): number | undefined => {
  const value = (u as { thinkingTokens?: unknown }).thinkingTokens;
  return typeof value === 'number' && Number.isFinite(value) ? num(value) : undefined;
};

const totalsOf = (u: ModelUsage): UsageTotals => ({
  input: num(u.inputTokens),
  output: num(u.outputTokens),
  cacheRead: num(u.cacheReadInputTokens),
  cacheWrite: num(u.cacheCreationInputTokens),
  thinking: thinkingOf(u),
  cost: costOf(u.costUSD),
  provider: u.provider,
});

/** Tier, server tool runs and 1-hour cache writes: only the main loop's `result.usage` has them. */
function mainLoopExtras(
  result: SDKResultMessage,
): Pick<LlmCall, 'serviceTier' | 'serverToolCalls' | 'cacheWrite1hTokens'> {
  const u = (result.usage ?? {}) as unknown as {
    service_tier?: string | null;
    speed?: string | null;
    server_tool_use?: Record<string, unknown> | null;
    cache_creation?: { ephemeral_1h_input_tokens?: number | null } | null;
  };
  const serverToolCalls: Record<string, number> = {};
  // web_search_requests -> web_search
  for (const [key, n] of Object.entries(u.server_tool_use ?? {}))
    if (key.endsWith('_requests') && num(n) > 0)
      serverToolCalls[key.slice(0, -'_requests'.length)] = num(n);
  return {
    serviceTier: u.speed === 'fast' ? 'fast' : (u.service_tier ?? undefined),
    serverToolCalls: Object.keys(serverToolCalls).length ? serverToolCalls : undefined,
    cacheWrite1hTokens: num(u.cache_creation?.ephemeral_1h_input_tokens),
  };
}

/** Additive turn extras are conserved across deployed main-loop IDs before pricing. */
function allocateMainLoopExtras(
  groups: ObservedGroup[],
  result: SDKResultMessage,
): Map<ObservedGroup, ReturnType<typeof mainLoopExtras>> {
  // Largest weighted usage owns the indivisible server-tool counts; oldest ID breaks ties.
  const sorted = [...groups].sort(
    (a, b) => priceWeight(b) - priceWeight(a) || byRecency(a.model, b.model),
  );
  const extras = mainLoopExtras(result);
  const writes = sorted.map((g) => g.cacheWrite);
  const oneHour = allocate(
    Math.min(
      extras.cacheWrite1hTokens ?? 0,
      writes.reduce((sum, n) => sum + n, 0),
    ),
    writes,
    writes,
  );
  return new Map(
    sorted.map((g, i) => [
      g,
      {
        serviceTier: extras.serviceTier,
        serverToolCalls: i === 0 ? extras.serverToolCalls : undefined,
        cacheWrite1hTokens: oneHour[i] ?? 0,
      },
    ]),
  );
}

function topModel(
  result: SDKResultMessage,
  among: (alias: string) => boolean = () => true,
): string | undefined {
  let best: [string, number] | undefined;
  for (const [model, u] of Object.entries(result.modelUsage ?? {})) {
    if (among(model) && (!best || num(u.costUSD) > best[1])) best = [model, num(u.costUSD)];
  }
  return best?.[0];
}

/** Inside a caller's interaction, a failed result sets the status its end() reports. */
function noteFailure(interaction: Interaction, result: SDKResultMessage): void {
  const { status, errorType, pauseReason } = statusOf(result);
  if (status !== 'success') interaction.hintOutcome(status, errorType, pauseReason);
}

function endWithResult(
  interaction: Interaction,
  result: SDKResultMessage,
): Record<string, unknown> | undefined {
  const { status, errorType, pauseReason } = statusOf(result);
  return interaction.end({
    status,
    errorType,
    pauseReason,
    responseText: result.subtype === 'success' && !result.is_error ? result.result : undefined,
  });
}

/** Options for {@link recordClaudeResult}. */
export interface RecordClaudeResultOptions extends Omit<
  ClaudeTrackingOptions,
  'onUsageSnapshot' | 'requireInteraction' | 'primary'
> {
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
  checkCaptureContent(options);
  return safe(() => {
    const {
      interaction: given,
      end = true,
      analytics,
      callsByModel,
      usageBaseline,
      resumed,
      agentName,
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
    new ResultRecorder(counts, {
      baseline: usageBaseline,
      resumed: resumed === true,
      agentName,
    }).record(interaction, result);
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
/** @internal Exported for tests. */
export class PromptWatch {
  readonly #pending: SentPrompt[] = [];
  #listener: ((prompt: SentPrompt) => void) | undefined;
  #closed = false;

  // Kept in memory for any text feature; each event field is still gated by its own flag.
  constructor(
    private readonly keepText: () => boolean = () =>
      resolveCapture([state.config.captureContent]).any,
  ) {}

  /** The app's prompt stream, unchanged, reporting each message as the SDK reads it. */
  wrap(prompt: AsyncIterable<SDKUserMessage>): AsyncIterable<SDKUserMessage> {
    // eslint-disable-next-line @typescript-eslint/no-this-alias -- generators cannot be arrow functions
    const self = this;
    return (async function* watched() {
      for await (const message of prompt) {
        safe(() => {
          const content = message.message?.content;
          self.#sent({
            text: self.keepText() && typeof content === 'string' ? content : undefined,
            at: Date.now(),
          });
        });
        yield message;
      }
    })();
  }

  #sent(prompt: SentPrompt): void {
    if (this.#closed) return;
    if (this.#listener) {
      this.#listener(prompt);
      return;
    }
    this.#pending.push(prompt);
    const max = state.config.limits.maxMapEntries;
    if (this.#pending.length <= max) return;
    this.#pending.splice(0, this.#pending.length - max);
    reportError(
      'limit_reached',
      'claude-agent-sdk.pendingPrompts',
      new RudderStackAiError(
        `claude-agent-sdk.pendingPrompts reached limits.maxMapEntries (${String(max)}); dropped its oldest entries`,
      ),
    );
  }

  /** Delivers prompts sent so far, then each one as it is sent. */
  listen(listener: (prompt: SentPrompt) => void): void {
    this.#listener = listener;
    for (const prompt of this.#pending.splice(0)) listener(prompt);
  }

  /** Detaches tracking when output closes, even if the SDK keeps reading input. */
  close(): void {
    this.#closed = true;
    this.#listener = undefined;
    this.#pending.length = 0;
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
  checkCaptureContent(tracking);
  const { prompt, options } = params;
  const watch =
    typeof prompt === 'string'
      ? undefined
      : new PromptWatch(
          () =>
            resolveCapture([state.config.captureContent, tracking.captureContent]).any ||
            (tracking.classify === true && state.config.classifier !== null) ||
            state.config.evaluator !== null,
        );
  const messages = sdkQuery(
    watch && typeof prompt !== 'string' ? { ...params, prompt: watch.wrap(prompt) } : params,
  );
  const resumed = !!options?.resume || options?.continue === true;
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
      resumed,
      // A new session has no earlier turns: never read its first result as cumulative.
      remembered: resumed,
      prompt: watch ?? 'string',
      env: options?.env ?? process.env,
      aborted: () => options?.abortController?.signal.aborted === true,
      systemPrompt: systemPromptText(options?.systemPrompt),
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
  checkCaptureContent(tracking);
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

function track(
  messages: AsyncIterable<SDKMessage>,
  tracking: ClaudeTrackingOptions,
  {
    resumed,
    remembered = true,
    prompt,
    aborted = () => false,
    env,
    systemPrompt,
  }: {
    resumed: boolean;
    remembered?: boolean;
    /** How turns start: `string` (one prompt), a watched prompt stream, or unknown. */
    prompt: 'string' | PromptWatch | undefined;
    aborted?: () => boolean;
    env?: NodeJS.ProcessEnv | undefined;
    /** The app's plain-text system prompt, shown as the first input message of main-loop calls. */
    systemPrompt?: string | undefined;
  },
): AsyncGenerator<SDKMessage, void, undefined> {
  const {
    interaction: given,
    analytics,
    usageBaseline,
    onUsageSnapshot,
    requireInteraction = false,
    agentName,
    primary = false,
    ...interactionOptions
  } = tracking;
  let outer: Interaction | undefined;
  let owned = true;
  let untracked = false;
  let bound = false;
  let snapshot: ClaudeUsageBaseline | null = null;
  let failed = false;
  let runFailed = false;
  const integrationSpans = state.config.emitSpans
    ? new ClaudeIntegrationSpans(() => owned)
    : undefined;
  const recorder = new ResultRecorder(undefined, {
    baseline: usageBaseline,
    resumed,
    remembered,
    agentName,
    env,
    systemPrompt,
  });
  recorder.captureSpans = (interaction, resolve) =>
    integrationSpans?.captureAttributes(interaction, resolve);
  let primaryOrder = 0;
  const markPrimary = (interaction: Interaction): void => {
    if (primaryOrder < (primarySelections.get(interaction) ?? 0)) return;
    // An empty or failed run must not displace a successful marked selection.
    if (recorder.markPrimary(interaction)) primarySelections.set(interaction, primaryOrder);
  };
  const options = { ...interactionOptions, classify: interactionOptions.classify ?? false };
  // Turns started and not yet answered, oldest first.
  const turns: Interaction[] = [];
  let first = true;
  const start = (
    sent: SentPrompt | undefined,
    trigger: 'user' | 'system' = 'user',
  ): Interaction => {
    const promptText = sent?.text ?? (first ? options.promptText : undefined);
    const interaction = startInteraction({
      ...options,
      // A turn's own user message text, else the first turn's known prompt.
      promptText,
      ...(trigger === 'system' ? { trigger, emitPrompt: false } : {}),
      startedAt: sent?.at,
      adapterAnalytics: analytics,
    });
    first = false;
    if (promptText && interaction.capturesCallContent) turnPrompts.set(interaction, promptText);
    interaction.integration ??= INTEGRATION;
    // Later turns stay in the first turn's conversation.
    options.conversationId = interaction.conversationId;
    integrationSpans?.start(interaction);
    turns.push(interaction);
    return interaction;
  };
  let completed = false;
  let suspendedAtYield = false;
  let consumerError = false;
  let sawResult = false;
  // Input or output after the last result: a turn that has not finished.
  let turnOpen = false;
  // Accepted streaming inputs need one result each, in every tracking mode.
  let pendingPrompts = 0;
  let streamOpen = true;
  const acceptedPrompts = new BoundedMap<number, SentPrompt>('claude-agent-sdk.pendingPrompts');
  let startInContext: ((sent: SentPrompt) => void) | undefined;
  // query() consumes input eagerly. Count every accepted prompt now, but choose
  // its interaction only when output is first read (or closed before reading).
  safe(() => {
    if (prompt instanceof PromptWatch) {
      prompt.listen((sent) =>
        safe(() => {
          if (!streamOpen) return;
          pendingPrompts++;
          snapshot = null;
          turnOpen = true;
          if (!bound) acceptedPrompts.set(pendingPrompts, sent);
          else if (owned && !untracked) startInContext?.(sent);
        }, 'claude-agent-sdk'),
      );
    }
  }, 'claude-agent-sdk');
  let detachBeforeEnd: (() => void) | undefined;
  const bind = (): void => {
    if (bound) return;
    bound = true;
    outer = given ?? currentInteraction();
    owned = !outer || outer.ended;
    untracked = requireInteraction && owned;
    if (untracked)
      warnOnce(
        'claude-agent-sdk.requireInteraction',
        'Claude Agent SDK: requireInteraction is true but no interaction is current; stream is untracked',
      );
    primaryOrder = primary && !untracked ? ++primaryRunOrder : 0;
    const context = AsyncLocalStorage.snapshot();
    startInContext = (sent) => context(() => start(sent));
    safe(() => {
      if (untracked) return;
      if (owned) {
        if (prompt instanceof PromptWatch) {
          // Evicted metadata still represents accepted turns. Put them before the
          // retained prompts so each result answers its original input in order.
          for (let i = acceptedPrompts.size; i < pendingPrompts; i++) start(undefined);
          for (const sent of acceptedPrompts.values()) start(sent);
        } else start(undefined);
      } else if (outer) {
        outer.adoptAnalytics(analytics);
        outer.integration ??= INTEGRATION;
        outer.keepPrompt(interactionOptions.promptText);
        if (interactionOptions.promptText && outer.capturesCallContent)
          turnPrompts.set(outer, interactionOptions.promptText);
        const interaction = outer;
        integrationSpans?.start(interaction);
        detachBeforeEnd = interaction.beforeEnd(() => {
          if (streamOpen && (!sawResult || turnOpen))
            interaction.hintOutcome('cancelled', 'cancelled');
        });
      }
    }, 'claude-agent-sdk');
    acceptedPrompts.clear();
  };
  // A turn that ends without a result keeps the calls its assistant messages showed.
  const unfinished = (): void => {
    // A completed result already cleared its turn's messages: what is left is this turn's.
    const turn = owned ? turns[0] : outer;
    if (turn) safe(() => recorder.recordUnfinished(turn), 'claude-agent-sdk');
  };
  // Both normal cleanup and closure before the generator starts use this finalizer.
  const finalize = (): void => {
    if (!streamOpen) return;
    streamOpen = false;
    if (prompt instanceof PromptWatch) prompt.close();
    detachBeforeEnd?.();
    const freshSnapshot = failed || turns.length > 0 ? null : snapshot;
    safe(() => {
      if (untracked) return;
      const [status, errorType]: [ResponseStatus, string] =
        completed && !aborted() ? ['error', 'no_result'] : ['cancelled', 'cancelled'];
      unfinished();
      if (integrationSpans) {
        if (owned) for (const turn of turns) integrationSpans.finish(turn, errorType);
        else if (outer)
          integrationSpans.finish(outer, !sawResult || turnOpen ? errorType : undefined);
        integrationSpans.close(!sawResult || turnOpen ? errorType : undefined);
      }
      if (owned) for (const turn of turns.splice(0)) finish(turn, true, status, errorType);
      else if (!sawResult || turnOpen) finish(outer, false, status, errorType);
      else if (outer && primary && !failed && !runFailed && !aborted()) markPrimary(outer);
    }, 'claude-agent-sdk');
    if (onUsageSnapshot) {
      try {
        void Promise.resolve(onUsageSnapshot(freshSnapshot)).catch((err: unknown) =>
          reportError('user_callback', 'claude-agent-sdk.onUsageSnapshot', err),
        );
      } catch (err) {
        reportError('user_callback', 'claude-agent-sdk.onUsageSnapshot', err);
      }
    }
  };
  // Register the prompt listener before the SDK can consume streaming input, even
  // when the caller has not started reading this generator's output yet.
  const generator = (async function* () {
    try {
      for await (const message of messages) {
        safe(() => {
          if (message.type === 'result') {
            pendingPrompts = Math.max(0, pendingPrompts - 1);
            turnOpen = pendingPrompts > 0;
            snapshot =
              pendingPrompts > 0 || zeroed(message) || statusOf(message).status === 'cancelled'
                ? null
                : usageSnapshot(message);
          } else if (
            message.type === 'assistant' ||
            message.type === 'stream_event' ||
            message.type === 'user'
          )
            snapshot = null;
        }, 'claude-agent-sdk.usageSnapshot');
        safe(() => {
          if (untracked) return;
          const replying = message.type === 'assistant' || message.type === 'stream_event';
          let interaction = owned ? turns[0] : outer;
          // A turn no user message started (a background task's notification) starts with its
          // first reply; with a known prompt it is the system's, not the person's.
          if (owned && !interaction && replying)
            interaction = start(undefined, prompt === undefined ? 'user' : 'system');
          if (!interaction) {
            integrationSpans?.settleTask(message);
            return;
          }
          integrationSpans?.observe(interaction, message);
          if (replying) interaction.callStarted(INTEGRATION);
          if (replying || message.type === 'user') turnOpen = true;
          if (recorder.observe(interaction, message)) {
            sawResult = true;
            const result = message as SDKResultMessage;
            runFailed = statusOf(result).status !== 'success';
            interaction.keepAnswer((result as { result?: unknown }).result);
            recorder.record(interaction, result);
            // A successful marked result stays primary even if the stream later fails.
            if (primary && !runFailed) markPrimary(interaction);
            if (owned) {
              endWithResult(interaction, result);
              turns.shift();
            } else noteFailure(interaction, result);
          }
        }, 'claude-agent-sdk');
        suspendedAtYield = true;
        try {
          yield message;
        } catch (err) {
          consumerError = true;
          suspendedAtYield = false;
          throw err;
        }
        suspendedAtYield = false;
      }
      completed = true;
    } catch (err) {
      runFailed = true;
      // A consumer return closes the source while the tracker is still suspended at yield.
      // Only iteration errors (including an injected throw) invalidate a fresh result.
      failed = !suspendedAtYield;
      // The stream's error is rethrown as is, whatever recording it does.
      safe(() => {
        if (untracked) return;
        // Exceptions injected at yield belong to the consumer; iteration failures belong to the SDK.
        const [status, errorType]: [ResponseStatus, string] =
          aborted() || statusForError(err) === 'cancelled'
            ? ['cancelled', 'cancelled']
            : consumerError
              ? ['error', 'app_error']
              : [statusForError(err), errorTypeForError(err)];
        // The integration's own failure: an enclosing interaction keeps this error_type.
        if (!wasRecorded(err)) markRecorded(err, errorType);
        unfinished();
        if (owned) for (const turn of turns.splice(0)) finish(turn, true, status, errorType);
        else if (!sawResult || turnOpen) finish(outer, false, status, errorType);
      }, 'claude-agent-sdk');
      sawResult = true;
      turnOpen = false;
      throw err;
    } finally {
      finalize();
    }
  })();
  let started = false;
  const closeBeforeStart = async (): Promise<void> => {
    if (started) return;
    started = true;
    bind();
    const closed = generator.return();
    try {
      // query() starts eagerly: close the source as for normal early termination.
      // Query's iterator is a separate generator whose pre-read return skips cleanup.
      const source = messages as AsyncIterable<SDKMessage> & Partial<AsyncIterator<SDKMessage>>;
      if (source.return) await source.return();
      else await messages[Symbol.asyncIterator]().return?.();
    } finally {
      finalize();
      await closed;
    }
  };
  const tracked = new Proxy(generator, {
    get(target, prop) {
      if (prop === 'next')
        return (...args: Parameters<typeof generator.next>) => {
          started = true;
          if (streamOpen) bind();
          return target.next(...args);
        };
      if (prop === 'return')
        return (...args: Parameters<typeof generator.return>) => {
          if (!started) return closeBeforeStart().then(() => target.return(...args));
          return target.return(...args);
        };
      if (prop === 'throw')
        return (...args: Parameters<typeof generator.throw>) => {
          if (!started)
            return closeBeforeStart()
              .catch((err: unknown) => reportError('internal', 'claude-agent-sdk', err))
              .finally(() => target.throw(...args));
          return target.throw(...args);
        };
      // Async iteration must use the wrapper's methods too.
      if (prop === Symbol.asyncIterator) return () => tracked;
      return Reflect.get(target, prop, target) as unknown;
    },
  });
  return tracked;
}
