import { captureValue, serializerRunning } from './capture-value.js';
import { BoundedMap, BoundedSet } from './bounded.js';
import { skippedSpanCalls, validSpanSource, type SpanSource } from './span-call-rules.js';
import { finishWrapperSpan, newTraceId, type WrapperSpan } from './span.js';
import { randomUUID } from 'node:crypto';
import { guardEventProperties, normalizePropertyKey } from './content.js';
import {
  captureContentOf,
  checkCaptureContent,
  resolveCapture,
  type CaptureContent,
  type ResolvedCapture,
} from './capture.js';
import {
  captureCallContent,
  type CallContent,
  type GenAiMessage,
  type GenAiToolCall,
} from './call-content.js';
import { scheduleClassification } from './classify.js';
import {
  ATTACHMENT_TYPES,
  BLOCK_REASONS,
  CONFIDENCES,
  PAUSE_REASONS,
  RESPONSE_STATUSES,
  SURFACES,
} from './constants.js';
import { aiContext, currentContext } from './context.js';
import { resolveIdentity, withSessionId, type CookieInput, type RequestLike } from './cookies.js';
import {
  debug,
  debugError,
  errorKind,
  inErrorHandler,
  reportError,
  RudderStackAiError,
  safe,
  warnOnce,
} from './debug.js';
import {
  emit,
  fitProperties,
  fitResponseProperties,
  fitToolEventProperties,
  jsonForm,
} from './emit.js';
import { samplingProperties } from './sample.js';
import { answerEnd, normalizeToolErrorType, statusForErrorType } from './errors.js';
import { appValues, mergeAppMaps, ownCopy, stripBinary } from './normalize.js';
import { creditsOf, priceCall, round8, type CostSource, type CreditCall } from './pricing.js';
import {
  canonicalModel,
  isVersionOf,
  normalizeServiceTier,
  routedModel,
  routedProvider,
} from './provider-normalization.js';
import { redactText } from './redact.js';
import { scheduleEvaluation } from './score.js';
import { activeInteraction, interactionOwners, state, type AiContextValues } from './state.js';
import type {
  AnalyticsClient,
  AttachmentType,
  BlockReason,
  Confidence,
  Integration,
  MessageContext,
  PauseReason,
  ResponseStatus,
  ServiceTier,
  Surface,
  Trigger,
} from './types.js';

/** Options shared by {@link startInteraction}, {@link aiInteraction} and `new Interaction()`. */
export interface InteractionOptions {
  /** Your user ID. Falls back to the enclosing `aiContext`. */
  userId?: string | undefined;
  /** Anonymous ID when there is no user ID. Falls back to the enclosing `aiContext`. */
  anonymousId?: string | undefined;
  /** Conversation (thread, chat) ID. Minted when missing, because every event requires one. */
  conversationId?: string | undefined;
  /** Since v0.4. With no explicit or context conversation ID, use interactionId as conversationId. Default: false. */
  oneShot?: boolean | undefined;
  /**
   * Use your own interaction ID instead of a generated UUID. To join MCP server events through
   * `com.rudderstack/interaction_id`, use a UUID or 32 hex digits: MCP servers ignore other shapes.
   */
  interactionId?: string | undefined;
  /** The AI feature, for example `support_bot`. */
  feature?: string | undefined;
  /**
   * Where the user met the AI (`surface`): `web`, `mobile`, `slack`, `teams`, `email`,
   * `chatgpt_app`, `claude_app`, `ide`, `api` or `other`. Falls back to the enclosing `aiContext`.
   */
  surface?: Surface | undefined;
  /** What the user wants, when known up front, for example `refund_request`. */
  intent?: string | undefined;
  /**
   * ID of the same interaction in a tracing tool (Langfuse, LangSmith, OpenTelemetry). MCP servers keep
   * it from `com.rudderstack/trace_id` only as a UUID or 32 hex digits.
   */
  traceId?: string | undefined;
  /** `user` (default) or `system` for app-initiated runs. */
  trigger?: Trigger | undefined;
  /** Customer, workspace or tenant the work is for (`account_id`). Falls back to the enclosing `aiContext`. */
  accountId?: string | undefined;
  /**
   * The human who requested or owns the work (`on_behalf_of`). Not the actor: leave `userId`
   * unset for system runs. Falls back to the enclosing `aiContext`.
   */
  onBehalfOf?: string | undefined;
  /** Why the run started (`trigger_source`): `schedule`, `webhook`, `slack`, `queue`, `agent`, `api`, `user`… */
  triggerSource?: string | undefined;
  /** The job or task being run (`task_name`), for example `alert-triage`. */
  taskName?: string | undefined;
  /**
   * The ID of the update that started the run (`trigger_event_id`), for example the `event_id`
   * of an MCP Events delivery (with `triggerSource: 'mcp_event'`).
   */
  triggerEventId?: string | undefined;
  /** The interaction that started this one (`parent_interaction_id`): agent hand-offs, sub-tasks. */
  parentInteractionId?: string | undefined;
  /**
   * Version of the agent or AI feature that answers (`agent_version`): a prompt, config or code
   * release, as you name it. Falls back to the enclosing `aiContext`.
   */
  agentVersion?: string | undefined;
  /** Experiment arm or rollout variant (`variant`), for example `control`. Falls back to the enclosing `aiContext`. */
  variant?: string | undefined;
  /** RudderStack client for this interaction. Wins over context, adapter and global clients. */
  analytics?: AnalyticsClient | undefined;
  /**
   * Overrides the global `captureContent` setting for this interaction: per key, unset keys fall
   * back to the global setting.
   */
  captureContent?: CaptureContent | undefined;
  /** Overrides the global `toolBreakdown` setting for this interaction. */
  toolBreakdown?: boolean | undefined;
  /**
   * Classify this interaction when a classifier is configured. Default: on for user-triggered
   * interactions, off for system-triggered ones (`aiTask`).
   */
  classify?: boolean | undefined;
  /** Extra message context merged into every event of this interaction. */
  context?: MessageContext | undefined;
  /**
   * The incoming request: its RudderStack JavaScript SDK cookies supply `anonymousId`,
   * `context.sessionId` and a fallback `userId`. Explicit values (here or in `aiContext`) win.
   */
  request?: RequestLike | undefined;
  /** The same cookies as a raw `Cookie` header or a name-to-value map. Wins over `request`. */
  cookies?: CookieInput | undefined;
  /** Overrides the global `identityFromCookies` setting for this interaction. */
  identityFromCookies?: boolean | undefined;
  /**
   * Continue a paused run from the snapshot {@link Interaction.pause} returned, in this or another
   * process: its IDs, identity and background fields win over the options here, its message
   * context fills only the keys `context` leaves unset, no prompt event or `ai_task_started` is
   * sent, and its pause count and paused time carry on to the final answer.
   */
  resume?: PausedInteraction | undefined;
  /**
   * Client an adapter was set up with; used only when nothing more specific is set.
   * @internal
   */
  adapterAnalytics?: AnalyticsClient | undefined;
  /**
   * When the interaction started (epoch ms), for an adapter that opens it after the fact.
   * @internal
   */
  startedAt?: number | undefined;
}

/** Options for {@link startInteraction} and {@link aiInteraction}. */
export interface StartInteractionOptions extends InteractionOptions {
  /** How the prompt was entered, for example `text`, `voice` or `button`. */
  inputMethod?: string | undefined;
  /** The user's prompt. Sent as `prompt_text` only when content capture is on. */
  promptText?: string | undefined;
  /** Emit `ai_user_prompt_created`. Defaults to `true` for user-triggered interactions. */
  emitPrompt?: boolean | undefined;
  /** Files the user attached to the prompt (`attachment_count`). Never names or content. */
  attachmentCount?: number | undefined;
  /**
   * Kinds attached (`attachment_types`): `image`, `audio`, `video`, `pdf`, or `file` for any
   * other document (unknown kinds become `file`). Each kind is sent once.
   */
  attachmentTypes?: readonly string[] | undefined;
}

/** One model call (or several aggregated ones) reported into an interaction. */
export interface LlmCall {
  /** @internal Span counting evidence, never exported. */
  spanSource?: SpanSource | undefined;
  /** Provider, as an OpenTelemetry `gen_ai.provider.name` value (`openai`, `anthropic`, `aws.bedrock`…). */
  provider?: string | null | undefined;
  /** Model that served the call (or the requested model when the provider reports none). */
  model?: string | null | undefined;
  /** Model the application requested. Sent only when a router or fallback served another model. */
  requestedModel?: string | null | undefined;
  /** Input tokens INCLUDING cached and cache-write tokens. */
  inputTokens?: number | undefined;
  outputTokens?: number | undefined;
  /** Reasoning/thinking tokens (a subset of `outputTokens`). Omit when unavailable. */
  reasoningTokens?: number | undefined;
  /** Cache-read input tokens (a subset of `inputTokens`). */
  cachedInputTokens?: number | undefined;
  /** Cache-write input tokens (a subset of `inputTokens`), priced at `cacheWritePerMtok`. */
  cacheWriteTokens?: number | undefined;
  /** Anthropic 1-hour cache writes (a subset of `cacheWriteTokens`), priced at `cacheWrite1hPerMtok`. */
  cacheWrite1hTokens?: number | undefined;
  /** Cost reported by the provider, gateway, or framework. Wins over registered prices. */
  costUsd?: number | undefined;
  /**
   * Service tier the provider reports (`default`, `flex`, `priority`, `batch`…), normalised to
   * `batch`, `flex`, `standard`, `fast` or `other`.
   */
  serviceTier?: string | null | undefined;
  /** Provider-hosted tool calls billed per call, by kind: `{ web_search: 2 }`. */
  serverToolCalls?: Record<string, number> | undefined;
  /** Number of calls this record stands for. Defaults to 1. */
  callCount?: number | undefined;
  /** Failed calls represented by this aggregate. Defaults to `callCount` when `errorType` is set. */
  errorCount?: number | undefined;
  /** Agent or step label for `usage_breakdown`. */
  agentName?: string | undefined;
  /** Provider response ID; a repeated ID is counted once. */
  responseId?: string | undefined;
  finishReason?: string | undefined;
  /** Set for a failed call; a failed call stays unpriced unless `costUsd` is given. */
  errorType?: string | undefined;
  /** `false` when tokens are unknown or partial, so the call stays unpriced. Defaults to `true`. */
  usageKnown?: boolean | undefined;
  /** The call's cost in your own credits. Wins over the `credits` hook of `configure()`. */
  credits?: number | undefined;
  /** What the call was for (`call_purpose`), for example `planning` or `summarize`; `usage_breakdown` groups by it. */
  callPurpose?: string | undefined;
  /** The call went to a fallback model or provider (`fallback_used`). */
  fallbackUsed?: boolean | undefined;
  /** The call ran on your end customer's own provider key (`byok`). */
  byok?: boolean | undefined;
  /** Adapter reporting the call. The first one tags every event of the interaction. */
  integration?: Integration | undefined;
  /**
   * When the call started and ended (epoch ms), to match one call reported both by an adapter and
   * by OpenTelemetry spans. `endedAt` defaults to now.
   */
  startedAt?: number | undefined;
  endedAt?: number | undefined;
  /**
   * When the first streamed output arrived (epoch ms), for the call's `time_to_first_token_ms`.
   * With `startedAt` set and the token within the call, a successful call's also marks the
   * answer's first token (earliest wins).
   */
  firstTokenAt?: number | undefined;
  /**
   * The call's answer text: given to a configured classifier; from a span, the last successful
   * one is the answer's `response_text` when `end()` gets none.
   */
  outputText?: string | undefined;
  /**
   * What was sent on this call: system prompt, history and tool results, as GenAI messages
   * (`[{ role, parts: [{ type: 'text', content }] }]`). Sent as `input_messages` (with
   * `input_truncated` when the size cap cut it) only with `emitLlmCalls` and `captureContent`.
   */
  inputMessages?: GenAiMessage[] | undefined;
  /** Tool calls the model requested (`id`, `name`, JSON or JSON-string `arguments`), sent as `output_tool_calls` under the same rule. */
  outputToolCalls?: GenAiToolCall[] | undefined;
}

/** Options for {@link Interaction.end}. */
export interface EndOptions {
  /** Final status. Derived from the recorded calls when omitted. */
  status?: ResponseStatus | undefined;
  errorType?: string | undefined;
  /** With `status: 'paused'`: what the run waits for. Defaults to `other`. */
  pauseReason?: PauseReason | undefined;
  /** With `status: 'blocked'`: why the app declined to answer. Defaults to `other`. */
  blockReason?: BlockReason | undefined;
  /** The client went away (request closed, stream aborted) before the answer finished. */
  clientDisconnected?: boolean | undefined;
  /** The answer text. Sent as `response_text` only when content capture is on. */
  responseText?: string | undefined;
  /** Extra (custom) properties for `ai_response_received`. SDK-owned property names are ignored. */
  extraProperties?: Record<string, unknown> | undefined;
  /**
   * The SDK ended the interaction itself: sent as `end_reason`, with `response_status: incomplete`.
   * @internal
   */
  endReason?: EndReason | undefined;
}

/** Why the SDK ended an interaction itself (`end_reason`). */
export type EndReason = 'shutdown' | 'ttl_expired';

/** Options for {@link Interaction.pause}. */
export interface PauseOptions {
  /** What the run waits for (`pause_reason`). Defaults to `other`. */
  reason?: PauseReason | undefined;
  /** What the run said before it paused, such as the question. Sent as `response_text` only with content capture on. */
  responseText?: string | undefined;
  /** Extra (custom) properties for this `ai_response_received`. SDK-owned property names are ignored. */
  extraProperties?: Record<string, unknown> | undefined;
}

/**
 * A paused run, as JSON: store it with the run's own state and pass it as the `resume` option to
 * continue the same interaction later, in any process. Keys match the event properties.
 */
export interface PausedInteraction {
  interaction_id: string;
  /** Opaque identity of this pause; only its saved contexts may follow an in-process restore. */
  pause_token?: string;
  conversation_id: string;
  trigger: Trigger;
  /** Pauses so far, this one included. */
  pause_count: number;
  /** Time spent paused before this pause (ms). */
  total_paused_ms: number;
  /** When this pause started (epoch ms). */
  paused_at: number;
  /** Provider/response ID pairs already counted, retained across segments. Since v0.4. */
  seen_response_ids?: Array<[string, string]>;
  /** Usage accepted after the paused segment closed, carried into the next segment. Since v0.4. */
  pending_calls?: Array<Record<string, unknown>>;
  /** Internal W3C trace for SDK spans; independent of application trace_id. */
  sdk_trace_id?: string;
  pending_tools?: Array<Record<string, unknown>>;
  /** IDs of tool calls earlier segments counted, oldest first: a later report of one adds no count or event. */
  counted_tool_ids?: string[];
  /** Report ordering and post-capture compactions, independent of usage totals. */
  report_count?: number;
  successful_call_sequence?: number;
  pending_compactions?: number;
  /** Model calls reported across all segments, so `call_index` continues after restoration. Since v0.4. */
  call_sequence?: number;
  /** The app's message context as its events send it (JSON form, without the SDK's own keys). */
  context?: MessageContext;
  /** Session ID from the RudderStack cookies: `context.sessionId` unless the context sets one. */
  session_id?: number;
  user_id?: string;
  anonymous_id?: string;
  feature?: string;
  surface?: Surface;
  account_id?: string;
  on_behalf_of?: string;
  trigger_source?: string;
  task_name?: string;
  trigger_event_id?: string;
  parent_interaction_id?: string;
  intent?: string;
  outcome?: string;
  confidence?: Confidence;
  primary?: { model: string; provider?: string | undefined; calls: number; persistent?: boolean };
  outcome_hint?: {
    status: ResponseStatus;
    errorType?: string | undefined;
    pauseReason?: PauseReason | undefined;
    calls: number;
  };
  integration?: Integration;
  trace_id?: string;
  agent_version?: string;
  variant?: string;
}

/** The snapshot's fields as interaction options; `undefined` (with a warning) when it is not one. */
function resumeOptions(resume: unknown): InteractionOptions | undefined {
  if (resume === undefined || resume === null) return undefined;
  const r = resume as Partial<Record<keyof PausedInteraction, unknown>>;
  const integer = (v: unknown, min: number) =>
    typeof v === 'number' && Number.isSafeInteger(v) && v >= min;
  if (
    typeof resume !== 'object' ||
    !nonEmpty(r.interaction_id) ||
    !nonEmpty(r.conversation_id) ||
    (r.trigger !== 'user' && r.trigger !== 'system') ||
    !integer(r.pause_count, 1) ||
    !integer(r.total_paused_ms, 0) ||
    !integer(r.paused_at, 0) ||
    ['report_count', 'successful_call_sequence', 'pending_compactions', 'call_sequence'].some(
      (key) => key in r && !integer(r[key as keyof PausedInteraction], 0),
    ) ||
    ('context' in r && !isRecord(r.context)) ||
    ('session_id' in r && !integer(r.session_id, 1)) ||
    !validPending(
      Array.isArray(r.pending_calls) ? r.pending_calls.map(canonicalPendingCall) : r.pending_calls,
      PENDING_CALL_FIELDS,
      ['last', 'last_ok', 'history_only', 'unpriced', 'fees_unknown', 'input_truncated'],
      true,
    ) ||
    !validPending(r.pending_tools, PENDING_TOOL_FIELDS, ['overflow']) ||
    ('counted_tool_ids' in r &&
      !(Array.isArray(r.counted_tool_ids) && r.counted_tool_ids.every((id) => nonEmpty(id))))
  ) {
    warnOnce(
      'invalid-resume',
      'resume: not a paused interaction snapshot; starting a new interaction',
    );
    return undefined;
  }
  const text = (v: unknown) => (typeof v === 'string' ? v : undefined);
  return {
    interactionId: text(r.interaction_id),
    conversationId: text(r.conversation_id),
    trigger: r.trigger === 'system' ? 'system' : 'user',
    // The resuming request's cookies belong to someone else: identity and session are the snapshot's.
    identityFromCookies: false,
    userId: text(r.user_id),
    anonymousId: text(r.anonymous_id),
    feature: text(r.feature),
    surface: text(r.surface) as Surface | undefined,
    accountId: text(r.account_id),
    onBehalfOf: text(r.on_behalf_of),
    triggerSource: text(r.trigger_source),
    taskName: text(r.task_name),
    triggerEventId: text(r.trigger_event_id),
    parentInteractionId: text(r.parent_interaction_id),
    intent: text(r.intent),
    traceId: text(r.trace_id),
    agentVersion: text(r.agent_version),
    variant: text(r.variant),
  };
}

const ms = (v: unknown): number => (typeof v === 'number' && Number.isFinite(v) && v > 0 ? v : 0);

/** A copy of plain JSON the app handed over; undefined when it cannot be copied. */
function copyOf<T>(value: T): T | undefined {
  try {
    return structuredClone(value);
  } catch {
    return undefined;
  }
}

const isRecord = (v: unknown): v is Record<string, unknown> =>
  v !== null && typeof v === 'object' && !Array.isArray(v);

/** A message context without `library`, which the RudderStack client sets on every event. */
const appKeys = (context: MessageContext): MessageContext =>
  Object.fromEntries(Object.entries(context).filter(([key]) => key !== 'library'));

/** One tool call the model made, for {@link Interaction.recordToolCall}. */
export interface ToolCall {
  /** Provider tool-call ID: a call already recorded under it is merged, not counted again. */
  id?: string | null | undefined;
  /** Tool name, for `tool_breakdown` and declared tool events. Flat `mcp__server__tool` names are split. */
  name?: string | null | undefined;
  /** MCP server, when this is an MCP tool. Usually inferred from `mcp__server__tool`. */
  mcpServer?: string | undefined;
  /** Inclusive parent tool name for nested/sub-agent tools, when the integration exposes it. */
  parentTool?: string | undefined;
  /** Whether the call failed, when known. */
  error?: boolean | undefined;
  /** Fixed error category; raw exception messages are never emitted. */
  errorType?: string | undefined;
  /** Failure classified from the original tool output, retained without re-parsing. @internal */
  outputFailure?: boolean | undefined;
  /** Measured execution time; never an estimate. Nested task durations include child tools. */
  durationMs?: number | undefined;
  /** The call's arguments, passed to declared tool rules only; never sent. */
  args?: unknown;
  /** Detached arguments from this provider report's capture pass. @internal */
  capturedArgs?: unknown;
  /** The tool's output, passed to declared tool rules only; never sent. Seeing one settles the call. */
  result?: unknown;
  /** Agent that made the call, sent as `agent_name` on its declared tool event and breakdown. */
  agentName?: string | undefined;
  /**
   * `id` is a local key, not the provider's tool-call ID: not sent as `tool_call_id`.
   * @internal
   */
  localId?: boolean | undefined;
  /** Matching response call to the request's forced single tool. @internal */
  structuredCandidate?: boolean | undefined;
  /**
   * Reported by a tool span: without an `id` it completes the same tool's call an adapter recorded.
   * @internal
   */
  span?: boolean | undefined;
}

/** The outcome of a tool call, for {@link Interaction.recordToolResult}. */
export interface ToolResult extends Pick<
  ToolCall,
  'error' | 'errorType' | 'durationMs' | 'result'
> {
  /** Failure classified from the original tool output. @internal */
  outputFailure?: boolean | undefined;
}

interface RuleOutcome {
  error_type?: string | undefined;
  suppressed: boolean;
  properties: Record<string, unknown>;
  result_size_bytes?: number | undefined;
}

interface RecordedTool {
  structuredCandidate?: boolean;
  resultSeen?: boolean;
  eventEmitted?: boolean;
  outputFailure?: boolean;
  ruleOutcome?: RuleOutcome;
  /** Original name, retained for declared tool event rule lookup. */
  rawName: string | undefined;
  /** Normalized tool-only name for MCP tools. */
  name: string | undefined;
  mcpServer: string | undefined;
  parentTool: string | undefined;
  /** More than 1 only for calls counted without IDs. */
  calls: number;
  error: boolean | undefined;
  errorType: string | undefined;
  durationMs: number | undefined;
  /** Provider tool-call ID, for `tool_call_id`. */
  id?: string | undefined;
  args?: unknown;
  result?: unknown;
  resultSize?: number | undefined;
  capturedValues?: WeakMap<object, unknown>;
  agentName?: string | undefined;
  /** Its outcome or output was seen: a declared tool event can be sent. */
  settled?: boolean;
  /** Its declared tool event was sent (or filtered out). */
  fired?: boolean;
  /** A tool span already completed this call. */
  spanMatched?: boolean;
  /** Its own agent, else the latest model call's when it was recorded: that agent's next call settles the wait. */
  agentKey?: string;
  /** Order in its segment; a carried tool starts the next segment at 0, before every new call. */
  order?: number;
  /** Stamp of the model call whose agent it took, so a merge that names that agent re-keys it. */
  keyCall?: number | undefined;
  /**
   * Recorded past the cap but possibly waiting on an approval: kept so a pause can carry it.
   * Until then it counts by identity only, with its outcome but no event, as folded tools do.
   */
  capped?: boolean | undefined;
  /** A folded group's failures among its calls with a known outcome; absent when none was known. */
  foldedErrors?: number | undefined;
  foldedErrorTypes?: Record<string, number> | undefined;
  /** A folded group's measured calls, their summed and their longest duration. */
  foldedMeasured?: number | undefined;
  foldedMs?: number | undefined;
  foldedMaxMs?: number | undefined;
}

/** A tool call folded past the cap whose ID routes a later outcome to its group. */
interface FoldedCall {
  group: RecordedTool;
  error: boolean | undefined;
  measured: boolean;
}

const TOOL_STATUS = (tool: RecordedTool) =>
  tool.error === undefined
    ? 'unknown'
    : !tool.error
      ? 'success'
      : tool.errorType === 'denied'
        ? 'denied'
        : 'error';

/**
 * App-set fields for every call through a provider wrapper (`wrapOpenAI(client, { callPurpose })`).
 * Values set on `recordCall` win.
 */
export type CallOptions = Pick<LlmCall, 'callPurpose' | 'fallbackUsed' | 'byok'>;

/** @internal The call fields of a wrapper's options. */
export const callOptions = (options: CallOptions): CallOptions => ({
  callPurpose: options.callPurpose,
  fallbackUsed: options.fallbackUsed,
  byok: options.byok,
});

/** Call fields an integration knows when it records the call (see {@link withCallDetails}). */
export type CallDetails = CallOptions &
  Pick<LlmCall, 'firstTokenAt' | 'inputMessages'> & {
    wrapperSpan?: WrapperSpan | undefined;
    forcedToolName?: string | undefined;
    capturedValues?: WeakMap<object, unknown> | undefined;
    captureResolved?: ((resolve: (value: unknown) => unknown) => void) | undefined;
  };

