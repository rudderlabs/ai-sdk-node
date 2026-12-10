import { nonEmpty as str } from '../core/interaction.js';
import { withCallDetails } from '../core/interaction.js';
import { captureValue, contentProjection } from '../core/capture-value.js';
import { readField } from '../core/defensive.js';
/**
 * LangChain.js / LangGraph.js callback handler: `@rudderstack/ai/langchain`.
 *
 * @packageDocumentation
 */
import { beginIntegrationSpan, type IntegrationSpan } from '../core/span.js';
import { continuedInteraction, interactionOwners, state } from '../core/state.js';
import type { Slot } from '../core/interaction-registry.js';
import { MAX_MASKED_CODE_POINTS } from '../core/redact.js';
import { BaseCallbackHandler } from '@langchain/core/callbacks/base';
import type { Serialized } from '@langchain/core/load/serializable';
import type { LLMResult } from '@langchain/core/outputs';
import { BoundedMap } from '../core/bounded.js';
import type { GenAiMessage, GenAiPart, GenAiToolCall } from '../core/call-content.js';
import { safe, warnOnce } from '../core/debug.js';
import {
  answerEnd,
  errorTypeForError,
  markRecorded,
  statusForErrorType,
  wasRecorded,
} from '../core/errors.js';
import { currentInteraction } from '../core/context.js';
import {
  blobPart,
  fileRefPart,
  modalityOf,
  responseOf,
  message,
  messages,
  otherPart,
  reasoningPart,
  textPart,
  toolCallId,
  toolCallPart,
  toolResponsePart,
  uriPart,
} from '../core/genai-messages.js';
import { startInteraction, type EndOptions, type Interaction } from '../core/interaction.js';
import { geminiFinishReason, normalizeProvider } from '../core/provider-normalization.js';
import { toolResultOutcome, parseToolValue } from '../core/tool-rules.js';
import type { AnalyticsClient, Trigger } from '../core/types.js';

export interface RudderStackCallbackHandlerOptions {
  /** RudderStack client for runs when no interaction or context names one. */
  analytics?: AnalyticsClient | undefined;
  /**
   * Default label for `usage_breakdown` entries, for example `support_agent`. Run
   * metadata (`agent_name`, `lc_agent_name`) or an `agent:<name>` tag wins.
   */
  agentName?: string | undefined;
  /** Send `ai_user_prompt_created` for interactions the handler opens. Defaults to `true`. */
  emitPrompt?: boolean | undefined;
  /** Trigger of interactions the handler opens: `user` (default) or `system` for background agents. */
  trigger?: Trigger | undefined;
}

// Run metadata keys read as identity when the handler opens an interaction.
const IDENTITY_KEYS = {
  user_id: 'userId',
  anonymous_id: 'anonymousId',
  conversation_id: 'conversationId',
  interaction_id: 'interactionId',
  feature: 'feature',
  intent: 'intent',
  trace_id: 'traceId',
} as const;

// Metadata values are strings or numbers in practice; anything else is ignored.
const scalar = (v: unknown): string | undefined =>
  (typeof v === 'string' && v !== '') || typeof v === 'number' ? String(v) : undefined;

function identityOf(metadata: Record<string, unknown> | undefined) {
  const ids: Partial<Record<(typeof IDENTITY_KEYS)[keyof typeof IDENTITY_KEYS], string>> = {};
  for (const [key, option] of Object.entries(IDENTITY_KEYS)) {
    const value = scalar(metadata?.[key]);
    if (value !== undefined) ids[option] = value;
  }
  // LangGraph copies a checkpointed chat's configurable.thread_id into run metadata.
  const thread = scalar(metadata?.thread_id);
  if (thread !== undefined) ids.conversationId ??= thread;
  return ids;
}

/** A LangGraph `Command` (a run resuming after `interrupt()`): no new prompt from the user. */
const isCommand = (input: unknown): boolean =>
  typeof input === 'object' &&
  input !== null &&
  (input as { lg_name?: unknown }).lg_name === 'Command';

/** The error a LangGraph node raises at `interrupt()` (the graph run itself then ends normally). */
const isInterrupt = (err: unknown): boolean => {
  const name = (err as { name?: unknown } | null)?.name;
  return name === 'GraphInterrupt' || name === 'NodeInterrupt';
};

/** A provider response id, not one LangChain made up from its run id. */
const responseIdOf = (v: unknown): string | undefined => {
  const id = str(v);
  return id && !id.startsWith('run-') && !id.startsWith('lc_run-') ? id : undefined;
};

// An owned interaction with no callback for this long was abandoned (a stream the consumer
// broke out of or aborted fires nothing): it is ended as cancelled, so it does not leak.
const STALE_MS = 10 * 60_000;
const SWEEP_EVERY_MS = 60_000;
const MAX_CLOSED_RUNS = 4096;

function agentNameOf(metadata: Record<string, unknown> | undefined, tags: string[] | undefined) {
  for (const key of ['agent_name', 'lc_agent_name']) {
    const value = scalar(metadata?.[key]);
    if (value) return value;
  }
  const tag = tags?.find((t) => typeof t === 'string' && t.startsWith('agent:'));
  return tag?.slice('agent:'.length);
}

const INTEGRATION = 'langchain' as const;
const num = (v: unknown): number => (typeof v === 'number' && Number.isFinite(v) ? v : 0);

interface UsageMetadata {
  input_tokens?: number;
  output_tokens?: number;
  total_tokens?: number;
  output_token_details?: { reasoning?: number; reasoning_tokens?: number };
  output_tokens_details?: { reasoning_tokens?: number };
  completion_tokens_details?: { reasoning_tokens?: number };
  input_token_details?: {
    cache_read?: number;
    cache_creation?: number;
    ephemeral_5m_input_tokens?: number;
    ephemeral_1h_input_tokens?: number;
  };
}
interface Generation {
  message?: {
    id?: string;
    usage_metadata?: UsageMetadata;
    response_metadata?: Record<string, unknown>;
    additional_kwargs?: Record<string, unknown>;
  };
  generationInfo?: Record<string, unknown>;
}

