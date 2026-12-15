import { InteractionRegistry } from './interaction-registry.js';
import type { SdkSpanContext, WrapperSpan } from './span.js';
import { AsyncLocalStorage } from 'node:async_hooks';
import type { ClassifierConfig } from './classify.js';
import type { CreditsFn } from './pricing.js';
import type { EvaluateFn } from './score.js';
import type { CookieInput, RequestLike } from './cookies.js';
import type { OnErrorFn } from './debug.js';
import type { CallDetails, Interaction } from './interaction.js';
import type { RedactFn } from './redact.js';
import type { CaptureContent } from './capture.js';
import type { ToolEventRule } from './tool-rules.js';
import type { AnalyticsClient, MessageContext, Surface } from './types.js';

/** Request-scoped defaults set with `aiContext()`. */
export interface AiContextValues {
  userId?: string | undefined;
  anonymousId?: string | undefined;
  conversationId?: string | undefined;
  feature?: string | undefined;
  /** Customer, workspace or tenant the work is for (`account_id`). */
  accountId?: string | undefined;
  /** The human who requested or owns the work (`on_behalf_of`); not the actor. */
  onBehalfOf?: string | undefined;
  /** Where the user met the AI (`surface`): `web`, `mobile`, `slack`, `api`… */
  surface?: Surface | undefined;
  /** Version of the agent or AI feature that answers (`agent_version`), as you name it. */
  agentVersion?: string | undefined;
  /** Experiment arm or rollout variant (`variant`), for example `control`. */
  variant?: string | undefined;
  analytics?: AnalyticsClient | undefined;
  context?: MessageContext | undefined;
  /**
   * The incoming request: its RudderStack JavaScript SDK cookies supply `anonymousId`,
   * `context.sessionId` and a fallback `userId`. Explicit values always win.
   */
  request?: RequestLike | undefined;
  /** The same cookies as a raw `Cookie` header or a name-to-value map. Wins over `request`. */
  cookies?: CookieInput | undefined;
  /**
   * Overrides the global `identityFromCookies` for interactions inside.
   * @internal
   */
  identityFromCookies?: boolean | undefined;
  /**
   * Whether the client went away (request closed, stream aborted); set by the middleware.
   * @internal
   */
  disconnected?: (() => boolean) | undefined;
}

export interface TokenRates {
  input: number;
  output: number;
  cachedInput?: number;
  cacheWrite?: number;
  cacheWrite1h?: number;
}

export interface Price extends TokenRates {
  /** Token-cost multiplier per normalised service tier. */
  tiers?: Partial<Record<string, number>>;
  /** Rates for every token of a call whose input exceeds `threshold` tokens. */
  longContext?: TokenRates & { threshold: number };
  /** USD per provider-hosted tool call, by tool kind (`web_search`). */
  serverTools?: Record<string, number>;
}