let ambientDetails: CallDetails | undefined;

/** @internal Captures metadata from an enclosing provider wrapper. */
export const currentCallDetails = (): CallDetails | undefined =>
  state.config.emitSpans ? state.callDetails : ambientDetails;

/** @internal Runs `fn` (synchronous) with `details` as defaults for the calls it records. */
export function withCallDetails<T>(details: CallDetails | undefined, fn: () => T): T {
  if (!details) return fn();
  // Keep module-local metadata when spans are disabled.
  const shared = state.config.emitSpans;
  const outer = shared ? state.callDetails : ambientDetails;
  if (shared) state.callDetails = details;
  else ambientDetails = details;
  try {
    return fn();
  } finally {
    if (shared) state.callDetails = outer;
    else ambientDetails = outer;
  }
}

/** Name of tool calls recorded without one, so `tool_breakdown` still sums to `tool_call_count`. */
const UNKNOWN_TOOL = 'unknown';

/** Last-call `finish_reason`s that end the answer, as their `error_type`; one value for the output-token cap. */
const FINISH_ERRORS: ReadonlyMap<string, string> = new Map([
  ['length', 'length'],
  ['max_tokens', 'length'], // Anthropic, Claude Agent SDK
  ['content_filter', 'content_filter'],
]);

interface RecordedCall {
  spanSource?: SpanSource | undefined;
  callEventEmitted?: boolean | undefined;
  answerText?: string | undefined;
  answerFiltered?: boolean;
  provider: string | null | undefined;
  model: string | null | undefined;
  /** Deployed ID of the authoritative usage report, before event canonicalization. */
  rawModel?: string | null | undefined;
  requestedModel: string | undefined;
  agentName: string | undefined;
  callCount: number;
  errorCount: number;
  inputTokens: number;
  outputTokens: number;
  reasoningTokens: number | undefined;
  cachedInputTokens: number;
  cacheWriteTokens: number;
  cacheWrite1hTokens: number;
  serviceTier: ServiceTier | undefined;
  serverToolCallCount: number;
  /** Fees of the server-tool calls, when priced; included in `costUsd`. */
  serverToolCostUsd: number | undefined;
  costUsd: number | undefined;
  /** The report supplied USD, rather than the SDK estimating it from usage. */
  costExplicit?: boolean | undefined;
  /** Where `costUsd` came from; set exactly when it is. */
  costSource?: CostSource | undefined;
  credits: number | undefined;
  /** `credits` came from the report itself, not the hook: enrichment never replaces it. */
  pricingRevision?: number | undefined;
  pricingActive?: boolean | undefined;
  reportSequence?: number | undefined;
  creditsExplicit?: boolean | undefined;
  callPurpose: string | undefined;
  fallbackUsed: boolean | undefined;
  byok: boolean | undefined;
  /** Measured duration and time to first token, when the integration saw the call start. */
  latencyMs: number | undefined;
  timeToFirstTokenMs: number | undefined;
  /** Earliest first token (epoch ms) its successful reports offered the answer; see `#holdFirstToken`. */
  answerFirstTokenAt?: number | undefined;
  finishReason: string | undefined;
  errorType: string | undefined;
  responseId: string | undefined;
  /** Tokens were reported (not unknown or partial). */
  usageKnown: boolean;
  fromSpan: boolean;
  startedAt: number;
  endedAt: number;
  /** Already matched by a report of the same call from the other source. */
  matched: boolean;
  /** Waiting for authoritative twin data or segment finalization. */
  callEventPending?: boolean;
  /** 1-based order of the call in its interaction (the first call a folded or aggregate report stands for). */
  callIndex?: number;
  /** Its stamp in the segment's order of model and tool calls. */
  order?: number | undefined;
  spanId?: string | undefined;
  /** Masked input and output text, until the call event is sent. */
  content?: CallContent | undefined;
  /** Folds calls past `maxCallsPerInteraction`; `costUsd` and `credits` are then the priced sums. */
  overflow?: {
    unpricedOk: boolean;
    ok: boolean;
    unpricedServerTools: boolean;
    uncreditedOk: boolean;
  };
}

type PendingFields = ReadonlyArray<readonly [string, string, string]>;

function pendingRecord(value: object, fields: PendingFields): Record<string, unknown> {
  const record = value as Record<string, unknown>;
  return Object.fromEntries(
    fields.flatMap(([key, field, kind]) => {
      const v = kind === 'b' ? record[field] === true : record[field];
      return v === undefined || v === null || v === '' ? [] : [[key, v]];
    }),
  );
}

function restorePending(
  value: Record<string, unknown>,
  fields: PendingFields,
): Record<string, unknown> {
  return Object.fromEntries(
    fields.map(([key, field, kind]) => {
      const v = value[key];
      const valid =
        kind === 's'
          ? typeof v === 'string'
          : kind.endsWith('b')
            ? typeof v === 'boolean'
            : typeof v === 'number' && Number.isFinite(v) && v >= 0;
      const fallback =
        kind === 'i' ? (key === 'call_count' ? 1 : 0) : kind === 'b' ? false : undefined;
      return [field, valid ? v : fallback];
    }),
  );
}

/** A pending call's stored content, already captured and masked when it was written. */
function pendingContent(p: Record<string, unknown>): CallContent | undefined {
  const content: CallContent = {};
  // Copies, so the app mutating its snapshot object later changes nothing.
  const messages = Array.isArray(p.input_messages)
    ? copyOf(p.input_messages as GenAiMessage[])
    : undefined;
  if (messages) {
    content.inputMessages = messages;
    if (p.input_truncated === true) content.inputTruncated = true;
  }
  if (typeof p.output_text === 'string') content.outputText = p.output_text;
  const calls = Array.isArray(p.output_tool_calls)
    ? copyOf(p.output_tool_calls as GenAiToolCall[])
    : undefined;
  if (calls) content.outputToolCalls = calls;
  return Object.keys(content).length ? content : undefined;
}

/**
 * Restore legacy Go (`twin_matched`, `usage_unknown`, RFC 3339) and Python (`started_ns`, `ended_ns`) pending calls.
 */
function canonicalPendingCall(record: unknown): unknown {
  if (!record || typeof record !== 'object' || Array.isArray(record)) return record;
  const r = record as Record<string, unknown>;
  const edges = ['started', 'ended'];
  // Normalize only fields the SDK reads; extension accessors must never run.
  const legacy =
    (!('matched' in r) && 'twin_matched' in r) ||
    (!('usage_known' in r) && typeof r.usage_unknown === 'boolean') ||
    edges.some((edge) => {
      const at = r[`${edge}_at`];
      return (
        typeof at === 'string' || (!(`${edge}_at` in r) && typeof r[`${edge}_ns`] === 'number')
      );
    });
  if (!legacy) return record;
  const keys = [
    ...PENDING_CALL_FIELDS.map(([key]) => key),
    'last',
    'last_ok',
    'history_only',
    'unpriced',
    'fees_unknown',
    'span_source',
    'rule_outcome',
    'uncredited',
    'input_messages',
    'input_truncated',
    'output_text',
    'output_tool_calls',
  ];
  const p: Record<string, unknown> = Object.fromEntries(
    keys.filter((key) => key in r).map((key) => [key, r[key]]),
  );
  if (!('matched' in r) && 'twin_matched' in r) p.matched = r.twin_matched;
  if (!('usage_known' in r)) {
    const unknown = r.usage_unknown;
    if (typeof unknown === 'boolean') p.usage_known = !unknown;
  }
  for (const edge of edges) {
    if (`${edge}_at` in r) {
      const at = p[`${edge}_at`];
      if (typeof at === 'string') {
        const milliseconds = Date.parse(at);
        // Date.parse truncates RFC3339Nano fractions to whole milliseconds.
        const fraction = at.match(/\.(\d+)(?=Z$|[+-]\d{2}:\d{2}$)/i);
        const fractionalMs = fraction ? Number(`0.${fraction[1]}`) * 1000 : 0;
        p[`${edge}_at`] = milliseconds + (fractionalMs - Math.trunc(fractionalMs));
      }
    } else {
      const ns = r[`${edge}_ns`];
      if (typeof ns === 'number') p[`${edge}_at`] = ns / 1e6;
    }
  }
  return p;
}

/** Rejects malformed portable fields through the normal unusable-snapshot path. */
function validPending(
  value: unknown,
  fields: PendingFields,
  flags: string[],
  content = false,
): boolean {
  if (value === undefined) return true;
  if (!Array.isArray(value)) return false;
  return value.every((record) => {
    if (!record || typeof record !== 'object' || Array.isArray(record)) return false;
    const p = record as Record<string, unknown>;
    for (const [key, , kind] of fields) {
      if (!(key in p)) continue;
      const v = p[key];
      if (
        kind === 's'
          ? typeof v !== 'string'
          : kind.endsWith('b')
            ? typeof v !== 'boolean'
            : typeof v !== 'number' ||
              !Number.isFinite(v) ||
              v < 0 ||
              (kind.endsWith('i') && !Number.isSafeInteger(v))
      )
        return false;
    }
    if ('span_source' in p && !validSpanSource(p.span_source)) return false;
    if (fields === PENDING_TOOL_FIELDS && 'error_types' in p && !validCounts(p.error_types))
      return false;
    if (flags.some((key) => key in p && typeof p[key] !== 'boolean')) return false;
    if ('rule_outcome' in p) {
      const outcome = p.rule_outcome as RuleOutcome;
      if (
        !outcome ||
        typeof outcome !== 'object' ||
        Array.isArray(outcome) ||
        typeof outcome.suppressed !== 'boolean' ||
        !outcome.properties ||
        typeof outcome.properties !== 'object' ||
        Array.isArray(outcome.properties) ||
        ('error_type' in outcome && outcome.error_type !== 'api_error') ||
        ('result_size_bytes' in outcome &&
          (typeof outcome.result_size_bytes !== 'number' ||
            !Number.isSafeInteger(outcome.result_size_bytes) ||
            outcome.result_size_bytes < 0))
      )
        return false;
    }
    return !content || validContent(p);
  });
}

/** Stored call content in the event schema's shape; never JSON null. */
function validContent(p: Record<string, unknown>): boolean {
  const list = (key: string, ok: (v: Record<string, unknown>) => boolean) =>
    !(key in p) ||
    (Array.isArray(p[key]) && (p[key] as unknown[]).every((v) => isRecord(v) && ok(v)));
  return (
    list(
      'input_messages',
      (m) =>
        typeof m.role === 'string' &&
        Array.isArray(m.parts) &&
        m.parts.every((part) => isRecord(part) && typeof part.type === 'string'),
    ) &&
    list('output_tool_calls', (t) => typeof t.name === 'string') &&
    (!('output_text' in p) || typeof p.output_text === 'string')
  );
}

const PENDING_CALL_FIELDS: PendingFields = [
  ['call_event_pending', 'callEventPending', 'b'],
  ['call_event_emitted', 'callEventEmitted', 'b'],
  ['provider', 'provider', 's'],
  ['model', 'model', 's'],
  ['raw_model', 'rawModel', 's'],
  ['requested_model', 'requestedModel', 's'],
  ['agent_name', 'agentName', 's'],
  ['call_count', 'callCount', 'i'],
  ['call_index', 'callIndex', 'pi'],
  ['report_sequence', 'reportSequence', 'pi'],
  ['span_id', 'spanId', 's'],
  ['error_count', 'errorCount', 'i'],
  ['input_tokens', 'inputTokens', 'i'],
  ['output_tokens', 'outputTokens', 'i'],
  ['reasoning_tokens', 'reasoningTokens', 'pi'],
  ['cached_input_tokens', 'cachedInputTokens', 'i'],
  ['cache_write_tokens', 'cacheWriteTokens', 'i'],
  ['cache_write_1h_tokens', 'cacheWrite1hTokens', 'i'],
  ['cost_usd', 'costUsd', 'pf'],
  ['cost_explicit', 'costExplicit', 'pb'],
  ['cost_source', 'costSource', 's'],
  ['credits', 'credits', 'pf'],
  ['credits_explicit', 'creditsExplicit', 'pb'],
  ['call_purpose', 'callPurpose', 's'],
  ['fallback_used', 'fallbackUsed', 'pb'],
  ['byok', 'byok', 'pb'],
  ['latency_ms', 'latencyMs', 'pf'],
  ['time_to_first_token_ms', 'timeToFirstTokenMs', 'pf'],
  ['finish_reason', 'finishReason', 's'],
  ['error_type', 'errorType', 's'],
  ['response_id', 'responseId', 's'],
  ['service_tier', 'serviceTier', 's'],
  ['server_tool_call_count', 'serverToolCallCount', 'i'],
  ['server_tool_cost_usd', 'serverToolCostUsd', 'pf'],
  ['usage_known', 'usageKnown', 'pb'],
  ['from_span', 'fromSpan', 'pb'],
  ['matched', 'matched', 'pb'],
  ['started_at', 'startedAt', 'pf'],
  ['ended_at', 'endedAt', 'pf'],
];

const PENDING_TOOL_FIELDS: PendingFields = [
  ['tool_name', 'name', 's'],
  ['raw_name', 'rawName', 's'],
  ['tool_call_id', 'id', 's'],
  ['agent_name', 'agentName', 's'],
  ['agent_key', 'agentKey', 's'],
  ['mcp_server', 'mcpServer', 's'],
  ['parent_tool', 'parentTool', 's'],
  ['call_count', 'calls', 'i'],
  ['error', 'error', 'pb'],
  ['error_type', 'errorType', 's'],
  ['duration_ms', 'durationMs', 'pf'],
  ['settled', 'settled', 'b'],
  ['fired', 'fired', 'b'],
  ['structured_candidate', 'structuredCandidate', 'pb'],
  ['result_seen', 'resultSeen', 'pb'],
  ['tool_event_emitted', 'eventEmitted', 'pb'],
  // A folded group's outcome totals; its own `error` and `duration_ms` stay absent.
  ['error_count', 'foldedErrors', 'pi'],
  ['measured_count', 'foldedMeasured', 'pi'],
  ['total_duration_ms', 'foldedMs', 'pf'],
  ['max_duration_ms', 'foldedMaxMs', 'pf'],
];

/** Response and request model names of one call: equal, or one extends the other (`gpt-4o-2024-08-06`). */
const sameModel = (a: string | null | undefined, b: string | null | undefined): boolean => {
  if (!a || !b) return true;
  const x = canonicalModel(a).toLowerCase();
  const y = canonicalModel(b).toLowerCase();
  if (x.includes('claude') || y.includes('claude')) return x === y;
  // A version suffix only: gpt-4o-mini is another model, not a dated gpt-4o.
  return isVersionOf(x, y) || isVersionOf(y, x);
};

// Set server fields override app extras; build at delivery so held prompts reflect the latest state.
const RESERVED_PROPERTIES = new Set([
  'spec_version',
  'conversation_id',
  'interaction_id',
  'feature',
  'response_status',
  'trigger',
  'primary_model',
  'primary_provider',
  'latency_ms',
  'time_to_first_token_ms',
  'llm_call_count',
  'tool_call_count',
  'total_input_tokens',
  'total_output_tokens',
  'total_reasoning_tokens',
  'total_tokens',
  'total_cached_input_tokens',
  'total_cache_write_tokens',
  'total_cost_usd',
  'total_cost_source',
  'finish_reason',
  'error_type',
  'intent',
  'outcome',
  'usage_breakdown',
  'tool_breakdown',
  'response_text',
  'prompt_text',
  'input_method',
  'trace_id',
  'account_id',
  'on_behalf_of',
  'trigger_source',
  'task_name',
  'parent_interaction_id',
  'trigger_event_id',
  'source',
  'surface',
  'pause_reason',
  'client_disconnected',
  'end_reason',
  'pause_count',
  'total_paused_ms',
  'attachment_count',
  'attachment_types',
]);

// Customer properties on a declared tool event never override these either.
const TOOL_EVENT_RESERVED = new Set([
  ...RESERVED_PROPERTIES,
  'agent_name',
  'tool_name',
  'tool_call_id',
  'tool_status',
  'tool_duration_ms',
]);

/**
 * Extra properties without SDK-owned names, so they cannot override computed fields or bypass the
 * content-capture and cost rules. Unreadable extras are dropped.
 */
function customProperties(
  extra: Record<string, unknown> | undefined,
  capture: ResolvedCapture,
  sdk: Record<string, unknown>,
): Record<string, unknown> {
  const reserved = new Set([...RESERVED_PROPERTIES, ...Object.keys(sdk)]);
  return safe(() => appValues(guardEventProperties(extra, capture, reserved)), 'end') ?? {};
}

/** Optional SDK fields reserve their normalized name whenever the SDK emits them. */
function dropSdkAliases(custom: Record<string, unknown>, sdk: Record<string, unknown>): void {
  for (const key of Object.keys(custom)) {
    if (Object.hasOwn(sdk, normalizePropertyKey(key))) Reflect.deleteProperty(custom, key);
  }
}

/** A non-empty string, or `undefined`: the spec sends these only when set, never null. */
export const nonEmpty = (v: unknown): string | undefined =>
  typeof v === 'string' && v !== '' ? v : undefined;

/** A spec `surface`, or `undefined` (with a warning for a value outside the list). */
export function surfaceOf(v: unknown): Surface | undefined {
  if (v === undefined || v === null || v === '') return undefined;
  if (SURFACES.has(v as Surface)) return v as Surface;
  warnOnce('invalid-surface', `invalid surface of type ${errorKind(v)}; not sent`);
  return undefined;
}

/** `agent_version` and `variant` from the options, else the enclosing `aiContext`. */
export function versions(
  options: { agentVersion?: string | undefined; variant?: string | undefined },
  ctx: AiContextValues,
): Record<string, string> {
  const p: Record<string, string> = {};
  const agentVersion = nonEmpty(options.agentVersion) ?? nonEmpty(ctx.agentVersion);
  const variant = nonEmpty(options.variant) ?? nonEmpty(ctx.variant);
  if (agentVersion) p.agent_version = agentVersion;
  if (variant) p.variant = variant;
  return p;
}

/** `attachment_types` as sent: known kinds, anything else as `file`, each kind once. */
function attachmentKinds(types: unknown): AttachmentType[] | undefined {
  if (!Array.isArray(types)) return undefined;
  const kinds = new Set<AttachmentType>();
  for (const t of types as unknown[]) {
    if (typeof t !== 'string' || !t) continue;
    const kind = t.toLowerCase() as AttachmentType;
    kinds.add(ATTACHMENT_TYPES.has(kind) ? kind : 'file');
  }
  return kinds.size ? [...kinds] : undefined;
}

type Pending = [event: string, properties: () => Record<string, unknown>, timestamp: Date];

const count = (v: unknown): number =>
  typeof v === 'number' && Number.isFinite(v) && v > 0 ? Math.round(v) : 0;

const isSpanIntegration = (integration: Integration | undefined): boolean =>
  integration?.startsWith('tracing') ?? false;

let nextSweep = 0;
/** At most one TTL sweep per this many ms (piggy-backed on starts and ends: no timer). */
const SWEEP_EVERY_MS = 1000;

/** Ends interactions open past `limits.interactionTtlMs`; forgets collected ones. */
function sweepOpen(force = false): void {
  const now = Date.now();
  if (!force && now < nextSweep) return;
  nextSweep = now + SWEEP_EVERY_MS;
  const cutoff = now - state.config.limits.interactionTtlMs;
  let expired = 0;
  for (const interaction of [...interactionOwners.values()]) {
    if (!interaction.paused && interaction.startedAt < cutoff) {
      expired++;
      interaction.end({ status: 'incomplete', endReason: 'ttl_expired' });
    }
  }
  if (expired)
    reportError(
      'limit_reached',
      'interactionTtlMs',
      new RudderStackAiError(
        `${String(expired)} interaction(s) stayed open past limits.interactionTtlMs; ended as incomplete`,
      ),
    );
}

/**
 * Whether a new interaction may be tracked: fewer than `limits.maxOpenInteractions` are open or
 * paused. A restore of a paused object still alive in this process always passes; a collected
 * one is admitted normally.
 */
function admit(restoring = false): boolean {
  sweepOpen();
  if (restoring) return true;
  const max = state.config.limits.maxOpenInteractions;
  // The registry counts open and live paused objects as slots change; collected pauses free theirs.
  // Normal admission must never enumerate tracked interactions.
  if (interactionOwners.size >= max) sweepOpen(true);
  if (interactionOwners.size < max) return true;
  reportError(
    'limit_reached',
    'maxOpenInteractions',
    new RudderStackAiError(
      `limits.maxOpenInteractions (${String(max)}) interactions are open or paused; new ones run untracked until some end`,
    ),
  );
  return false;
}

/** The open or paused (not yet ended) interaction with this id, if any. */
export function openInteraction(id: string): Interaction | undefined {
  return interactionOwners.lookup(id);
}

/** An interaction's fields resolved from its options and the active `aiContext`. */
function resolveOptions(options: InteractionOptions) {
  const now = Date.now();
  const startedAt = typeof options.startedAt === 'number' ? options.startedAt : now;
  const ctx = currentContext() ?? {};
  const identity = resolveIdentity(options, ctx);
  const trigger: Trigger = options.trigger ?? 'user';
  const given = options.context ?? ctx.context;
  const appContext = given && typeof given === 'object' ? given : undefined;
  const id = nonEmpty(options.interactionId) ?? randomUUID();
  return {
    startedAt: Math.min(startedAt, now),
    userId: identity.userId,
    anonymousId: identity.anonymousId,
    // Empty IDs would fail the spec (minLength 1): treat them as absent.
    conversationId:
      nonEmpty(options.conversationId) ??
      nonEmpty(ctx.conversationId) ??
      (options.oneShot ? id : randomUUID()),
    id,
    feature: nonEmpty(options.feature) ?? nonEmpty(ctx.feature),
    surface: surfaceOf(options.surface) ?? surfaceOf(ctx.surface),
    intent: options.intent,
    traceId: options.traceId,
    trigger,
    accountId: nonEmpty(options.accountId) ?? nonEmpty(ctx.accountId),
    onBehalfOf: nonEmpty(options.onBehalfOf) ?? nonEmpty(ctx.onBehalfOf),
    triggerSource: nonEmpty(options.triggerSource),
    taskName: nonEmpty(options.taskName),
    triggerEventId: nonEmpty(options.triggerEventId),
    disconnected: ctx.disconnected,
    parentInteractionId: nonEmpty(options.parentInteractionId),
    agentVersion: nonEmpty(options.agentVersion) ?? nonEmpty(ctx.agentVersion),
    variant: nonEmpty(options.variant) ?? nonEmpty(ctx.variant),
    capture: resolveCapture([
      state.config.captureContent,
      captureContentOf(options.captureContent),
    ]),
    toolBreakdown: options.toolBreakdown ?? state.config.toolBreakdown,
    // No person typed a prompt in a system run.
    classify: options.classify ?? trigger === 'user',
    explicitAnalytics: options.analytics ?? ctx.analytics,
    adapterAnalytics: options.adapterAnalytics,
    // Kept apart for pause snapshots, which carry the cookie session separately.
    appContext,
    filler: undefined as MessageContext | undefined,
    sessionId: identity.sessionId,
    context: withSessionId(appContext, identity.sessionId),
  };
}

/**
 * One user prompt and the one answer it gets, however many model calls, tools or
 * agents that takes. Adapters report each call into the active interaction; it emits
 * `ai_user_prompt_created`, a response for each pause, and a final `ai_response_received`.
 *
 * Most code uses {@link aiInteraction} instead of creating one directly.
 */