const GEMINI = new Set(['gcp.gemini', 'gcp.vertex_ai']);

// Gemini models report Gemini's own finish reasons (`MAX_TOKENS`, `SAFETY`): map them as the
// google-genai integration does, so a truncated or filtered answer is incomplete or an error.
const finishReasonOf = (provider: string | undefined, raw: string | undefined) =>
  GEMINI.has(provider ?? '') ? geminiFinishReason(raw) : raw;

/** Spec token fields of one LangChain `usage_metadata` (its `input_tokens` include cache tokens). */
function tokensOf(usage: UsageMetadata, provider?: string) {
  const details = usage.input_token_details;
  const write1h = num(details?.ephemeral_1h_input_tokens);
  // Some integrations move cache writes into per-TTL fields and leave cache_creation at 0.
  const write = num(details?.cache_creation) || num(details?.ephemeral_5m_input_tokens) + write1h;
  // LangChain JS Gemini leaves thinking out of output_tokens but not out of total_tokens: the gap
  // is the thinking, billed as output (as Python's langchain-google-genai reports it).
  const thinking = GEMINI.has(provider ?? '')
    ? Math.max(0, num(usage.total_tokens) - num(usage.input_tokens) - num(usage.output_tokens))
    : 0;
  return {
    inputTokens: num(usage.input_tokens),
    outputTokens: num(usage.output_tokens) + thinking,
    reasoningTokens:
      usage.output_token_details?.reasoning ??
      usage.output_token_details?.reasoning_tokens ??
      usage.output_tokens_details?.reasoning_tokens ??
      usage.completion_tokens_details?.reasoning_tokens ??
      (thinking || undefined),
    cachedInputTokens: num(details?.cache_read),
    cacheWriteTokens: write,
    cacheWrite1hTokens: write1h,
  };
}

type Tokens = ReturnType<typeof tokensOf>;

/** Two usages added up, as LangChain merges chunk usage. */
const addTokens = (a: Tokens, b: Tokens): Tokens => ({
  inputTokens: a.inputTokens + b.inputTokens,
  outputTokens: a.outputTokens + b.outputTokens,
  // Only a reported count: unreported on both stays absent, never 0.
  reasoningTokens:
    a.reasoningTokens === undefined && b.reasoningTokens === undefined
      ? undefined
      : num(a.reasoningTokens) + num(b.reasoningTokens),
  cachedInputTokens: a.cachedInputTokens + b.cachedInputTokens,
  cacheWriteTokens: a.cacheWriteTokens + b.cacheWriteTokens,
  cacheWrite1hTokens: a.cacheWrite1hTokens + b.cacheWrite1hTokens,
});

/** Sums usage over every generation (one per prompt in a batch). */
function usageOf(output: LLMResult, provider?: string) {
  let inputTokens = 0;
  let outputTokens = 0;
  let reasoningTokens: number | undefined;
  let cachedInputTokens = 0;
  let cacheWriteTokens = 0;
  let cacheWrite1hTokens = 0;
  let known = false;
  for (const gens of output.generations ?? []) {
    const usage = (gens?.[0] as Generation | undefined)?.message?.usage_metadata;
    if (!usage) continue;
    known = true;
    const t = tokensOf(usage, provider);
    inputTokens += t.inputTokens;
    outputTokens += t.outputTokens;
    if (t.reasoningTokens !== undefined)
      reasoningTokens = (reasoningTokens ?? 0) + num(t.reasoningTokens);
    cachedInputTokens += t.cachedInputTokens;
    cacheWriteTokens += t.cacheWriteTokens;
    cacheWrite1hTokens += t.cacheWrite1hTokens;
  }
  const legacy = output.llmOutput?.tokenUsage as
    { promptTokens?: number; completionTokens?: number } | undefined;
  if (!known && legacy) {
    return {
      inputTokens: num(legacy.promptTokens),
      outputTokens: num(legacy.completionTokens),
      reasoningTokens: undefined,
      cachedInputTokens: 0,
      cacheWriteTokens: 0,
      cacheWrite1hTokens: 0,
      known: true,
    };
  }
  return {
    inputTokens,
    outputTokens,
    reasoningTokens,
    cachedInputTokens,
    cacheWriteTokens,
    cacheWrite1hTokens,
    known,
  };
}

const obj = (v: unknown): Record<string, unknown> | undefined =>
  v && typeof v === 'object' ? (v as Record<string, unknown>) : undefined;

const ROLES: Record<string, string> = {
  human: 'user',
  user: 'user',
  ai: 'assistant',
  assistant: 'assistant',
  system: 'system',
  developer: 'system',
  tool: 'tool',
  function: 'tool',
};

/** A media content block (`image_url`, `image`, `audio`, `file`) as a `uri` or `blob` part. */
function mediaPart(b: Record<string, unknown>): GenAiPart[] {
  const mime = str(b.mime_type) ?? str(b.mimeType) ?? str(obj(b.source)?.media_type);
  const modality =
    b.type === 'image_url' || b.type === 'image'
      ? 'image'
      : b.type === 'audio'
        ? 'audio'
        : modalityOf(mime);
  const url = str(b.type === 'image_url' ? (obj(b.image_url)?.url ?? b.image_url) : b.url);
  if (url) return uriPart(modality, url, mime);
  if (b.source_type === 'id') return fileRefPart(modality, b.id ?? b.file_id, mime);
  // inline base64 / bytes: the kind only
  return [blobPart(modality, mime)];
}

