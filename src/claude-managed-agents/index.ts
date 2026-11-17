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
import { cookieHeader } from '../core/cookies.js';
import { currentContext, currentInteraction } from '../core/context.js';
import { safe, warnOnce } from '../core/debug.js';
import { answerEnd } from '../core/errors.js';
import { MAX_MASKED_CODE_POINTS } from '../core/redact.js';
import {
  nonEmpty,
  startInteraction,
  type Interaction,
  type LlmCall,
  type StartInteractionOptions,
  type ToolCall,
} from '../core/interaction.js';
import { state, type AiContextValues } from '../core/state.js';
import { toolResultContent, toolResultOutcome } from '../core/tool-rules.js';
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

/** Events that start a new user turn. */
const PROMPT_EVENTS = new Set(['user.message', 'user.define_outcome']);

interface CallDraft extends LlmCall {
  startAt?: number | undefined;
  endAt?: number | undefined;
}

interface ToolDraft extends ToolCall {
  at?: number | undefined;
  settled?: boolean | undefined;
}

/**
 * A tool result event's outcome as the Anthropic wrapper reads a `tool_result`: a single text
 * block is its text, JSON is parsed, and a vendor failure in it is an error.
 */
const resultOutcome = (
  event: Json,
): { error: boolean; result: unknown; errorType?: string | undefined } =>
  toolResultOutcome(
    { error: event.is_error === true, result: toolResultContent(event.content ?? null) },
    { parseResult: true },
  );

/** Options kept as given: the caller's own objects, not settings. */
const LIVE = new Set(['interaction', 'analytics', 'session']);

/** A copy of plain data (objects and arrays); anything else is kept as given. */
function plainCopy(value: unknown, seen = new Map<object, unknown>()): unknown {
  if (!value || typeof value !== 'object') return value;
  if (seen.has(value)) return seen.get(value);
  if (Array.isArray(value)) {
    const copy: unknown[] = [];
    seen.set(value, copy);
    for (const item of value) copy.push(plainCopy(item, seen));
    return copy;
  }
  const proto: unknown = Object.getPrototypeOf(value);
  if (proto !== Object.prototype && proto !== null) return value;
  const copy: Record<string, unknown> = {};
  seen.set(value, copy);
  for (const [key, item] of Object.entries(value)) copy[key] = plainCopy(item, seen);
  return copy;
}

/** The configured `limits.maxMapEntries`. */
const maxEntries = (): number => state.config.limits.maxMapEntries;

/** The configured `limits.maxCallsPerInteraction`. */
const maxCalls = (): number => state.config.limits.maxCallsPerInteraction;

interface RequestStart {
  at: number | undefined;
  model: string | undefined;
  agentName: string | undefined;
}

/** Bounded text blocks for one message, kept at its first arrival position. */
interface PreviewText {
  text: string;
  blocks: Map<number, string>;
  request: boolean;
  order: number;
}

/** All work and decisions that survive a stream boundary. New fields belong here by default. */
interface TurnState {
  /** The turn's first event settled earlier work: no prompt event. */
  continuation: boolean;
  prompted: boolean;
  promptText?: string | undefined;
  /** Request/grader start IDs -> server time and the options in force at that start. */
  starts: BoundedMap<string, RequestStart>;
  /** A model failure reported by `session.error` since the latest request started. */
  modelError?: string | undefined;
  /** Agent text since the latest request started: that request's output. */
  requestText?: (string | PreviewText)[] | undefined;
  /** Preview event IDs -> bounded text not yet replaced by the buffered message. */
  provisional: BoundedMap<string, PreviewText>;
  /** Message positions are fixed at preview start (or buffered arrival). */
  messageOrder: number;
  answerOrder: number;
  /** Latest output event, when its answer is still provisional. */
  answerEventId?: string | undefined;
  /** Calls not recorded yet. */
  calls: CallDraft[];
  /** Tools not recorded yet. */
  tools: BoundedMap<string, ToolDraft>;
  /** Tools already recorded into the interaction (past the call cap), by ID -> server time. */
  recorded: BoundedMap<string, number | undefined>;
  /** Blocking events (tool asks, custom tools) -> what a pause on them waits for. */
  blocking: BoundedMap<string, PauseReason>;
  answer?: string | undefined;
  interrupted: boolean;
  errorType?: string | undefined;
  compactions: number;
  /** The prompt event was sent (or is not this turn's to send). */
  promptSent: boolean;
  /** Model of the latest successful call that is not a grader cycle. */
  lastModel?: string | undefined;
  hasGrader: boolean;
  /** A request was read, even if its start was outside the stream. */
  requestSeen: boolean;
}

/** Only the current stream segment's clock, waiting status and reporting handles. */
interface Turn {
  state: TurnState;
  /** Server time the turn started. */
  startAt?: number | undefined;
  /** Server time of the turn's latest event. */
  lastAt?: number | undefined;
  /** The session is idle waiting on the app (`requires_action`). */
  waiting?: PauseReason | undefined;
  /** The caller's interaction the turn reports into, fixed when the turn opened. */
  borrowed?: Interaction | undefined;
  /** A resumed answer's segment start was moved to the turn's first event. */
  backdated?: boolean | undefined;
  /** The AI context the turn opened in: its answer and conversation resolve inside it. */
  context?: AiContextValues | undefined;
  /** The paused answer this turn continues, resumed when the turn's first event arrived. */
  resumed?: Interaction | undefined;
  /** The answer the turn reports into once it started recording. */
  interaction?: Interaction | undefined;
  /** Opened by an ending event to settle a paused turn: nothing more happened in it. */
  abandoned?: boolean | undefined;
}

/** @internal Explicit exceptions to whole-state carry, checked against a real turn in tests. */
export const STREAM_LOCAL_TURN_KEYS = [
  'startAt',
  'lastAt',
  'waiting',
  'borrowed',
  'backdated',
  'context',
  'resumed',
  'interaction',
  'abandoned',
] as const satisfies readonly (keyof Turn)[];

