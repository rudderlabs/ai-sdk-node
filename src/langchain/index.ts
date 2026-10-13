/**
 * LangChain.js / LangGraph.js callback handler: `@rudderstack/ai/langchain`.
 *
 * @packageDocumentation
 */
import { BaseCallbackHandler } from '@langchain/core/callbacks/base';
import type { Serialized } from '@langchain/core/load/serializable';
import type { LLMResult } from '@langchain/core/outputs';
import { safe } from '../core/debug.js';
import {
  errorTypeForError,
  markRecorded,
  statusForError,
  statusForErrorType,
  wasRecorded,
} from '../core/errors.js';
import { currentInteraction } from '../core/context.js';
import { startInteraction, type EndOptions, type Interaction } from '../core/interaction.js';
import { parseToolValue } from '../core/tool-rules.js';
import type { AnalyticsClient, Trigger } from '../core/types.js';

/** Options for {@link RudderStackCallbackHandler}. */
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

// Run metadata keys read as identity when the handler opens an interaction (same as the Python SDK).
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
  return ids;
}

function agentNameOf(metadata: Record<string, unknown> | undefined, tags: string[] | undefined) {
  for (const key of ['agent_name', 'lc_agent_name']) {
    const value = scalar(metadata?.[key]);
    if (value) return value;
  }
  const tag = tags?.find((t) => typeof t === 'string' && t.startsWith('agent:'));
  return tag?.slice('agent:'.length);
}

// LangChain ls_provider -> OpenTelemetry gen_ai.provider.name
const PROVIDERS: Record<string, string> = {
  amazon_bedrock: 'aws.bedrock',
  bedrock: 'aws.bedrock',
  google_vertexai: 'gcp.vertex_ai',
  google_genai: 'gcp.gemini',
  azure: 'azure.ai.openai',
  azure_openai: 'azure.ai.openai',
};

const INTEGRATION = 'langchain' as const;
const num = (v: unknown): number => (typeof v === 'number' && Number.isFinite(v) ? v : 0);
const str = (v: unknown): string | undefined => (typeof v === 'string' && v ? v : undefined);

interface UsageMetadata {
  input_tokens?: number;
  output_tokens?: number;
  input_token_details?: { cache_read?: number; cache_creation?: number };
}
interface Generation {
  message?: {
    id?: string;
    usage_metadata?: UsageMetadata;
    response_metadata?: Record<string, unknown>;
  };
  generationInfo?: Record<string, unknown>;
}

/** Sums usage over every generation (one per prompt in a batch). LangChain `input_tokens` include cache tokens. */
function usageOf(output: LLMResult) {
  let inputTokens = 0;
  let outputTokens = 0;
  let cachedInputTokens = 0;
  let cacheWriteTokens = 0;
  let known = false;
  for (const gens of output.generations ?? []) {
    const usage = (gens?.[0] as Generation | undefined)?.message?.usage_metadata;
    if (!usage) continue;
    known = true;
    inputTokens += num(usage.input_tokens);
    outputTokens += num(usage.output_tokens);
    cachedInputTokens += num(usage.input_token_details?.cache_read);
    cacheWriteTokens += num(usage.input_token_details?.cache_creation);
  }
  const legacy = output.llmOutput?.tokenUsage as
    { promptTokens?: number; completionTokens?: number } | undefined;
  if (!known && legacy) {
    return {
      inputTokens: num(legacy.promptTokens),
      outputTokens: num(legacy.completionTokens),
      cachedInputTokens: 0,
      cacheWriteTokens: 0,
      known: true,
    };
  }
  return {
    inputTokens,
    outputTokens,
    cachedInputTokens,
    cacheWriteTokens,
    known,
  };
}

interface RunEntry {
  interaction: Interaction;
  /** This run created the interaction and ends it. */
  owner: boolean;
  agentName?: string | undefined;
  provider?: string | undefined;
  model?: string | undefined;
  /** When the model call started (epoch ms). */
  startedAt?: number | undefined;
  /** A tool run: the key its call is recorded under, and when it started (`performance.now()`). */
  tool?: { key: string; started: number } | undefined;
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
  readonly #runs = new Map<string, RunEntry>();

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

  /** Handlers are shared, not copied: run state is keyed by run ID. */
  override copy(): BaseCallbackHandler {
    return this;
  }