/** Parts of a message's `content` (a string or content blocks). `calls`: the message's tool calls are listed apart. */
function contentParts(content: unknown, calls: boolean): GenAiPart[] {
  if (typeof content === 'string') return textPart(content);
  if (!Array.isArray(content)) return [];
  return content.flatMap((raw): GenAiPart[] => {
    const b = obj(raw);
    if (!b) return typeof raw === 'string' ? textPart(raw) : [];
    switch (b.type) {
      case 'text':
        return textPart(b.text);
      case 'thinking':
      case 'reasoning':
        return reasoningPart(b.thinking ?? b.reasoning ?? b.text);
      case 'image_url':
      case 'image':
      case 'audio':
      case 'file':
        return mediaPart(b);
      case 'tool_use':
      case 'tool_call':
      case 'function_call':
        return calls ? [] : toolCallPart(b.id, b.name, b.input ?? b.args ?? b.arguments);
      case 'tool_result':
        return [toolResponsePart(b.tool_use_id, toolContent(b.content))];
      default:
        return otherPart(b.type);
    }
  });
}

/** A tool message's content: a string as is, content blocks as text or parts (never media data). */
function toolContent(content: unknown): unknown {
  return Array.isArray(content) ? responseOf(contentParts(content, false)) : content;
}

/** Tool calls an AI message carries: LangChain's `tool_calls`, else the OpenAI-shaped kwargs. */
function messageToolCalls(m: Record<string, unknown>): GenAiPart[] {
  const own = Array.isArray(m.tool_calls) ? m.tool_calls : [];
  if (own.length) return own.flatMap((c) => toolCallPart(obj(c)?.id, obj(c)?.name, obj(c)?.args));
  const raw = obj(m.additional_kwargs)?.tool_calls;
  return Array.isArray(raw)
    ? raw.flatMap((c) =>
        toolCallPart(obj(c)?.id, obj(obj(c)?.function)?.name, obj(obj(c)?.function)?.arguments),
      )
    : [];
}

/** One prompt's chat messages (LangChain message objects) as GenAI messages. */
function chatMessages(list: unknown): GenAiMessage[] {
  if (!Array.isArray(list)) return [];
  return messages(
    list.map((raw): GenAiMessage | undefined => {
      let m = obj(raw);
      if (!m) return undefined;
      // LangChain's own serializer uses the constructor envelope, rather than message fields.
      if (m.lc === 1 && m.type === 'constructor' && Array.isArray(m.id) && obj(m.kwargs)) {
        const name = String(m.id.at(-1) ?? '')
          .replace(/Message(Chunk)?$/, '')
          .toLowerCase();
        m = { ...obj(m.kwargs), type: name };
      }
      const type =
        typeof m._getType === 'function' ? (m._getType as () => unknown).call(m) : m.type;
      const kind = typeof type === 'string' ? type : undefined;
      // A generic ChatMessage carries its own role.
      const role = ROLES[kind ?? ''] ?? str(m.role) ?? kind ?? 'user';
      if (role === 'tool')
        return message('tool', [toolResponsePart(m.tool_call_id, toolContent(m.content))]);
      const calls = role === 'assistant' ? messageToolCalls(m) : [];
      return message(role, [...contentParts(m.content, calls.length > 0), ...calls]);
    }),
  );
}

/** A chat message's text as LangChain's `message.text` reads it: the string, or its text blocks. */
function chatText(m: Record<string, unknown> | undefined): string | undefined {
  if (m?.lc === 1 && m.type === 'constructor' && Array.isArray(m.id)) m = obj(m.kwargs);
  const content = m?.content;
  if (!Array.isArray(content)) return str(content);
  return str(
    content
      .map((raw) => {
        const b = obj(raw);
        return b?.type === 'text' && typeof b.text === 'string' ? b.text : '';
      })
      .join(''),
  );
}

/** Tool calls a generation requested. */
function generationToolCalls(m: Record<string, unknown> | undefined): GenAiToolCall[] {
  if (m?.lc === 1 && m.type === 'constructor' && Array.isArray(m.id)) m = obj(m.kwargs);
  if (!m) return [];
  return messageToolCalls(m).flatMap((p) =>
    p.type === 'tool_call' && typeof p.name === 'string'
      ? [
          {
            ...toolCallId(p.id),
            name: p.name,
            ...('arguments' in p ? { arguments: p.arguments } : {}),
          },
        ]
      : [],
  );
}

/** A streamed tool-call fragment's index: the call it belongs to. */
const chunkIndex = (raw: unknown, fallback = 0): number => {
  const index = obj(raw)?.index;
  return typeof index === 'number' ? index : fallback;
};

/**
 * The tool-call IDs a streamed message chunk carries, by chunk index. A serialized fragment that
 * omits its optional index takes the original fragment's index only when each holds one fragment,
 * as the match is otherwise uncertain; else its ID is left out.
 */
function streamedChunkIds(
  m: Record<string, unknown> | undefined,
  original: unknown[],
): Record<number, string> {
  if (m?.lc === 1 && m.type === 'constructor' && Array.isArray(m.id)) m = obj(m.kwargs);
  const ids: Record<number, string> = {};
  if (Array.isArray(m?.tool_call_chunks)) {
    const single = m.tool_call_chunks.length === 1 && original.length === 1;
    for (const raw of m.tool_call_chunks) {
      const id = str(obj(raw)?.id);
      const index = chunkIndex(raw, single ? chunkIndex(original[0]) : -1);
      if (id && index >= 0) ids[index] ??= id;
    }
  }
  return ids;
}

/** Streamed tool-call chunks of one run, by index: the name and the arguments' JSON so far. */
type ToolChunks = Map<number, { id?: string; name?: string; args: string }>;

