/**
 * Claude Managed Agents integration: `@rudderstack/ai/claude-managed-agents`.
 *
 * Anthropic runs the agent loop on its servers; the session's event stream reports each model
 * request's usage (`span.model_request_end`) and each tool call. This adapter reads those events
 * and passes them through unchanged. Only the session's primary thread is on that stream.
 *
 * @packageDocumentation
 */
import { randomUUID } from 'node:crypto';
import { BoundedMap, BoundedSet } from '../core/bounded.js';
import { checkCaptureContent } from '../core/capture.js';
import { currentContext, currentInteraction } from '../core/context.js';
import { safe, warnOnce } from '../core/debug.js';
import { errorTypeForError } from '../core/errors.js';
import {
  nonEmpty,
  startInteraction,
  type Interaction,
  type LlmCall,
  type StartInteractionOptions,
  type ToolCall,
} from '../core/interaction.js';
import { state } from '../core/state.js';
import type { AnalyticsClient, PauseReason, ResponseStatus } from '../core/types.js';

const INTEGRATION = 'claude-managed-agents' as const;
/** `agent_name` of outcome grader cycles. */
const GRADER = 'outcome_grader';

/** The parts of a session (`sessions.create()` / `sessions.retrieve()`) the adapter reads. */
export interface ManagedAgentsSession {
  /** Session ID: the default `conversation_id`, and the key that resumes a paused turn. */
  id?: string | null | undefined;
  /** The session's agent: its model prices the calls. */
  agent?:
    | {
        name?: string | null | undefined;
        model?: string | { id?: string | null | undefined } | null | undefined;
      }
    | null
    | undefined;
}

/** Tracking options for {@link trackSessionEvents}. */
export interface ManagedAgentsTrackingOptions extends Omit<
  StartInteractionOptions,
  'analytics' | 'adapterAnalytics' | 'startedAt' | 'resume'
> {
  /** RudderStack client used when no interaction or context names one. */
  analytics?: AnalyticsClient | undefined;
  /** Report into this interaction instead of the active one. */
  interaction?: Interaction | undefined;
  /** The session the events belong to (as `sessions.create()` returns it). */
  session?: ManagedAgentsSession | undefined;
  /** Model of the session's agent. Defaults to `session.agent.model`. */
  model?: string | undefined;
  /** `agent_name` of the calls and tools. */
  agentName?: string | undefined;
}

type Json = Record<string, unknown>;

const obj = (v: unknown): Json | undefined =>
  v !== null && typeof v === 'object' && !Array.isArray(v) ? (v as Json) : undefined;
const str = (v: unknown): string | undefined => (typeof v === 'string' && v ? v : undefined);
const num = (v: unknown): number => (typeof v === 'number' && Number.isFinite(v) ? v : 0);

/** Server time of an event (epoch ms), from `processed_at`. */
function timeOf(event: Json): number | undefined {
  const at = typeof event.processed_at === 'string' ? Date.parse(event.processed_at) : NaN;
  return Number.isFinite(at) ? at : undefined;
}

/** The text blocks of event content, joined; undefined when there are none. */
function textOf(content: unknown): string | undefined {
  if (!Array.isArray(content)) return undefined;
  const text = content
    .map((b) => obj(b))
    .flatMap((b) => (b?.type === 'text' && typeof b.text === 'string' ? [b.text] : []))
    .join('');
  return text === '' ? undefined : text;
}

/** `session.error` types -> spec `error_type`; any other is `api_error`. */
const SESSION_ERRORS: Record<string, string> = {
  model_rate_limited_error: 'rate_limit',
  billing_error: 'rate_limit',
  model_overloaded_error: 'api_error',
  model_request_failed_error: 'api_error',
  mcp_authentication_failed_error: 'auth_error',
  repository_authentication_error: 'auth_error',
  repository_forbidden_error: 'auth_error',
  mcp_connection_failed_error: 'connection_error',
  credential_host_unreachable_error: 'connection_error',
  repository_not_found_error: 'invalid_request',
  repository_checkout_error: 'invalid_request',
  repository_clone_error: 'invalid_request',
};

/** Events that settle work already in progress: a turn they open continues an earlier one. */
const SETTLE_EVENTS = new Set([
  'user.custom_tool_result',
  'user.tool_confirmation',
  'user.tool_result',
  'user.interrupt',
]);

interface CallDraft extends LlmCall {
  startAt?: number | undefined;
  endAt?: number | undefined;
}

interface ToolDraft extends ToolCall {
  at?: number | undefined;
  settled?: boolean | undefined;
}

/** The configured `limits.maxCallsPerInteraction`. */
const maxCalls = (): number => state.config.limits.maxCallsPerInteraction;