  #attach(
    runId: string,
    parentRunId: string | undefined,
    metadata?: Record<string, unknown>,
    tags?: string[],
  ): RunEntry {
    const parent = parentRunId ? this.#runs.get(parentRunId) : undefined;
    let entry: RunEntry;
    if (parent) entry = { interaction: parent.interaction, owner: false };
    else {
      const active = currentInteraction();
      if (active && !active.ended) entry = { interaction: active, owner: false };
      else {
        const interaction = startInteraction({
          ...identityOf(metadata),
          trigger: this.#trigger,
          emitPrompt: this.#emitPrompt,
          adapterAnalytics: this.#analytics,
        });
        entry = { interaction, owner: true };
      }
      entry.interaction.useAdapterAnalytics(this.#analytics);
      entry.interaction.integration ??= INTEGRATION;
    }
    entry.agentName = agentNameOf(metadata, tags) ?? parent?.agentName ?? this.#agentName;
    this.#runs.set(runId, entry);
    return entry;
  }

  #finish(runId: string, end?: EndOptions): void {
    const entry = this.#runs.get(runId);
    this.#runs.delete(runId);
    if (entry?.owner) entry.interaction.end(end);
  }

  #modelStart(
    runId: string,
    parentRunId: string | undefined,
    extraParams?: Record<string, unknown>,
    tags?: string[],
    metadata?: Record<string, unknown>,
  ): void {
    const entry = this.#attach(runId, parentRunId, metadata, tags);
    entry.startedAt = Date.now();
    const provider = str(metadata?.ls_provider);
    entry.provider = provider ? (PROVIDERS[provider] ?? provider) : undefined;
    const invocation = extraParams?.invocation_params as Record<string, unknown> | undefined;
    entry.model =
      str(invocation?.model) ?? str(invocation?.model_name) ?? str(metadata?.ls_model_name);
  }

  // The declared signature puts `runType` 4th and `parentRunId` 8th, but
  // @langchain/core's CallbackManager passes `parentRunId` 4th. Accept either.
  override handleChainStart(
    _chain: Serialized,
    _inputs: unknown,
    runId: string,
    runTypeOrParent?: string,
    tags?: string[],
    metadata?: Record<string, unknown>,
    _runName?: string,
    parentRunId?: string,
  ): void {
    safe(() => {
      const parent = [runTypeOrParent, parentRunId].find(
        (id) => id !== undefined && this.#runs.has(id),
      );
      this.#attach(runId, parent, metadata, tags);
    });
  }

  override handleChainEnd(_outputs: unknown, runId: string): void {
    safe(() => this.#finish(runId));
  }

  override handleChainError(err: Error, runId: string): void {
    safe(() =>
      this.#finish(runId, {
        status: statusForError(err),
        errorType: errorTypeForError(err),
      }),
    );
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
    safe(() => {
      this.#modelStart(runId, parentRunId, extraParams, tags, metadata);
      // One message list per prompt; the classifier reads the first.
      if (Array.isArray(messages))
        this.#runs.get(runId)?.interaction.noteMessages(messages[0] as unknown);
    });
  }

  override handleLLMStart(
    _llm: Serialized,
    _prompts: string[],
    runId: string,
    parentRunId?: string,
    extraParams?: Record<string, unknown>,
    tags?: string[],
    metadata?: Record<string, unknown>,
  ): void {
    safe(() => this.#modelStart(runId, parentRunId, extraParams, tags, metadata));
  }

  override handleLLMNewToken(_token: string, _idx: unknown, runId: string): void {
    safe(() => this.#runs.get(runId)?.interaction.markFirstToken());
  }

  override handleLLMEnd(output: LLMResult, runId: string): void {
    safe(() => {
      const entry = this.#runs.get(runId);
      if (!entry) return;
      const gen = output.generations?.[0]?.[0] as Generation | undefined;
      const meta = gen?.message?.response_metadata ?? {};
      entry.interaction.noteAnswer((gen as { text?: unknown } | undefined)?.text);
      const u = usageOf(output);
      entry.interaction.recordCall({
        integration: INTEGRATION,
        provider: entry.provider,
        model: str(meta.model_name) ?? str(meta.model) ?? entry.model,
        inputTokens: u.inputTokens,
        outputTokens: u.outputTokens,
        cachedInputTokens: u.cachedInputTokens,
        cacheWriteTokens: u.cacheWriteTokens,
        agentName: entry.agentName,
        responseId: str(meta.id) ?? str(gen?.message?.id),
        finishReason:
          str(meta.finish_reason) ??
          str(meta.stop_reason) ??
          str(gen?.generationInfo?.finish_reason),
        usageKnown: u.known,
        startedAt: entry.startedAt,
      });
      this.#finish(runId);
    });
  }

  override handleLLMError(err: Error, runId: string): void {
    safe(() => {
      const entry = this.#runs.get(runId);
      if (!entry) return;
      const errorType = errorTypeForError(err);
      // A provider wrapper underneath may have recorded this failed call already.
      if (!wasRecorded(err)) {
        markRecorded(err);
        entry.interaction.recordCall({
          integration: INTEGRATION,
          provider: entry.provider,
          model: entry.model,
          agentName: entry.agentName,
          errorType,
          startedAt: entry.startedAt,
        });
      }
      this.#finish(runId, { status: statusForErrorType(errorType), errorType });
    });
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
    safe(() => {
      const entry = this.#attach(runId, parentRunId, metadata, tags);
      // The provider's tool-call ID lets a wrapped client's count and this one agree; without
      // one, the run ID keys the call so its result can find it.
      const id = str(toolCallId);
      const key = id ?? `langchain:${runId}`;
      entry.tool = { key, started: performance.now() };
      const name = runName ?? str((tool as { name?: unknown } | undefined)?.name);
      entry.interaction.recordToolCall(1, [
        {
          id: key,
          localId: !id,
          name,
          args: parseToolValue(input),
          agentName: entry.agentName,
        },
      ]);
    });
  }

  #toolResult(runId: string, error: boolean, result?: unknown): void {
    const entry = this.#runs.get(runId);
    if (!entry?.tool) return;
    entry.interaction.recordToolResult(entry.tool.key, {
      error,
      durationMs: performance.now() - entry.tool.started,
      result,
    });
  }

  override handleToolEnd(output: unknown, runId: string): void {
    safe(() => {
      // A tool can return its failure as a ToolMessage with status "error".
      const message = output as { status?: unknown; content?: unknown } | null;
      // A ToolMessage wraps the tool's own output in `content`.
      const isMessage =
        message !== null && typeof message === 'object' && 'tool_call_id' in message;
      this.#toolResult(
        runId,
        message?.status === 'error',
        parseToolValue(isMessage ? message.content : output),
      );
      this.#finish(runId);
    });
  }

  override handleToolError(err: Error, runId: string): void {
    safe(() => {
      this.#toolResult(runId, true);
      this.#finish(runId, { status: statusForError(err), errorType: errorTypeForError(err) });
    });
  }
}