const streamedToolCalls = (chunks: ToolChunks | undefined): GenAiToolCall[] =>
  [...(chunks?.values() ?? [])].flatMap((c) =>
    c.name
      ? [
          {
            ...toolCallId(c.id),
            name: c.name,
            ...(c.args ? { arguments: parseToolValue(c.args) } : {}),
          },
        ]
      : [],
  );

/** What a call that never finished (error, cancel) sent and what had streamed in by then. */
const streamedContent = (entry: RunEntry) =>
  entry.content
    ? {
        inputMessages: entry.content.input,
        outputText: entry.content.text || undefined,
        outputToolCalls: streamedToolCalls(entry.content.toolChunks),
      }
    : {};

interface RunEntry {
  span?: IntegrationSpan | undefined;
  interaction: Interaction;
  /** This run created the interaction and ends it. */
  owner: boolean;
  agentName?: string | undefined;
  provider?: string | undefined;
  model?: string | undefined;
  /** When the model call started, and its first streamed output arrived (epoch ms). */
  startedAt?: number | undefined;
  firstTokenAt?: number | undefined;
  /** A tool run: the key its call is recorded under, and when it started (`performance.now()`). */
  tool?: { key: string; started: number; name?: string | undefined } | undefined;
  /** The nearest enclosing tool run's name (a Deep Agents `task` running a subagent). */
  parentTool?: string | undefined;
  /** A model run that has not ended yet, with the usage streamed so far. */
  open?: { usage: Tokens | undefined } | undefined;
  /** Per-call content, kept only while the interaction captures it. */
  content?:
    | {
        input?: GenAiMessage[];
        text: string;
        points: number;
        capturedValues: WeakMap<object, unknown>;
        toolChunks: ToolChunks;
      }
    | undefined;
  /** Last callback for this run (epoch ms). */
  seen: number;
}

/**
 * Callback handler for LangChain.js chat models, chains, agents and LangGraph.js
 * graphs, for any provider LangChain supports.
 *
 * Inside `aiInteraction()` every model call reports into that interaction. Outside
 * one, each top-level run (a graph, a chain or a bare model call) opens its own
 * interaction, with identity from the run's `metadata` (`user_id`, `anonymous_id`,
 * `conversation_id`, `interaction_id`, `feature`, `intent`, `trace_id`), and ends it
 * with the run.
 *
 * @example
 * ```ts
 * import { aiInteraction } from '@rudderstack/ai';
 * import { RudderStackCallbackHandler } from '@rudderstack/ai/langchain';
 *
 * const handler = new RudderStackCallbackHandler({ analytics });
 * await aiInteraction({ userId, conversationId }, () => graph.invoke(input, { callbacks: [handler] }));
 * ```
 */
export class RudderStackCallbackHandler extends BaseCallbackHandler {
  name = 'rudderstack_ai';
  readonly #analytics: AnalyticsClient | undefined;
  readonly #agentName: string | undefined;
  readonly #emitPrompt: boolean;
  readonly #trigger: Trigger;
  readonly #runs = new BoundedMap<string, RunEntry>('langchain.runs');

  /** @internal Runs held, for tests. */
  get runCount(): number {
    return this.#runs.size;
  }
  /** @internal Minimal finished identities retained, bounded independently of live runs. */
  get finishedRunCount(): number {
    return this.#finished.size;
  }
  /** Recently finished run IDs: late descendants must not open empty root interactions. */
  readonly #closedRuns = new Set<string>();
  // Retain only emitted lineage and a weak owner, never a completed run's content or span closure.
  // The bounded IDs also support configs used in a join after the original interaction ended.
  readonly #finished = new BoundedMap<
    string,
    {
      interaction: WeakRef<Interaction>;
      /** Binds a collected owner to the interaction restored from its own pause token. */
      slot: Slot | undefined;
      ctx?: { spanId: string; traceId: string; ended: boolean } | undefined;
      agentName?: string | undefined;
      parentTool?: string | undefined;
    }
  >('langchain.finishedRuns');