interface Turn {
  /** Server time the turn started. */
  startAt?: number | undefined;
  /** Server time of the turn's latest event. */
  lastAt?: number | undefined;
  /** The turn's first event settled earlier work: no prompt event. */
  continuation: boolean;
  prompted: boolean;
  promptText?: string | undefined;
  /** `span.model_request_start` IDs -> server time. */
  starts: Map<string, number | undefined>;
  /** A model failure reported by `session.error` since the latest request started. */
  modelError?: string | undefined;
  /** Agent text since the latest request started: that request's output. */
  requestText?: string | undefined;
  calls: CallDraft[];
  tools: Map<string, ToolDraft>;
  /** Blocking events (tool asks, custom tools) -> what a pause on them waits for. */
  blocking: Map<string, PauseReason>;
  answer?: string | undefined;
  interrupted: boolean;
  errorType?: string | undefined;
  /** The session is idle waiting on the app (`requires_action`). */
  waiting?: PauseReason | undefined;
  compactions: number;
  /** The paused answer this turn continues, resumed when the turn's first event arrived. */
  resumed?: Interaction | undefined;
}

interface TurnEnd {
  status: ResponseStatus;
  errorType?: string | undefined;
  pauseReason?: PauseReason | undefined;
}

/** Turns paused at `requires_action`, by session ID: a later stream of the session resumes them. */
const pausedTurns = new BoundedMap<string, Interaction>('claude-managed-agents.paused');

/** Event IDs already read, by session ID: a reconnect that reads history again counts them once. */
const seenBySession = new BoundedMap<string, BoundedSet<string>>('claude-managed-agents.sessions');

/** Events that start a new user turn. */
const PROMPT_EVENTS = new Set(['user.message', 'user.define_outcome']);

/** @internal Exported for tests. */
export class SessionTracker {
  readonly #seen: BoundedSet<string>;
  readonly #options: ManagedAgentsTrackingOptions;
  readonly #sessionId: string | undefined;
  readonly #model: string | undefined;
  #conversationId: string | undefined;
  #turn: Turn | undefined;
  /** Server time of the latest `session.status_running` outside a turn. */
  #runningAt: number | undefined;
  /** The latest `session.error`, for a turn that ends at `retries_exhausted` after it. */
  #lastError: string | undefined;