interface State {
  config: {
    analytics: AnalyticsClient | null;
    /** As configured; resolve with `resolveCapture`. */
    captureContent: CaptureContent;
    emitLlmCalls: boolean;
    emitSpans: boolean;
    emitTaskStarted: boolean;
    toolBreakdown: boolean;
    identityFromCookies: boolean;
    defaultPrices: boolean;
    preferRegisteredPrices: boolean;
    /** `true`: built-in masking; a function: built-ins then the hook; `false`: off. */
    redact: boolean | RedactFn;
    /** Declared tool events, by tool name. */
    toolRules: Map<string, ToolEventRule>;
    /** Intent classification; `null` when off. */
    classifier: ClassifierConfig | null;
    /** Explicit Azure OpenAI deployment name to base model mappings for pricing. */
    azureDeploymentModels: Map<string, string>;
    /** Send `ai_user_action` from `trackAction`; off when the browser sends its own copy. */
    serverFeedback: boolean;
    /** Scores ended interactions; `null` when off. */
    evaluator: EvaluateFn | null;
    /** Prices calls in the app's own credits; `null` when off. */
    credits: CreditsFn | null;
    /** Told about contained failures; `null`: one console warning per kind. */
    onError: OnErrorFn | null;
    /** Memory limits. */
    limits: Limits;
    /** Flush (2 s at most) on `beforeExit` when events were sent since the last flush. */
    flushOnExit: boolean;
    /** Share of each event to keep, by event name; events without a rate are all sent. */
    sampleRates: Map<string, number>;
  };
  spanStore: AsyncLocalStorage<SdkSpanContext>;
  /** The innermost `joinInteraction` scope: the joined interaction, and the one it was entered from. */
  joinStore: AsyncLocalStorage<{ interaction: Interaction; outer: Interaction | undefined }>;
  /**
   * A fresh token per explicit activation (`interaction.run`, so `aiInteraction` and `aiTask` too);
   * joins and restored bindings keep the enclosing one. Integrations compare it with the token a
   * framework run started under, to tell an interaction the app activated inside that run.
   */
  activationStore: AsyncLocalStorage<object>;
  integrationSpanResolvers: Set<() => SdkSpanContext | undefined>;
  /**
   * Framework runs that own the work started in them (a tracked OpenAI Agents run): each returns
   * the interaction a provider call starting now belongs to, or `undefined` to leave it to the
   * active one. `records`: the caller (a wrapper, a span processor with product events) records
   * that call itself, failed or not. Shared, so every module format follows the same run.
   */
  callOwnerResolvers: Set<(records: boolean) => Interaction | undefined>;
  /** Shared cells let old async bindings follow JSON continuations without retaining a chain of segments. */
  interactionContinuations: WeakMap<Interaction, { current: Interaction }>;
  /** Synchronous wrapper metadata shared across package copies. */
  callDetails: CallDetails | undefined;
  /** onError is application code, including across package copies. */
  errorHandlerDepth: number;
  callbackSequence: number;
  errorHandlerCallbackEntry: number;
  contextStore: AsyncLocalStorage<AiContextValues>;
  interactionStore: AsyncLocalStorage<Interaction>;
  prices: Map<string, Price>;
  /** Errors already recorded as a failed call, so a second observer of the same call skips them. */
  recordedErrors: WeakSet<object>;
  /** The error_type of the failed call each error is (a separate map: older copies share the set). */
  recordedErrorTypes: WeakMap<object, string>;
  /** Interactions not yet ended, by id, so finished spans can report into them. */
  openInteractions: Map<string, WeakRef<Interaction>>;
  /** Response IDs recorded through newer observers into an older interaction without hasResponse. */
  recordedResponseIds: WeakMap<Interaction, Set<string>>;
  /** Paused interaction routing by public ID; restore reservations live in interactionRegistry. */
  pausedInteractions: Map<string, WeakRef<Interaction>>;
  /** Per-object ownership shared with current and keyed-only older SDK copies. */
  interactionRegistry?: InteractionRegistry;
  /** Set while the SDK makes its own model calls (the classifier): nothing inside is tracked. */
  untracked: AsyncLocalStorage<boolean>;
  /** Every RudderStack client the SDK sent through or was given, for `flush()`. */
  clients: Set<WeakRef<object>>;
  clientSeen: WeakSet<object>;
  /** Provider streams the wrappers track, to the callbacks that run when each one finishes. */
  trackedStreams: WeakMap<object, Array<() => void>>;
  /** Pending wrapper completions shared across ESM, CommonJS and other loaded SDK copies. */
  pendingWrapperSpans: Map<object, () => void>;
  /** Start order of SDK spans and the OTel model-call spans a span processor saw, to tell nesting. */
  spanSeq: number;
  /** OTel model-call spans a span processor saw start outside any SDK call span: their interaction and start order. */
  otelCallSpans: WeakMap<object, OtelCallOwner>;
  /** Inner model-call spans covered by a sendable SDK call, shared across processors/copies. */
  coveredOtelCallSpans: WeakSet<object>;
  /** Covered OTel subtrees need only the SDK owner's IDs after their model span ends. */
  otelSpanDelivery: WeakMap<object, { owner: Pick<WrapperSpan, 'traceId' | 'spanId'> }>;
  /** Effective app parents, including children started by an earlier processor's onStart. */
  otelSpanParents: WeakMap<object, object>;
  /** Original OTel IDs already handed to a client; their parent cannot subsequently disappear. */
  rawOtelSpansSent: WeakSet<object>;
  publishedOtelParents: WeakSet<object>;
  /** Interactions a span processor with `linkTraceId` linked to their spans' trace. */
  traceLinked: WeakSet<object>;
  /** Events were sent since the last flush: the exit hook has something to do. */
  unflushed: boolean;
  /** `shutdown()` ran: new background work (classification, evaluation) is dropped. */
  shuttingDown: boolean;
  /** The `beforeExit` hook is registered (once per process). */
  exitHook: boolean;
  /** `client_outdated` was reported (once per process). */
  outdatedClientReported: boolean;
}

/** Memory limits, all configurable with `configure({ limits })`. */
export interface Limits {
  /** Interactions open at once; past it new ones run untracked. */
  maxOpenInteractions: number;
  /** An interaction open longer than this is ended as `incomplete` (`end_reason: ttl_expired`). */
  interactionTtlMs: number;
  /** Model calls, and tool calls, stored per interaction; past it only the totals grow. */
  maxCallsPerInteraction: number;
  /** Entries in each integration map (MCP, OpenAI Agents, Claude Agent SDK, clients). */
  maxMapEntries: number;
}