  #parentSpan(runId: string | undefined) {
    if (!runId) return undefined;
    const live = this.#runs.get(runId)?.span;
    const ctx = this.#finished.get(runId)?.ctx;
    return live ?? (ctx ? { ctx } : undefined);
  }
  /** Interactions whose end hook is registered. */
  readonly #hooked = new WeakSet<Interaction>();
  #swept = 0;

  constructor(options: RudderStackCallbackHandlerOptions = {}) {
    super();
    // Run callbacks inline: queued callbacks could land after the interaction ended and
    // would lose the AsyncLocalStorage context that links calls to the interaction.
    this.awaitHandlers = true;
    this.#analytics = options.analytics;
    this.#agentName = options.agentName;
    this.#emitPrompt = options.emitPrompt ?? true;
    this.#trigger = options.trigger ?? 'user';
  }

  // The synchronous tracer binds span context before CallbackManager awaits handlers.
  get _addRunToRunMap(): (() => void) | undefined {
    return state.config.emitSpans ? () => undefined : undefined;
  }
  readonly #prepared = new Set<string>();
  #prepare(runId: string, start: () => void): void {
    safe(() => {
      start();
      this.#prepared.add(runId);
      const ctx = this.#runs.get(runId)?.span?.ctx;
      if (ctx) state.spanStore.enterWith(ctx);
    }, 'langchain.span.context');
  }
  _createRunForChainStart(
    ...args: Parameters<RudderStackCallbackHandler['handleChainStart']>
  ): void {
    this.#prepare(args[2], () => this.handleChainStart(...args));
  }
  _createRunForChatModelStart(
    ...args: Parameters<RudderStackCallbackHandler['handleChatModelStart']>
  ): void {
    this.#prepare(args[2], () => this.handleChatModelStart(...args));
  }
  _createRunForLLMStart(...args: Parameters<RudderStackCallbackHandler['handleLLMStart']>): void {
    this.#prepare(args[2], () => this.handleLLMStart(...args));
  }
  _createRunForToolStart(...args: Parameters<RudderStackCallbackHandler['handleToolStart']>): void {
    this.#prepare(args[2], () => this.handleToolStart(...args));
  }
  _createRunForRetrieverStart(
    ...args: Parameters<RudderStackCallbackHandler['handleRetrieverStart']>
  ): void {
    this.#prepare(args[2], () => this.handleRetrieverStart(...args));
  }

  /** Handlers are shared, not copied: run state is keyed by run ID. */
  override copy(): BaseCallbackHandler {
    return this;
  }

  #attach(
    runId: string,
    parentRunId: string | undefined,
    metadata?: Record<string, unknown>,
    tags?: string[],
    {
      model = false,
      resume = false,
      runName,
    }: { model?: boolean; resume?: boolean; runName?: string | undefined } = {},
  ): RunEntry | undefined {
    this.#sweep();
    const finished = parentRunId ? this.#finished.get(parentRunId) : undefined;
    // A saved config continues only into its own interaction, or the one restored from that
    // interaction's own pause token. A public ID alone can belong to another tenant.
    const restored = continuedInteraction(
      finished?.interaction.deref() ?? finished?.slot?.restored?.deref(),
    );
    const parent: (Pick<RunEntry, 'interaction'> & Partial<RunEntry>) | undefined = parentRunId
      ? (this.#runs.get(parentRunId) ??
        (restored
          ? {
              interaction: restored,
              agentName: finished?.agentName,
              parentTool: finished?.parentTool,
            }
          : undefined))
      : undefined;
    // Start callbacks capture the invocation scope. An explicit child or join owns new work;
    // framework parentage supplies lineage, and supplies an owner only without an active scope.
    const current = currentInteraction();
    const active = current && !current.ended ? current : undefined;
    if (
      !active &&
      ((!parent && parentRunId && this.#closedRuns.has(parentRunId)) || parent?.interaction.ended)
    ) {
      this.#rememberClosed(runId);
      return;
    }
    let entry: RunEntry;
    const interaction = active ?? parent?.interaction;
    if (interaction) entry = { interaction, owner: false, seen: Date.now() };
    else {
      // A model run inside a run the handler never saw: it sits on the model constructor only.
      if (model && (parentRunId || metadata?.langgraph_node !== undefined))
        warnOnce(
          'langchain-unknown-parent',
          'RudderStackCallbackHandler saw a model run whose parent run it never saw; pass the handler in the invoke/stream config, not the model constructor',
        );
      entry = {
        interaction: startInteraction({
          ...identityOf(metadata),
          trigger: this.#trigger,
          emitPrompt: this.#emitPrompt && !resume,
          classify: false,
          adapterAnalytics: this.#analytics,
        }),
        owner: true,
        seen: Date.now(),
      };
    }
    entry.interaction.adoptAnalytics(this.#analytics);
    entry.interaction.integration ??= INTEGRATION;
    // A retained parent can outlive a pause, which consumes its previous end hook.
    this.#hook(entry.interaction);
    entry.agentName =
      agentNameOf(metadata, tags) ?? parent?.agentName ?? this.#agentName ?? scalar(runName);
    entry.parentTool = parent?.tool?.name ?? parent?.parentTool;
    this.#runs.set(runId, entry);
    return entry;
  }

  /**
   * When an interaction ends, its model runs still open (a stream the consumer stopped, which
   * LangChain reports to no callback) are cancelled calls with the usage seen so far, and its
   * runs are forgotten.
   */
  #hook(interaction: Interaction): void {
    if (this.#hooked.has(interaction)) return;
    this.#hooked.add(interaction);
    interaction.beforeEnd(() => {
      // Pause consumes this hook too; a later run must register it again.
      this.#hooked.delete(interaction);
      for (const [runId, entry] of this.#runs) {
        if (entry.interaction !== interaction) continue;
        this.#runs.delete(runId);
        this.#rememberFinished(runId, entry);
        this.#rememberClosed(runId);
        if (entry.open) this.#recordCancelled(entry);
      }
    });
  }

  #recordCancelled(entry: RunEntry): void {
    const usage = entry.open?.usage;
    entry.open = undefined;
    entry.interaction.recordCall({
      integration: INTEGRATION,
      provider: entry.provider,
      model: entry.model,
      ...usage,
      agentName: entry.agentName,
      errorType: 'cancelled',
      usageKnown: false,
      startedAt: entry.startedAt,
      firstTokenAt: entry.firstTokenAt,
      ...streamedContent(entry),
    });
  }

  /** Ends owned interactions no callback has touched for {@link STALE_MS} (abandoned streams). */
  #sweep(): void {
    const now = Date.now();
    if (now - this.#swept < SWEEP_EVERY_MS) return;
    this.#swept = now;
    const owned = new Set(
      [...this.#runs.values()].filter((e) => e.owner).map((e) => e.interaction),
    );
    const lastSeen = new Map<Interaction, number>();
    for (const { interaction, seen } of this.#runs.values())
      if (owned.has(interaction))
        lastSeen.set(interaction, Math.max(lastSeen.get(interaction) ?? 0, seen));
    for (const [interaction, seen] of lastSeen)
      if (now - seen > STALE_MS) interaction.end({ status: 'cancelled' });
  }

  #rememberClosed(runId: string): void {
    this.#closedRuns.delete(runId);
    this.#closedRuns.add(runId);
    if (this.#closedRuns.size <= MAX_CLOSED_RUNS) return;
    const oldest = this.#closedRuns.values().next().value;
    if (oldest) this.#closedRuns.delete(oldest);
  }

  #rememberFinished(runId: string, entry: RunEntry): void {
    this.#finished.set(runId, {
      interaction: new WeakRef(entry.interaction),
      slot:
        typeof interactionOwners.slotOf === 'function'
          ? interactionOwners.slotOf(entry.interaction)
          : undefined,
      ctx: entry.span
        ? { spanId: entry.span.ctx.spanId, traceId: entry.span.ctx.traceId, ended: true }
        : undefined,
      agentName: entry.agentName,
      parentTool: entry.tool?.name ?? entry.parentTool,
    });
  }

  #finish(runId: string, end?: EndOptions, output?: unknown, spanError?: unknown): void {
    const entry = this.#runs.get(runId);
    this.#runs.delete(runId);
    if (!entry) return;
    if (state.config.emitSpans && entry.span) {
      if (entry.interaction.capturesSpanContent && output !== undefined)
        entry.span.setAttributes({ 'gen_ai.output.messages': output });
      entry.span.end(
        spanError ?? end?.errorType ?? (end?.status === 'cancelled' ? 'cancelled' : undefined),
      );
    }
    this.#rememberFinished(runId, entry);
    this.#rememberClosed(runId);
    if (entry.owner) entry.interaction.end(end);
  }

  #modelStart(
    runId: string,
    parentRunId: string | undefined,
    extraParams?: Record<string, unknown>,
    tags?: string[],
    metadata?: Record<string, unknown>,
  ): void {
    const entry = this.#attach(runId, parentRunId, metadata, tags, { model: true });
    if (!entry) return;
    entry.startedAt = Date.now();
    entry.open = { usage: undefined };
    const emitSpans = state.config.emitSpans;
    entry.content =
      entry.interaction.capturesCallContent ||
      (emitSpans && entry.interaction.capture.spans.messages)
        ? { text: '', points: 0, capturedValues: new WeakMap(), toolChunks: new Map() }
        : undefined;
    const provider = str(metadata?.ls_provider);
    // LangChain ls_provider -> OpenTelemetry gen_ai.provider.name
    entry.provider = normalizeProvider(provider);
    const invocation = extraParams?.invocation_params as Record<string, unknown> | undefined;
    entry.model =
      str(invocation?.model) ?? str(invocation?.model_name) ?? str(metadata?.ls_model_name);
    if (emitSpans)
      entry.span = beginIntegrationSpan(
        entry.interaction,
        `chat ${entry.model ?? ''}`.trim(),
        'chat',
        this.#parentSpan(parentRunId),
        { 'gen_ai.provider.name': entry.provider, 'gen_ai.request.model': entry.model },
      );
    entry.interaction.callStarted(INTEGRATION);
  }

  // Runtime order is (chain, inputs, runId, parentRunId, tags, metadata, runType, runName).
  override handleChainStart(
    _chain: Serialized,
    inputs: unknown,
    runId: string,
    parentRunId?: string,
    tags?: string[],
    metadata?: Record<string, unknown>,
    _runType?: string,
    runName?: string,
  ): void {
    const emitSpans = state.config.emitSpans;
    if (emitSpans && this.#prepared.delete(runId)) return;
    safe(() => {
      const entry = this.#attach(runId, parentRunId, metadata, tags, {
        resume: !(parentRunId && this.#runs.has(parentRunId)) && isCommand(inputs),
        runName,
      });
      if (emitSpans && entry)
        entry.span = beginIntegrationSpan(
          entry.interaction,
          runName ?? 'chain',
          'invoke_agent',
          this.#parentSpan(parentRunId),
          entry.interaction.capturesSpanContent ? { 'gen_ai.input.messages': inputs } : {},
        );
    });
  }

  override handleChainEnd(_outputs: unknown, runId: string): void {
    if (!state.config.emitSpans) {
      safe(() => this.#finish(runId));
      return;
    }
    safe(() => this.#finish(runId, undefined, _outputs));
  }

  override handleChainError(err: Error, runId: string): void {
    safe(() => {
      if (isInterrupt(err)) {
        // The graph waits for a human: the answer is paused unless a later call answers it.
        this.#runs.get(runId)?.interaction.hintOutcome('paused', undefined, 'human_input');
        this.#finish(runId, { status: 'paused', pauseReason: 'human_input' });
        return;
      }
      this.#finish(runId, answerEnd(err));
    });
  }

  override handleChatModelStart(
    _llm: Serialized,
    messages: unknown,
    runId: string,
    parentRunId?: string,
    extraParams?: Record<string, unknown>,
    tags?: string[],
    metadata?: Record<string, unknown>,
  ): void {
    const emitSpans = state.config.emitSpans;
    if (emitSpans && this.#prepared.delete(runId)) return;
    safe(() => {
      this.#modelStart(runId, parentRunId, extraParams, tags, metadata);
      // One message list per prompt; the classifier reads the first.
      if (Array.isArray(messages))
        this.#runs.get(runId)?.interaction.keepMessages(messages[0] as unknown);
      const entry = this.#runs.get(runId);
      const content = entry?.content;
      if (entry && content && Array.isArray(messages)) {
        content.input = entry.interaction.captureCallback(() =>
          captureValue(
            contentProjection(messages[0], chatMessages),
            undefined,
            [],
            content.capturedValues,
          ),
        );
        if (emitSpans)
          this.#runs.get(runId)?.span?.setAttributes({ 'gen_ai.input.messages': content.input });
      }
    });
  }

  override handleLLMStart(
    _llm: Serialized,
    prompts: string[],
    runId: string,
    parentRunId?: string,
    extraParams?: Record<string, unknown>,
    tags?: string[],
    metadata?: Record<string, unknown>,
  ): void {
    const emitSpans = state.config.emitSpans;
    if (emitSpans && this.#prepared.delete(runId)) return;
    safe(() => {
      this.#modelStart(runId, parentRunId, extraParams, tags, metadata);
      const content = this.#runs.get(runId)?.content;
      if (content) {
        content.input = messages([message('user', textPart(prompts?.[0]))]);
        if (emitSpans)
          this.#runs.get(runId)?.span?.setAttributes({ 'gen_ai.input.messages': content.input });
      }
    });
  }

  override handleLLMNewToken(
    token: string,
    _idx: unknown,
    runId: string,
    _parentRunId?: string,
    _tags?: string[],
    fields?: { chunk?: unknown },
  ): void {
    safe(() => {
      const entry = this.#runs.get(runId);
      if (!entry) return;
      entry.seen = Date.now();
      const message = (fields?.chunk as { message?: Record<string, unknown> } | undefined)?.message;
      const usage = message?.usage_metadata as UsageMetadata | undefined;
      // Chunk usage adds up, as LangChain merges it: integrations send increments (Anthropic's
      // input on message_start, output on message_delta; Gemini's running totals as differences).
      if (usage && entry.open) {
        const tokens = tokensOf(usage, entry.provider);
        entry.open.usage = entry.open.usage ? addTokens(entry.open.usage, tokens) : tokens;
      }
      // An empty role-only chunk is not a token; a tool-call chunk is.
      const toolChunks = message?.tool_call_chunks;
      // Marked before content capture, which can run the app's serializer.
      if (token || (Array.isArray(toolChunks) && toolChunks.length > 0)) {
        entry.firstTokenAt ??= Date.now();
        entry.interaction.firstTokenAt();
      }
      const content = entry.content;
      if (content) {
        // `output_text` is cut at the masking cap, so stop buffering once it is reached.
        if (content.points < MAX_MASKED_CODE_POINTS) {
          content.text += token;
          content.points += Array.from(token).length;
        }
        if (Array.isArray(toolChunks) && toolChunks.length > 0) {
          // IDs as the app's serializer shows them, as a finished message's are.
          const ids = entry.interaction.captureCallback(() =>
            captureValue<Record<number, string> | undefined>(
              contentProjection(message, (view) => streamedChunkIds(obj(view), toolChunks)),
              undefined,
              content.capturedValues,
              content.capturedValues,
            ),
          );
          for (const raw of toolChunks) {
            const c = obj(raw);
            const index = chunkIndex(c);
            const call = content.toolChunks.get(index) ?? { args: '' };
            const name = str(c?.name);
            if (!call.name && name) call.name = name;
            const id = str(ids?.[index]);
            if (!call.id && id) call.id = id;
            if (typeof c?.args === 'string') call.args += c.args;
            content.toolChunks.set(index, call);
          }
        }
      }
    });
  }

  override handleLLMEnd(output: LLMResult, runId: string): void {
    safe(() => {
      const entry = this.#runs.get(runId);
      if (!entry) return;
      entry.open = undefined;
      const gen = output.generations?.[0]?.[0] as Generation | undefined;
      const meta = gen?.message?.response_metadata ?? {};
      const kwargs = gen?.message?.additional_kwargs ?? {};
      // A chat generation's `text` copies the message content, so read it through the message's
      // serializer, once for the answer, the span and the call.
      const shared = entry.content?.capturedValues;
      const text = !(entry.content || entry.interaction.keepsText)
        ? undefined
        : gen?.message
          ? entry.interaction.captureCallback(() =>
              captureValue<string | undefined>(
                contentProjection(gen.message, (view) => chatText(obj(view))),
                undefined,
                shared,
                shared,
              ),
            )
          : str((gen as { text?: unknown } | undefined)?.text);
      entry.interaction.keepAnswer(text);
      const u = usageOf(output, entry.provider);
      if (state.config.emitSpans)
        entry.span?.setAttributes({
          'gen_ai.usage.input_tokens': u.known ? u.inputTokens : undefined,
          'gen_ai.usage.output_tokens': u.known ? u.outputTokens : undefined,
          ...(entry.interaction.capturesSpanContent ? { 'gen_ai.output.messages': text } : {}),
        });
      withCallDetails(
        {
          capturedValues: entry.content?.capturedValues,
          captureResolved: (resolve) => entry.span?.captureAttributes(resolve),
        },
        () =>
          entry.interaction.recordCall({
            integration: INTEGRATION,
            provider: entry.provider,
            model: str(meta.model_name) ?? str(meta.model) ?? str(kwargs.model) ?? entry.model,
            inputTokens: u.inputTokens,
            outputTokens: u.outputTokens,
            reasoningTokens: u.reasoningTokens,
            cachedInputTokens: u.cachedInputTokens,
            cacheWriteTokens: u.cacheWriteTokens,
            cacheWrite1hTokens: u.cacheWrite1hTokens,
            agentName: entry.agentName,
            responseId:
              responseIdOf(meta.id) ??
              responseIdOf(output.llmOutput?.id) ??
              responseIdOf(gen?.message?.id),
            finishReason: finishReasonOf(
              entry.provider,
              str(meta.finish_reason) ??
                str(meta.stop_reason) ??
                str(kwargs.stop_reason) ??
                str(gen?.generationInfo?.finish_reason) ??
                // @langchain/google-genai keeps Gemini's camelCase candidate fields
                str(gen?.generationInfo?.finishReason),
            ),
            usageKnown: u.known,
            startedAt: entry.startedAt,
            firstTokenAt: entry.firstTokenAt,
            ...(entry.content
              ? {
                  inputMessages: entry.content.input,
                  outputText: text,
                  outputToolCalls: contentProjection(gen?.message, (view) =>
                    generationToolCalls(obj(view)),
                  ),
                }
              : {}),
          }),
      );
      this.#finish(runId);
    });
  }

  override handleLLMError(err: Error, runId: string): void {
    safe(() => {
      const entry = this.#runs.get(runId);
      if (!entry) return;
      const streamed = entry.open?.usage;
      entry.open = undefined;
      // LangChain rejects a run aborted through its signal with a plain Error("Aborted") or,
      // depending on where the abort lands, Error("AbortError").
      const message = readField(() => err?.message);
      const aborted = message === 'Aborted' || message === 'AbortError';
      const errorType = aborted ? 'cancelled' : errorTypeForError(err);
      // A provider wrapper underneath may have recorded this failed call already; LangChain
      // can rethrow it wrapped (ContextOverflowError keeps it as `cause`).
      const sources = [
        err,
        readField(() => (err as { cause?: unknown }).cause),
        readField(() => (err as { error?: unknown }).error),
      ];
      if (!sources.some((e) => wasRecorded(e))) {
        markRecorded(err, errorType);
        entry.interaction.recordCall({
          integration: INTEGRATION,
          provider: entry.provider,
          model: entry.model,
          // The usage streamed before the run failed or was cancelled is kept, unpriced.
          ...streamed,
          agentName: entry.agentName,
          errorType,
          startedAt: entry.startedAt,
          firstTokenAt: entry.firstTokenAt,
          ...streamedContent(entry),
        });
      }
      this.#finish(runId, { status: statusForErrorType(errorType), errorType });
    });
  }

  // Retriever spans keep multi-query/self-query model calls under the retrieval run.
  override handleRetrieverStart(
    _retriever: Serialized,
    _query: string,
    runId: string,
    parentRunId?: string,
    tags?: string[],
    metadata?: Record<string, unknown>,
  ): void {
    const emitSpans = state.config.emitSpans;
    if (emitSpans && this.#prepared.delete(runId)) return;
    safe(() => {
      const entry = this.#attach(runId, parentRunId, metadata, tags);
      if (emitSpans && entry)
        entry.span = beginIntegrationSpan(
          entry.interaction,
          'retrieval',
          'retrieval',
          this.#parentSpan(parentRunId),
          entry.interaction.capturesSpanContent ? { 'gen_ai.input.messages': _query } : {},
        );
    });
  }

  override handleRetrieverEnd(_documents: unknown, runId: string): void {
    if (!state.config.emitSpans) {
      safe(() => this.#finish(runId));
      return;
    }
    safe(() => this.#finish(runId, undefined, _documents));
  }

  override handleRetrieverError(err: Error, runId: string): void {
    safe(() => this.#finish(runId, answerEnd(err)));
  }

  override handleToolStart(
    tool: Serialized,
    input: string,
    runId: string,
    parentRunId?: string,
    tags?: string[],
    metadata?: Record<string, unknown>,
    runName?: string,
    toolCallId?: string,
  ): void {
    const emitSpans = state.config.emitSpans;
    if (emitSpans && this.#prepared.delete(runId)) return;
    safe(() => {
      const entry = this.#attach(runId, parentRunId, metadata, tags);
      if (!entry) return;
      // The provider's tool-call ID lets a wrapped client's count and this one agree; without
      // one, the run ID keys the call so its result can find it.
      const id = str(toolCallId);
      const key = id ?? `langchain:${runId}`;
      const name = runName ?? str((tool as { name?: unknown } | undefined)?.name);
      entry.tool = { key, started: performance.now(), name };
      if (emitSpans)
        entry.span = beginIntegrationSpan(
          entry.interaction,
          name ?? 'tool',
          'execute_tool',
          this.#parentSpan(parentRunId),
          {
            'gen_ai.tool.name': name,
            ...(entry.interaction.capturesSpanContent
              ? { 'gen_ai.tool.call.arguments': input }
              : {}),
          },
        );
      withCallDetails(
        {
          capturedValues: entry.content?.capturedValues,
          captureResolved: (resolve) => entry.span?.captureAttributes(resolve),
        },
        () =>
          entry.interaction.recordToolCall(1, [
            {
              id: key,
              localId: !id,
              name,
              args: parseToolValue(input),
              agentName: entry.agentName,
              parentTool:
                scalar(metadata?.parent_tool) ??
                scalar(metadata?.parent_tool_name) ??
                entry.parentTool,
            },
          ]),
      );
    });
  }

  #toolResult(runId: string, error: boolean, result?: unknown, errorType?: string): void {
    const entry = this.#runs.get(runId);
    if (!entry?.tool) return;
    entry.interaction.recordToolResult(
      entry.tool.key,
      toolResultOutcome(
        {
          error,
          errorType,
          durationMs: performance.now() - entry.tool.started,
          result,
        },
        { parseResult: true },
      ),
    );
  }

  override handleToolEnd(output: unknown, runId: string): void {
    safe(() => {
      // A tool can return its failure as a ToolMessage with status "error".
      const message = output as { status?: unknown; content?: unknown } | null;
      // A ToolMessage wraps the tool's own output in `content`.
      const isMessage =
        message !== null && typeof message === 'object' && 'tool_call_id' in message;
      const entry = this.#runs.get(runId);
      if (state.config.emitSpans && entry?.interaction.capturesSpanContent)
        entry.span?.setAttributes({ 'gen_ai.output.messages': output });
      withCallDetails(
        { captureResolved: (resolve) => entry?.span?.captureAttributes(resolve) },
        () =>
          this.#toolResult(
            runId,
            message?.status === 'error',
            isMessage ? message.content : output,
          ),
      );
      if (state.config.emitSpans)
        this.#finish(
          runId,
          undefined,
          undefined,
          message?.status === 'error' ? 'api_error' : undefined,
        );
      else this.#finish(runId);
    });
  }

  override handleToolError(err: Error, runId: string): void {
    safe(() => {
      this.#toolResult(runId, true, undefined, errorTypeForError(err));
      this.#finish(runId, answerEnd(err));
    });
  }
}