  constructor(options: ManagedAgentsTrackingOptions) {
    this.#options = options;
    const { session } = options;
    this.#sessionId = nonEmpty(session?.id);
    let seen = this.#sessionId ? seenBySession.get(this.#sessionId) : undefined;
    if (!seen) {
      seen = new BoundedSet<string>('claude-managed-agents.events');
      if (this.#sessionId) seenBySession.set(this.#sessionId, seen);
    }
    this.#seen = seen;
    const agentModel = session?.agent?.model;
    this.#model =
      nonEmpty(options.model) ??
      (typeof agentModel === 'string' ? nonEmpty(agentModel) : nonEmpty(agentModel?.id));
  }

  /** Reads one session event. */
  observe(event: Json): void {
    const type = str(event.type);
    if (!type) return;
    const id = str(event.id);
    if (id) {
      // The consolidation pattern (stream + history) repeats events.
      if (this.#seen.has(id)) return;
      this.#seen.add(id);
    }
    const at = timeOf(event);
    // Cross-posted from, or aimed at, a subagent thread: not this thread's work.
    if (str(event.session_thread_id) && (type.startsWith('agent.') || type.startsWith('user.'))) {
      if (id && type === 'agent.custom_tool_use') this.#turn?.blocking.set(id, 'deferred_tool');
      else if (id && event.evaluated_permission === 'ask') this.#turn?.blocking.set(id, 'approval');
      return;
    }
    switch (type) {
      case 'session.status_running':
        if (!this.#turn) this.#runningAt = at;
        return;
      case 'user.message':
      case 'user.define_outcome': {
        const turn = this.#open(type, at);
        if (!turn.prompted) {
          turn.prompted = true;
          turn.promptText =
            type === 'user.message' ? textOf(event.content) : str(event.description);
        }
        return;
      }
      case 'user.custom_tool_result':
        this.#settle(this.#open(type, at), str(event.custom_tool_use_id), event, at);
        return;
      case 'user.tool_result':
        this.#settle(this.#open(type, at), str(event.tool_use_id), event, at);
        return;
      case 'user.tool_confirmation': {
        const turn = this.#open(type, at);
        const tool = turn.tools.get(str(event.tool_use_id) ?? '');
        if (tool && event.result === 'deny') {
          tool.error = true;
          tool.errorType = 'denied';
        }
        return;
      }
      case 'user.interrupt':
        this.#open(type, at).interrupted = true;
        return;
      case 'span.model_request_start': {
        const turn = this.#open(type, at);
        if (id) turn.starts.set(id, at);
        turn.modelError = turn.requestText = undefined;
        return;
      }
      case 'span.model_request_end':
        this.#call(this.#open(type, at), event, at);
        return;
      case 'span.outcome_evaluation_end':
        this.#grader(this.#open(type, at), event, at);
        return;
      case 'agent.message': {
        const turn = this.#open(type, at);
        const text = textOf(event.content);
        if (text) {
          turn.answer = text;
          turn.requestText = (turn.requestText ?? '') + text;
        }
        return;
      }
      case 'agent.tool_use':
      case 'agent.mcp_tool_use':
      case 'agent.custom_tool_use':
        this.#tool(this.#open(type, at), type, event, id, at);
        return;
      case 'agent.tool_result':
        this.#settle(this.#open(type, at), str(event.tool_use_id), event, at);
        return;
      case 'agent.mcp_tool_result':
        this.#settle(this.#open(type, at), str(event.mcp_tool_use_id), event, at);
        return;
      case 'agent.thread_context_compacted':
        this.#open(type, at).compactions++;
        return;
      case 'session.error':
        this.#error(event);
        return;
      case 'session.status_idle':
        this.#idle(event, at);
        return;
      case 'session.status_terminated':
        if (this.#turn)
          this.#finish(
            this.#turn.errorType
              ? { status: 'error', errorType: this.#turn.errorType }
              : this.#turn.interrupted
                ? { status: 'cancelled', errorType: 'cancelled' }
                : { status: 'success' },
            at,
          );
        return;
      case 'session.deleted':
        if (this.#turn) this.#finish({ status: 'cancelled', errorType: 'cancelled' }, at);
        return;
      default:
        return;
    }
  }

  /** The stream ended or failed: a turn still open is paused, failed or cancelled. */
  close(error?: unknown): void {
    const turn = this.#turn;
    if (!turn) return;
    if (error !== undefined) {
      const errorType = errorTypeForError(error);
      this.#finish(
        { status: errorType === 'cancelled' ? 'cancelled' : 'error', errorType },
        undefined,
      );
    } else if (turn.waiting)
      this.#finish({ status: 'paused', pauseReason: turn.waiting }, undefined);
    else this.#finish({ status: 'cancelled', errorType: 'cancelled' }, undefined);
  }

  #open(type: string, at: number | undefined): Turn {
    let turn = this.#turn;
    if (!turn) {
      const runningAt = this.#runningAt;
      turn = this.#turn = {
        startAt: runningAt !== undefined && at !== undefined ? Math.min(runningAt, at) : at,
        // A turn that settles earlier work continues it, also when the settling event was sent
        // before this stream opened (the paused turn is then the only trace of it).
        continuation:
          SETTLE_EVENTS.has(type) ||
          (!PROMPT_EVENTS.has(type) && !!this.#sessionId && pausedTurns.has(this.#sessionId)),
        prompted: false,
        starts: new Map(),
        calls: [],
        tools: new Map(),
        blocking: new Map(),
        interrupted: false,
        compactions: 0,
      };
      this.#runningAt = undefined;
      if (turn.continuation) turn.resumed = this.#resume();
    }
    // Any event after a requires_action idle means the app answered.
    turn.waiting = undefined;
    if (at !== undefined) turn.lastAt = at;
    return turn;
  }

  #call(turn: Turn, event: Json, at: number | undefined): void {
    const usage = obj(event.model_usage) ?? {};
    const failed = event.is_error === true;
    const startId = str(event.model_request_start_id);
    const speed = str(usage.speed);
    turn.calls.push({
      ...this.#usage(usage),
      model: this.#modelOrWarn(),
      serviceTier: speed === 'fast' || speed === 'standard' ? speed : undefined,
      errorType: failed ? (turn.modelError ?? 'api_error') : undefined,
      usageKnown: !failed,
      // Past the call cap the core folds calls; their text is not kept.
      outputText: turn.calls.length < maxCalls() ? turn.requestText : undefined,
      startAt: startId ? turn.starts.get(startId) : undefined,
      endAt: at,
    });
    if (startId) turn.starts.delete(startId);
    turn.modelError = turn.requestText = undefined;
  }

  /** One outcome grader cycle: its model is not reported, so it stays unpriced. */
  #grader(turn: Turn, event: Json, at: number | undefined): void {
    turn.calls.push({
      ...this.#usage(obj(event.usage) ?? {}),
      agentName: GRADER,
      endAt: at,
    });
  }

  #usage(usage: Json): CallDraft {
    const read = num(usage.cache_read_input_tokens);
    const write = num(usage.cache_creation_input_tokens);
    return {
      integration: INTEGRATION,
      provider: 'anthropic',
      agentName: this.#options.agentName,
      inputTokens: num(usage.input_tokens) + read + write,
      outputTokens: num(usage.output_tokens),
      cachedInputTokens: read,
      cacheWriteTokens: write,
    };
  }