export const DEFAULT_LIMITS: Readonly<Limits> = Object.freeze({
  maxOpenInteractions: 10_000,
  interactionTtlMs: 3_600_000,
  maxCallsPerInteraction: 1_000,
  maxMapEntries: 10_000,
});

/** A model-call span observed at start, shared across processors and package copies. */
export interface OtelCallOwner {
  interactionId: string;
  seq: number;
  replaced: boolean;
}

// Share config, prices and contexts across ESM/CJS package copies through globalThis.
const KEY = Symbol.for('@rudderstack/ai.state');
const holder = globalThis as typeof globalThis & { [KEY]?: State };

const fresh = (): State => ({
  config: {
    analytics: null,
    captureContent: false,
    emitLlmCalls: false,
    emitSpans: false,
    emitTaskStarted: false,
    toolBreakdown: false,
    identityFromCookies: true,
    defaultPrices: true,
    preferRegisteredPrices: false,
    redact: true,
    toolRules: new Map(),
    classifier: null,
    azureDeploymentModels: new Map(),
    serverFeedback: true,
    evaluator: null,
    credits: null,
    onError: null,
    limits: { ...DEFAULT_LIMITS },
    flushOnExit: true,
    sampleRates: new Map(),
  },
  spanStore: new AsyncLocalStorage<SdkSpanContext>(),
  joinStore: new AsyncLocalStorage<{ interaction: Interaction; outer: Interaction | undefined }>(),
  activationStore: new AsyncLocalStorage<object>(),
  integrationSpanResolvers: new Set(),
  callOwnerResolvers: new Set(),
  interactionContinuations: new WeakMap(),
  callDetails: undefined,
  errorHandlerDepth: 0,
  callbackSequence: 0,
  errorHandlerCallbackEntry: 0,
  contextStore: new AsyncLocalStorage<AiContextValues>(),
  interactionStore: new AsyncLocalStorage<Interaction>(),
  prices: new Map<string, Price>(),
  recordedErrors: new WeakSet<object>(),
  recordedErrorTypes: new WeakMap<object, string>(),
  openInteractions: new Map<string, WeakRef<Interaction>>(),
  recordedResponseIds: new WeakMap<Interaction, Set<string>>(),
  pausedInteractions: new Map<string, WeakRef<Interaction>>(),
  untracked: new AsyncLocalStorage<boolean>(),
  clients: new Set<WeakRef<object>>(),
  clientSeen: new WeakSet<object>(),
  trackedStreams: new WeakMap<object, Array<() => void>>(),
  pendingWrapperSpans: new Map<object, () => void>(),
  spanSeq: 0,
  otelCallSpans: new WeakMap<object, OtelCallOwner>(),
  coveredOtelCallSpans: new WeakSet<object>(),
  otelSpanDelivery: new WeakMap(),
  otelSpanParents: new WeakMap(),
  rawOtelSpansSent: new WeakSet(),
  publishedOtelParents: new WeakSet(),
  traceLinked: new WeakSet<object>(),
  unflushed: false,
  shuttingDown: false,
  exitHook: false,
  outdatedClientReported: false,
});

/**
 * The shared state, with any field an older copy of this package (another version loaded in the
 * same process) did not create filled in, so neither copy breaks.
 */
function shared(): State {
  const existing = holder[KEY] as
    (Partial<State> & { config?: Partial<State['config']> }) | undefined;
  if (!existing) return (holder[KEY] = fresh());
  const defaults = fresh();
  for (const [key, value] of Object.entries(defaults) as Array<[keyof State, unknown]>) {
    if (key !== 'config') (existing as Record<string, unknown>)[key] ??= value;
  }
  existing.config ??= defaults.config;
  for (const [key, value] of Object.entries(defaults.config)) {
    (existing.config as Record<string, unknown>)[key] ??= value;
  }
  return existing as State;
}

export const state: State = shared();

export const interactionOwners = (state.interactionRegistry ??= new InteractionRegistry(
  state.openInteractions,
  state.pausedInteractions,
  () => state.config.limits.maxOpenInteractions,
  () => state.config.limits.maxMapEntries,
));

state.interactionContinuations ??= new WeakMap();

/** @internal The logical owner of an interaction binding across in-process JSON restoration. */
export function continuedInteraction(
  interaction: Interaction | undefined,
): Interaction | undefined {
  return interaction
    ? (state.interactionContinuations.get(interaction)?.current ?? interaction)
    : undefined;
}

/** @internal A queued scope follows the current segment, including its terminal state. */
export function activeInteraction(): Interaction | undefined {
  return continuedInteraction(state.interactionStore.getStore());
}