export class Interaction {
  /** The interaction ID (`interaction_id`): return it to your client for feedback events. */
  readonly id: string;
  readonly userId: string | undefined;
  readonly anonymousId: string | undefined;
  readonly conversationId: string;
  readonly feature: string | undefined;
  readonly surface: Surface | undefined;
  readonly trigger: Trigger;
  readonly accountId: string | undefined;
  readonly onBehalfOf: string | undefined;
  readonly triggerSource: string | undefined;
  readonly taskName: string | undefined;
  readonly triggerEventId: string | undefined;
  readonly parentInteractionId: string | undefined;
  readonly agentVersion: string | undefined;
  readonly variant: string | undefined;
  /** Whether any kind of content is captured (the boolean `captureContent` meaning). */
  readonly captureContent: boolean;
  /** @internal The content capture policy in force, resolved when the interaction started. */
  readonly capture: ResolvedCapture;
  /** Whether `ai_response_received` carries `tool_breakdown`. */
  readonly toolBreakdown: boolean;
  /** Whether a configured classifier labels this interaction. */
  readonly classify: boolean;
  intent: string | undefined;
  outcome: string | undefined;
  /** App-set `confidence`. */
  confidence: Confidence | undefined;
  traceId: string | undefined;
  /** @internal W3C trace shared by SDK spans, persisted in pause snapshots. */
  #sdkTraceId: string | undefined;
  #pauseToken: string | undefined;
  /** The context form taken at the pause with this token. */
  #form: MessageContext | undefined;
  #formToken: string | undefined;
  /** Whether the app's own context hides the cookie session, taken with `#form`. */
  #sessionHidden = false;
  /** @internal The lazily allocated SDK span trace; independent of application traceId. */
  get sdkTraceId(): string {
    return this.spanTraceId();
  }
  /** @internal The first SDK span fixes the trace, including an inherited OTel trace. */
  spanTraceId(parentTraceId?: string, adopt = false): string {
    if (adopt && parentTraceId) this.#sdkTraceId = parentTraceId;
    return (this.#sdkTraceId ??= parentTraceId ?? newTraceId());
  }
  /** @internal Start context copied into SDK span messages. */
  get spanMessageContext(): MessageContext | undefined {
    return this.#messageContext();
  }
  /** Adapter that recorded the first call; tags every event of the interaction. */
  integration: Integration | undefined;
  /** Whether the final `ai_response_received` has been emitted. */
  ended = false;

  readonly #explicitAnalytics: AnalyticsClient | undefined;
  #adapterAnalytics: AnalyticsClient | undefined;
  readonly #context: MessageContext | undefined;
  /** `#context` before the cookie session joined it, and that session. */
  readonly #appContext: MessageContext | undefined;
  readonly #sessionId: number | undefined;
  /** What a JSON snapshot carried: fills the keys the live `#appContext` leaves unset. */
  readonly #filler: MessageContext | undefined;
  readonly #scope: NonNullable<ReturnType<typeof state.contextStore.getStore>>;
  // Start of the current segment: the run, or its latest resume.
  #started: number;
  // Wall clock of #started, to place span times (epoch based) on the same timeline.
  #startedAt: number;
  #spanResponseText: string | undefined;
  #spanResponseSource: RecordedCall | undefined;
  #firstToken: number | undefined;
  readonly #calls: RecordedCall[] = [];
  #callbackDepth = 0;
  #callbackEntry = 0;

  #callback<T>(fn: () => T): T {
    const previousEntry = this.#callbackEntry;
    this.#callbackEntry = ++state.callbackSequence;
    this.#callbackDepth++;
    try {
      return fn();
    } finally {
      this.#callbackDepth--;
      this.#callbackEntry = previousEntry;
    }
  }
  /** @internal Capture app serializers inside the same lifecycle guard as other callbacks. */
  captureCallback<T>(fn: () => T): T {
    return this.#callback(fn);
  }

  /** Calls past `maxCallsPerInteraction`, folded per breakdown group. */
  readonly #overflow = new Map<string, RecordedCall>();
  readonly #pendingOverflowCalls = new Map<string, RecordedCall>();
  /** Every call recorded, stored or folded; the last one and the last successful one. */
  #callCount = 0;
  /** Calls and tools admitted so far. Never decreases, unlike `#callCount` after span filtering. */
  #writes = 0;
  /** Calls reported so far in the interaction, across pauses: the base of `call_index`. */
  #callSeq = 0;
  #last: RecordedCall | undefined;
  #accepted: RecordedCall | undefined; // its length cap no longer decides the outcome (acceptOutput)
  #lastOk: { call: RecordedCall; seq: number } | undefined;
  readonly #seen = new Map<string, RecordedCall | undefined>();
  readonly #twinPricingByResponse = new Map<string, boolean>();
  readonly #tools: RecordedTool[] = [];
  /** Tool calls past `maxCallsPerInteraction`, folded per breakdown identity. */
  readonly #toolOverflow = new Map<string, RecordedTool>();
  /** IDs of this segment's folded tool calls (insertion-ordered, newest `maxCallsPerInteraction` kept). */
  readonly #foldedById = new Map<string, FoldedCall>();
  readonly #toolsById = new Map<string, RecordedTool>();
  /** IDs earlier segments counted (insertion-ordered, newest `maxCallsPerInteraction` kept). */
  readonly #countedToolIds = new Set<string>();
  /** Order of the latest model or tool call in this segment, and of each agent's latest model call. */
  #order = 0;
  readonly #agentCalls = new Map<string, number>();
  /** Agent of the latest model call in this segment; '' when it had none. */
  #lastAgent = '';
  /** Refused at `maxOpenInteractions`: runs as a no-op. */
  readonly #untracked: boolean;
  #outcome:
    | {
        status: ResponseStatus;
        errorType: string | undefined;
        pauseReason: PauseReason | undefined;
        calls: number;
      }
    | undefined;
  /** The client went away before the end (a bound stream was cancelled). */
  #clientDisconnected = false;
  /** Context compactions the app recorded. */
  #compactions = 0;
  readonly #disconnected: (() => boolean) | undefined;
  #primary:
    | { model: string; provider?: string | undefined; calls: number; persistent?: boolean }
    | undefined;
  #pending: Pending[] = [];
  #settled = false;
  #bound = false;
  /** Bound streams still being read; one that finished while paused no longer holds the run open. */
  #bindings = 0;
  /** Tracked provider streams opened in this interaction and not finished yet. */
  #openStreams = 0;
  /** End when the last open tracked stream finishes (the handler returned a stream). */
  #endAfterStreams = false;
  #spanParents = new BoundedMap<string, string | undefined>('interaction.spanParents');
  #beforeEnd: Array<() => void> = [];
  #pendingCap: number | undefined;
  // Classifier input, kept in memory only while a classifier is configured; never sent.
  #prompt: string | undefined;
  #answer: string | undefined;
  #answerSource: RecordedCall | undefined;
  #messages: unknown;
  #classified: Promise<void> | undefined;
  /** When the current pause started (epoch ms); `undefined` while running. */
  #pausedAt: number | undefined;
  #pausing = false;
  #pausedResponse: Record<string, unknown> | undefined;
  #pauseCount = 0;
  #pausedMs = 0;
  /** Continued from a `resume` snapshot. */
  readonly #resumed: boolean;

  constructor(options: InteractionOptions = {}) {
    const r = options?.resume;
    const resume = safe(() => resumeOptions(r), 'Interaction');
    this.#resumed = resume !== undefined;
    if (resume && r) {
      this.#pauseCount = Math.round(ms(r.pause_count));
      this.#pausedMs = ms(r.total_paused_ms) + Math.max(0, Date.now() - ms(r.paused_at));
      if (Array.isArray(r.seen_response_ids)) {
        for (const pair of r.seen_response_ids) {
          if (this.#seen.size >= state.config.limits.maxCallsPerInteraction) break;
          if (Array.isArray(pair) && pair.length === 2 && pair.every((v) => typeof v === 'string'))
            this.#seen.set(JSON.stringify(pair), undefined);
        }
      }
      options = { ...options, ...resume };
    }
    // Drop unreadable options as a whole so the interaction is still tracked without throwing.
    const o = safe(() => resolveOptions(options ?? {}), 'Interaction') ?? resolveOptions({});
    this.#startedAt = o.startedAt;
    this.#started = performance.now() - (Date.now() - this.#startedAt);
    // Snapshot identity and scope are authoritative even when an optional field is absent. The
    // snapshot carries no client or disconnect check: those resolve as for a new run (the
    // restoring options, then the ambient aiContext), so the run keeps its owner's client. Its
    // message context only fills the keys the restoring one leaves unset.
    if (resume) {
      o.userId = resume.userId;
      o.anonymousId = resume.anonymousId;
      o.feature = resume.feature;
      o.surface = surfaceOf(resume.surface);
      o.accountId = resume.accountId;
      o.onBehalfOf = resume.onBehalfOf;
      o.agentVersion = resume.agentVersion;
      o.variant = resume.variant;
      safe(() => {
        // SDK keys come from this SDK, never from a snapshot an older version may have written.
        // A copy, so the app mutating its snapshot object later changes nothing.
        const filler = r?.context && copyOf(appValues(r.context));
        if (filler) o.filler = appKeys(filler);
        // A snapshot context that has a `sessionId` key overrides the cookie session even when its copy lacks it.
        const cut = !!r?.context && 'sessionId' in r.context && !(filler && 'sessionId' in filler);
        o.sessionId = cut ? undefined : r?.session_id;
        o.context = withSessionId(o.appContext, o.sessionId);
      }, 'Interaction');
    }
    this.userId = o.userId;
    this.anonymousId = o.anonymousId;
    this.conversationId = o.conversationId;
    this.id = o.id;
    this.feature = o.feature;
    this.surface = o.surface;
    this.intent = o.intent;
    this.traceId = o.traceId;
    this.#sdkTraceId =
      r?.sdk_trace_id && /^[a-f0-9]{32}$/.test(r.sdk_trace_id) && !/^0+$/.test(r.sdk_trace_id)
        ? r.sdk_trace_id
        : undefined;
    this.trigger = o.trigger;
    this.accountId = o.accountId;
    this.onBehalfOf = o.onBehalfOf;
    this.triggerSource = o.triggerSource;
    this.taskName = o.taskName;
    this.triggerEventId = o.triggerEventId;
    this.#disconnected = o.disconnected;
    this.parentInteractionId = o.parentInteractionId;
    this.agentVersion = o.agentVersion;
    this.variant = o.variant;
    this.capture = o.capture;
    this.captureContent = o.capture.any;
    this.toolBreakdown = o.toolBreakdown;
    this.classify = o.classify;
    this.#explicitAnalytics = o.explicitAnalytics;
    this.#adapterAnalytics = o.adapterAnalytics;
    this.#context = o.context;
    this.#appContext = o.appContext;
    this.#filler = o.filler;
    this.#sessionId = o.sessionId;
    // eslint-disable-next-line @typescript-eslint/no-this-alias -- the scope's context getter
    const self = this;
    this.#scope = {
      userId: this.userId,
      anonymousId: this.anonymousId,
      conversationId: this.conversationId,
      feature: this.feature,
      surface: this.surface,
      accountId: this.accountId,
      onBehalfOf: this.onBehalfOf,
      agentVersion: this.agentVersion,
      variant: this.variant,
      analytics: o.explicitAnalytics ?? o.adapterAnalytics ?? state.config.analytics ?? undefined,
      // Read per use: the restoring call's context stays live over the snapshot's keys.
      get context() {
        return self.#messageContext();
      },
      disconnected: o.disconnected,
      identityFromCookies: false,
    };
    const token = resume && typeof r?.pause_token === 'string' ? r.pause_token : undefined;
    const previous = resume ? interactionOwners.restoredSlot(this, token) : undefined;
    this.#untracked = !(
      safe(() => admit(previous?.ref.deref() !== undefined), 'Interaction') ?? true
    );
    if (this.#untracked) {
      // Never counted, but its ID stays ambiguous for detached spans. Older copies cannot watch.
      if (typeof interactionOwners.watch === 'function') interactionOwners.watch(this);
      return;
    }
    let binding: { current: Interaction } | undefined;
    if (previous) {
      const original = previous.ref.deref();
      if (original && token) {
        binding = state.interactionContinuations.get(original) ?? { current: this };
        binding.current = this;
        state.interactionContinuations.set(original, binding);
        state.interactionContinuations.set(this, binding);
      }
    }
    if (previous) interactionOwners.restore(this, previous, token, binding);
    else interactionOwners.register(this);
    if (resume && r) {
      safe(() => this.#restorePending(r), 'Interaction.restore');
    }
  }

  /** The app context: the live one, over the snapshot's keys it leaves unset. */
  #appView(): MessageContext | undefined {
    if (!this.#filler) return this.#appContext;
    try {
      return mergeAppMaps(this.#filler, this.#appContext);
    } catch {
      // A throwing getter in the live context: use it as is, as without a snapshot.
      return this.#appContext;
    }
  }

  /** The message context every event sends; with no snapshot filler it is the one built at start. */
  #messageContext(): MessageContext | undefined {
    if (!this.#filler) return this.#context;
    try {
      return withSessionId(this.#appView(), this.#sessionId);
    } catch {
      // A throwing getter in the live context: pass it as is, as a run restored without a session.
      return this.#appContext;
    }
  }

  /** @internal When it started (epoch ms): the run, or its latest resume. */
  get startedAt(): number {
    return this.#startedAt;
  }

  /** Whether the run is paused ({@link Interaction.pause}) and not resumed or ended yet. */
  get paused(): boolean {
    return this.#pausing || this.#pausedAt !== undefined;
  }

  /** @internal Whether it continues a run from a `resume` snapshot. */
  get resumed(): boolean {
    return this.#resumed;
  }

  /** @internal Model calls recorded so far, folded ones included. */
  get callCount(): number {
    return this.#callCount;
  }

  /** @internal Whether a call with this provider response ID was recorded here, by any provider. */
  hasResponse(responseId: string): boolean {
    // Keys are JSON `[provider, responseId]` pairs: the ID is always the last element.
    const suffix = `,${JSON.stringify(responseId)}]`;
    for (const key of this.#seen.keys()) if (key.endsWith(suffix)) return true;
    return false;
  }

  /** @internal Model calls stored with their details (at most `maxCallsPerInteraction`). */
  get storedCalls(): number {
    return this.#calls.length;
  }

  /** @internal Tool calls stored with their details (at most twice `maxCallsPerInteraction`). */
  get storedTools(): number {
    return this.#tools.length;
  }

  /**
   * Alias of {@link Interaction.id}.
   * @deprecated Use `id`. Removed in 1.0.
   */
  get interactionId(): string {
    return this.id;
  }

  /** Resolved client: interaction or context > adapter > global. */
  get analytics(): AnalyticsClient | null {
    return this.#explicitAnalytics ?? this.#adapterAnalytics ?? state.config.analytics;
  }

  /**
   * Whether the interaction stays open until a bound stream finishes.
   * @deprecated Internal, removed in 1.0.
   */
  get bound(): boolean {
    return this.#bound || this.#bindings > 0;
  }

  /**
   * For adapters: the client the adapter was set up with, used if nothing more specific is set.
   * @deprecated Internal, removed in 1.0.
   */
  useAdapterAnalytics(analytics: AnalyticsClient | undefined): void {
    this.adoptAnalytics(analytics);
  }

  /** @internal The client an adapter was set up with, used if nothing more specific is set. */
  adoptAnalytics(analytics: AnalyticsClient | undefined): void {
    if (!analytics || this.#adapterAnalytics) return;
    this.#adapterAnalytics = analytics;
    this.#flush();
  }

  /** @internal Whether integrations should acquire content for product call events. */
  get capturesCallContent(): boolean {
    return !this.ended && !this.#untracked && state.config.emitLlmCalls && this.capture.llmCalls;
  }

  /** @internal Provider wrapper content acquisition is independent of product publication. */
  get capturesWrapperContent(): boolean {
    return (
      !this.#untracked &&
      ((!this.ended && state.config.emitLlmCalls && this.capture.llmCalls) ||
        // A model-call span carries this content as messages, whatever the tool-call kind says.
        (state.config.emitSpans && this.capture.spans.messages))
    );
  }

  /** @internal Whether SDK spans of this interaction carry message or tool-call content. */
  get capturesSpanContent(): boolean {
    return this.capture.spans.messages || this.capture.spans.toolCalls;
  }

  /** @internal Whether integrations should hand over prompt, history and answer text (classifier, evaluator). */
  get keepsText(): boolean {
    return (
      !this.ended &&
      !this.#untracked &&
      this.#pausedAt === undefined &&
      ((this.classify && state.config.classifier !== null) || state.config.evaluator !== null)
    );
  }

  /** @internal The prompt, for the classifier (first one wins). */
  keepPrompt(text: unknown): void {
    if (this.keepsText && typeof text === 'string' && this.#prompt === undefined)
      this.#prompt = text;
  }

  /** @internal The latest request's messages (any provider shape), for the classifier. */
  keepMessages(messages: unknown): void {
    if (this.keepsText && messages !== undefined) this.#messages = messages;
  }

  /** @internal The answer text so far, for the classifier (the last one wins). */
  keepAnswer(text: unknown): void {
    if (this.keepsText && typeof text === 'string' && text !== '') {
      this.#answer = text;
      this.#answerSource = undefined;
    }
  }

  /** @internal Settles when this interaction's classification is done (or was never queued). */
  async classification(): Promise<void> {
    await this.#classified;
  }

  /** @internal Sends the held prompt tagged with the starting model call's integration. */
  callStarted(integration: Integration | undefined): void {
    if (this.ended) return;
    this.resume();
    this.integration ??= integration;
    this.#settled = true;
    this.#flush();
  }

  /** Sets the intent. After the prompt event was sent it lands on `ai_response_received` only. */
  setIntent(intent: string | undefined): void {
    this.intent = intent;
  }

  /** Sets the outcome (for example `resolved`, `escalated`) before the interaction ends. */
  setOutcome(outcome: string | undefined): void {
    this.outcome = outcome;
  }

  /**
   * Sets how confident the agent was in its answer (`confidence`): `low`, `medium` or `high`.
   * Another value is not sent.
   */
  setConfidence(confidence: Confidence | undefined): void {
    if (confidence !== undefined && !CONFIDENCES.has(confidence)) {
      warnOnce(
        'invalid-confidence',
        `invalid confidence of type ${errorKind(confidence)}; not sent`,
      );
      return;
    }
    this.confidence = confidence;
  }

  /** Counts context compactions (the agent summarised or truncated its context), sent as `compaction_count`. */
  recordCompaction(n = 1): void {
    if (!this.ended) this.#compactions += count(n);
  }

  /** Links the interaction to a trace in Langfuse, LangSmith or OpenTelemetry. */
  setTraceId(traceId: string | undefined): void {
    this.traceId = traceId;
  }

  /** Emits `ai_user_prompt_created`. `startInteraction` and `aiInteraction` call this for you. */
  emitPrompt({
    inputMethod,
    promptText,
    attachmentCount,
    attachmentTypes,
  }: Pick<
    StartInteractionOptions,
    'inputMethod' | 'promptText' | 'attachmentCount' | 'attachmentTypes'
  > = {}): void {
    const attachments = count(attachmentCount);
    const kinds = safe(() => attachmentKinds(attachmentTypes), 'emitPrompt');
    this.#send('ai_user_prompt_created', () => {
      const p = this.#base();
      if (inputMethod) p.input_method = inputMethod;
      // A reported 0 is kept; an invalid count is left out.
      if (attachments || attachmentCount === 0) p.attachment_count = attachments;
      if (kinds) p.attachment_types = kinds;
      if (this.intent) p.intent = this.intent;
      const text =
        promptText !== undefined && this.capture.answerText ? redactText(promptText) : undefined;
      if (text !== undefined) p.prompt_text = text;
      return p;
    });
  }

  /**
   * Reports one model call (or `callCount` aggregated calls). Returns `false` when the
   * call was ignored: a repeated provider response ID, or the interaction already ended.
   * A wrapper merged into a span is accepted so its tool calls can still be recorded.
   */
  recordCall(call: LlmCall): boolean {
    return this.#callback(() => {
      const details = currentCallDetails();
      const candidate = details?.wrapperSpan;
      if (!candidate) return this.#completeCall(call);
      if (candidate.interaction === this && candidate.recording) return false;
      const wrapperSpan =
        candidate.interaction === this && !candidate.recording ? candidate : undefined;
      if (wrapperSpan) wrapperSpan.recording = true;
      // Hooks can reenter recordCall; only the owning report may complete or join this invocation.
      return withCallDetails(
        candidate && candidate.interaction !== this ? {} : { ...details, wrapperSpan },
        () => this.#completeCall(call),
      );
    });
  }

  #completeCall(call: LlmCall): boolean {
    const wrapperSpan = currentCallDetails()?.wrapperSpan;
    const completion: { call: LlmCall; content?: CallContent | undefined; captured: boolean } = {
      call,
      captured: false,
    };
    const finish = (): void => {
      if (!completion.captured && (this.capturesCallContent || this.capturesWrapperContent))
        completion.content = safe(
          () =>
            captureCallContent({
              ...completion.call,
              inputMessages: completion.call.inputMessages ?? currentCallDetails()?.inputMessages,
            }),
          'span.capture',
        );
      completion.captured = true;
      if (!wrapperSpan || wrapperSpan.ended) return;
      finishWrapperSpan(wrapperSpan, this, completion.call, completion.content);
    };
    try {
      const recorded = this.#recordCall(call, completion, finish);
      this.#reportCap();
      return recorded;
    } catch (err) {
      reportError('internal', 'recordCall', err);
      return false;
    } finally {
      // Duplicate and late reports complete their invocation independently of admission.
      safe(finish, 'span.finish');
    }
  }