// A field on Turn outside the explicit local list must be exactly `state`.
type CarriedTurnKeys = Exclude<keyof Turn, (typeof STREAM_LOCAL_TURN_KEYS)[number]>;
/** @internal Compile-time field coverage assertion. */
export const TURN_FIELD_COVERAGE: [CarriedTurnKeys] extends ['state']
  ? ['state'] extends [CarriedTurnKeys]
    ? true
    : never
  : never = true;

/** Where a turn reports: the caller's interaction, and the AI context it was opened in. */
interface TurnOwner {
  borrowed: Interaction | undefined;
  context: ReturnType<typeof state.contextStore.getStore>;
}

interface TurnEnd {
  status: ResponseStatus;
  errorType?: string | undefined;
  pauseReason?: PauseReason | undefined;
}

/** A turn paused at `requires_action`: its answer and the tools still waiting on the app. */
interface PausedTurn {
  interaction: Interaction;
  state: TurnState;
}

/** Turns paused at `requires_action`, by session ID: a later stream of the session resumes them. */
const pausedTurns = new BoundedMap<string, PausedTurn>('claude-managed-agents.paused');

/** A turn in the caller's interaction whose stream ended before its tools settled. */
interface OpenBorrowedTurn {
  interaction: Interaction;
  state: TurnState;
}

/** By session ID: a later stream in the same caller's interaction settles those tools. */
const borrowedTurns = new BoundedMap<string, OpenBorrowedTurn>('claude-managed-agents.borrowed');

/**
 * Event IDs already read, by session: a reconnect that reads history again counts each event once.
 * One set for every session, so the whole process keeps at most `limits.maxMapEntries` of them.
 */
const seenEvents = new BoundedSet<string>('claude-managed-agents.events');

/** Subagent threads each session started, keyed like {@link seenEvents}. */
const childThreads = new BoundedSet<string>('claude-managed-agents.threads');

/** Tool uses of subagent threads, keyed like {@link seenEvents}: the app's answers to them. */
const childTools = new BoundedSet<string>('claude-managed-agents.child-tools');

/** @internal Forgets every session's read events, threads, paused and caller turns (tests only). */
export function resetSessions(): void {
  for (const state of [seenEvents, childThreads, childTools, pausedTurns, borrowedTurns])
    state.clear();
}

/** @internal Carried entries, for eviction checks. */
export function inspectSessions() {
  return { pausedTurns, borrowedTurns };
}

/** @internal Exported for tests. */
export class SessionTracker {
  /** Key prefix in {@link seenEvents} and {@link childThreads}: the session, else this stream. */
  readonly #scope: string;
  readonly #options: ManagedAgentsTrackingOptions;
  readonly #sessionId: string | undefined;
  readonly #model: string | undefined;
  #conversationId: string | undefined;
  #turn: Turn | undefined;
  /** Server time of the latest `session.status_running` outside a turn. */
  #runningAt: number | undefined;
  /** Who owns the turn that running event starts, fixed when it is read (see {@link #owner}). */
  #runningOwner: TurnOwner | undefined;
  /** The answer that running event started, created then so every setting resolves at the start. */
  #runningAnswer: Interaction | undefined;
  /** The latest `session.error`, for a turn that ends at `retries_exhausted` after it. */
  #lastError: string | undefined;
  /** An event is being read: a close asked for meanwhile (from a user hook) waits for it. */
  #observing = false;
  #closeAfter: { failure: { error: unknown } | undefined } | undefined;