  #modelOrWarn(): string | undefined {
    if (!this.#model)
      warnOnce(
        'claude-managed-agents-model',
        'claude-managed-agents: pass `session` or `model` to trackSessionEvents; calls are unpriced without a model',
      );
    return this.#model;
  }

  #tool(turn: Turn, type: string, event: Json, id: string | undefined, at: number | undefined) {
    const key = id ?? `local:${String(turn.tools.size)}`;
    const tool: ToolDraft = {
      id: key,
      localId: !id,
      name: str(event.name),
      mcpServer: type === 'agent.mcp_tool_use' ? str(event.mcp_server_name) : undefined,
      agentName: this.#options.agentName,
      // Arguments and results feed declared tool rules; past the call cap they are not kept.
      args: turn.tools.size < maxCalls() ? event.input : undefined,
      at,
    };
    if (event.evaluated_permission === 'deny') {
      tool.error = true;
      tool.errorType = 'denied';
    }
    turn.tools.set(key, tool);
    if (type === 'agent.custom_tool_use') turn.blocking.set(key, 'deferred_tool');
    else if (event.evaluated_permission === 'ask') turn.blocking.set(key, 'approval');
  }

  #settle(turn: Turn, toolId: string | undefined, event: Json, at: number | undefined): void {
    const tool = toolId ? turn.tools.get(toolId) : undefined;
    if (!tool || tool.settled) return;
    tool.settled = true;
    if (tool.args !== undefined) tool.result = event.content ?? null;
    if (tool.errorType !== 'denied') tool.error = event.is_error === true;
    if (tool.at !== undefined && at !== undefined) tool.durationMs = Math.max(0, at - tool.at);
  }

  #error(event: Json): void {
    const error = obj(event.error);
    const kind = str(error?.type) ?? '';
    const errorType = SESSION_ERRORS[kind] ?? 'api_error';
    const turn = this.#turn;
    if (turn && kind.startsWith('model_') && turn.starts.size) turn.modelError = errorType;
    // A retried error is not the turn's outcome unless it recurs as exhausted or terminal.
    if (str(obj(error?.retry_status)?.type) === 'retrying') return;
    this.#lastError = errorType;
    if (turn) turn.errorType = errorType;
  }

  #idle(event: Json, at: number | undefined): void {
    const turn = this.#turn;
    if (!turn) return;
    const stop = obj(event.stop_reason);
    switch (str(stop?.type)) {
      case 'requires_action': {
        const ids = Array.isArray(stop?.event_ids) ? stop.event_ids : [];
        const reasons = ids.map((e) => turn.blocking.get(String(e)));
        turn.waiting = reasons.includes('approval')
          ? 'approval'
          : (reasons.find((r) => r !== undefined) ?? 'other');
        if (at !== undefined) turn.lastAt = at;
        return;
      }
      case 'refusal':
        this.#finish({ status: 'error', errorType: 'content_filter' }, at);
        return;
      case 'retries_exhausted':
        this.#finish(
          { status: 'error', errorType: turn.errorType ?? this.#lastError ?? 'api_error' },
          at,
        );
        return;
      case 'budget_reached':
        this.#finish({ status: 'incomplete', errorType: 'max_budget_usd' }, at);
        return;
      default:
        this.#finish(
          turn.interrupted
            ? { status: 'cancelled', errorType: 'cancelled' }
            : { status: 'success' },
          at,
        );
    }
  }

  /** Records the turn's calls and tools and ends (or pauses) its answer. */
  #finish(end: TurnEnd, at: number | undefined): void {
    const turn = this.#turn;
    this.#turn = undefined;
    this.#runningAt = undefined;
    if (!turn) return;
    safe(() => this.#record(turn, end, at ?? turn.lastAt), 'claude-managed-agents.finish');
  }

  #record(turn: Turn, end: TurnEnd, endAt: number | undefined): void {
    const {
      interaction: given,
      analytics,
      session: _session,
      model: _model,
      agentName: _agentName,
      ...interactionOptions
    } = this.#options;
    // Server times map onto the local clock so that the turn ends now.
    const now = Date.now();
    const local = (t: number | undefined): number | undefined =>
      t === undefined || endAt === undefined ? undefined : now - Math.max(0, endAt - t);
    const ambient = given ?? currentInteraction();
    const borrowed = ambient && !ambient.ended ? ambient : undefined;
    let interaction = borrowed ?? (turn.resumed?.ended ? undefined : turn.resumed);
    interaction ??= startInteraction({
      ...interactionOptions,
      conversationId: this.#conversation(),
      promptText: interactionOptions.promptText ?? turn.promptText,
      emitPrompt: turn.continuation ? false : interactionOptions.emitPrompt,
      adapterAnalytics: analytics,
      startedAt: local(turn.startAt),
    });
    interaction.adoptAnalytics(analytics);
    interaction.integration ??= INTEGRATION;
    for (const { startAt, endAt: callEnd, ...call } of turn.calls)
      interaction.recordCall({ ...call, startedAt: local(startAt), endedAt: local(callEnd) });
    // The grader's model is unknown: it never becomes primary_model.
    const last = turn.calls.at(-1);
    if (last?.agentName === GRADER && this.#model)
      interaction.primaryModel(this.#model, 'anthropic');
    const tools = [...turn.tools.values()].map(({ at: _at, settled, ...tool }) =>
      // A settled call without a kept result still counts as settled.
      settled && tool.result === undefined ? { ...tool, result: null } : tool,
    );
    if (tools.length) interaction.recordToolCall(tools.length, tools);
    if (turn.compactions) interaction.recordCompaction(turn.compactions);
    if (borrowed) {
      interaction.keepAnswer(turn.answer);
      interaction.hintOutcome(end.status, end.errorType, end.pauseReason);
      return;
    }
    if (end.status === 'paused') {
      interaction.pause({ reason: end.pauseReason, responseText: turn.answer });
      if (this.#sessionId) pausedTurns.set(this.#sessionId, interaction);
      return;
    }
    interaction.end({ status: end.status, errorType: end.errorType, responseText: turn.answer });
  }

  /** Resumes this session's paused answer now, so its paused time and latency are right. */
  #resume(): Interaction | undefined {
    const ambient = this.#options.interaction ?? currentInteraction();
    if ((ambient && !ambient.ended) || !this.#sessionId) return undefined;
    const paused = pausedTurns.get(this.#sessionId);
    pausedTurns.delete(this.#sessionId);
    if (!paused || paused.ended) return undefined;
    paused.resume();
    return paused;
  }

  /** One conversation for every turn of this stream. */
  #conversation(): string {
    this.#conversationId ??=
      nonEmpty(this.#options.conversationId) ??
      nonEmpty(currentContext()?.conversationId) ??
      this.#sessionId ??
      randomUUID();
    return this.#conversationId;
  }
}

/**
 * Passes a Claude Managed Agents session's events through unchanged and emits the spec events:
 * one `ai_user_prompt_created` and one `ai_response_received` per turn (a `user.message` until the
 * session goes idle for any reason but `requires_action`). Each `span.model_request_end` is one
 * model call; built-in, MCP and custom tool calls are counted with their outcomes.
 *
 * Works on `client.beta.sessions.events.stream()` and on `events.list()` (or both, de-duplicated by
 * event ID). Pass the `session` that `sessions.create()` returned: its agent's model prices the
 * calls and its ID is the `conversation_id`. Inside `aiInteraction()` it reports into that
 * interaction. A stream that ends while the session waits on the app (`requires_action`) pauses
 * the turn; a later stream of the same session in this process resumes it.
 *
 * Only the session's primary thread is recorded: subagent and workflow threads report their calls
 * on their own streams.
 *
 * @example
 * ```ts
 * import { trackSessionEvents } from '@rudderstack/ai/claude-managed-agents';
 *
 * const stream = await client.beta.sessions.events.stream(session.id);
 * for await (const event of trackSessionEvents(stream, { session, userId })) {
 *   // same events as the stream
 * }
 * ```
 */
export function trackSessionEvents<T>(
  events: AsyncIterable<T> | Iterable<T>,
  options: ManagedAgentsTrackingOptions = {},
): AsyncGenerator<T, void, undefined> {
  checkCaptureContent(options);
  const tracker = new SessionTracker(options);
  return (async function* tracked() {
    let failure: { error: unknown } | undefined;
    try {
      for await (const event of events) {
        const value = obj(event);
        if (value) safe(() => tracker.observe(value), 'claude-managed-agents.event');
        yield event;
      }
    } catch (error) {
      failure = { error };
      throw error;
    } finally {
      safe(() => tracker.close(failure?.error), 'claude-managed-agents.close');
    }
  })();
}