  #recordCall(
    input: LlmCall,
    completion: { call: LlmCall; content?: CallContent | undefined; captured: boolean },
    finish: () => void,
  ): boolean {
    if (this.#untracked) return false;
    if (!this.ended) this.#settled = true;
    // A model or provider that is not a string is dropped, not thrown on; the call still counts.
    const text = (v: unknown): string | null | undefined =>
      typeof v === 'string' || v === null ? v : undefined;
    let call: LlmCall = { ...input, model: text(input.model), provider: text(input.provider) };
    call = {
      ...call,
      provider: routedProvider(call.provider, call.model),
      requestedModel: routedModel(text(call.requestedModel), call.model),
      finishReason: text(stripBinary(call.finishReason)) ?? undefined,
    };
    completion.call = call;
    if (this.ended) {
      debug('call reported after interaction ended', this.id);
      return false;
    }
    this.integration ??= call.integration;
    const fromSpan = isSpanIntegration(call.integration);
    const endedAt = call.endedAt ?? Date.now();
    const startedAt = Math.min(call.startedAt ?? endedAt, endedAt);
    let responseKey: string | undefined;
    let retained: RecordedCall | undefined;
    if (call.responseId) {
      // Response IDs are unique per provider only.
      const key = JSON.stringify([call.provider ?? '', call.responseId]);
      const earlier = this.#seen.get(key);
      if (this.#seen.has(key)) {
        // Repeated reports need no hook call, unless they can enrich the retained report.
        if (!earlier) return false;
        const details = currentCallDetails();
        const enriches =
          (call.agentName !== undefined && earlier.agentName === undefined) ||
          ((nonEmpty(call.callPurpose) ?? nonEmpty(details?.callPurpose)) !== undefined &&
            earlier.callPurpose === undefined) ||
          (typeof (call.fallbackUsed ?? details?.fallbackUsed) === 'boolean' &&
            (call.fallbackUsed ?? details?.fallbackUsed) !== earlier.fallbackUsed) ||
          (typeof (call.byok ?? details?.byok) === 'boolean' &&
            (call.byok ?? details?.byok) !== earlier.byok);
        if (!(earlier.fromSpan !== fromSpan && !earlier.matched) && !enriches) {
          if (call.agentName && !earlier.agentName) earlier.agentName = call.agentName;
          return false;
        }
        retained = earlier;
      }
      responseKey = key;
    }
    retained ??= this.#twin(call, fromSpan, startedAt, endedAt);
    const inputTokens = count(call.inputTokens);
    const outputTokens = count(call.outputTokens);
    // Unknown stays absent; a reported 0 is kept. Never more than output, which already holds it,
    // unless output is 0: a call with reasoning has output, so 0 means its total is unknown.
    const reasoningTokens =
      call.reasoningTokens == null
        ? undefined
        : outputTokens > 0
          ? Math.min(count(call.reasoningTokens), outputTokens)
          : count(call.reasoningTokens);
    const cachedInputTokens = count(call.cachedInputTokens);
    const cacheWriteTokens = count(call.cacheWriteTokens);
    const cacheWrite1hTokens = Math.min(count(call.cacheWrite1hTokens), cacheWriteTokens);
    const serviceTier = normalizeServiceTier(call.provider, call.serviceTier);
    const serverToolCalls: Record<string, number> = {};
    for (const [kind, n] of Object.entries(call.serverToolCalls ?? {}))
      if (count(n)) serverToolCalls[kind] = count(n);
    const serverToolCallCount = Object.values(serverToolCalls).reduce((a, n) => a + n, 0);
    // An invalid framework cost is ignored, so registered prices can apply instead.
    let costUsd = creditsOf(call.costUsd);
    const costExplicit = costUsd !== undefined;
    let costSource: CostSource | undefined = costExplicit ? 'reported' : undefined;
    let serverToolCostUsd: number | undefined;
    // Failed calls keep reported amounts, but never estimates from usage.
    if (!call.errorType && costUsd === undefined && call.usageKnown !== false) {
      const priced = priceCall(
        call.provider,
        call.model,
        inputTokens,
        outputTokens,
        cachedInputTokens,
        cacheWriteTokens,
        cacheWrite1hTokens,
        { serviceTier, serverToolCalls },
      );
      costUsd = priced?.costUsd;
      costSource = priced?.source;
      serverToolCostUsd = priced?.serverToolCostUsd;
    }
    const callCount = Math.max(count(call.callCount), 1);
    // Masked here, so an event never holds unmasked content; sent and dropped with the call event.
    let outputText: string | undefined;
    const callContent =
      this.capturesCallContent ||
      (currentCallDetails()?.wrapperSpan && this.capturesWrapperContent);
    const capturedContent =
      this.keepsText ||
      this.capture.answerText ||
      callContent ||
      (this.capturesSpanContent && currentCallDetails()?.captureResolved !== undefined)
        ? captureCallContent(
            {
              // Answer text alone has no reader for messages or tool calls: they are not resolved.
              ...(callContent
                ? {
                    inputMessages: call.inputMessages ?? currentCallDetails()?.inputMessages,
                    outputToolCalls: call.outputToolCalls,
                  }
                : {}),
              outputText: call.outputText,
            },
            (resolved, resolve) => {
              currentCallDetails()?.captureResolved?.(resolve);
              outputText =
                typeof resolved.outputText === 'string' ? resolved.outputText : undefined;
            },
            currentCallDetails()?.capturedValues,
          )
        : undefined;
    const content = callContent ? capturedContent : undefined;
    completion.content = content;
    completion.captured = true;
    if (this.ended) return false;
    // A repeat that enriches a retained report is priced from the merged report.
    const callPurpose =
      retained?.callPurpose ??
      nonEmpty(call.callPurpose) ??
      nonEmpty(currentCallDetails()?.callPurpose);
    const flag = (v: unknown, fallback: unknown) =>
      typeof v === 'boolean' ? v : typeof fallback === 'boolean' ? fallback : undefined;
    const twinFlags = retained !== undefined && retained.fromSpan !== fromSpan && !retained.matched;
    const incomingFallback = flag(call.fallbackUsed, currentCallDetails()?.fallbackUsed);
    const incomingByok = flag(call.byok, currentCallDetails()?.byok);
    const fallbackUsed = twinFlags
      ? (retained?.fallbackUsed ?? incomingFallback)
      : (incomingFallback ?? retained?.fallbackUsed);
    const byok = twinFlags ? (retained?.byok ?? incomingByok) : (incomingByok ?? retained?.byok);
    const agentName = retained?.agentName ?? call.agentName;
    // Credits follow the cost rules: reported amounts survive; the hook requires success.
    let credits = creditsOf(call.credits);
    const creditsFn = state.config.credits;
    // A repeat enriching a retained report is priced from the retained usage, cost and status.
    // A wrapper (or known usage over unknown) replacing a span twin is priced from itself.
    const replacesTwin =
      retained !== undefined &&
      retained.fromSpan !== fromSpan &&
      !retained.matched &&
      call.usageKnown !== false &&
      !call.errorType &&
      (!fromSpan || (!retained.usageKnown && !retained.errorType));
    const own = {
      provider: call.provider,
      model: call.model,
      rawModel: call.model,
      inputTokens,
      outputTokens,
      reasoningTokens,
      cachedInputTokens,
      cacheWriteTokens,
      serviceTier,
      costUsd,
      costSource,
      callCount,
      errorType: call.errorType,
      usageKnown: call.usageKnown !== false,
    };
    const basis = (replacesTwin ? undefined : retained) ?? own;
    const repeat = retained !== undefined && (retained.fromSpan === fromSpan || retained.matched);
    if (repeat && basis.errorType === 'cancelled') credits = undefined;
    let creditsExplicit = credits !== undefined;
    if (credits === undefined && basis.errorType && retained?.creditsExplicit) {
      credits = retained.credits;
      if (repeat) creditsExplicit = true;
    }
    // A hook that pauses detaches a live twin into the closed segment; this report is then a new call.
    const liveTwin =
      responseKey !== undefined &&
      retained !== undefined &&
      this.#seen.get(responseKey) === retained &&
      retained.fromSpan !== fromSpan &&
      !retained.matched;
    const eligibleTwinPricing = (span: boolean, report: typeof basis) =>
      span
        ? report.costSource === 'reported'
        : report.costSource !== 'reported' && report.usageKnown && !report.errorType;
    const pricingFromSpan = responseKey ? this.#twinPricingByResponse.get(responseKey) : undefined;
    const overlappingPricing =
      !retained &&
      pricingFromSpan !== undefined &&
      pricingFromSpan !== fromSpan &&
      eligibleTwinPricing(fromSpan, own);
    const pricingKey =
      !retained && pricingFromSpan === undefined && eligibleTwinPricing(fromSpan, own)
        ? responseKey
        : undefined;
    const hook =
      credits === undefined &&
      !overlappingPricing &&
      !retained?.pricingActive &&
      (replacesTwin || !retained?.creditsExplicit)
        ? creditsFn
        : undefined;
    const merged = { agentName, callPurpose, fallbackUsed, byok };

    // Publish the enrichment before invoking user code so nested repeats price all metadata.
    if (repeat && retained) {
      const named = !nonEmpty(retained.agentName);
      Object.assign(retained, merged);
      if (named && nonEmpty(retained.agentName)) this.#restampCall(retained);
      retained.pricingRevision = (retained.pricingRevision ?? 0) + 1;
    }

    // The latest attempt's basis, even on failure, supersedes stale credits from a twin's hook.
    let attempted:
      { b: typeof basis; meta: typeof merged; reportedCost: number | undefined } | undefined;
    const usageOf = (b: typeof basis) => ({
      provider: b.provider,
      model: b.rawModel ?? b.model,
      inputTokens: b.inputTokens,
      outputTokens: b.outputTokens,
      reasoningTokens: b.reasoningTokens,
      cachedInputTokens: b.cachedInputTokens,
      cacheWriteTokens: b.cacheWriteTokens,
      serviceTier: b.serviceTier,
    });
    const price = (b: typeof basis, calls: number): number | undefined => {
      if (!hook || b.errorType || !b.usageKnown || (!repeat && call.errorType)) return undefined;
      let meta = merged;
      let retryInput: CreditCall | undefined;
      for (let attempt = 0; attempt < 3; attempt++) {
        if (b.errorType || !b.usageKnown) return undefined;
        if (retained?.creditsExplicit && !replacesTwin) return retained.credits;
        const version = retained?.pricingRevision;
        if (retained) {
          retained.pricingActive = true;
          if (repeat) retained.credits = undefined;
        }
        try {
          const other = b === own ? retained : own;
          const twinCost =
            twinFlags &&
            !retained?.matched &&
            b.costSource !== 'reported' &&
            other?.costSource === 'reported'
              ? other.costUsd
              : undefined;
          const source = twinCost === undefined ? b.costSource : 'reported';
          const initialInput: CreditCall = {
            ...usageOf(b),
            costUsd: twinCost ?? b.costUsd,
            ...(source && { costSource: source }),
            callCount: calls,
            ...meta,
          };
          const sent = retryInput ?? initialInput;
          attempted = {
            b,
            meta,
            reportedCost: sent.costSource === 'reported' ? sent.costUsd : undefined,
          };
          const raw = withCallDetails({ ...currentCallDetails(), wrapperSpan: undefined }, () =>
            hook({ ...sent }),
          );
          if (raw != null && creditsOf(raw) === undefined)
            throw new TypeError(
              'credits must return a finite non-negative number, null or undefined',
            );
          if (pricingKey) {
            const twin = this.#seen.get(pricingKey);
            let currentInput = initialInput;
            if (
              twin &&
              twin.fromSpan !== fromSpan &&
              !twin.matched &&
              eligibleTwinPricing(twin.fromSpan, twin)
            ) {
              if (twin.creditsExplicit) {
                creditsExplicit = true;
                return twin.credits;
              }
              currentInput = {
                ...initialInput,
                ...(fromSpan ? usageOf(twin) : undefined),
                costUsd: fromSpan ? costUsd : twin.costUsd,
                costSource: 'reported',
                callCount: Math.max(calls, twin.callCount),
                agentName: twin.agentName ?? initialInput.agentName,
                callPurpose: twin.callPurpose ?? initialInput.callPurpose,
                fallbackUsed: twin.fallbackUsed ?? initialInput.fallbackUsed,
                byok: twin.byok ?? initialInput.byok,
              };
            }
            if (
              currentInput !== sent &&
              (Object.keys({ ...sent, ...currentInput }) as Array<keyof CreditCall>).some(
                (key) => currentInput[key] !== sent[key],
              )
            ) {
              retryInput = currentInput;
              continue;
            }
          }
          if (version === retained?.pricingRevision) return creditsOf(raw);
          // Rebuild the prospective final basis; a nested result may use discarded usage.
          if (retained) {
            b = replacesTwin && !retained.matched ? own : retained;
            calls = repeat ? b.callCount : Math.max(b.callCount, callCount, retained.callCount);
            meta = {
              agentName: retained.agentName ?? merged.agentName,
              callPurpose: retained.callPurpose ?? merged.callPurpose,
              fallbackUsed: retained.fallbackUsed ?? merged.fallbackUsed,
              byok: retained.byok ?? merged.byok,
            };
          }
        } catch (err) {
          reportError('user_callback', 'credits', err);
          return undefined;
        } finally {
          if (retained) retained.pricingActive = false;
        }
      }
      reportError(
        'credits_unstable',
        'credits',
        new Error('pricing basis changed during three credits attempts'),
      );
      return undefined;
    };
    const pricedCalls = repeat
      ? basis.callCount
      : Math.max(basis.callCount, callCount, retained?.callCount ?? 1);
    if (hook) {
      if (pricingKey) this.#twinPricingByResponse.set(pricingKey, fromSpan);
      try {
        credits = price(basis, pricedCalls);
      } finally {
        if (pricingKey) {
          this.#twinPricingByResponse.delete(pricingKey);
          const twin = this.#seen.get(pricingKey);
          if (twin?.pricingActive) twin.pricingActive = false;
        }
      }
    }
    if (this.ended) return false;
    // A retained key (restored from a snapshot) has no record to merge into.
    if (responseKey && this.#seen.has(responseKey) && !this.#seen.get(responseKey) && !liveTwin)
      return false;
    const recordedWhilePaused = this.#pausedAt !== undefined;
    this.resume();
    const timed =
      typeof call.startedAt === 'number' &&
      Number.isFinite(call.startedAt) &&
      Number.isFinite(endedAt - startedAt);
    const firstTokenAt = call.firstTokenAt ?? currentCallDetails()?.firstTokenAt;
    const recorded: RecordedCall = {
      spanSource: call.spanSource,
      answerText: this.keepsText || this.capture.answerText ? outputText : undefined,
      provider: call.provider,
      model: call.model ? canonicalModel(call.model) : call.model,
      rawModel: call.model,
      requestedModel: call.requestedModel ?? undefined,
      callCount,
      errorCount: Math.min(count(call.errorCount ?? (call.errorType ? callCount : 0)), callCount),
      inputTokens,
      outputTokens,
      reasoningTokens,
      cachedInputTokens,
      cacheWriteTokens,
      cacheWrite1hTokens,
      serviceTier,
      serverToolCallCount,
      serverToolCostUsd,
      costUsd,
      costExplicit: costUsd === undefined ? undefined : costExplicit,
      costSource: costUsd === undefined ? undefined : costSource,
      credits,
      creditsExplicit,
      ...(attempted?.meta ?? merged),
      latencyMs: timed ? Math.round(endedAt - startedAt) : undefined,
      timeToFirstTokenMs:
        timed &&
        typeof firstTokenAt === 'number' &&
        Number.isFinite(firstTokenAt) &&
        firstTokenAt >= startedAt &&
        firstTokenAt <= endedAt
          ? Math.round(firstTokenAt - startedAt)
          : undefined,
      finishReason: call.finishReason,
      errorType: call.errorType,
      responseId: call.responseId,
      usageKnown: call.usageKnown !== false,
      fromSpan,
      pricingActive: overlappingPricing || undefined,
      startedAt,
      endedAt,
      matched: false,
      content,
      spanId: currentCallDetails()?.wrapperSpan?.spanId,
    };
    // The answer's first token, as a wrapper marks it. A failed attempt's is not the answer's, nor is
    // one recorded while paused, nor one before the call's own start (clamped when it ends first).
    const answerFirstTokenAt =
      recorded.timeToFirstTokenMs !== undefined &&
      !call.errorType &&
      !recordedWhilePaused &&
      typeof firstTokenAt === 'number' &&
      firstTokenAt >= (call.startedAt ?? Infinity)
        ? firstTokenAt
        : undefined;
    if (this.#pausedAt === undefined && !call.errorType) {
      if (fromSpan && this.capture.answerText) {
        this.#spanResponseText = outputText;
        this.#spanResponseSource = recorded;
      }
      if (this.keepsText && outputText !== undefined && outputText !== '') {
        this.#answer = outputText;
        this.#answerSource = recorded;
      }
    }
    if (responseKey) {
      const earlier = this.#seen.get(responseKey);
      if (earlier) {
        this.#holdFirstToken(earlier, answerFirstTokenAt);
        if (earlier.fromSpan !== fromSpan && !earlier.matched) {
          this.#mergeTwin(earlier, recorded, attempted?.reportedCost);
          return !fromSpan;
        } else {
          const repriced =
            (earlier.agentName === undefined && recorded.agentName !== undefined) ||
            (earlier.callPurpose === undefined && recorded.callPurpose !== undefined) ||
            (earlier.byok === undefined && recorded.byok !== undefined) ||
            (earlier.fallbackUsed === undefined && recorded.fallbackUsed !== undefined);
          if (!nonEmpty(earlier.agentName) && nonEmpty(recorded.agentName)) {
            earlier.agentName = recorded.agentName;
            this.#restampCall(earlier);
          }
          earlier.callPurpose ??= recorded.callPurpose;
          // A repeat published its flags before user code; do not restore stale flags after reentry.
          if (!repeat && !(earlier === retained && earlier.matched)) {
            earlier.fallbackUsed = recorded.fallbackUsed ?? earlier.fallbackUsed;
            earlier.byok = recorded.byok ?? earlier.byok;
          }
          if (!earlier.creditsExplicit) {
            earlier.credits =
              repeat || repriced || (hook && attempted?.b === earlier)
                ? recorded.credits
                : (earlier.credits ?? recorded.credits);
            earlier.creditsExplicit = recorded.creditsExplicit;
          }
        }
        if (this.paused) return false;
        this.#emitReadyCalls();
        return false;
      }
    }
    // The credit hook may have recorded (or matched) a twin, so select it after re-entry.
    const twin = this.#twin(call, fromSpan, startedAt, endedAt);
    if (twin) {
      this.#holdFirstToken(twin, answerFirstTokenAt);
      this.#mergeTwin(twin, recorded, attempted?.reportedCost);
      return !fromSpan;
    }
    this.#callCount++;
    recorded.reportSequence = this.#callCount;
    this.#writes++;
    this.#stampCall(recorded);
    recorded.callIndex = this.#callSeq + 1;
    this.#callSeq += callCount;
    this.#noteCallOutcome(recorded);
    // Reserve admission before calling the transport: track() can reenter recordCall().
    if (responseKey) this.#admitSeen(responseKey, recorded);
    const max = state.config.limits.maxCallsPerInteraction;
    if (this.#calls.length < max) this.#calls.push(recorded);
    else {
      // Calls past the cap only keep totals: no content.
      recorded.content = undefined;
      recorded.answerText = undefined;
      recorded.spanId = undefined;
      this.#fold(recorded, max);
    }
    this.#holdFirstToken(recorded, answerFirstTokenAt);
    if (state.config.emitLlmCalls) {
      recorded.callEventPending = true;
      // Folded reports wait behind the same barrier, with bounded grouped event totals.
      if (this.#calls.at(-1) !== recorded) {
        const key = breakdownKey(recorded);
        const pending = this.#pendingOverflowCalls.get(key);
        if (pending) foldCall(pending, recorded);
        else
          this.#pendingOverflowCalls.set(key, {
            ...recorded,
            spanSource: undefined,
            answerText: undefined,
            // Seeded as in #fold: a later priced report must not hide this one's unknown cost.
            overflow: {
              ok: !recorded.errorType,
              unpricedOk: !recorded.errorType && recorded.costUsd === undefined,
              unpricedServerTools:
                recorded.serverToolCallCount > 0 && recorded.serverToolCostUsd === undefined,
              uncreditedOk: !recorded.errorType && recorded.credits === undefined,
            },
          });
      }
      // All usage and pending product events are admitted before transport can reenter.
      finish();
      this.#emitReadyCalls();
      this.#flush();
    } else {
      finish();
      this.#flush();
    }
    return true;
  }

  /**
   * A stored call holds its first token until the answer is built: a later report of the same call
   * can still fail it. One not stored (folded or filtered) keeps its outcome, so it marks now.
   */
  #holdFirstToken(call: RecordedCall, at: number | undefined): void {
    // One before the segment start is not the answer's (as in `firstTokenAt`).
    if (at === undefined || at < this.#startedAt) return;
    if (this.#calls.includes(call))
      call.answerFirstTokenAt = Math.min(call.answerFirstTokenAt ?? at, at);
    else this.firstTokenAt(at, 1);
  }

  #mergeTwin(
    kept: RecordedCall,
    later: RecordedCall,
    attemptedReportedCost: number | undefined,
  ): void {
    if (this.#answerSource === later) this.#answerSource = kept;
    if (this.#spanResponseSource === later) this.#spanResponseSource = kept;
    // A twin that stands for more calls takes more places in `call_index`.
    this.#callSeq += Math.max(0, later.callCount - kept.callCount);
    kept.pricingRevision = (kept.pricingRevision ?? 0) + 1;
    const named = !nonEmpty(kept.agentName);
    mergeTwin(kept, later, attemptedReportedCost);
    if (named && nonEmpty(kept.agentName)) this.#restampCall(kept);
    // Without advancing the count, replace a generic app hint with the latest specific error hint.
    if (
      kept === this.#last &&
      this.#outcome?.errorType === 'app_error' &&
      (kept.errorType || this.#finishError(kept))
    )
      this.#outcome = undefined;
    this.#noteCallOutcome(
      kept,
      kept.reportSequence !== undefined ? kept.reportSequence - 1 : this.#calls.indexOf(kept),
    );
    if (kept.responseId)
      this.#admitSeen(JSON.stringify([kept.provider ?? '', kept.responseId]), kept);
    this.#emitReadyCalls();
  }

  /** Reconcile outcomes at the call's first report position, including older merged twins. */
  #noteCallOutcome(call: RecordedCall, seq = this.#callCount - 1): void {
    const latest = seq === this.#callCount - 1;
    if (latest) this.#last = call;
    if (!call.errorType) {
      if (!this.#lastOk || seq >= this.#lastOk.seq) this.#lastOk = { call, seq };
      return;
    }
    if (this.#lastOk?.call === call) {
      this.#lastOk = undefined;
      for (let n = this.#calls.length - 1; n >= 0; n--) {
        const prior = this.#calls[n];
        if (prior && prior !== call && !prior.errorType) {
          this.#lastOk = { call: prior, seq: n };
          break;
        }
      }
    }
    // A failure learned after a success must remain unresolved for tasks.
    if (latest && this.#lastOk) this.#lastOk.seq = Math.min(this.#lastOk.seq, this.#callCount - 2);
  }

  /** A model call by an agent settles the wait on that agent's earlier tool calls. */
  #stampCall(call: RecordedCall): void {
    this.#lastAgent = nonEmpty(call.agentName) ?? '';
    call.order = ++this.#order;
    this.#agentCalls.set(this.#lastAgent, call.order);
  }

  /**
   * Move an agentless call's stamp and associated tools to the agent named by a merge.
   */
  #restampCall(call: RecordedCall): void {
    const agent = nonEmpty(call.agentName);
    // A folded call keeps only totals, under the agent it was folded with.
    if (agent === undefined || call.order === undefined || !this.#calls.includes(call)) return;
    if (this.#agentCalls.get(this.#lastAgent) === call.order) this.#lastAgent = agent;
    const agentless = this.#allCalls().filter((c) => !nonEmpty(c.agentName));
    const latest = Math.max(0, ...agentless.map((c) => c.order ?? 0));
    if (latest) this.#agentCalls.set('', latest);
    else this.#agentCalls.delete('');
    this.#agentCalls.set(agent, Math.max(this.#agentCalls.get(agent) ?? 0, call.order));
    for (const tool of this.#tools) if (tool.keyCall === call.order) tool.agentKey = agent;
    // A tick of its own: a pause in progress settles its tool events again.
    this.#order++;
    this.#writes++;
  }

  #admitSeen(key: string, call: RecordedCall): void {
    const max = state.config.limits.maxCallsPerInteraction;
    // Keys from completed segments yield to the current segment's, oldest first.
    if (this.#seen.size >= max)
      for (const [oldKey, kept] of this.#seen) {
        if (kept === undefined) this.#seen.delete(oldKey);
        if (this.#seen.size < max) break;
      }
    if (this.#seen.size < max || this.#seen.has(key)) this.#seen.set(key, call);
  }

  #emitPendingCall(call: RecordedCall): void {
    if (!call.callEventPending) return;
    call.callEventPending = false;
    call.callEventEmitted = true;
    safe(() => {
      const props = this.#callEvent(call);
      call.content = undefined;
      this.#send('ai_llm_response_received', () => props);
    });
  }

  /** @internal Keep ancestry through non-model spans, without retaining spans themselves. */
  recordSpanAncestry(traceId: string, spanId: string, parentSpanId?: string): void {
    if (!this.ended) this.#spanParents.set(`${traceId}:${spanId}`, parentSpanId);
  }

  /** Resolve non-model bridges before counting or serializing pending calls. */
  #completeSpanAncestry(): void {
    const calls = this.#calls;
    const parents = new Map(this.#spanParents);
    for (const call of calls) {
      const s = call.spanSource;
      if (s) parents.set(`${s.traceId}:${s.spanId}`, s.parentSpanId);
    }
    for (const call of calls) {
      const s = call.spanSource;
      if (!s) continue;
      const ancestors = new Set(s.ancestors);
      const visited = new Set<string>([s.spanId]);
      let parent = s.parentSpanId;
      while (parent && !visited.has(parent)) {
        ancestors.add(parent);
        visited.add(parent);
        // Map.get alone cannot distinguish a known root from an evicted/unknown edge.
        if (!parents.has(`${s.traceId}:${parent}`)) break;
        parent = parents.get(`${s.traceId}:${parent}`);
      }
      s.ancestors = [...ancestors];
      s.ancestorsComplete = s.ancestorsComplete === true || parent === undefined;
    }
  }

  /** Idempotent segment filtering; retain answer/ancestry evidence until capture finishes. */
  #filterSpanCalls(): void {
    this.#completeSpanAncestry();
    const calls = this.#calls;
    const skipped = skippedSpanCalls(calls, Date.now());
    if (!skipped.size) return;
    const before = [...calls];
    const removedBefore = (n: number): number =>
      before.slice(0, n).filter((c) => skipped.has(c)).length;
    if (this.#primary) this.#primary.calls -= removedBefore(this.#primary.calls);
    if (this.#outcome) this.#outcome.calls -= removedBefore(this.#outcome.calls);
    const removed = [...skipped].reduce((n, c) => n + c.callCount, 0);
    this.#callSeq -= removed;
    this.#callCount -= skipped.size;
    calls.length = 0;
    calls.push(...before.filter((c) => !skipped.has(c)));
    // Filtered reports must not end an approval wait. Keep the original order of surviving
    // calls (including folded calls), so a genuine later model call still settles its tools.
    this.#agentCalls.clear();
    this.#lastAgent = '';
    let latestOrder = 0;
    for (const call of this.#allCalls()) {
      const agent = nonEmpty(call.agentName) ?? '';
      const order = call.order ?? 0;
      this.#agentCalls.set(agent, Math.max(this.#agentCalls.get(agent) ?? 0, order));
      if (order > latestOrder) {
        latestOrder = order;
        this.#lastAgent = agent;
      }
    }
    for (const call of this.#calls)
      if (call.reportSequence !== undefined)
        call.reportSequence -= removedBefore(call.reportSequence);
    let index = before[0]?.callIndex ?? 1;
    for (const call of this.#calls) {
      // Preserve published indices; unpublished calls close the gaps left by skipped calls.
      if (!call.callEventEmitted) call.callIndex = index;
      index = (call.callIndex ?? index) + call.callCount;
    }
    if (this.#last && skipped.has(this.#last)) this.#last = this.#calls.at(-1);
    if (this.#lastOk) {
      if (skipped.has(this.#lastOk.call)) {
        this.#lastOk = undefined;
        for (const [seq, call] of this.#calls.entries()) {
          if (!call.errorType) this.#lastOk = { call, seq };
        }
      } else this.#lastOk.seq -= removedBefore(this.#lastOk.seq + 1);
    }
    for (const call of this.#pendingOverflowCalls.values()) {
      if (!call.callEventEmitted && call.callIndex) call.callIndex -= removed;
    }
    // Immediate span recording may have selected a redundant parent's answer.
    if (this.#spanResponseSource && skipped.has(this.#spanResponseSource)) {
      const keptSpan = this.#calls.findLast((c) => c.spanSource && !c.errorType);
      this.#spanResponseText = this.capture.answerText ? keptSpan?.answerText : undefined;
      this.#spanResponseSource = keptSpan;
    }
    if (this.#answerSource && skipped.has(this.#answerSource)) {
      const keptAnswer = this.#calls.findLast((c) => !c.errorType && c.answerText);
      this.#answer = keptAnswer?.answerText;
      this.#answerSource = keptAnswer;
    }
    for (const call of before) {
      if (skipped.has(call)) {
        call.answerFiltered = true;
        call.answerText = undefined;
        call.content = undefined;
        call.callEventPending = false;
      }
    }
  }

  #emitPendingCalls(): void {
    // Calls recorded during delivery wait for the next span filter.
    for (const call of [...this.#calls]) this.#emitPendingCall(call);
    this.#emitOverflowCalls();
  }

  #emitOverflowCalls(): void {
    const pending = [...this.#pendingOverflowCalls.values()];
    this.#pendingOverflowCalls.clear();
    for (const call of pending) this.#emitPendingCall(call);
  }

  #emitReadyCalls(): void {
    for (const call of this.#calls) {
      if (call.pricingActive) return;
      if (
        call.callEventPending &&
        !call.matched &&
        (call.fromSpan || !call.usageKnown) &&
        call.latencyMs !== undefined
      )
        return;
      this.#emitPendingCall(call);
    }
    this.#emitOverflowCalls();
  }

  /** A call past `maxCallsPerInteraction`: only its totals are kept, in its breakdown group. */
  #fold(call: RecordedCall, max: number): void {
    if (this.#underCap()) this.#capReached(max);
    const key = breakdownKey(call);
    const folded = this.#overflow.get(key);
    if (folded) {
      foldCall(folded, call);
      folded.order = call.order;
    } else {
      const first: RecordedCall = {
        ...call,
        matched: true,
        spanSource: undefined,
        answerText: undefined,
      };
      first.overflow = {
        ok: !call.errorType,
        unpricedOk: !call.errorType && call.costUsd === undefined,
        unpricedServerTools: call.serverToolCallCount > 0 && call.serverToolCostUsd === undefined,
        uncreditedOk: !call.errorType && call.credits === undefined,
      };
      this.#overflow.set(key, first);
    }
  }

  #capReached(max: number): void {
    this.#pendingCap = max;
  }

  // Publish usage before onError can pause or end this interaction.
  #reportCap(): void {
    const max = this.#pendingCap;
    this.#pendingCap = undefined;
    if (max === undefined) return;
    reportError(
      'limit_reached',
      'maxCallsPerInteraction',
      new RudderStackAiError(
        `an interaction recorded more than limits.maxCallsPerInteraction (${String(max)}) calls; only its totals grow`,
      ),
    );
  }

  /**
   * Counts tool calls the model made. With provider tool-call IDs, a call already counted
   * under the same ID (by a provider wrapper and then a framework callback) is not counted
   * again, but its name and outcome fill in; `n` is used when no IDs are given.
   */
  recordToolCall(n = 1, toolCalls?: ReadonlyArray<string | null | undefined | ToolCall>): void {
    return this.#callback(() => {
      safe(() => this.#recordToolCall(n, toolCalls), 'recordToolCall');
      this.#reportCap();
    });
  }

  #recordToolCall(
    n: number,
    toolCalls?: ReadonlyArray<string | null | undefined | ToolCall>,
  ): void {
    if (this.#untracked || (toolCalls ? toolCalls.length === 0 : count(n) === 0)) return;
    if (!toolCalls) {
      this.resume();
      const calls = count(n);
      const tool = emptyTool(calls);
      if (calls && !this.#addTool(tool)) this.#foldTool(tool);
      return;
    }
    const capturedValues = new WeakMap<object, unknown>();
    captureValue(
      undefined,
      (_unused, resolve, size) => {
        for (const item of toolCalls) {
          const call: ToolCall = item !== null && typeof item === 'object' ? item : { id: item };
          const id = nonEmpty(call.id);
          // An earlier item's callback may have paused the run.
          this.resume();
          // Counted by an earlier segment: no record or event, but the run still resumes.
          if (id && !this.#toolsById.has(id) && this.#countedToolIds.has(id)) continue;
          const rawName = nonEmpty(call.name);
          const normalized = normalizeTool(rawName, nonEmpty(call.mcpServer));
          let tool = id ? this.#toolsById.get(id) : undefined;
          // An id-less tool span is the execution of a call an adapter already counted.
          // A side that does not know the agent or parent still matches (wrappers rarely know them).
          if (!tool && !id && call.span) {
            const agentName = nonEmpty(call.agentName);
            const parentTool = nonEmpty(call.parentTool);
            tool = this.#tools.find(
              (t) =>
                t.name === normalized.name &&
                t.mcpServer === normalized.mcpServer &&
                (!agentName || !t.agentName || t.agentName === agentName) &&
                (!parentTool || !t.parentTool || t.parentTool === parentTool) &&
                !t.settled &&
                !t.spanMatched,
            );
          }
          if (call.span && tool) tool.spanMatched = true;
          const ran =
            call.span === true || typeof call.error === 'boolean' || call.result !== undefined;
          const candidate =
            call.structuredCandidate === true ||
            (rawName !== undefined && rawName === currentCallDetails()?.forcedToolName);
          if (tool?.capped) {
            // Counted when it was recorded; past the cap it keeps its outcome but sends no event.
            mergeToolOutcome(tool, call);
            if (ran) tool.settled = true;
            continue;
          }
          const folded = !tool && id ? this.#foldedById.get(id) : undefined;
          if (folded) {
            // Folded when first recorded: not counted again, its outcome joins its identity.
            foldOutcome(folded, call);
            continue;
          }
          if (!tool) {
            tool = emptyTool();
            const mayWait = id !== undefined && !call.localId && !ran && !candidate;
            if (!this.#addTool(tool, call.agentName, mayWait)) {
              // Past the cap: counted in its identity with its outcome, without an event (as Python and Go).
              tool.name = normalized.name;
              tool.mcpServer = normalized.mcpServer;
              tool.parentTool = nonEmpty(call.parentTool);
              tool.agentName = nonEmpty(call.agentName);
              const entry: FoldedCall = {
                group: this.#foldTool(tool),
                error: undefined,
                measured: false,
              };
              // Routed before its outcome is read, so a report from one of its getters finds it.
              if (id) this.#routeFolded(id, entry);
              foldOutcome(entry, call);
              continue;
            }
            if (id) this.#toolsById.set(id, tool);
          }
          if (id && !call.localId) tool.id ??= id;
          if (candidate) tool.structuredCandidate = true;
          if (call.span || call.result !== undefined) tool.resultSeen = true;
          tool.rawName ??= rawName;
          tool.name ??= normalized.name;
          tool.mcpServer ??= normalized.mcpServer;
          tool.parentTool ??= nonEmpty(call.parentTool);
          tool.agentName ??= nonEmpty(call.agentName);
          const ruled = state.config.toolRules.has(tool.rawName ?? tool.name ?? '');
          // A span captures only the attributes it keeps; only rules need the call's own values.
          const spans =
            this.capturesSpanContent && currentCallDetails()?.captureResolved !== undefined;
          tool.capturedValues ??= capturedValues;
          if (tool.args === undefined) {
            if (ruled && !Object.hasOwn(call, 'capturedArgs')) resolve(call.args);
            // Rules get the app's original objects until the call settles, as before this series.
            if (ruled) tool.args = call.args;
          }
          if (ruled && tool.result === undefined && call.result !== undefined) {
            resolve(call.result);
            tool.resultSize = size(call.result, true);
          }
          if (ruled || spans) currentCallDetails()?.captureResolved?.(resolve);
          mergeToolResult(tool, call);
          this.#toolEvent(tool, false, resolve);
        }
      },
      [],
      capturedValues,
    );
  }

  /**
   * Fold tools past the cap and return `false`; retain up to another cap of approval-waiting
   * tools so a pause can carry them without double-counting.
   */
  #addTool(tool: RecordedTool, agentName?: string, mayWait = false): boolean {
    const max = state.config.limits.maxCallsPerInteraction;
    const capped = this.#tools.length >= max;
    if (capped && this.#underCap()) this.#capReached(max);
    if (capped && !(mayWait && this.#tools.length < 2 * max)) return false;
    // Wrappers record a call's tools right after it, so those take that call's agent.
    tool.agentKey = nonEmpty(agentName) ?? this.#lastAgent;
    if (!nonEmpty(agentName)) tool.keyCall = this.#agentCalls.get(this.#lastAgent);
    tool.order = ++this.#order;
    if (capped) tool.capped = true;
    this.#tools.push(tool);
    this.#writes++;
    return true;
  }

  /** Remembers a counted tool ID, dropping the oldest past the cap. */
  #countToolId(id: string | undefined): void {
    if (!id || this.#countedToolIds.has(id)) return;
    this.#countedToolIds.add(id);
    // A loop, so a limit lowered mid-run trims down at the next counted ID.
    for (const oldest of this.#countedToolIds) {
      if (this.#countedToolIds.size <= state.config.limits.maxCallsPerInteraction) break;
      this.#countedToolIds.delete(oldest);
    }
  }

  /** Nothing went past the cap in this segment yet: the first time is reported. */
  #underCap(): boolean {
    return !this.#overflow.size && !this.#toolOverflow.size && !this.#tools.at(-1)?.capped;
  }

  /** A tool call past the cap: counted in its `tool_breakdown` identity, with its outcome. */
  #foldTool(tool: RecordedTool): RecordedTool {
    const key = JSON.stringify(toolIdentity({ ...tool, name: tool.name ?? UNKNOWN_TOOL }));
    let group = this.#toolOverflow.get(key);
    if (group) group.calls += tool.calls;
    else {
      group = { ...tool, fired: true, settled: true, ...NO_OUTCOME };
      this.#toolOverflow.set(key, group);
    }
    foldRecord(group, tool);
    return group;
  }

  /** Routes later reports of a folded call's ID to its group, keeping the newest `maxCallsPerInteraction`. */
  #routeFolded(id: string, call: FoldedCall): void {
    this.#foldedById.set(id, call);
    for (const oldest of this.#foldedById.keys()) {
      if (this.#foldedById.size <= state.config.limits.maxCallsPerInteraction) break;
      this.#foldedById.delete(oldest);
    }
  }

  /** @internal Whether model spans may complete a pending structured-output candidate. */
  get hasStructuredTools(): boolean {
    return this.#tools.some((tool) => tool.structuredCandidate);
  }

  /**
   * Reports how a tool call recorded under `id` went: failed or not, and its measured
   * duration. Results for IDs this interaction never recorded (earlier turns) are ignored.
   * @param name Internal Gemini fallback for a forced candidate whose call and result omit IDs.
   */
  recordToolResult(id: string | null | undefined, result: ToolResult, name?: string): void {
    return this.#callback(() => {
      safe(() => {
        // Gemini permits omitted IDs. Preserve its forced candidate when a named result arrives;
        // ordinary id-less calls retain their existing outcome accounting.
        const tool =
          typeof id === 'string' && id
            ? this.#toolsById.get(id)
            : name
              ? this.#tools.find(
                  (t) => !t.id && t.rawName === name && t.structuredCandidate && !t.settled,
                )
              : undefined;
        if (!result || typeof result !== 'object') return;
        if (!tool) {
          // Folded past the cap when recorded: its outcome joins its identity.
          const folded = typeof id === 'string' && id ? this.#foldedById.get(id) : undefined;
          if (folded) foldOutcome(folded, result);
          return;
        }
        if (tool.capped) {
          // It ran: counted when recorded, with its outcome; no event past the cap.
          mergeToolOutcome(tool, result);
          tool.settled = true;
          return;
        }
        tool.resultSeen = true;
        const ruled = state.config.toolRules.has(tool.rawName ?? tool.name ?? '');
        if (
          tool.result === undefined &&
          result.result !== undefined &&
          (ruled ||
            (this.capturesSpanContent && currentCallDetails()?.captureResolved !== undefined))
        )
          captureValue(
            // A span captures only the attributes it keeps; only rules need the result itself.
            ruled ? result.result : undefined,
            (resolved, resolve, size) => {
              currentCallDetails()?.captureResolved?.(resolve);
              if (ruled) tool.resultSize = size(result.result, true);
              return resolved;
            },
            [],
            (tool.capturedValues ??= new WeakMap()),
          );
        mergeToolResult(tool, result);
        this.#toolEvent(tool);
      }, 'recordToolResult');
    });
  }

  /**
   * For adapters running inside a caller's interaction (e.g. a failed Claude Agent SDK run):
   * sets the status `end()` reports unless a call is recorded afterwards, so the last step decides.
   * A generic `error` / `app_error` marker preserves the current provider failure's status and
   * error type. Specific error types and non-error statuses still override it.
   * @deprecated Internal, removed in 1.0.
   */
  noteOutcome(status: ResponseStatus, errorType?: string): void {
    this.hintOutcome(status, errorType);
  }

  /**
   * Marks the latest call's output as accepted although it stopped at the output token cap, so that
   * cap no longer makes the answer incomplete or turns a later `app_error` into `length`. The call
   * keeps its `finish_reason`. A later call that hits the cap counts again.
   */
  acceptOutput(): void {
    this.#accepted = this.#last;
    // An adapter may have reported the same cap as a hint for this call.
    if (this.#outcome?.errorType === 'length' && this.#outcome.calls === this.#callCount)
      this.#outcome = undefined;
  }

  /** The error type c's finish reason gives the answer; an accepted cap gives none. */
  #finishError(c: RecordedCall): string | undefined {
    const type = FINISH_ERRORS.get(String(c.finishReason));
    return type === 'length' && c === this.#accepted ? undefined : type;
  }

  /** The current failed provider step, unless a later call or explicit outcome replaced it. */
  #providerFailure(): { status: ResponseStatus; errorType: string } | undefined {
    const hint = this.#outcome?.calls === this.#callCount ? this.#outcome : undefined;
    if (hint) {
      if (hint.errorType && hint.errorType !== 'app_error' && hint.status !== 'success')
        return { status: hint.status, errorType: hint.errorType };
    } else {
      const last = this.#last;
      const errorType = last?.errorType ?? (last && this.#finishError(last));
      if (errorType && errorType !== 'app_error')
        return { status: statusForErrorType(errorType), errorType };
    }
    return undefined;
  }

  /**
   * @internal The status `end()` reports unless a call is recorded afterwards; `pauseReason`
   * says what a `paused` run waits for. Generic app errors preserve a current provider failure.
   */
  hintOutcome(status: ResponseStatus, errorType?: string, pauseReason?: PauseReason): void {
    if (status === 'error' && errorType === 'app_error' && this.#providerFailure()) return;
    this.#outcome = { status, errorType, pauseReason, calls: this.#callCount };
  }

  /** @internal The client went away (request closed, stream aborted) before the answer finished. */
  clientDisconnected(): void {
    if (!this.ended) this.#clientDisconnected = true;
  }

  /**
   * Marks the first streamed token (for `time_to_first_token_ms`). The earliest mark wins.
   * @param at When it arrived (epoch ms); defaults to now.
   * @deprecated Internal, removed in 1.0.
   */
  markFirstToken(at?: number): void {
    this.firstTokenAt(at);
  }

  /**
   * @internal Marks the first streamed token (epoch ms, default now); the earliest mark wins, or
   * one more than `slack` ms earlier.
   */
  firstTokenAt(at?: number, slack = 0): void {
    if (this.ended || this.#pausedAt !== undefined) return;
    const mark = at === undefined ? performance.now() : this.#started + (at - this.#startedAt);
    if (mark < this.#started) return;
    if (this.#firstToken === undefined || mark < this.#firstToken - slack) this.#firstToken = mark;
  }

  /**
   * Overrides `primary_model` / `primary_provider` (defaults to the last successful call).
   * @deprecated Internal, removed in 1.0.
   */
  setPrimaryModel(model: string, provider?: string): void {
    this.primaryModel(model, provider);
  }

  /** @internal Overrides the primary model; persistent selections survive later calls. */
  primaryModel(model: string, provider?: string, persistent = false): void {
    if (this.#primary?.persistent && !persistent) return;
    this.#primary = {
      model: canonicalModel(model),
      provider,
      calls: this.#callCount,
      ...(persistent ? { persistent: true } : {}),
    };
  }

  /** A continuation, restored or in process, acts as the run's own saved identity and scope. */
  #savedScope(): ReturnType<typeof state.contextStore.getStore> | undefined {
    if (!this.#resumed && this.#pauseCount === 0) return undefined;
    return this.#scopeCopy();
  }

  /** A copy of the scope that keeps `context` a getter, so copying runs no app code. */
  #scopeCopy(): NonNullable<ReturnType<typeof state.contextStore.getStore>> {
    const copy = Object.defineProperties({}, Object.getOwnPropertyDescriptors(this.#scope));
    return Object.defineProperty(copy, 'analytics', {
      value: this.analytics ?? undefined,
      enumerable: true,
      writable: true,
      configurable: true,
    });
  }

  /** @internal Resolved defaults for a continuation whose async binding predates JSON restore. */
  get savedContext(): NonNullable<ReturnType<typeof state.contextStore.getStore>> {
    return this.#scopeCopy();
  }

  /** @internal Explicit joins always restore the resolved start scope, including absent fields. */
  runJoined<T>(fn: () => T): T {
    return state.contextStore.run(this.#scopeCopy(), () => state.interactionStore.run(this, fn));
  }

  /** Runs `fn` with this interaction active, so model calls inside report into it. */
  run<T>(fn: () => T): T {
    // Explicit child runs keep an enclosing framework span's original owner. Resolve it
    // before installing the child scope, even when upstream start callbacks are delayed.
    if (state.interactionStore.getStore() !== this)
      for (const resolve of [...state.integrationSpanResolvers]) safe(resolve, 'run.framework');
    const scope = this.#savedScope();
    // A new activation token marks this as explicit (a join is not), even for the same interaction.
    const activate = () =>
      state.activationStore.run({}, () => state.interactionStore.run(this, fn));
    if (scope) return state.contextStore.run(scope, activate);
    return aiContext({ agentVersion: this.agentVersion, variant: this.variant }, activate);
  }

  /**
   * For adapters: `fn` runs just before `ai_response_received` is built, e.g. to record an in-flight stream.
   * @deprecated Internal, removed in 1.0.
   */
  onBeforeEnd(fn: () => void): void {
    this.beforeEnd(fn);
  }

  /** End hooks run with no call details: the ender may be inside another call's (a wrapper's sweep). */
  #runBeforeEnd(where: 'end' | 'pause'): void {
    withCallDetails({}, () => {
      for (const fn of this.#beforeEnd.splice(0)) safe(fn, where);
    });
  }

  /** @internal `fn` runs before `ai_response_received` is built; returns a remover. */
  beforeEnd(fn: () => void): () => void {
    if (this.ended) return () => undefined;
    this.#beforeEnd.push(fn);
    return () => {
      const index = this.#beforeEnd.indexOf(fn);
      if (index !== -1) this.#beforeEnd.splice(index, 1);
    };
  }

  /** @internal Whether the interaction stays open until a bound stream finishes. */
  get isBound(): boolean {
    return this.#bound || this.#bindings > 0;
  }

  /** @internal A tracked provider stream opened; call the returned function when it finishes. */
  streamOpened(): () => void {
    this.#openStreams++;
    let done = false;
    return () => {
      if (done) return;
      done = true;
      this.#openStreams--;
      if (this.#endAfterStreams && this.#openStreams === 0) {
        if (!this.paused) this.end();
        else {
          // A pause kept the run open: a resumed segment finalizes normally.
          this.#endAfterStreams = false;
          this.#bound = false;
        }
      }
    };
  }

  /**
   * @internal When tracked streams are still open, keep the interaction open until they finish
   * (the handler returned a stream built on them). Returns whether it was deferred.
   */
  endAfterStreams(): boolean {
    if (this.ended || this.#openStreams === 0) return false;
    this.#bound = true;
    this.#endAfterStreams = true;
    return true;
  }

  /**
   * Keeps the interaction open while the answer streams and ends it when the stream
   * finishes (`cancelled` if the consumer stops early), not when your handler returns.
   * Accepts a `Response` with a body, a web `ReadableStream` or an async iterable and
   * returns the same kind. Reads run with this interaction active.
   */
  bind(source: Response): Response;
  bind<T>(source: ReadableStream<T>): ReadableStream<T>;
  bind<T>(source: AsyncIterable<T>): AsyncGenerator<T, void, undefined>;
  bind<T>(source: Response | ReadableStream<T> | AsyncIterable<T>): unknown {
    if (source instanceof Response) {
      if (!source.body) {
        if (!this.paused) safe(() => this.end(), 'bind');
        return source;
      }
      return new Response(this.bind(source.body), {
        status: source.status,
        statusText: source.statusText,
        headers: source.headers,
      });
    }
    this.#bindings++;
    let retired = false;
    const retire = () => {
      if (retired) return;
      retired = true;
      this.#bindings--;
    };
    if (source instanceof ReadableStream) return this.#bindReadable(source, retire);
    return this.#bindIterable(source, retire);
  }

  /**
   * Pauses the run while it waits for something outside it (an approval, a person's answer):
   * sends `ai_response_received` with `response_status: paused` and this segment's totals, then
   * starts the next segment's totals from zero, so summing the segments counts each call once.
   * Returns the snapshot to {@link Interaction.resume | resume} from, or to pass as the `resume`
   * option in another process; `undefined` once ended or while a pause is in progress, including delivery.
   * A paused run is never ended by the TTL or
   * `shutdown()`, and `aiInteraction` / `aiTask` leave it paused when their body returns. Pausing
   * again before a resume sends nothing. SDK callback re-entry returns undefined with
   * onError kind pause_refused, reason in_callback, without changing the interaction.
   * Pricing is synchronous: the shared 5 s pricing_in_flight wait path is unreachable in Node. Never throws.
   */
  pause(options: PauseOptions = {}): PausedInteraction | undefined {
    try {
      if (this.#callbackDepth > 0 && !inErrorHandler(this.#callbackEntry)) {
        reportError(
          'pause_refused',
          'pause',
          new RudderStackAiError('pause refused: in_callback'),
          'in_callback',
        );
        return undefined;
      }
      const scope = this.#savedScope();
      return scope
        ? state.contextStore.run(scope, () => this.#pause(options ?? {}))
        : this.#pause(options ?? {});
    } catch (err) {
      reportError('internal', 'pause', err);
      return undefined;
    }
  }

  #pause({ reason, responseText, extraProperties }: PauseOptions): PausedInteraction | undefined {
    // A synchronous callback cannot wait for its own pause to finish.
    if (this.ended || this.#untracked || this.#pausing) return undefined;
    if (this.#pausedAt !== undefined) {
      // A tool settled since the pause has its result only here: its rules freeze into the snapshot.
      // One still without an outcome keeps them for its result.
      this.#pausing = true;
      try {
        this.#freezeToolRules(true);
      } finally {
        this.#pausing = false;
      }
      return this.#snapshot();
    }
    this.#pausing = true;
    this.#pauseCount++;
    this.#endAfterStreams = false;
    this.#pauseToken = randomUUID();
    // An older SDK copy's shared registry has no pause(); it restores by ID as before.
    if (typeof interactionOwners.pause === 'function')
      interactionOwners.pause(this, this.#pauseToken);
    try {
      if (!this.#clientDisconnected && this.#disconnected && safe(this.#disconnected) === true)
        this.#clientDisconnected = true;
      this.#runBeforeEnd('pause');
      this.#filterSpanCalls();
      const frozenResponse = {
        text: responseText ?? this.#spanResponseText,
        source: responseText === undefined ? this.#spanResponseSource : undefined,
      };
      // Calls whose outcome never arrived are sent now, as unknown: the next segment starts empty.
      for (const tool of this.#tools)
        if (!this.#carried(tool)) safe(() => this.#toolEvent(tool, true), 'pause');
      this.#filterSpanCalls();
      const base = this.#callback(() => this.#base());
      const built = safe(
        () =>
          this.#build(
            'paused',
            undefined,
            responseText,
            reason,
            undefined,
            undefined,
            false,
            () => {
              // Settle re-entrant calls, tools and agent changes before computing this segment's totals.
              for (let writes = -1; writes !== this.#writes;) {
                writes = this.#writes;
                for (const tool of this.#tools)
                  if (!this.#carried(tool)) safe(() => this.#toolEvent(tool, true), 'pause');
                this.#filterSpanCalls();
                this.#emitPendingCalls();
              }
            },
            frozenResponse,
          ),
        'pause',
      );
      const extras = this.#callback(() =>
        customProperties(extraProperties, this.capture, built ?? base),
      );
      if (built) dropSdkAliases(extras, built);
      const props = built && mergeAppMaps(extras, built);
      const droppable = built ? Object.keys(extras).filter((key) => !(key in built)) : [];
      // Finalization belongs to segment latency, not to the wait before resume.
      this.#pausedAt = Date.now();
      this.#pausedResponse = props;
      this.#calls.length = 0;
      this.#overflow.clear();
      this.#callCount = 0;
      this.#compactions = 0;
      this.#last = this.#lastOk = this.#outcome = this.#primary = undefined;
      // Forget call detail while retaining the bounded response-ID history.
      for (const key of this.#seen.keys()) this.#seen.set(key, undefined);
      const carried = this.#tools.filter((tool) => this.#carried(tool));
      // What this segment counted is forgotten by the by-ID map below: remember it for late reports.
      const kept = new Set(carried);
      for (const tool of this.#tools) if (!kept.has(tool)) this.#countToolId(tool.id);
      this.#tools.length = 0;
      this.#tools.push(...carried);
      this.#toolOverflow.clear();
      this.#foldedById.clear();
      this.#toolsById.clear();
      for (const tool of carried) {
        // Carried into a new segment, it is an ordinary tool there, as after a JSON restore.
        tool.capped = undefined;
        if (tool.id) this.#toolsById.set(tool.id, tool);
      }
      this.#restartOrder();
      this.#clientDisconnected = false;
      this.#firstToken = this.#spanResponseText = undefined;
      this.#spanResponseSource = this.#answerSource = undefined;
      // Snapshots carry no classifier text, so a resumed segment classifies from its own text only.
      this.#prompt = this.#answer = this.#messages = undefined;
      // Delivery can reenter and record usage. The closed segment is already detached.
      if (props) this.#send('ai_response_received', () => fitResponseProperties(props, droppable));
      interactionOwners.register(this);
      // Delivery can record calls and tools: order them as a JSON restore does, before the freeze
      // decides which tools still wait and again after its rules ran.
      this.#restartOrder();
      this.#freezeToolRules();
      this.#restartOrder();
      this.#orderSeen();
      return this.#snapshot();
    } finally {
      this.#pausing = false;
    }
  }

  /**
   * Resumes a paused run in this process: the next segment starts now. A model or tool call
   * recorded while paused resumes it too. No-op unless paused.
   */
  resume(): void {
    if (this.#pausedAt === undefined || this.ended || this.#pausing) return;
    this.#pausedMs += Math.max(0, Date.now() - this.#pausedAt);
    this.#pausedAt = undefined;
    this.#restart();
    interactionOwners.register(this);
  }

  /** The next segment's clocks start now. */
  #restart(): void {
    this.#startedAt = Date.now();
    this.#started = performance.now();
  }

  #restorePending(snapshot: PausedInteraction): void {
    if (typeof snapshot.outcome === 'string') this.outcome = snapshot.outcome;
    if (snapshot.confidence !== undefined && CONFIDENCES.has(snapshot.confidence))
      this.confidence = snapshot.confidence;
    // Python's older snapshots stored provider/model and status metadata as positional lists.
    const primaryList = snapshot.primary as unknown;
    const primary: Record<string, unknown> | undefined = Array.isArray(primaryList)
      ? {
          provider: (primaryList as unknown[])[0],
          model: (primaryList as unknown[])[1],
          calls: (primaryList as unknown[])[2],
          persistent: (primaryList as unknown[])[3],
        }
      : snapshot.primary;
    if (
      primary &&
      typeof primary.model === 'string' &&
      typeof primary.calls === 'number' &&
      Number.isSafeInteger(primary.calls) &&
      primary.calls >= 0
    ) {
      this.#primary = {
        model: primary.model,
        calls: primary.calls,
        ...(typeof primary.provider === 'string' ? { provider: primary.provider } : {}),
        ...(primary.persistent === true ? { persistent: true } : {}),
      };
    }
    safe(() => {
      const hintList = snapshot.outcome_hint as unknown;
      const hint: Record<string, unknown> | undefined = Array.isArray(hintList)
        ? {
            status: (hintList as unknown[])[0],
            errorType: (hintList as unknown[])[1],
            calls: (hintList as unknown[])[2],
            pauseReason: (hintList as unknown[])[3],
          }
        : snapshot.outcome_hint;
      if (
        hint &&
        typeof hint.status === 'string' &&
        RESPONSE_STATUSES.has(hint.status as ResponseStatus) &&
        typeof hint.calls === 'number' &&
        Number.isSafeInteger(hint.calls) &&
        hint.calls >= 0
      ) {
        const error = 'errorType' in hint ? hint.errorType : hint.error_type;
        const reason = 'pauseReason' in hint ? hint.pauseReason : hint.pause_reason;
        this.#outcome = {
          status: hint.status as ResponseStatus,
          calls: hint.calls,
          errorType: typeof error === 'string' ? error : undefined,
          pauseReason: typeof reason === 'string' ? (reason as PauseReason) : undefined,
        };
      }
    }, 'Interaction.restore.outcome');
    if (typeof snapshot.integration === 'string') this.integration = snapshot.integration;
    for (const raw of Array.isArray(snapshot.pending_calls) ? snapshot.pending_calls : []) {
      if (!raw || typeof raw !== 'object') continue;
      const p = canonicalPendingCall(raw) as Record<string, unknown>;
      const restored = restorePending(p, PENDING_CALL_FIELDS);
      if (validSpanSource(p.span_source)) restored.spanSource = p.span_source;
      // Sent as stored, never masked again, and only when this run captures call content.
      if (this.capturesCallContent) restored.content = pendingContent(p);
      const c = {
        ...restored,
        // Older snapshots lack matching state: keep their conservative no-match behavior.
        reportSequence: restored.reportSequence ?? this.#callCount + 1,
        creditsExplicit: restored.creditsExplicit ?? restored.credits !== undefined,
        // Legacy failed records could only have a reported cost; successful ones are ambiguous.
        costExplicit:
          restored.costExplicit ?? (Boolean(restored.errorType) && restored.costUsd !== undefined),
        usageKnown: restored.usageKnown ?? true,
        fromSpan: restored.fromSpan ?? false,
        matched: restored.matched ?? true,
        startedAt: restored.startedAt ?? Date.now(),
        endedAt: restored.endedAt ?? Date.now(),
      } as unknown as RecordedCall;
      if (c.errorType) {
        if (!c.costExplicit) c.costUsd = undefined;
        if (!c.creditsExplicit) c.credits = undefined;
      }
      if (p.unpriced === true) {
        c.costUsd = undefined;
        c.errorType = undefined;
      }
      if (p.fees_unknown === true) c.serverToolCostUsd = undefined;
      // Snapshots without a source predate default prices: a cost not reported was registered.
      c.costSource =
        c.costUsd === undefined
          ? undefined
          : c.costSource && COST_SOURCES.has(c.costSource)
            ? c.costSource
            : c.costExplicit
              ? 'reported'
              : 'registered';
      // Legacy Go snapshots used this flag for a folded group's partial credits.
      if (p.uncredited === true) c.credits = undefined;
      // Neither marker: a folded group's unsent call event, not the last call's outcome.
      if (p.history_only === true && c.callEventPending && p.last !== true && p.last_ok !== true) {
        c.overflow = {
          ok: !c.errorType,
          unpricedOk: !c.errorType && c.costUsd === undefined,
          unpricedServerTools: p.fees_unknown === true,
          uncreditedOk: !c.errorType && c.credits === undefined,
        };
        this.#pendingOverflowCalls.set(breakdownKey(c), c);
        continue;
      }
      if (p.history_only !== true) {
        this.#calls.push(c);
        this.#callCount++;
      }
      if (p.last === true) this.#last = c;
      // A restored successful call precedes any override applied after restoration.
      if (p.last_ok === true) this.#lastOk = { call: c, seq: this.#callCount - 1 };
      if (c.responseId && this.#seen.has(JSON.stringify([c.provider ?? '', c.responseId])))
        this.#seen.set(JSON.stringify([c.provider ?? '', c.responseId]), c);
    }
    if (snapshot.report_count !== undefined) this.#callCount = snapshot.report_count;
    if (this.#lastOk && snapshot.successful_call_sequence !== undefined)
      this.#lastOk.seq = snapshot.successful_call_sequence - 1;
    this.#compactions = snapshot.pending_compactions ?? 0;
    this.#callSeq = snapshot.call_sequence ?? 0;
    for (const p of Array.isArray(snapshot.pending_tools) ? snapshot.pending_tools : []) {
      if (!p || typeof p !== 'object') continue;
      const t = restorePending(p, PENDING_TOOL_FIELDS) as unknown as RecordedTool;
      if (p.rule_outcome !== undefined) t.ruleOutcome = p.rule_outcome as RuleOutcome;
      if (p.error_types !== undefined) t.foldedErrorTypes = restoreErrorTypes(p.error_types);
      // An overflow record with an ID that never ran was kept past the cap, in case a pause waits on it.
      const capped = p.overflow === true && t.id !== undefined && !t.settled;
      if (capped) t.capped = true;
      if (p.overflow === true && !capped) this.#foldTool(t);
      else {
        this.#tools.push(t);
        if (t.id) this.#toolsById.set(t.id, t);
      }
    }
    for (const id of Array.isArray(snapshot.counted_tool_ids) ? snapshot.counted_tool_ids : [])
      this.#countToolId(id);
    this.#restartOrder();
  }

  /**
   * Order carried/pending tools before calls recorded during pause delivery so both resume paths agree.
   */
  #restartOrder(): void {
    this.#order = 0;
    this.#agentCalls.clear();
    this.#lastAgent = '';
    for (const tool of this.#tools) {
      tool.order = 0;
      tool.keyCall = undefined;
    }
    for (const call of this.#allCalls()) this.#stampCall(call);
  }

  /** Canonical snapshot order also determines in-process history eviction. */
  #orderSeen(): void {
    const entries = [...this.#seen].sort(([a], [b]) => {
      const x = JSON.parse(a) as [string, string];
      const y = JSON.parse(b) as [string, string];
      if (x[0] !== y[0]) return x[0] < y[0] ? -1 : 1;
      return x[1] === y[1] ? 0 : x[1] < y[1] ? -1 : 1;
    });
    this.#seen.clear();
    for (const [key, value] of entries) this.#seen.set(key, value);
  }

  #snapshot(): PausedInteraction {
    this.#completeSpanAncestry();
    const s: PausedInteraction = {
      interaction_id: this.id,
      conversation_id: this.conversationId,
      trigger: this.trigger,
      pause_count: this.#pauseCount,
      total_paused_ms: Math.round(this.#pausedMs),
      paused_at: this.#pausedAt ?? Date.now(),
      report_count: this.#callCount,
      successful_call_sequence: this.#lastOk ? this.#lastOk.seq + 1 : 0,
      pending_compactions: this.#compactions,
    };
    if (this.#pauseToken) s.pause_token = this.#pauseToken;
    if (this.#sdkTraceId) s.sdk_trace_id = this.#sdkTraceId;
    // Only `call_index` needs it, which is sent with `emitLlmCalls`.
    if (this.#callSeq && state.config.emitLlmCalls) s.call_sequence = this.#callSeq;
    if (this.#seen.size)
      s.seen_response_ids = [...this.#seen.keys()]
        .map((key) => JSON.parse(key) as [string, string])
        .sort((a, b) => {
          if (a[0] !== b[0]) return a[0] < b[0] ? -1 : 1;
          return a[1] === b[1] ? 0 : a[1] < b[1] ? -1 : 1;
        });
    if (this.#primary) s.primary = { ...this.#primary };
    if (this.#outcome) s.outcome_hint = { ...this.#outcome };
    const calls = this.#allCalls();
    // `call_index` is only needed by call events, which `emitLlmCalls` sends.
    const callRecord = (c: RecordedCall): Record<string, unknown> => {
      const record = pendingRecord(c, PENDING_CALL_FIELDS);
      if (c.spanSource) record.span_source = c.spanSource;
      if (!state.config.emitLlmCalls) Reflect.deleteProperty(record, 'call_index');
      // What its unsent call event would send now, fitted as emit would; span-only content stays out.
      if (c.callEventPending && this.capture.llmCalls && c.content) {
        const sent = fitProperties(
          'ai_llm_response_received',
          samplingProperties('ai_llm_response_received', this.#callEvent(c)),
        );
        // Copies, so the stored snapshot and the paused call never share content.
        if (Array.isArray(sent.input_messages)) {
          record.input_messages = structuredClone(sent.input_messages);
          if (sent.input_truncated === true) record.input_truncated = true;
        }
        if (sent.output_text !== undefined) record.output_text = sent.output_text;
        if (Array.isArray(sent.output_tool_calls))
          record.output_tool_calls = structuredClone(sent.output_tool_calls);
      }
      return record;
    };
    const pending: Array<Record<string, unknown>> = calls.map((c) => ({
      ...callRecord(c),
      ...(c.overflow?.unpricedOk ? { unpriced: true } : {}),
      ...(c.overflow?.unpricedServerTools ? { fees_unknown: true } : {}),
      ...(c === this.#last ? { last: true } : {}),
      ...(c === this.#lastOk?.call ? { last_ok: true } : {}),
    }));
    // A history-only call that is both the last and the last successful one is written once.
    const lastOk = this.#lastOk?.call;
    for (const c of new Set([this.#last, lastOk])) {
      if (c && !calls.includes(c))
        pending.push({
          ...callRecord(c),
          history_only: true,
          ...(c === this.#last ? { last: true } : {}),
          ...(c === lastOk ? { last_ok: true } : {}),
        });
    }
    // A folded group's unsent call event: it restores as that event and adds no totals.
    for (const c of this.#pendingOverflowCalls.values())
      pending.push({
        ...callRecord(c),
        history_only: true,
        ...(c.overflow?.unpricedOk ? { unpriced: true } : {}),
        ...(c.overflow?.unpricedServerTools ? { fees_unknown: true } : {}),
      });
    if (pending.length) s.pending_calls = pending;
    const tools = [...this.#tools, ...this.#toolOverflow.values()];
    if (tools.length)
      s.pending_tools = tools.map((t) => {
        const w = t.capped && t.settled ? asFoldedTotals(t) : t;
        return {
          ...pendingRecord(
            {
              ...w,
              // resultSeen stays: seen without an outcome (a duration-only result) still ends a wait.
              eventEmitted: t.structuredCandidate ? t.eventEmitted : undefined,
            },
            PENDING_TOOL_FIELDS,
          ),
          // An empty key differs from an agent named later: restore must not fall back to that name.
          ...(t.agentKey === '' && t.agentName ? { agent_key: '' } : {}),
          ...(w.foldedErrorTypes ? { error_types: { ...w.foldedErrorTypes } } : {}),
          ...(this.#tools.includes(t) && !t.capped ? {} : { overflow: true }),
          ...(t.ruleOutcome ? { rule_outcome: snapshotRuleOutcome(t, t.ruleOutcome) } : {}),
        };
      });
    if (this.#countedToolIds.size) s.counted_tool_ids = [...this.#countedToolIds];
    // As events send it, taken once per pause (the guard is up for the pause that pauses): a
    // repeated pause reuses it and runs no app code.
    if (this.#formToken !== this.#pauseToken) {
      this.#formToken = this.#pauseToken;
      // A callback: a toJSON or getter in it cannot pause again.
      const view = this.#appView();
      // The session was injected when the app view has no `sessionId` of its own.
      const injected = this.#sessionId !== undefined && !(view && 'sessionId' in view);
      let form: MessageContext | undefined;
      // One form of the effective event context; a getter that throws leaves no JSON form.
      try {
        form = this.#callback(() =>
          jsonForm(ownCopy(appValues(withSessionId(view, this.#sessionId)) ?? {})),
        );
      } catch {
        form = undefined;
      }
      if (injected) {
        // Hidden when the context's own JSON form leaves the injected session out.
        this.#sessionHidden = form === undefined || !('sessionId' in form);
        // Only the injected value goes; a sessionId the context form sets itself is the app's key.
        if (form && 'sessionId' in form && form.sessionId === this.#sessionId) {
          const { sessionId: _s, ...rest } = form;
          form = rest;
        }
      } else {
        // Hidden when the app's `sessionId` key is left out of the JSON form, or the app context
        // exists but its JSON form could not be taken (as emit then drops the whole context).
        this.#sessionHidden =
          view !== undefined &&
          (form === undefined || (Object.hasOwn(view, 'sessionId') && !('sessionId' in form)));
      }
      this.#form = form;
    }
    const form = this.#form;
    const context = form && appKeys(form);
    // No SDK's event carries a context this large (one bound in all three), so no snapshot does.
    if (
      context &&
      Object.keys(context).length &&
      Buffer.byteLength(JSON.stringify(context), 'utf8') < 32_768
    )
      s.context = context;
    if (this.#sessionId !== undefined && !this.#sessionHidden) s.session_id = this.#sessionId;
    const optional: Array<[keyof PausedInteraction, string | undefined]> = [
      ['user_id', this.userId],
      ['anonymous_id', this.anonymousId],
      ['feature', this.feature],
      ['surface', this.surface],
      ['account_id', this.accountId],
      ['on_behalf_of', this.onBehalfOf],
      ['trigger_source', this.triggerSource],
      ['task_name', this.taskName],
      ['trigger_event_id', this.triggerEventId],
      ['parent_interaction_id', this.parentInteractionId],
      ['intent', this.intent],
      ['outcome', this.outcome],
      ['confidence', this.confidence],
      ['integration', this.integration],
      ['trace_id', this.traceId],
      ['agent_version', this.agentVersion],
      ['variant', this.variant],
    ];
    for (const [key, value] of optional) if (value) Object.assign(s, { [key]: value });
    return s;
  }

  /** @internal Sends `ai_task_started` when it is switched on and the run did not resume. */
  taskStarted(): void {
    if (!state.config.emitTaskStarted || this.#resumed || this.ended) return;
    this.#send('ai_task_started', () => this.#base());
  }

  /**
   * Emits the segment response and returns its properties. A paused end can resume; a final end
   * is idempotent. A generic `error` / `app_error` preserves the current provider failure;
   * specific error types and non-error statuses override it. Never throws.
   */
  end(options: EndOptions = {}): Record<string, unknown> | undefined {
    if (this.#callbackDepth > 0 && serializerRunning()) return undefined;
    try {
      const scope = this.#savedScope();
      return scope
        ? state.contextStore.run(scope, () => this.#end(options ?? {}))
        : this.#end(options ?? {});
    } catch (err) {
      reportError('internal', 'end', err);
      this.#close();
      return undefined;
    }
  }

  /** Marks the interaction ended and forgets it; idempotent. */
  #close(): void {
    this.ended = true;
    interactionOwners.unregister(this);
  }

  #end({
    status,
    errorType,
    responseText,
    extraProperties,
    pauseReason,
    blockReason,
    clientDisconnected,
    endReason,
  }: EndOptions): Record<string, unknown> | undefined {
    if (this.ended || this.#pausing || (endReason && this.paused)) return undefined;
    if (this.#untracked) {
      this.#close();
      return undefined;
    }
    // Streams closed by the hooks below must not end the interaction a second time.
    this.#endAfterStreams = false;
    if (status !== undefined && !RESPONSE_STATUSES.has(status)) {
      // A typo must not lose the answer: derive the status from the calls instead.
      warnOnce(
        'invalid-status',
        `end(): invalid status of type ${errorKind(status)}; using the status derived from the calls`,
      );
      status = undefined;
    }
    if (clientDisconnected === true) this.#clientDisconnected = true;
    const pauseHint = this.#outcome?.calls === this.#callCount ? this.#outcome : undefined;
    if (
      !endReason &&
      (status === 'paused' || (status === undefined && pauseHint?.status === 'paused'))
    ) {
      this.#pause({ reason: pauseReason ?? pauseHint?.pauseReason, responseText, extraProperties });
      return this.#pausedResponse;
    }
    if (!this.#clientDisconnected && this.#disconnected && safe(this.#disconnected) === true)
      this.#clientDisconnected = true;
    const pausedBefore = this.#pausedAt !== undefined;
    this.#runBeforeEnd('end');
    if (this.ended || (endReason && this.paused)) return undefined;
    // A pause the finalizer requested stands unless the caller named a final status.
    if (!pausedBefore && !endReason && status === undefined && this.#pausedAt !== undefined)
      return this.#pausedResponse;
    const hint = this.#outcome?.calls === this.#callCount ? this.#outcome : undefined;
    if (
      !endReason &&
      (status === 'paused' || (status === undefined && hint?.status === 'paused'))
    ) {
      this.#pause({ reason: pauseReason ?? hint?.pauseReason, responseText, extraProperties });
      return this.#pausedResponse;
    }
    // Ended while paused: the wait counts as paused time and the final segment starts now,
    // before the tool events below, which are held back while paused.
    if (this.#pausedAt !== undefined) {
      this.#pausedMs += Math.max(0, Date.now() - this.#pausedAt);
      this.#pausedAt = undefined;
      this.#restart();
      // Never resumed: a tool the pause still waits on never ran, so nothing counts it.
      for (const tool of this.#tools.filter((t) => this.#awaited(t))) {
        this.#tools.splice(this.#tools.indexOf(tool), 1);
        if (tool.id) this.#toolsById.delete(tool.id);
      }
    }
    // Calls whose outcome never arrived are sent now, as unknown.
    for (const tool of this.#tools)
      if (!this.#structuredPending(tool)) safe(() => this.#toolEvent(tool, true), 'end');
    if (this.ended) return undefined;
    // A pause a tool-event callback requested stands unless the caller named a final status.
    if (!endReason && status === undefined && this.#pausedAt !== undefined)
      return this.#pausedResponse;
    this.#filterSpanCalls();
    // Only a final End decides: pause must preserve candidates for a later result.
    const retainedTools = this.#tools.filter((tool) => {
      if (!this.#structuredPending(tool)) return true;
      debug('structured output: forced tool with no result', tool.rawName ?? tool.name, tool.id);
      if (tool.id) this.#toolsById.delete(tool.id);
      return false;
    });
    this.#tools.length = 0;
    this.#tools.push(...retainedTools);
    this.#close();
    this.#settled = true;
    this.#emitPendingCalls();
    const base = this.#callback(() => this.#base());
    const built = safe(
      () => this.#build(status, errorType, responseText, pauseReason, endReason, blockReason, true),
      'end',
    );
    const extras = this.#callback(() =>
      customProperties(extraProperties, this.capture, built ?? base),
    );
    if (built) dropSdkAliases(extras, built);
    const props = built && mergeAppMaps(extras, built);
    if (built && props) {
      // Extras the SDK overwrote are SDK values now; only the rest may be dropped to fit.
      const droppable = Object.keys(extras).filter((key) => !Object.hasOwn(built, key));
      this.#send('ai_response_received', () => fitResponseProperties(props, droppable));
    }
    const snapshot = {
      prompt: this.#prompt,
      answer: responseText ?? this.#answer,
      messages: this.#messages,
      toolNames: [...this.#tools, ...this.#toolOverflow.values()].flatMap((t) =>
        t.name ? [t.name] : [],
      ),
    };
    // Classified and scored after the answer is out, and only answers that succeeded.
    if (props?.response_status === 'success' && this.classify && state.config.classifier)
      safe(() => {
        this.#classified = scheduleClassification(this, snapshot, (labels) =>
          this.#send('ai_interaction_classified', () => ({
            ...this.#base(),
            trigger: this.trigger,
            ...labels,
          })),
        );
      });
    if (props?.response_status === 'success' && state.config.evaluator)
      safe(() => {
        const scored = scheduleEvaluation(this, snapshot, (score) =>
          this.#send('ai_interaction_scored', () => ({
            ...this.#base(),
            trigger: this.trigger,
            ...score,
          })),
        );
        if (scored) {
          const classified = this.#classified;
          this.#classified = Promise.all([classified, scored]).then(() => undefined);
        }
      });
    this.#prompt = this.#answer = this.#messages = undefined;
    this.#spanResponseSource = this.#answerSource = undefined;
    return props;
  }

  // Hold prompts for the first call's integration/client (or the end), retaining the original timestamp.
  #send(event: string, properties: () => Record<string, unknown>): void {
    if (this.#untracked) return;
    this.#pending.push([event, properties, new Date()]);
    if (event !== 'ai_user_prompt_created') this.#settled = true;
    this.#flush();
  }

  // Without a client, events are dropped as they are sent (emit warns once); only the held
  // prompt event waits, so an adapter's client can still arrive with the first call.
  #flush(): void {
    return this.#callback(() => {
      if (!this.#settled) return;
      const analytics = this.analytics;
      for (const [event, props, timestamp] of this.#pending.splice(0)) {
        emit(analytics, event, this.userId, this.anonymousId, props(), {
          context: this.#messageContext(),
          integration: this.integration,
          timestamp,
        });
      }
    });
  }

  #base(): Record<string, unknown> {
    const p: Record<string, unknown> = {
      conversation_id: this.conversationId,
      interaction_id: this.id,
    };
    if (this.feature) p.feature = this.feature;
    if (this.surface) p.surface = this.surface;
    if (this.accountId) p.account_id = this.accountId;
    if (this.onBehalfOf) p.on_behalf_of = this.onBehalfOf;
    if (this.triggerSource) p.trigger_source = this.triggerSource;
    if (this.taskName) p.task_name = this.taskName;
    if (this.triggerEventId) p.trigger_event_id = this.triggerEventId;
    if (this.parentInteractionId) p.parent_interaction_id = this.parentInteractionId;
    if (this.agentVersion) p.agent_version = this.agentVersion;
    if (this.variant) p.variant = this.variant;
    return p;
  }

  /**
   * Freezes deferred rules while raw values are still available, after pause delivery. A tool the
   * pause waits on now, whenever it was recorded, is left out: its rules run when it settles.
   */
  #freezeToolRules(settledOnly = false): void {
    for (const tool of this.#tools) {
      if (tool.fired || tool.ruleOutcome || !tool.name || this.#awaited(tool)) continue;
      if (settledOnly && !tool.settled) continue;
      const rule = state.config.toolRules.get(tool.rawName ?? tool.name);
      if (!rule) continue;
      tool.ruleOutcome = this.#toolRuleOutcome(tool);
      tool.args = tool.result = undefined;
    }
  }

  #toolRuleOutcome(tool: RecordedTool, resolve?: (value: unknown) => unknown): RuleOutcome {
    return this.#callback(() => {
      const rule = state.config.toolRules.get(tool.rawName ?? tool.name ?? '');
      const outcome: RuleOutcome = { suppressed: false, properties: {} };
      // Freeze the vendor category with the rule before pause snapshots discard raw output.
      if (tool.outputFailure && tool.errorType === 'api_error') outcome.error_type = 'api_error';
      const { args, result } = tool;
      try {
        if (rule?.when && !rule.when(args, result)) {
          outcome.suppressed = true;
          return outcome;
        }
      } catch (err) {
        reportError('user_callback', 'eventRules.when', err);
        outcome.suppressed = true;
        return outcome;
      }
      if (rule?.properties) {
        try {
          const extra = rule.properties(args, result);
          if (extra && typeof extra === 'object' && !Array.isArray(extra))
            outcome.properties = resolve
              ? guardEventProperties(
                  stripBinary(resolve(extra)) as Record<string, unknown> | undefined,
                  this.capture,
                  TOOL_EVENT_RESERVED,
                )
              : captureValue(
                  extra,
                  (resolved) =>
                    guardEventProperties(
                      resolved as Record<string, unknown> | undefined,
                      this.capture,
                      TOOL_EVENT_RESERVED,
                    ),
                  tool.capturedValues,
                );
        } catch (err) {
          reportError('user_callback', 'eventRules.properties', err);
        }
      }
      const size = tool.resultSize;
      if (size !== undefined) outcome.result_size_bytes = size;
      return outcome;
    });
  }

  #structuredPending(tool: RecordedTool): boolean {
    return tool.structuredCandidate === true && !tool.resultSeen && !tool.eventEmitted;
  }

  /**
   * Requested by the model and not run yet (awaiting an approval), and its agent made no later
   * call: the pause waits on it, so the segment that runs it counts it.
   */
  #awaited(tool: RecordedTool): boolean {
    return (
      tool.id !== undefined &&
      !tool.settled &&
      !tool.resultSeen &&
      !tool.fired &&
      !tool.structuredCandidate &&
      // A snapshot written before agent_key keys a restored tool by its own agent.
      (this.#agentCalls.get(tool.agentKey ?? tool.agentName ?? '') ?? 0) <= (tool.order ?? 0)
    );
  }

  /** Left out of a paused segment and kept for the next one. */
  #carried(tool: RecordedTool): boolean {
    return this.#structuredPending(tool) || this.#awaited(tool);
  }

  /** Sends the declared tool event of a settled call (any call when `final`), once. */
  #toolEvent(tool: RecordedTool, final = false, resolve?: (value: unknown) => unknown): void {
    return this.#callback(() => {
      if (
        this.ended ||
        this.#pausedAt !== undefined ||
        tool.fired ||
        tool.capped ||
        !tool.name ||
        (!tool.settled && !final)
      )
        return;
      const rule = state.config.toolRules.get(tool.rawName ?? tool.name);
      if (!rule) return;
      tool.fired = true;
      safe(() => {
        const outcome = tool.ruleOutcome ?? this.#toolRuleOutcome(tool, resolve);
        // Fired: the originals are no longer needed.
        tool.args = tool.result = undefined;
        if (outcome.suppressed) return;
        const custom = outcome.properties;
        const p = guardEventProperties(custom, this.capture, TOOL_EVENT_RESERVED);
        const base = this.#base();
        // SDK overrides are no longer custom properties and must survive size trimming.
        let customKeys = Object.keys(p).filter((key) => !Object.hasOwn(base, key));
        Object.assign(p, base);
        p.trigger = this.trigger;
        if (tool.agentName) p.agent_name = tool.agentName;
        p.tool_name = tool.name;
        if (tool.id) p.tool_call_id = tool.id;
        p.tool_status = TOOL_STATUS(tool);
        const errorType = eventErrorType(tool, outcome.error_type);
        if (errorType) p.error_type = errorType;
        // An unknown outcome never reports a 0 duration.
        if (tool.durationMs !== undefined && !(tool.error === undefined && tool.durationMs === 0))
          p.tool_duration_ms = Math.round(tool.durationMs);
        if (tool.mcpServer) {
          p.mcp_server = tool.mcpServer;
          customKeys = customKeys.filter((key) => key !== 'mcp_server');
        }
        // A frozen outcome without a size predates the result: measure it now, rules untouched.
        const size = outcome.result_size_bytes ?? tool.resultSize;
        if (size !== undefined) {
          p.result_size_bytes = size;
          customKeys = customKeys.filter((key) => key !== 'result_size_bytes');
        }
        for (const key of customKeys) {
          const normalized = normalizePropertyKey(key);
          if (
            key !== normalized &&
            (Object.hasOwn(base, normalized) ||
              (normalized === 'mcp_server' && tool.mcpServer !== undefined) ||
              (normalized === 'result_size_bytes' && size !== undefined))
          )
            Reflect.deleteProperty(p, key);
        }
        tool.eventEmitted = true;
        this.#send(rule.event, () => fitToolEventProperties(rule.event, p, customKeys));
      });
    });
  }

  /**
   * The same call reported by an adapter and by a span without a shared response id: the other
   * source's unmatched call from the same provider and a compatible model whose window overlaps
   * (with 1 ms of slack: adapters stamp whole milliseconds), the closest one first.
   */
  #twin(
    call: LlmCall,
    fromSpan: boolean,
    startedAt: number,
    endedAt: number,
  ): RecordedCall | undefined {
    let best: { c: RecordedCall; distance: number } | undefined;
    for (const c of this.#calls) {
      if (
        c.fromSpan === fromSpan ||
        c.matched ||
        (c.provider ?? '') !== (call.provider ?? '') ||
        (c.agentName && call.agentName && c.agentName !== call.agentName) ||
        (c.responseId && call.responseId) ||
        !sameModel(c.model, call.model) ||
        c.startedAt > endedAt + 1 ||
        startedAt > c.endedAt + 1
      )
        continue;
      const distance = Math.abs(c.startedAt - startedAt) + Math.abs(c.endedAt - endedAt);
      if (!best || distance < best.distance) best = { c, distance };
    }
    return best?.c;
  }

  #callEvent(c: RecordedCall): Record<string, unknown> {
    const p = this.#base();
    if (c.agentName) p.agent_name = c.agentName;
    p.provider = c.provider ?? null;
    p.model = c.model ?? null;
    if (c.requestedModel) p.requested_model = c.requestedModel;
    p.input_tokens = c.inputTokens;
    p.output_tokens = c.outputTokens;
    if (c.reasoningTokens !== undefined) p.reasoning_tokens = c.reasoningTokens;
    p.total_tokens = c.inputTokens + c.outputTokens;
    p.cached_input_tokens = c.cachedInputTokens;
    p.cache_write_tokens = c.cacheWriteTokens;
    if (c.cacheWrite1hTokens) p.cache_write_1h_tokens = c.cacheWrite1hTokens;
    if (c.serviceTier) p.service_tier = c.serviceTier;
    if (c.serverToolCallCount) p.server_tool_call_count = c.serverToolCallCount;
    if (c.serverToolCostUsd !== undefined) p.server_tool_cost_usd = c.serverToolCostUsd;
    if (c.costUsd !== undefined) {
      p.cost_usd = c.costUsd;
      p.cost_source = c.costSource ?? 'registered';
    }
    if (c.credits !== undefined) p.credits = c.credits;
    // Whole milliseconds, also for a call restored from a snapshot that kept fractional ones.
    if (c.latencyMs !== undefined) p.latency_ms = Math.round(c.latencyMs);
    if (c.timeToFirstTokenMs !== undefined)
      p.time_to_first_token_ms = Math.round(c.timeToFirstTokenMs);
    if (c.callPurpose) p.call_purpose = c.callPurpose;
    if (c.fallbackUsed !== undefined) p.fallback_used = c.fallbackUsed;
    if (c.byok !== undefined) p.byok = c.byok;
    if (c.responseId) p.response_id = c.responseId;
    if (c.finishReason) p.finish_reason = String(c.finishReason);
    if (c.errorType) p.error_type = c.errorType;
    if (c.callIndex !== undefined) p.call_index = c.callIndex;
    if (c.spanId) p.span_id = c.spanId;
    // Built for an SDK span too; the call event carries it only with llmCalls.
    const content = this.capture.llmCalls ? c.content : undefined;
    if (content?.inputMessages) {
      p.input_messages = content.inputMessages;
      if (content.inputTruncated) p.input_truncated = true;
    }
    if (content?.outputText !== undefined) p.output_text = content.outputText;
    if (content?.outputToolCalls) p.output_tool_calls = content.outputToolCalls;
    return p;
  }

  #build(
    status: ResponseStatus | undefined,
    errorType: string | undefined,
    responseText: string | undefined,
    pauseReason: PauseReason | undefined,
    endReason: EndReason | undefined,
    blockReason: BlockReason | undefined,
    final: boolean,
    beforeCapture?: () => void,
    frozenResponse?: { text: string | undefined; source: RecordedCall | undefined },
  ) {
    return this.#callback(() => {
      // Redaction may record buffered usage; capture the segment only after it returns.
      const select = () => {
        // Only filtering the frozen answer's own call permits pause-time replacement.
        if (frozenResponse?.source?.answerFiltered) {
          frozenResponse.text = this.#spanResponseText;
          frozenResponse.source = this.#spanResponseSource;
        }
        return frozenResponse ? frozenResponse.text : (responseText ?? this.#spanResponseText);
      };
      let selected = select();
      let captured: string | undefined;
      let text: string | undefined;
      do {
        captured = selected;
        text = selected !== undefined && this.capture.answerText ? redactText(selected) : undefined;
        beforeCapture?.();
        this.#filterSpanCalls();
        // A callback can add a span that changes the inferred response. Redact that
        // answer too, then settle any calls recorded by its capture callbacks.
        selected = select();
      } while (selected !== captured);
      this.#spanParents.clear();
      for (const call of this.#calls) call.answerText = undefined;
      const calls = this.#allCalls();
      const last = this.#last;
      if (status === 'error' && errorType === 'app_error') {
        const failure = this.#providerFailure();
        if (failure) ({ status, errorType } = failure);
      }
      // The last call decides: a failed final call fails the answer even after earlier
      // successes (the app caught the error), while a retry that succeeded is a success.
      // The SDK closing an open interaction (shutdown, TTL): the answer never finished.
      if (endReason) status = 'incomplete';
      if (!status && this.#outcome && this.#outcome.calls === this.#callCount) {
        status = this.#outcome.status;
        errorType ??= this.#outcome.errorType;
        pauseReason ??= this.#outcome.pauseReason;
      }
      if (!status) {
        // A last answer cut off at the output-token limit, or filtered, did not finish.
        const finished = last && this.#finishError(last);
        if (last?.errorType) {
          status = statusForErrorType(last.errorType);
          errorType ??= last.errorType;
        } else if (finished) {
          errorType ??= finished;
          status = statusForErrorType(finished);
        } else status = 'success';
      }
      // A cancelled answer always says so in error_type, as the derived status does.
      if (status === 'cancelled') errorType ??= 'cancelled';

      const p = this.#base();
      p.response_status = status;
      if (endReason) p.end_reason = endReason;
      if (status === 'paused') {
        if (pauseReason !== undefined && !PAUSE_REASONS.has(pauseReason)) {
          warnOnce(
            'invalid-pause-reason',
            `invalid pause reason of type ${errorKind(pauseReason)}`,
          );
          pauseReason = undefined;
        }
        p.pause_reason = pauseReason ?? 'other';
      }
      if (status === 'blocked') {
        if (blockReason !== undefined && !BLOCK_REASONS.has(blockReason)) {
          warnOnce(
            'invalid-block-reason',
            `invalid block reason of type ${errorKind(blockReason)}`,
          );
          blockReason = undefined;
        }
        p.block_reason = blockReason ?? 'other';
      }
      p.trigger = this.trigger;
      if (this.#clientDisconnected) p.client_disconnected = true;
      const lastOk = this.#lastOk?.call;
      // The last successful call; when none succeeded, the last attempted one.
      const named = lastOk ?? last;
      // A marked run's selection survives later calls and ordinary adapter overrides.
      const override =
        this.#primary &&
        (this.#primary.persistent || (this.#lastOk?.seq ?? -1) < this.#primary.calls)
          ? this.#primary
          : undefined;
      const primary =
        override ?? (named ? { model: named.model, provider: named.provider } : undefined);
      if (primary?.model) p.primary_model = primary.model;
      if (primary?.provider) p.primary_provider = primary.provider;
      p.latency_ms = Math.round(performance.now() - this.#started);
      // Calls that ended successful offer their earliest first token (none: Infinity). Epoch ms are
      // whole, so a wrapper's finer mark of the same token stays unless that one is over 1 ms earlier.
      const heldAt = this.#calls.reduce(
        (at, c) => (c.errorType ? at : Math.min(at, c.answerFirstTokenAt ?? at)),
        Infinity,
      );
      const held = this.#started + (heldAt - this.#startedAt);
      const firstToken = held < (this.#firstToken ?? Infinity) - 1 ? held : this.#firstToken;
      if (firstToken !== undefined)
        p.time_to_first_token_ms = Math.round(firstToken - this.#started);
      const sum = (
        k: 'callCount' | 'inputTokens' | 'outputTokens' | 'cachedInputTokens' | 'cacheWriteTokens',
      ) => calls.reduce((a, c) => a + c[k], 0);
      p.llm_call_count = sum('callCount');
      // Pending forced tools and tools the pause waits on stay in the snapshot; a later segment counts them.
      const tools = [...this.#tools, ...this.#toolOverflow.values()].filter(
        (tool) => status !== 'paused' || !this.#carried(tool),
      );
      p.tool_call_count = tools.reduce((a, t) => a + t.calls, 0);
      // A cancelled turn with no recorded call has unknown usage: omit it rather than report a free turn.
      if (status !== 'cancelled' || this.#callCount > 0) {
        p.total_input_tokens = sum('inputTokens');
        p.total_output_tokens = sum('outputTokens');
        if (calls.some((c) => c.reasoningTokens !== undefined))
          p.total_reasoning_tokens = calls.reduce((a, c) => a + (c.reasoningTokens ?? 0), 0);
        p.total_tokens = (p.total_input_tokens as number) + (p.total_output_tokens as number);
        p.total_cached_input_tokens = sum('cachedInputTokens');
        p.total_cache_write_tokens = sum('cacheWriteTokens');
      }
      const total = pricedTotal(calls);
      if (total !== undefined) {
        p.total_cost_usd = total;
        p.total_cost_source = leastCertainSource(calls);
      }
      const credits = creditedTotal(calls);
      if (credits !== undefined) p.total_credits = credits;
      if (this.#compactions) p.compaction_count = this.#compactions;
      if (lastOk?.finishReason) p.finish_reason = String(lastOk.finishReason);
      if (status !== 'success' && status !== 'blocked' && errorType) p.error_type = errorType;
      if (this.intent) p.intent = this.intent;
      if (this.outcome) p.outcome = this.outcome;
      if (this.confidence) p.confidence = this.confidence;
      const breakdown = this.#breakdown();
      if (breakdown.length) p.usage_breakdown = breakdown;
      if (this.toolBreakdown && tools.length) p.tool_breakdown = toolBreakdown(tools);
      if (text !== undefined) p.response_text = text;
      if (this.traceId) p.trace_id = this.traceId;
      if (final && this.#pauseCount > 0) {
        p.pause_count = this.#pauseCount;
        p.total_paused_ms = Math.round(this.#pausedMs);
      }
      return p;
    });
  }

  /** Stored calls, then the folded ones past the cap. */
  #allCalls(): RecordedCall[] {
    return this.#overflow.size ? [...this.#calls, ...this.#overflow.values()] : this.#calls;
  }

  #breakdown(): Array<Record<string, unknown>> {
    const groups = new Map<
      string,
      { entry: Record<string, unknown> & UsageTotals; calls: RecordedCall[] }
    >();
    for (const c of this.#allCalls()) {
      const key = breakdownKey(c);
      let g = groups.get(key);
      if (!g) {
        const entry: Record<string, unknown> & UsageTotals = {
          ...(c.agentName ? { agent_name: c.agentName } : {}),
          ...(c.callPurpose ? { call_purpose: c.callPurpose } : {}),
          provider: c.provider ?? null,
          model: c.model ?? null,
          ...(c.requestedModel ? { requested_model: c.requestedModel } : {}),
          call_count: 0,
          input_tokens: 0,
          output_tokens: 0,
          cached_input_tokens: 0,
          cache_write_tokens: 0,
          cache_write_1h_tokens: 0,
          server_tool_call_count: 0,
          error_count: 0,
        };
        g = { entry, calls: [] };
        groups.set(key, g);
      }
      g.entry.call_count += c.callCount;
      g.entry.input_tokens += c.inputTokens;
      g.entry.output_tokens += c.outputTokens;
      if (c.reasoningTokens !== undefined)
        g.entry.reasoning_tokens = Number(g.entry.reasoning_tokens ?? 0) + c.reasoningTokens;
      g.entry.cached_input_tokens += c.cachedInputTokens;
      g.entry.cache_write_tokens += c.cacheWriteTokens;
      g.entry.cache_write_1h_tokens += c.cacheWrite1hTokens;
      g.entry.server_tool_call_count += c.serverToolCallCount;
      g.entry.error_count += c.errorCount;
      g.calls.push(c);
    }
    return [...groups.values()].map(({ entry, calls }) => {
      const cost = pricedTotal(calls);
      const {
        cached_input_tokens,
        cache_write_tokens,
        cache_write_1h_tokens,
        server_tool_call_count,
        error_count,
        ...rest
      } = entry;
      const out: Record<string, unknown> = {
        ...rest,
        total_tokens: entry.input_tokens + entry.output_tokens,
        cached_input_tokens,
        cache_write_tokens,
      };
      if (cache_write_1h_tokens) out.cache_write_1h_tokens = cache_write_1h_tokens;
      const tier = calls[0]?.serviceTier;
      if (tier) out.service_tier = tier;
      if (server_tool_call_count) {
        out.server_tool_call_count = server_tool_call_count;
        const fees = calls.filter((c) => c.serverToolCallCount);
        // Only when every call that used server tools had them priced.
        if (fees.every((c) => c.serverToolCostUsd !== undefined))
          out.server_tool_cost_usd = round8(
            fees.reduce((a, c) => a + (c.serverToolCostUsd ?? 0), 0),
          );
      }
      out.error_count = error_count;
      if (cost !== undefined) {
        out.cost_usd = cost;
        out.cost_source = leastCertainSource(calls);
      }
      const credits = creditedTotal(calls);
      if (credits !== undefined) out.credits = credits;
      return out;
    });
  }

  #bindIterable<T>(
    iterable: AsyncIterable<T>,
    retire: () => void,
  ): AsyncGenerator<T, void, undefined> {
    // eslint-disable-next-line @typescript-eslint/no-this-alias -- generators cannot be arrow functions
    const self = this;
    return (async function* bound() {
      const iterator = iterable[Symbol.asyncIterator]();
      let completed = false;
      try {
        while (true) {
          // The run's scope too: a restored run's generator acts as the run, not the consumer.
          const next: IteratorResult<T> = await self.run(() => iterator.next());
          if (next.done) break;
          yield next.value;
        }
        completed = true;
      } catch (err) {
        retire();
        // The source's error is rethrown as is, whatever ending the interaction does.
        safe(() => self.end(answerEnd(err)), 'bind');
        throw err;
      } finally {
        retire();
        if (completed) {
          if (!self.paused) safe(() => self.end(), 'bind');
        } else {
          // The consumer stopped reading early: the client went away.
          self.clientDisconnected();
          safe(() => self.end({ status: 'cancelled' }), 'bind');
          try {
            await iterator.return?.();
          } catch (err) {
            debugError('error closing source stream', err);
          }
        }
      }
    })();
  }

  #bindReadable<T>(stream: ReadableStream<T>, retire: () => void): ReadableStream<T> {
    const reader = stream.getReader();
    return new ReadableStream<T>({
      pull: async (controller) => {
        let result: ReadableStreamReadResult<T>;
        try {
          result = await this.run(() => reader.read());
        } catch (err) {
          retire();
          safe(() => this.end(answerEnd(err)), 'bind');
          controller.error(err);
          return;
        }
        if (result.done) {
          retire();
          if (!this.paused) safe(() => this.end(), 'bind');
          controller.close();
        } else controller.enqueue(result.value);
      },
      cancel: async (reason) => {
        retire();
        this.clientDisconnected();
        safe(() => this.end({ status: 'cancelled' }), 'bind');
        await reader.cancel(reason);
      },
    });
  }
}

/**
 * Sum of the known call costs, or `undefined` when no call was priced or a successful call
 * was not (a partial total would understate spend). Failed and cancelled calls add only a
 * cost their framework reported.
 */
function pricedTotal(calls: readonly RecordedCall[]): number | undefined {
  const priced = calls.filter((c) => c.costUsd !== undefined);
  if (!priced.length || calls.some((c) => !c.errorType && c.costUsd === undefined))
    return undefined;
  return round8(priced.reduce((a, c) => a + (c.costUsd ?? 0), 0));
}

const COST_SOURCES: ReadonlySet<CostSource> = new Set(['reported', 'registered', 'default']);
// Least certain first.
const SOURCE_ORDER: readonly CostSource[] = ['default', 'registered', 'reported'];

/** The least certain source among the costs of `sources` (those of calls that have one). */
function leastCertain(...sources: Array<CostSource | undefined>): CostSource | undefined {
  return SOURCE_ORDER.find((s) => sources.includes(s));
}

/** The source of a sum of call costs: the least certain among the calls that carry one. */
function leastCertainSource(calls: readonly RecordedCall[]): CostSource {
  let source: CostSource | undefined;
  for (const call of calls) {
    if (call.costUsd === undefined) continue;
    if (call.costSource === 'default') return 'default';
    if (call.costSource === 'registered' || source === undefined) source = call.costSource;
  }
  return source ?? 'registered';
}

/** Sum of the calls' credits, under the same rule as {@link pricedTotal}. */
function creditedTotal(calls: readonly RecordedCall[]): number | undefined {
  const credited = calls.filter((c) => c.credits !== undefined);
  if (!credited.length || calls.some((c) => !c.errorType && c.credits === undefined))
    return undefined;
  const total = credited.reduce((a, c) => a + (c.credits ?? 0), 0);
  return Number.isFinite(total) ? round8(total) : undefined;
}

/**
 * Folds a second report of one call into the first: the adapter's numbers win when it knew the
 * usage, and fields the kept report lacks are filled in.
 */
function mergeTwin(
  kept: RecordedCall,
  later: RecordedCall,
  attemptedReportedCost: number | undefined,
): void {
  // Capture reported amounts before authoritative usage replaces either report's pricing.
  const reportedCost = later.costExplicit
    ? later.costUsd
    : kept.costExplicit
      ? kept.costUsd
      : undefined;
  const reportedCredits = later.creditsExplicit
    ? later.credits
    : kept.creditsExplicit
      ? kept.credits
      : undefined;
  const keptReportedCredits = kept.costExplicit && !later.costExplicit ? kept.credits : undefined;
  kept.matched = true;
  kept.spanId ??= later.spanId;
  kept.spanSource ??= later.spanSource;
  kept.answerText = later.answerText ?? kept.answerText;
  // The adapter's view of the call wins; a span fills in what it lacks.
  kept.content = later.fromSpan ? (kept.content ?? later.content) : (later.content ?? kept.content);
  if (later.callCount > kept.callCount && !kept.creditsExplicit) kept.credits = later.credits;
  kept.callCount = Math.max(kept.callCount, later.callCount);
  const adapter = later.fromSpan ? kept : later;
  if (adapter === later && later.usageKnown && !later.errorType) {
    kept.rawModel = later.rawModel ?? later.model;
    kept.inputTokens = later.inputTokens;
    kept.outputTokens = later.outputTokens;
    kept.reasoningTokens = later.reasoningTokens;
    kept.cachedInputTokens = later.cachedInputTokens;
    kept.cacheWriteTokens = later.cacheWriteTokens;
    kept.cacheWrite1hTokens = later.cacheWrite1hTokens;
    kept.serverToolCallCount = later.serverToolCallCount;
    kept.serverToolCostUsd = later.serverToolCostUsd;
    kept.costUsd = later.costUsd;
    kept.costExplicit = later.costExplicit;
    kept.costSource = later.costSource;
    kept.credits = later.credits;
    kept.creditsExplicit = later.creditsExplicit;
    kept.usageKnown = true;
  } else if (!kept.usageKnown && later.usageKnown) {
    kept.rawModel = later.rawModel ?? later.model;
    kept.inputTokens = later.inputTokens;
    kept.outputTokens = later.outputTokens;
    kept.reasoningTokens = later.reasoningTokens;
    kept.cachedInputTokens = later.cachedInputTokens;
    kept.cacheWriteTokens = later.cacheWriteTokens;
    kept.cacheWrite1hTokens = later.cacheWrite1hTokens;
    kept.serverToolCallCount = later.serverToolCallCount;
    kept.serverToolCostUsd = later.serverToolCostUsd;
    kept.costUsd = later.costUsd;
    kept.costExplicit = later.costExplicit;
    kept.costSource = later.costSource;
    kept.credits = later.credits;
    kept.creditsExplicit = later.creditsExplicit;
    kept.usageKnown = true;
  }
  if (kept.costUsd === undefined && !kept.errorType && !kept.usageKnown) {
    kept.costUsd = later.costUsd;
    kept.costSource = later.costSource;
  }
  // The latest provider classification wins; a known finish failure stays more specific.
  if (later.errorType || !later.fromSpan) {
    kept.errorType = later.errorType;
    kept.errorCount = later.errorCount;
  }
  if (!FINISH_ERRORS.has(String(kept.finishReason)))
    kept.finishReason = nonEmpty(later.finishReason) ?? kept.finishReason;
  else if (FINISH_ERRORS.get(String(later.finishReason)) === 'length')
    kept.finishReason = later.finishReason;
  if (kept.errorType) {
    kept.costUsd = reportedCost;
    kept.costExplicit = reportedCost !== undefined;
    kept.costSource = reportedCost !== undefined ? 'reported' : undefined;
    kept.credits = reportedCredits;
    kept.creditsExplicit = reportedCredits !== undefined;
    kept.serverToolCostUsd = undefined;
  } else if (!kept.costExplicit && reportedCost !== undefined) {
    kept.costUsd = reportedCost;
    kept.costExplicit = true;
    kept.costSource = 'reported';
    kept.serverToolCostUsd = undefined;
    kept.credits =
      reportedCredits ??
      (attemptedReportedCost === reportedCost ? later.credits : keptReportedCredits);
    kept.creditsExplicit = reportedCredits !== undefined;
  } else if (kept.credits === undefined && !kept.usageKnown) {
    kept.credits = later.credits;
    kept.creditsExplicit = later.creditsExplicit;
  }
  kept.model ??= later.model;
  kept.requestedModel ??= later.requestedModel;
  kept.agentName ??= later.agentName;
  kept.responseId ??= later.responseId;
  kept.serviceTier ??= later.serviceTier;
  kept.callPurpose ??= later.callPurpose;
  kept.fallbackUsed ??= later.fallbackUsed;
  kept.byok ??= later.byok;
  kept.latencyMs ??= later.latencyMs;
  kept.timeToFirstTokenMs ??= later.timeToFirstTokenMs;
}

/** A call's `usage_breakdown` group. */
const breakdownKey = (c: RecordedCall): string =>
  JSON.stringify([
    c.agentName ?? '',
    c.callPurpose ?? '',
    c.provider ?? '',
    c.model ?? '',
    c.requestedModel ?? '',
    c.serviceTier ?? '',
  ]);

/** Adds `call` to a folded group: totals summed; cost and fee known only when every call's is. */
function foldCall(into: RecordedCall, call: RecordedCall): void {
  const o = into.overflow ?? {
    ok: false,
    unpricedOk: false,
    unpricedServerTools: false,
    uncreditedOk: false,
  };
  into.overflow = o;
  if (!call.errorType) o.ok = true;
  if (!call.errorType && call.costUsd === undefined) o.unpricedOk = true;
  if (!call.errorType && call.credits === undefined) o.uncreditedOk = true;
  if (call.serverToolCallCount && call.serverToolCostUsd === undefined)
    o.unpricedServerTools = true;
  into.callCount += call.callCount;
  into.errorCount += call.errorCount;
  into.inputTokens += call.inputTokens;
  into.outputTokens += call.outputTokens;
  if (call.reasoningTokens !== undefined)
    into.reasoningTokens = (into.reasoningTokens ?? 0) + call.reasoningTokens;
  into.cachedInputTokens += call.cachedInputTokens;
  into.cacheWriteTokens += call.cacheWriteTokens;
  into.cacheWrite1hTokens += call.cacheWrite1hTokens;
  into.serverToolCallCount += call.serverToolCallCount;
  into.serverToolCostUsd = o.unpricedServerTools
    ? undefined
    : (into.serverToolCostUsd ?? 0) + (call.serverToolCostUsd ?? 0);
  // Priced sum; unknown when a successful call was unpriced (as the totals rule says).
  into.costUsd = o.unpricedOk
    ? undefined
    : into.costUsd === undefined && call.costUsd === undefined
      ? undefined
      : (into.costUsd ?? 0) + (call.costUsd ?? 0);
  into.costSource =
    into.costUsd === undefined
      ? undefined
      : leastCertain(into.costSource, call.costUsd === undefined ? undefined : call.costSource);
  into.credits = o.uncreditedOk
    ? undefined
    : into.credits === undefined && call.credits === undefined
      ? undefined
      : (into.credits ?? 0) + (call.credits ?? 0);
  // Read as one call by the totals: successful when any was.
  into.errorType = o.ok ? undefined : (into.errorType ?? call.errorType);
}

function emptyTool(calls = 1): RecordedTool {
  return {
    rawName: undefined,
    name: undefined,
    mcpServer: undefined,
    parentTool: undefined,
    calls,
    error: undefined,
    errorType: undefined,
    durationMs: undefined,
  };
}

/** Split Claude-style `mcp__server__tool` names once, at the core ingestion edge. */
function normalizeTool(
  name: string | undefined,
  mcpServer: string | undefined,
): { name: string | undefined; mcpServer: string | undefined } {
  if (!name?.startsWith('mcp__')) return { name, mcpServer };
  const separator = name.indexOf('__', 'mcp__'.length);
  if (separator < 0) return { name, mcpServer };
  const server = name.slice('mcp__'.length, separator);
  const tool = name.slice(separator + 2);
  // An explicit server wins over the one in the name.
  return server && tool ? { name: tool, mcpServer: mcpServer ?? server } : { name, mcpServer };
}

/** A declared event's category: the frozen outcome's, or a vendor failure merged after it froze. */
function eventErrorType(tool: RecordedTool, frozen: string | undefined): string | undefined {
  return tool.outputFailure && tool.errorType === 'api_error' ? 'api_error' : frozen;
}

/** A frozen outcome as a snapshot carries it, with a vendor category merged after it froze. */
function snapshotRuleOutcome(tool: RecordedTool, outcome: RuleOutcome): RuleOutcome {
  const errorType = eventErrorType(tool, outcome.error_type);
  return errorType ? { ...outcome, error_type: errorType } : outcome;
}

// A failure from any source sticks; the first measured duration and output win.
function mergeToolResult(tool: RecordedTool, result: ToolResult): void {
  if (result.outputFailure) tool.outputFailure = true;
  if (typeof result.error === 'boolean') tool.settled = true;
  mergeToolOutcome(tool, result);
  if (result.result !== undefined && tool.result === undefined) {
    if (state.config.toolRules.has(tool.rawName ?? tool.name ?? '')) tool.result = result.result;
    tool.settled = true;
  }
}

function mergeToolOutcome(tool: RecordedTool, result: ToolResult): void {
  if (typeof result.error === 'boolean') {
    tool.error = tool.error === true || result.error;
    if (result.error) tool.errorType ??= normalizeToolErrorType(result.errorType);
  }
  const ms = result.durationMs;
  if (tool.durationMs === undefined && typeof ms === 'number' && Number.isFinite(ms) && ms >= 0)
    tool.durationMs = ms;
}

const NO_OUTCOME = {
  error: undefined,
  errorType: undefined,
  durationMs: undefined,
  foldedErrors: undefined,
  foldedErrorTypes: undefined,
  foldedMeasured: undefined,
  foldedMs: undefined,
  foldedMaxMs: undefined,
} as const;

/** Adds a folded call's outcome to its group once, as `mergeToolOutcome` merges one call's. */
function foldOutcome(call: FoldedCall, result: ToolResult): void {
  const g = call.group;
  const failed = result.error;
  if (typeof failed === 'boolean') {
    const before = call.error;
    // Marked before the category is read, as mergeToolOutcome does: a report from its getter sees it.
    call.error = before === true || failed;
    g.foldedErrors ??= 0;
    if (failed && before !== true) {
      let type: string;
      try {
        type = normalizeToolErrorType(result.errorType);
      } catch (error) {
        // Nothing was counted: a later report of this failure still counts it.
        call.error = before;
        throw error;
      }
      g.foldedErrors += 1;
      g.foldedErrorTypes = { ...g.foldedErrorTypes, [type]: (g.foldedErrorTypes?.[type] ?? 0) + 1 };
    }
  }
  const ms = result.durationMs;
  if (!call.measured && typeof ms === 'number' && Number.isFinite(ms) && ms >= 0) {
    call.measured = true;
    g.foldedMeasured = (g.foldedMeasured ?? 0) + 1;
    g.foldedMs = (g.foldedMs ?? 0) + ms;
    g.foldedMaxMs = Math.max(g.foldedMaxMs ?? 0, ms);
  }
}

/**
 * A settled call kept past the cap restores into its folded group, so its outcome is written as group
 * totals: readers released before those keys ignore them, as they ignored that outcome.
 */
function asFoldedTotals(t: RecordedTool): RecordedTool {
  const g: RecordedTool = { ...t, ...NO_OUTCOME };
  foldRecord(g, t);
  return g;
}

/** Adds a record's outcome and measured durations, as `tool_breakdown` reads them, to a folded group. */
function foldRecord(group: RecordedTool, t: RecordedTool): void {
  const outcomes = noOutcomes();
  addOutcome(outcomes, t);
  if (outcomes.known) group.foldedErrors = (group.foldedErrors ?? 0) + outcomes.errors;
  for (const [type, n] of Object.entries(outcomes.errorTypes))
    group.foldedErrorTypes = {
      ...group.foldedErrorTypes,
      [type]: (group.foldedErrorTypes?.[type] ?? 0) + n,
    };
  if (outcomes.measured) {
    group.foldedMeasured = (group.foldedMeasured ?? 0) + outcomes.measured;
    group.foldedMs = (group.foldedMs ?? 0) + outcomes.ms;
    group.foldedMaxMs = Math.max(group.foldedMaxMs ?? 0, outcomes.maxMs);
  }
}

/** An object of nonnegative safe-integer counts, as `error_types` is written. */
function validCounts(value: unknown): boolean {
  return (
    !!value &&
    typeof value === 'object' &&
    !Array.isArray(value) &&
    Object.values(value).every((n) => typeof n === 'number' && Number.isSafeInteger(n) && n >= 0)
  );
}

function restoreErrorTypes(value: unknown): Record<string, number> | undefined {
  if (!validCounts(value)) return undefined;
  const types: Record<string, number> = {};
  for (const [key, n] of Object.entries(value as Record<string, number>)) {
    const type = normalizeToolErrorType(key);
    if (n) types[type] = (types[type] ?? 0) + n;
  }
  return Object.keys(types).length ? types : undefined;
}

interface ToolOutcomes {
  errors: number;
  known: boolean;
  ms: number;
  measured: number;
  maxMs: number;
  errorTypes: Record<string, number>;
}

interface ToolTotals extends ToolOutcomes {
  name: string;
  agentName: string | undefined;
  mcpServer: string | undefined;
  parentTool: string | undefined;
  calls: number;
}

const noOutcomes = (): ToolOutcomes => ({
  errors: 0,
  known: false,
  ms: 0,
  measured: 0,
  maxMs: 0,
  errorTypes: {},
});

/** Adds a record's failures and measured durations, and a folded group's totals, to `g`. */
function addOutcome(g: ToolOutcomes, t: RecordedTool): void {
  if (t.error !== undefined || t.foldedErrors !== undefined) g.known = true;
  if (t.error) {
    g.errors += t.calls;
    const type = t.errorType ?? 'api_error';
    g.errorTypes[type] = (g.errorTypes[type] ?? 0) + t.calls;
  }
  g.errors += t.foldedErrors ?? 0;
  for (const [type, n] of Object.entries(t.foldedErrorTypes ?? {}))
    g.errorTypes[type] = (g.errorTypes[type] ?? 0) + n;
  if (t.durationMs !== undefined) {
    g.ms += t.durationMs;
    g.measured += t.calls;
    g.maxMs = Math.max(g.maxMs, t.durationMs);
  }
  if (t.foldedMeasured) {
    g.ms += t.foldedMs ?? 0;
    g.measured += t.foldedMeasured;
    g.maxMs = Math.max(g.maxMs, t.foldedMaxMs ?? 0);
  }
}

function toolIdentity(tool: {
  agentName?: string | undefined;
  mcpServer?: string | undefined;
  name: string;
  parentTool?: string | undefined;
}): string[] {
  return [tool.agentName ?? '', tool.mcpServer ?? '', tool.name, tool.parentTool ?? ''];
}

/** One entry per agent/tool identity; measured durations may cover only part of the calls. */
function toolBreakdown(tools: readonly RecordedTool[]): Array<Record<string, unknown>> {
  const groups = new Map<string, ToolTotals>();
  for (const t of tools) {
    const name = t.name ?? UNKNOWN_TOOL;
    const key = JSON.stringify(toolIdentity({ ...t, name }));
    let g = groups.get(key);
    if (!g) {
      g = {
        name,
        agentName: t.agentName,
        mcpServer: t.mcpServer,
        parentTool: t.parentTool,
        calls: 0,
        ...noOutcomes(),
      };
      groups.set(key, g);
    }
    g.calls += t.calls;
    addOutcome(g, t);
  }
  return [...groups.values()]
    .sort((a, b) => {
      const left = toolIdentity(a);
      const right = toolIdentity(b);
      // UTF-16 code-unit order, as the Python SDK sorts: not locale-dependent.
      for (let i = 0; i < left.length; i += 1) {
        const [l, r] = [left[i] ?? '', right[i] ?? ''];
        if (l !== r) return l < r ? -1 : 1;
      }
      return 0;
    })
    .map((g) => {
      const entry: Record<string, unknown> = { tool_name: g.name, call_count: g.calls };
      if (g.agentName) entry.agent_name = g.agentName;
      if (g.mcpServer) entry.mcp_server = g.mcpServer;
      if (g.parentTool) entry.parent_tool = g.parentTool;
      if (g.known) entry.error_count = g.errors;
      if (g.errors)
        entry.error_types = Object.fromEntries(
          Object.entries(g.errorTypes).sort(([a], [b]) => (a < b ? -1 : 1)),
        );
      if (g.measured) {
        entry.duration_ms = Math.round(g.ms);
        entry.measured_count = g.measured;
        entry.max_duration_ms = Math.round(g.maxMs);
      }
      return entry;
    });
}

interface UsageTotals {
  call_count: number;
  input_tokens: number;
  output_tokens: number;
  cached_input_tokens: number;
  cache_write_tokens: number;
  cache_write_1h_tokens: number;
  server_tool_call_count: number;
  error_count: number;
}

/**
 * Creates an interaction and, for user-triggered ones, emits `ai_user_prompt_created`
 * (held until the first model call). Pair with `interaction.run(fn)` and `interaction.end()`.
 */
export function startInteraction(options: StartInteractionOptions = {}): Interaction {
  checkCaptureContent(options);
  const {
    inputMethod,
    promptText,
    emitPrompt = true,
    attachmentCount,
    attachmentTypes,
    ...rest
  } = options;
  const interaction = new Interaction(rest);
  interaction.keepPrompt(promptText);
  if (emitPrompt && interaction.trigger === 'user' && !interaction.resumed)
    interaction.emitPrompt({ inputMethod, promptText, attachmentCount, attachmentTypes });
  return interaction;
}

/**
 * One prompt, one answer. Runs `fn(interaction)` with the interaction (and its
 * identity) active, then ends it. When `fn` returns a `Response` with a streaming
 * body, or calls `interaction.bind(stream)`, the interaction ends when that stream
 * finishes instead. Errors thrown by `fn` end it with an error status and are rethrown.
 *
 * @example
 * ```ts
 * const answer = await aiInteraction({ userId, conversationId, feature: 'support_bot' }, () =>
 *   openai.chat.completions.create({ model: 'gpt-4o-mini', messages }),
 * );
 * ```
 */
export async function aiInteraction<T>(
  options: StartInteractionOptions,
  fn: (interaction: Interaction) => T | Promise<T>,
): Promise<T> {
  checkCaptureContent(options);
  const {
    userId,
    anonymousId,
    conversationId,
    feature,
    surface,
    accountId,
    onBehalfOf,
    analytics,
    context,
    request,
    cookies,
    identityFromCookies,
    agentVersion,
    variant,
  } = options ?? {};
  return aiContext(
    {
      userId,
      anonymousId,
      conversationId,
      feature,
      surface,
      accountId,
      onBehalfOf,
      analytics,
      context,
      request,
      cookies,
      identityFromCookies,
      agentVersion,
      variant,
    },
    async () => {
      const interaction = startInteraction(options);
      let result: Awaited<T>;
      try {
        result = await interaction.run(() => fn(interaction));
      } catch (err) {
        // The caller's error is rethrown as is, whatever ending the interaction does.
        safe(() => interaction.end(answerEnd(err)), 'aiInteraction');
        throw err;
      }
      return (
        safe(() => {
          let tracked = result;
          if (!interaction.isBound) {
            // A returned stream is read after the handler returns: the answer ends with it.
            if ((result instanceof Response && result.body) || isPlainStream(result))
              tracked = interaction.bind(result as Response) as Awaited<T>;
            else if (isStreamLike(result)) interaction.endAfterStreams();
          }
          // A paused run stays open for its resume.
          if (!interaction.isBound && !interaction.paused) interaction.end();
          return { tracked };
        }, 'aiInteraction') ?? { tracked: result }
      ).tracked;
    },
  );
}

/** An async generator or a plain web `ReadableStream`: safe to replace with a bound one of the same kind. */
const isPlainStream = (v: unknown): v is ReadableStream | AsyncGenerator =>
  Object.prototype.toString.call(v) === '[object AsyncGenerator]' ||
  (v instanceof ReadableStream && Object.getPrototypeOf(v) === ReadableStream.prototype);

/** A stream object with its own API (an SDK stream, a helper): returned as is. */
const isStreamLike = (v: unknown): boolean => {
  if (
    v instanceof ReadableStream ||
    (typeof v === 'object' && v !== null && Symbol.asyncIterator in v)
  )
    return true;
  const stream = (v as { stream?: unknown } | null)?.stream;
  return typeof stream === 'object' && stream !== null && Symbol.asyncIterator in stream;
};

/**
 * For adapters: the active interaction, or a new ephemeral one for a call made
 * outside any interaction (`trigger: system` unless the context has an identity).
 * Returns `[interaction, ephemeral]`; the adapter must end ephemeral interactions.
 * @deprecated Internal, removed in 1.0.
 */
export function resolveInteractionForCall({
  analytics,
}: { analytics?: AnalyticsClient | undefined } = {}): [Interaction, boolean] {
  return interactionForCall({ analytics, integration: undefined });
}

/**
 * @internal The interaction a provider call starting now belongs to: that of a framework run that
 * owns the work (a tracked OpenAI Agents run, even inside `joinInteraction`), so every observer of
 * the call and the framework's own record of it count it once, in one interaction; otherwise the
 * active one (under an interaction the app activated inside such a run, that one). `records`: the
 * caller records the call itself, failed or not.
 */
export function callInteraction(records: boolean): Interaction | undefined {
  for (const resolve of [...state.callOwnerResolvers]) {
    const owner = safe(() => resolve(records), 'call.owner');
    if (owner) return owner;
  }
  return activeInteraction();
}

/**
 * @internal The interaction a model call starting now reports into: the active one (its held
 * prompt event goes out now), or a new ephemeral one that the adapter must end. Ephemeral
 * interactions are never classified; one that follows an ended interaction links to it.
 */
export function interactionForCall({
  analytics,
  integration,
}: {
  analytics: AnalyticsClient | undefined;
  integration: Integration | undefined;
}): [Interaction, boolean] {
  const ambient = callInteraction(true);
  const spanInteraction = state.config.emitSpans
    ? state.spanStore.getStore()?.integrationSpan?.ctx.interaction
    : undefined;
  const active = ambient ?? (spanInteraction?.ended ? undefined : spanInteraction);
  if (active && !active.ended) {
    active.adoptAnalytics(analytics);
    active.callStarted(integration);
    return [active, false];
  }
  if (active) {
    warnOnce(
      'call-after-end',
      'a model call ran after its aiInteraction ended, so it is reported as a separate answer: return the stream or Response from the handler, or use interaction.bind(stream)',
    );
  }
  const { userId, anonymousId } = resolveIdentity({}, currentContext());
  const trigger: Trigger = userId || anonymousId ? 'user' : 'system';
  return [
    new Interaction({
      trigger,
      adapterAnalytics: analytics,
      classify: false,
      parentInteractionId: active?.id,
    }),
    true,
  ];
}

/** @internal Record through an SDK copy that may predate the response-history query. */
export function recordInteractionCall(interaction: Interaction, call: LlmCall): boolean {
  const responseId = call.responseId;
  const recorded = interaction.recordCall(call);
  if (recorded && responseId && typeof interaction.hasResponse !== 'function') {
    let seen = state.recordedResponseIds.get(interaction);
    if (!seen) {
      seen = new BoundedSet<string>(
        'interaction.responseIds',
        () => state.config.limits.maxCallsPerInteraction,
      );
      state.recordedResponseIds.set(interaction, seen);
    }
    seen.add(responseId);
  }
  return recorded;
}