  constructor(options: ManagedAgentsTrackingOptions) {
    // The options as given now: the caller changing its objects later does not change a turn.
    this.#options = Object.fromEntries(
      Object.entries(options)
        // Each turn's answer is its own: a resume snapshot would merge every turn into one.
        .filter(([key]) => key !== 'resume')
        .map(([key, value]) => [key, LIVE.has(key) ? value : plainCopy(value)]),
    );
    // The core reads only the request's cookies: kept as sent, like the other options.
    this.#options.cookies ??= cookieHeader(options.request);
    const { session } = options;
    this.#sessionId = nonEmpty(session?.id);
    this.#scope = `${this.#sessionId ?? `stream:${randomUUID()}`}\u0000`;
    const agentModel = session?.agent?.model;
    this.#model =
      nonEmpty(options.model) ??
      (typeof agentModel === 'string' ? nonEmpty(agentModel) : nonEmpty(agentModel?.id));
  }

  /** @internal The real opened turn, for field coverage and carry/bounds checks. */
  inspectTurn(): Turn | undefined {
    return this.#turn;
  }

  /** Reads one session event. */
  observe(event: Json): void {
    this.#observing = true;
    try {
      this.#observe(event);
    } finally {
      this.#observing = false;
      const after = this.#closeAfter;
      this.#closeAfter = undefined;
      if (after) this.close(after.failure);
    }
  }

  #observe(event: Json): void {
    const type = str(event.type);
    if (!type) return;
    // Previews share the buffered event's ID, and deltas repeat it. Neither is a read event
    // in history: recording that ID here would discard the eventual complete message.
    if (type === 'event_start' || type === 'event_delta') {
      this.#preview(event, type);
      return;
    }
    const id = str(event.id);
    if (id) {
      // The consolidation pattern (stream + history) repeats events.
      if (seenEvents.has(this.#scope + id)) return;
      seenEvents.add(this.#scope + id);
    }
    const at = timeOf(event);
    const thread = str(event.session_thread_id);
    // Agent and thread status events that name a thread are cross-posted from a subagent thread,
    // so that thread is a child even when its session.thread_created was not read. A thread no
    // event named so is unknown, not a child: per the Managed Agents docs (multiagent sessions,
    // "Interrupting with runs open"), "a user.interrupt with no session_thread_id, or naming the
    // primary thread, stops the agent's turn", and the primary thread's own events name no thread.
    if (thread && (type.startsWith('agent.') || type.startsWith('session.thread_')))
      childThreads.add(this.#scope + thread);
    // The app's answer to a subagent's tool, by the tool's ID: the docs say to "answer with the
    // tool_use_id or custom_tool_use_id alone", so answers need not name the thread.
    const answered = str(event.custom_tool_use_id) ?? str(event.tool_use_id);
    const child = !!thread && childThreads.has(this.#scope + thread);
    // Cross-posted from a subagent thread (agent events, a known child's requests), or aimed at
    // one: not this thread's work. An unknown thread's request counts here, once.
    if (
      (thread &&
        (type.startsWith('agent.') ||
          (child && (type.startsWith('user.') || type.startsWith('span.'))))) ||
      (type.startsWith('user.') && answered && childTools.has(this.#scope + answered))
    ) {
      if (id && type.startsWith('agent.') && type.endsWith('tool_use'))
        childTools.add(this.#scope + id);
      if (id && (type === 'agent.custom_tool_use' || event.evaluated_permission === 'ask')) {
        if (!this.#turn && (this.#hasCarriedState() || this.#runningOwner !== undefined))
          this.#open(type, at);
        this.#turn?.state.blocking.set(
          id,
          type === 'agent.custom_tool_use' ? 'deferred_tool' : 'approval',
        );
      }
      return;
    }
    switch (type) {
      case 'session.thread_created':
        if (thread) childThreads.add(this.#scope + thread);
        return;
      case 'session.status_running':
      case 'session.status_rescheduled':
        if (this.#turn) {
          this.#turn.waiting = undefined;
          // The turn runs at least until this event, also when it is the last one read.
          if (at !== undefined) this.#turn.lastAt = at;
        } else if (this.#runningOwner === undefined) this.#running(at);
        return;
      // Only a turn in progress sends these: they start it.
      case 'agent.thinking':
      case 'agent.thread_message_received':
      case 'agent.thread_message_sent':
      case 'span.outcome_evaluation_ongoing':
      case 'system.message':
        this.#open(type, at);
        return;
      case 'span.outcome_evaluation_start': {
        const turn = this.#open(type, at);
        if (id)
          turn.state.starts.set(id, { at, model: this.#model, agentName: this.#options.agentName });
        return;
      }
      case 'user.message':
      case 'user.define_outcome': {
        const turn = this.#open(type, at);
        if (!turn.state.prompted) {
          turn.state.prompted = true;
          turn.state.promptText =
            type === 'user.message' ? textOf(event.content) : str(event.description);
          this.#sendPrompt(turn);
        }
        return;
      }
      case 'user.custom_tool_result':
        this.#settle(this.#open(type, at), str(event.custom_tool_use_id), event, at);
        return;
      case 'user.tool_result':
        this.#settle(this.#open(type, at), str(event.tool_use_id), event, at);
        return;
      case 'user.tool_confirmation':
        if (event.result === 'deny')
          this.#settle(this.#open(type, at), str(event.tool_use_id), event, at, 'denied');
        else this.#open(type, at).state.blocking.delete(str(event.tool_use_id) ?? '');
        return;
      case 'user.interrupt':
        this.#open(type, at).state.interrupted = true;
        return;
      case 'span.model_request_start': {
        const turn = this.#open(type, at);
        if (id)
          turn.state.starts.set(id, { at, model: this.#model, agentName: this.#options.agentName });
        turn.state.requestSeen = true;
        turn.state.modelError = turn.state.requestText = undefined;
        for (const preview of turn.state.provisional.values()) preview.request = false;
        return;
      }
      case 'span.model_request_end':
        this.#call(this.#open(type, at), event, at);
        return;
      case 'span.outcome_evaluation_end': {
        const turn = this.#open(type, at);
        turn.state.hasGrader = true;
        const startId = str(event.outcome_evaluation_start_id);
        const startAt = startId ? turn.state.starts.get(startId)?.at : undefined;
        if (startId) turn.state.starts.delete(startId);
        this.#push(turn, {
          ...this.#usage(obj(event.usage) ?? {}),
          agentName: GRADER,
          startAt,
          endAt: at,
        });
        return;
      }
      case 'agent.message': {
        const turn = this.#open(type, at);
        const preview = id ? turn.state.provisional.get(id) : undefined;
        if (id) turn.state.provisional.delete(id);
        const text = textOf(event.content);
        const order = preview?.order ?? ++turn.state.messageOrder;
        if ((text || preview?.text) && order >= turn.state.answerOrder) {
          turn.state.answer = text;
          turn.state.answerEventId = undefined;
          turn.state.answerOrder = order;
        }
        if (preview?.request) {
          turn.state.requestText = turn.state.requestText?.map((part) =>
            part === preview ? (text ?? '') : part,
          );
        } else if (text && !preview) {
          (turn.state.requestText ??= []).push(text);
        }
        this.#compactRequest(turn);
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
        this.#open(type, at).state.compactions++;
        return;
      case 'session.error': {
        // An error while the session runs (a repository that cannot be cloned), or that ends a
        // carried session, belongs to a turn.
        if (!this.#turn && (this.#hasCarriedState() || this.#runningOwner !== undefined))
          this.#open(type, at);
        const turn = this.#turn;
        if (turn && at !== undefined) turn.lastAt = at;
        this.#error(turn, event);
        return;
      }
      case 'session.status_idle':
        this.#idle(event, at);
        return;
      case 'session.status_terminated': {
        const turn = this.#ending(type, at);
        if (turn)
          this.#finish(
            turn.state.errorType
              ? { status: 'error', errorType: turn.state.errorType }
              : turn.state.interrupted || turn.abandoned
                ? { status: 'cancelled', errorType: 'cancelled' }
                : { status: 'success' },
            at,
          );
        return;
      }
      case 'session.deleted':
        if (this.#ending(type, at))
          this.#finish({ status: 'cancelled', errorType: 'cancelled' }, at);
        return;
      default:
        return;
    }
  }

  /** Opens primary-thread preview work, retaining text until its complete event arrives. */
  #preview(event: Json, type: string): void {
    const start = obj(event.event);
    const id = type === 'event_start' ? str(start?.id) : str(event.event_id);
    if (!id || seenEvents.has(this.#scope + id)) return;
    if (type === 'event_start') {
      const kind = str(start?.type);
      if (kind !== 'agent.message' && kind !== 'agent.thinking') return;
      const thread = str(start?.session_thread_id);
      if (thread) {
        childThreads.add(this.#scope + thread);
        return;
      }
      const turn = this.#open(kind, timeOf(start ?? event));
      if (kind === 'agent.message' && !turn.state.provisional.has(id)) this.#newPreview(turn, id);
      return;
    }
    const delta = obj(event.delta);
    const content = obj(delta?.content);
    if (delta?.type !== 'content_delta' || content?.type !== 'text') return;
    if (typeof content.text !== 'string') return;
    const turn = this.#open('agent.message', timeOf(event));
    const index = delta.index;
    if (typeof index !== 'number' || !Number.isInteger(index) || index < 0) return;
    const preview = turn.state.provisional.get(id) ?? this.#newPreview(turn, id);
    // Retain one extra code point so the core's normal size rule drops oversized text.
    // Once oversized, keep that sentinel instead of dropping text across block boundaries.
    const remaining = MAX_MASKED_CODE_POINTS + 1 - Array.from(preview.text).length;
    const fragment = Array.from(content.text).slice(0, remaining).join('');
    if (fragment) preview.blocks.set(index, (preview.blocks.get(index) ?? '') + fragment);
    preview.text = [...preview.blocks]
      .sort(([a], [b]) => a - b)
      .map(([, text]) => text)
      .join('');
    if (preview.text && preview.order >= turn.state.answerOrder) {
      turn.state.answerEventId = id;
      turn.state.answerOrder = preview.order;
    }
  }

  /** Keep message insertion order: updating a preview must never call BoundedMap.set. */
  #newPreview(turn: Turn, id: string): PreviewText {
    const preview: PreviewText = {
      text: '',
      blocks: new Map(),
      request: true,
      order: ++turn.state.messageOrder,
    };
    turn.state.provisional.set(id, preview);
    (turn.state.requestText ??= []).push(preview);
    this.#compactRequest(turn);
    return preview;
  }

  /** Merge adjacent buffered text while retaining preview positions within the request. */
  #compactRequest(turn: Turn): void {
    const parts: (string | PreviewText)[] = [];
    for (const part of turn.state.requestText ?? []) {
      if (typeof part !== 'string') {
        if (part.request) parts.push(part);
      } else if (part) {
        const previous = parts.at(-1);
        if (typeof previous === 'string') parts[parts.length - 1] = previous + part;
        else parts.push(part);
      }
    }
    turn.state.requestText = parts;
  }

  /** Buffered replacements and remaining previews share one arrival-ordered composition. */
  #output(turn: Turn): string | undefined {
    const text = turn.state.requestText
      ?.map((part) => (typeof part === 'string' ? part : part.request ? part.text : ''))
      .join('');
    return text === '' ? undefined : text;
  }

  #answer(turn: Turn): string | undefined {
    return turn.state.answerEventId
      ? (turn.state.provisional.get(turn.state.answerEventId)?.text ?? turn.state.answer)
      : turn.state.answer;
  }

  /**
   * The stream ended, or failed with `failure.error` (any value, `undefined` too): a turn still
   * open is paused, failed or cancelled.
   */
  close(failure?: { error: unknown }): void {
    if (this.#observing) {
      this.#closeAfter ??= { failure };
      return;
    }
    // A running session whose stream stopped before any other event still had a turn.
    const turn =
      this.#turn ??
      (this.#runningOwner !== undefined
        ? this.#open('session.status_running', this.#runningAt)
        : undefined);
    if (!turn) return;
    // Ends as an exception ends an answer: the app's own is app_error, a timeout is timeout.
    if (failure) this.#finish(answerEnd(failure.error), undefined);
    // A terminal session.error read before the stream ended: the session will not go on.
    else if (turn.state.errorType)
      this.#finish({ status: 'error', errorType: turn.state.errorType }, undefined);
    else if (turn.waiting) this.#finish({ status: 'paused', pauseReason: turn.waiting }, undefined);
    else this.#finish({ status: 'cancelled', errorType: 'cancelled' }, undefined);
  }

  /** Whether this stream can continue this session's paused or caller-owned turn. */
  #hasCarriedState(): boolean {
    if (!this.#sessionId) return false;
    if (pausedTurns.has(this.#sessionId)) return true;
    const borrowed = borrowedTurns.get(this.#sessionId);
    const owner = this.#runningOwner ?? this.#owner();
    return !!borrowed && borrowed.interaction === owner.borrowed;
  }

  /** The turn an ending event ends: the open one, else this session's carried one. */
  #ending(type: string, at: number | undefined): Turn | undefined {
    if (this.#turn) return this.#turn;
    const paused = !!this.#sessionId && pausedTurns.has(this.#sessionId);
    // A running session that ends before any other event (an agent stopped before its first
    // request) still has a turn.
    if (!this.#hasCarriedState() && this.#runningOwner === undefined) return undefined;
    const turn = this.#open(type, at);
    if (paused) turn.abandoned = true;
    return turn;
  }

  #open(type: string, at: number | undefined): Turn {
    let turn = this.#turn;
    if (!turn) {
      const runningAt = this.#runningAt;
      const owner = this.#runningOwner ?? this.#owner();
      // Per the Managed Agents docs, "while the session is idle with requires_action, a
      // user.message returns 400, so answer the calls first": a prompt after a pause means the
      // paused turn was answered and ended off this stream. Its answer ends; the prompt's is new.
      if (PROMPT_EVENTS.has(type)) {
        this.#endPaused();
        if (this.#sessionId) borrowedTurns.delete(this.#sessionId);
      }
      turn = this.#turn = {
        startAt: runningAt !== undefined && at !== undefined ? Math.min(runningAt, at) : at,
        state: {
          continuation:
            SETTLE_EVENTS.has(type) ||
            (!PROMPT_EVENTS.has(type) && !!this.#sessionId && pausedTurns.has(this.#sessionId)),
          prompted: false,
          starts: new BoundedMap('claude-managed-agents.starts'),
          provisional: new BoundedMap(
            'claude-managed-agents.provisional',
            maxEntries,
            (preview) => {
              preview.request = false;
            },
          ),
          messageOrder: 0,
          answerOrder: 0,
          calls: [],
          tools: new BoundedMap('claude-managed-agents.tool-drafts'),
          recorded: new BoundedMap('claude-managed-agents.tools'),
          blocking: new BoundedMap('claude-managed-agents.blocking'),
          interrupted: false,
          compactions: 0,
          hasGrader: false,
          requestSeen: false,
          promptSent: false,
        },
        // Whose answer the turn is in is fixed when it starts, wherever its later events are read.
        borrowed: owner.borrowed,
        context: owner.context,
      };
      const started = this.#runningAnswer;
      this.#runningAt = this.#runningOwner = this.#runningAnswer = undefined;
      // A paused answer continues as itself wherever the rest is read: another request's
      // interaction never takes over its tools, identity or client.
      if (turn.state.continuation && this.#sessionId && pausedTurns.has(this.#sessionId))
        turn.borrowed = undefined;
      if (turn.borrowed) this.#adoptBorrowed(turn);
      else if (turn.state.continuation) this.#resume(turn);
      // A new answer starts with the turn, so every setting (identity, capture) resolves now.
      if (!turn.borrowed && !turn.resumed) turn.interaction = started ?? this.#create(owner, at);
      else started?.end({ status: 'cancelled', errorType: 'cancelled' });
      // A turn whose prompt was sent before this stream (initial_events) still has its prompt event.
      if (!PROMPT_EVENTS.has(type)) this.#sendPrompt(turn);
    }
    // Any event after a requires_action idle means the app answered.
    turn.waiting = undefined;
    if (at !== undefined) turn.lastAt = at;
    return turn;
  }

  /** A running event outside a turn: the next turn starts here, and so does its answer. */
  #running(at: number | undefined): void {
    this.#runningAt = at;
    const owner = (this.#runningOwner = this.#owner());
    // A paused answer may continue with the next event instead: that event decides.
    const paused = !!this.#sessionId && pausedTurns.has(this.#sessionId);
    if (!owner.borrowed && !paused)
      this.#runningAnswer = safe(() => this.#create(owner, at), 'claude-managed-agents.start');
  }

  /** A new answer for a turn, in the context the turn started in; its prompt event comes later. */
  #create(owner: TurnOwner, at: number | undefined): Interaction {
    const {
      interaction: _given,
      analytics,
      session: _session,
      model: _model,
      agentName: _agentName,
      ...interactionOptions
    } = this.#options;
    // Wherever the turn is read on, it belongs to the context it started in: a later one (another
    // request's identity and client) never receives it.
    const run = <T>(fn: () => T): T =>
      owner.context ? state.contextStore.run(owner.context, fn) : state.contextStore.exit(fn);
    const interaction = run(() =>
      startInteraction({
        ...interactionOptions,
        conversationId: this.#conversation(),
        emitPrompt: false,
        adapterAnalytics: analytics,
        startedAt: this.#clock(at)(at),
      }),
    );
    interaction.adoptAnalytics(analytics);
    interaction.integration ??= INTEGRATION;
    return interaction;
  }

  /**
   * Sends the turn's prompt event once, as `startInteraction` would have: with the prompt's text
   * when the turn has one, never for a continuation or the caller's own answer.
   */
  #sendPrompt(turn: Turn): void {
    const interaction = turn.interaction;
    if (turn.state.promptSent || !interaction || interaction === turn.borrowed || turn.resumed)
      return;
    turn.state.promptSent = true;
    const { emitPrompt, promptText, inputMethod, attachmentCount, attachmentTypes } = this.#options;
    const text = promptText ?? turn.state.promptText;
    safe(() => {
      interaction.keepPrompt(text);
      if (emitPrompt !== false && !turn.state.continuation && interaction.trigger === 'user')
        interaction.emitPrompt({ inputMethod, promptText: text, attachmentCount, attachmentTypes });
    }, 'claude-managed-agents.prompt');
  }

  /** Takes over the tools an earlier stream of this session left open in the same interaction. */
  #adoptBorrowed(turn: Turn): void {
    if (!this.#sessionId) return;
    const open = borrowedTurns.get(this.#sessionId);
    if (!open || open.interaction !== turn.borrowed) return;
    borrowedTurns.delete(this.#sessionId);
    turn.state = open.state;
  }

  /**
   * Ends this session's paused answer, which can no longer continue, through the core's end path:
   * the core decides how a tool the pause left waiting counts.
   */
  #endPaused(): void {
    if (!this.#sessionId) return;
    const paused = pausedTurns.get(this.#sessionId);
    if (!paused) return;
    pausedTurns.delete(this.#sessionId);
    const { interaction } = paused;
    if (interaction.ended) return;
    safe(() => {
      const tools = [...paused.state.tools.values()].map(
        ({ at: _at, settled: _settled, ...tool }) => tool,
      );
      if (tools.length) interaction.recordToolCall(tools.length, tools);
      interaction.end({ status: 'cancelled', errorType: 'cancelled' });
    }, 'claude-managed-agents.end-paused');
  }

  /** The caller's interaction and AI context where an event is read now. */
  #owner(): TurnOwner {
    const ambient = this.#options.interaction ?? currentInteraction();
    return {
      borrowed: ambient && !ambient.ended ? ambient : undefined,
      context: state.contextStore.getStore(),
    };
  }

  /** Resumes this session's paused answer now, with the tools it was waiting on. */
  #resume(turn: Turn): void {
    if (!this.#sessionId) return;
    const paused = pausedTurns.get(this.#sessionId);
    pausedTurns.delete(this.#sessionId);
    if (!paused || paused.interaction.ended) return;
    paused.interaction.resume();
    turn.resumed = paused.interaction;
    turn.interaction = paused.interaction;
    turn.state = paused.state;
  }

  #call(turn: Turn, event: Json, at: number | undefined): void {
    const usage = obj(event.model_usage) ?? {};
    const failed = event.is_error === true;
    const startId = str(event.model_request_start_id);
    const speed = str(usage.speed);
    const start = startId ? turn.state.starts.get(startId) : undefined;
    const model = start ? start.model : this.#modelOrWarn();
    turn.state.requestSeen = true;
    if (!failed && model) turn.state.lastModel = model;
    this.#push(turn, {
      ...this.#usage(usage),
      model,
      agentName: start ? start.agentName : this.#options.agentName,
      serviceTier: speed === 'fast' || speed === 'standard' ? speed : undefined,
      errorType: failed ? (turn.state.modelError ?? 'api_error') : undefined,
      usageKnown: !failed,
      outputText: this.#output(turn),
      startAt: start?.at,
      endAt: at,
    });
    if (startId) turn.state.starts.delete(startId);
    for (const preview of turn.state.provisional.values()) preview.request = false;
    turn.state.modelError = turn.state.requestText = undefined;
  }

  /** Buffers a call; past the call cap the turn's buffered calls and tools go to its answer. */
  #push(turn: Turn, call: CallDraft): void {
    turn.state.calls.push(call);
    if (this.#report(turn, call.endAt)) return;
    this.#spillIfFull(turn);
  }

  /**
   * In the caller's interaction, records what the turn holds as it arrives, so the caller's pause
   * snapshot or end holds it. Returns whether it did.
   */
  #report(turn: Turn, at: number | undefined): boolean {
    if (!turn.borrowed) return false;
    // The caller ended its answer mid-turn: the rest of the turn has nowhere to go.
    if (turn.borrowed.ended) {
      turn.state.calls.length = 0;
      turn.state.tools.clear();
      return true;
    }
    const { borrowed } = turn;
    safe(() => {
      this.#flush(turn, this.#clock(at), false, new Set());
      // The caller may pause or end its answer before the turn ends: correct it now.
      if (turn.state.hasGrader && turn.state.lastModel)
        borrowed.primaryModel(turn.state.lastModel, 'anthropic');
    }, 'claude-managed-agents.report');
    return true;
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
    const key = id ?? `local:${randomUUID()}`;
    const tool: ToolDraft = {
      id: key,
      localId: !id,
      name: str(event.name),
      mcpServer: type === 'agent.mcp_tool_use' ? str(event.mcp_server_name) : undefined,
      agentName: this.#options.agentName,
      args: event.input,
      at,
    };
    if (event.evaluated_permission === 'deny') {
      tool.error = true;
      tool.errorType = 'denied';
      tool.settled = true;
    } else if (id && type === 'agent.custom_tool_use') turn.state.blocking.set(id, 'deferred_tool');
    else if (id && event.evaluated_permission === 'ask') turn.state.blocking.set(id, 'approval');
    // Flush a full draft buffer before the bounded map would discard unrecorded work.
    const full = !turn.state.tools.has(key) && turn.state.tools.size >= maxEntries();
    if (full) this.#flush(turn, this.#clock(at), false, new Set());
    turn.state.tools.set(key, tool);
    if (full) this.#flush(turn, this.#clock(at), false, new Set());
    if (this.#report(turn, at)) return;
    this.#spillIfFull(turn);
  }

  #settle(
    turn: Turn,
    toolId: string | undefined,
    event: Json,
    at: number | undefined,
    errorType?: string,
  ): void {
    if (!toolId) return;
    turn.state.blocking.delete(toolId);
    const tool = turn.state.tools.get(toolId);
    if (tool) {
      if (tool.settled) return;
      tool.settled = true;
      if (tool.at !== undefined && at !== undefined) tool.durationMs = Math.max(0, at - tool.at);
      if (errorType) {
        tool.error = true;
        tool.errorType = errorType;
        return;
      }
      const outcome = resultOutcome(event);
      tool.result = outcome.result;
      tool.error = outcome.error;
      tool.errorType = outcome.errorType;
      return;
    }
    // A tool already recorded into the answer (past the call cap, or in the caller's interaction).
    const interaction = turn.interaction ?? turn.borrowed;
    if (!turn.state.recorded.has(toolId) || !interaction) return;
    const startedAt = turn.state.recorded.get(toolId);
    turn.state.recorded.delete(toolId);
    const durationMs =
      startedAt !== undefined && at !== undefined ? Math.max(0, at - startedAt) : undefined;
    interaction.recordToolResult(
      toolId,
      errorType ? { error: true, errorType, durationMs } : { ...resultOutcome(event), durationMs },
    );
  }

  #error(turn: Turn | undefined, event: Json): void {
    const error = obj(event.error);
    const kind = str(error?.type) ?? '';
    const errorType = SESSION_ERRORS[kind] ?? 'api_error';
    if (turn) turn.state.modelError = errorType;
    // A retried error is not the turn's outcome unless it recurs as exhausted or terminal.
    if (str(obj(error?.retry_status)?.type) === 'retrying') return;
    this.#lastError = errorType;
    if (turn) turn.state.errorType = errorType;
  }

  #idle(event: Json, at: number | undefined): void {
    const stop = obj(event.stop_reason);
    // A carried turn or pending running event can pause before any other primary event.
    const turn =
      str(stop?.type) !== 'requires_action'
        ? this.#ending('session.status_idle', at)
        : (this.#turn ??
          (this.#hasCarriedState() || this.#runningOwner !== undefined
            ? this.#open('session.status_idle', at)
            : undefined));
    if (!turn) return;
    switch (str(stop?.type)) {
      case 'requires_action': {
        const ids = Array.isArray(stop?.event_ids) ? stop.event_ids : [];
        // A tool the session waits on is the app's to run or answer (a sandbox tool on a
        // self-hosted sandbox too): its result settles it after the pause.
        for (const id of ids) {
          const key = String(id);
          if (
            (turn.state.tools.has(key) || turn.state.recorded.has(key)) &&
            !turn.state.blocking.has(key)
          )
            turn.state.blocking.set(key, 'deferred_tool');
        }
        const reasons = ids.map((e) => turn.state.blocking.get(String(e)));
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
          {
            status: 'error',
            errorType:
              turn.state.errorType ?? turn.state.modelError ?? this.#lastError ?? 'api_error',
          },
          at,
        );
        return;
      case 'budget_reached':
        this.#finish({ status: 'incomplete', errorType: 'max_budget_usd' }, at);
        return;
      default:
        this.#finish(
          turn.state.interrupted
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
    this.#runningAt = this.#runningOwner = this.#runningAnswer = undefined;
    if (!turn) return;
    safe(() => this.#end(turn, end, at ?? turn.lastAt), 'claude-managed-agents.finish');
  }

  /**
   * Past the call cap, records what the turn holds so far, so it never grows past the cap. Tools
   * that wait on the app stay with the turn: a pause carries them to the next segment.
   */
  #spillIfFull(turn: Turn): void {
    // Tools still waiting on their result stay with the turn, so a pause that names one (the app
    // runs it) still carries it; up to limits.maxMapEntries of them.
    const waiting = new Set<string>();
    for (const [key, tool] of turn.state.tools)
      if (!tool.settled && !tool.localId && waiting.size < maxEntries()) waiting.add(key);
    if (turn.state.calls.length + turn.state.tools.size - waiting.size < maxCalls()) return;
    safe(
      () => this.#flush(turn, this.#clock(turn.lastAt), false, waiting),
      'claude-managed-agents.spill',
    );
  }

  /** Maps server times onto the local clock so that `endAt` is now. */
  #clock(endAt: number | undefined): (t: number | undefined) => number | undefined {
    const now = Date.now();
    return (t) =>
      t === undefined || endAt === undefined ? undefined : now - Math.max(0, endAt - t);
  }

  /** The answer the turn reports into: the caller's, the resumed one, else its own. */
  #interactionFor(turn: Turn, local: (t: number | undefined) => number | undefined): Interaction {
    if (turn.borrowed) {
      // The caller's answer reports through the stream's client unless it has its own.
      turn.interaction = turn.borrowed;
      turn.borrowed.adoptAnalytics(this.#options.analytics);
      turn.borrowed.integration ??= INTEGRATION;
      return turn.borrowed;
    }
    if (turn.resumed && !turn.backdated) {
      turn.backdated = true;
      const startedAt = local(turn.startAt);
      if (startedAt !== undefined) turn.resumed.backdate(startedAt);
    }
    turn.interaction ??= this.#create({ borrowed: undefined, context: turn.context }, turn.lastAt);
    return turn.interaction;
  }

  /**
   * Records the turn's buffered calls and tools into its answer, but for the tools in `keep`
   * (waiting on the app). Before the turn's end (`final`), an unsettled tool's result settles it
   * in the answer later.
   */
  #flush(
    turn: Turn,
    local: (t: number | undefined) => number | undefined,
    final: boolean,
    keep: Set<string>,
  ): Interaction {
    const interaction = this.#interactionFor(turn, local);
    for (const { startAt, endAt: callEnd, ...call } of turn.state.calls.splice(0))
      interaction.recordCall({ ...call, startedAt: local(startAt), endedAt: local(callEnd) });
    const tools: ToolCall[] = [];
    for (const [key, { at, settled, ...tool }] of turn.state.tools) {
      if (keep.has(key)) continue;
      turn.state.tools.delete(key);
      tools.push(tool);
      // Recorded before its result: the result settles it in the answer later.
      if (!settled && !final && !tool.localId) turn.state.recorded.set(key, at);
    }
    if (tools.length) interaction.recordToolCall(tools.length, tools);
    return interaction;
  }

  #end(turn: Turn, end: TurnEnd, endAt: number | undefined): void {
    // Tools still waiting on the app carry over to the segment that resumes the pause.
    const carry = new Set<string>();
    if (end.status === 'paused' && !turn.borrowed)
      for (const [key, tool] of turn.state.tools) {
        const reason = turn.state.blocking.get(key);
        if (!tool.settled && reason) carry.add(key);
      }
    const local = this.#clock(endAt);
    const interaction = this.#flush(turn, local, true, carry);
    // Read after the fact (history), the answer started at the turn's first event, also when a
    // spill opened it earlier in the read.
    const startedAt = local(turn.startAt);
    if (startedAt !== undefined && interaction !== turn.borrowed) interaction.backdate(startedAt);
    // The grader's model is unknown: it never becomes primary_model.
    if (turn.state.hasGrader && turn.state.lastModel)
      interaction.primaryModel(turn.state.lastModel, 'anthropic');
    if (turn.state.compactions) interaction.recordCompaction(turn.state.compactions);
    turn.state.compactions = 0;
    if (turn.borrowed && interaction === turn.borrowed) {
      interaction.keepAnswer(this.#answer(turn));
      interaction.hintOutcome(end.status, end.errorType, end.pauseReason);
      // Every unfinished turn carries whole state, even when only an interrupt or blocking remains.
      if (this.#sessionId) {
        if (end.status === 'paused' || end.status === 'cancelled')
          borrowedTurns.set(this.#sessionId, { interaction, state: turn.state });
        else borrowedTurns.delete(this.#sessionId);
      }
      return;
    }
    if (end.status === 'paused') {
      interaction.pause({ reason: end.pauseReason, responseText: this.#answer(turn) });
      if (this.#sessionId) pausedTurns.set(this.#sessionId, { interaction, state: turn.state });
      return;
    }
    interaction.end({
      status: end.status,
      errorType: end.errorType,
      responseText: this.#answer(turn),
    });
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

/** A tracked event stream: the source's events, unchanged. */
class TrackedEvents<T> implements AsyncIterableIterator<T> {
  readonly #source: AsyncIterable<T> | Iterable<T>;
  readonly #tracker: SessionTracker | undefined;
  #iterator: AsyncIterator<T> | Iterator<T> | undefined;
  /** The iterator's next method, read once as `for await` reads it. */
  #next: unknown;
  #done = false;
  /** Reads waiting on the source. */
  #pending = 0;
  /** The source is read through its sync iterator: its values are awaited, as `for await` does. */
  #sync = false;
  /** The source was closed (return(), throw() or a rejected sync value); once is enough. */
  #sourceClosed = false;

  constructor(source: AsyncIterable<T> | Iterable<T>, tracker: SessionTracker | undefined) {
    this.#source = source;
    this.#tracker = tracker;
  }

  [Symbol.asyncIterator](): this {
    return this;
  }

  async next(...args: [] | [unknown]): Promise<IteratorResult<T, undefined>> {
    if (this.#done) return { done: true, value: undefined };
    const iterator = (this.#iterator ??= this.#sourceIterator());
    let done: boolean;
    let value: T;
    this.#pending++;
    try {
      // Read once: a getter that changes or throws is the source's own read result or failure.
      const result = (await Reflect.apply(
        this.#next as (...a: unknown[]) => unknown,
        iterator,
        args,
      )) as IteratorResult<T>;
      // As `for await` does: a result that is not an object is the source's failure.
      if (result === null || (typeof result !== 'object' && typeof result !== 'function'))
        throw new TypeError(`Iterator result ${String(result)} is not an object`);
      done = Boolean(result.done);
      // A finished read's value is not an event: never read it.
      value = (done ? undefined : result.value) as T;
      // A sync source's promised value is the event; a rejection closes the source, as
      // `for await` does, and is its failure.
      if (!done && this.#sync) value = await this.#settled(iterator as Iterator<T>, value);
    } catch (error) {
      if (!this.#done) this.#finish({ error });
      throw error;
    } finally {
      this.#pending--;
    }
    // Closed while the read waited: pass the event on, but its turn has ended.
    if (this.#done) return done ? { done: true, value: undefined } : { done: false, value };
    if (done) {
      this.#finish();
      return { done: true, value: undefined };
    }
    const event = obj(value);
    const tracker = this.#tracker;
    if (event && tracker) safe(() => tracker.observe(event), 'claude-managed-agents.event');
    return { done: false, value };
  }

  /**
   * Stops reading: ends tracking and closes the source, also before the first read and after it
   * ended. The source's return() gets the argument, and its result or error is the caller's.
   */
  async return(...args: [] | [unknown]): Promise<IteratorResult<T, undefined>> {
    if (!this.#done) this.#finish();
    const result = await this.#closeSource(args);
    return (result ?? { done: true, value: args[0] }) as IteratorResult<T, undefined>;
  }

  async throw(error?: unknown): Promise<IteratorResult<T, undefined>> {
    if (!this.#done) this.#finish({ error });
    try {
      await this.#closeSource([]);
    } catch {
      // As when a for await body throws: the thrown error wins over a cleanup failure.
    }
    throw error;
  }

  /** The source's iterator, as `for await` picks it: an async one, else a sync one. */
  #sourceIterator(): AsyncIterator<T> | Iterator<T> {
    const source = this.#source as Partial<AsyncIterable<T> & Iterable<T>>;
    const asyncIterator = source[Symbol.asyncIterator];
    let iterator: AsyncIterator<T> | Iterator<T>;
    if (asyncIterator != null)
      iterator = Reflect.apply<object, [], AsyncIterator<T>>(asyncIterator, source, []);
    else {
      this.#sync = true;
      iterator = Reflect.apply(source[Symbol.iterator] as () => Iterator<T>, source, []);
    }
    this.#next = Reflect.get(iterator, 'next');
    return iterator;
  }

  /** A sync source's value, awaited; a rejection closes the source first (its error is lost). */
  async #settled(iterator: Iterator<T>, value: T): Promise<T> {
    try {
      return await value;
    } catch (error) {
      this.#sourceClosed = true;
      try {
        iterator.return?.();
      } catch {
        // The rejection is the failure that counts.
      }
      throw error;
    }
  }

  #finish(failure?: { error: unknown }): void {
    this.#done = true;
    const tracker = this.#tracker;
    if (tracker) safe(() => tracker.close(failure), 'claude-managed-agents.close');
  }

  /** Closes the source once: its return() result, or undefined when it has none or was closed. */
  async #closeSource(args: [] | [unknown]): Promise<unknown> {
    if (this.#sourceClosed) return undefined;
    this.#sourceClosed = true;
    // An Anthropic stream's controller; a getter that throws leaves the source's own return().
    let abort: (() => void) | undefined;
    try {
      const controller = (this.#source as { controller?: { abort?: unknown } }).controller;
      const fn = controller?.abort;
      if (typeof fn === 'function') abort = () => void Reflect.apply(fn, controller, []);
    } catch {
      abort = undefined;
    }
    let aborted = false;
    try {
      // Never read, or a read still waits for data: abort the request, so the waiting read
      // settles and return() below does not wait for the next event.
      if (abort && (!this.#iterator || this.#pending > 0)) {
        abort();
        aborted = true;
      }
    } catch {
      // An abort() that throws leaves the source's own return() below.
    }
    if (!this.#iterator && aborted) return undefined;
    // The source's own cleanup: its failure is the caller's, as with the bare source.
    const iterator = this.#iterator ?? this.#sourceIterator();
    const close: unknown = Reflect.get(iterator, 'return');
    if (typeof close !== 'function') return undefined;
    const result: unknown = await Reflect.apply<object, [] | [unknown], unknown>(
      close as (...a: unknown[]) => unknown,
      iterator,
      args,
    );
    return result !== null && typeof result === 'object' ? result : undefined;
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
): AsyncIterableIterator<T> {
  checkCaptureContent(options);
  // The SDK's own work (a classifier or evaluator call) is never tracked.
  // Options that fail to read (a throwing getter) leave the events untracked.
  const tracker =
    state.untracked.getStore() === true
      ? undefined
      : safe(() => new SessionTracker(options), 'claude-managed-agents.options');
  return new TrackedEvents(events, tracker);
}
