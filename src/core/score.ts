import { buildTurn, DEFAULT_OUTCOMES, enqueue, isolated, withTimeout } from './classify.js';
import type { TurnMessage, TurnSnapshot } from './classify.js';
import { resolveIdentity, withSessionId } from './cookies.js';
import { reportError, safe, warn } from './debug.js';
import { emit } from './emit.js';
import { nonEmpty, surfaceOf, versions } from './interaction.js';
import { redactText } from './redact.js';
import { state } from './state.js';
import type { AnalyticsClient, MessageContext, Surface, Trigger } from './types.js';

/**
 * Production evaluation scores (`ai_interaction_scored`): from a configured evaluator after each
 * successful answer, or sent by the app with {@link trackScore} for scores from elsewhere.
 */

/** Who or what gave a score: an LLM judge, a deterministic check or a person. */
export type Evaluator = 'model' | 'code' | 'human';

/** One score of an interaction. At least one of `scoreValue` and `scoreLabel`. */
export interface Score {
  /** What was scored, for example `groundedness` (`evaluation_name`). */
  evaluationName: string;
  /** The numeric score (`score_value`). */
  scoreValue?: number | undefined;
  /** The label, for example `pass` (`score_label`). */
  scoreLabel?: string | undefined;
  /** `model` (an LLM judge), `code` (a deterministic check) or `human`. */
  evaluator: Evaluator;
  /** `true` when the interaction was picked by sampling rather than scored every time. */
  sampled?: boolean | undefined;
  /**
   * Why the score was given. Sent only with content capture on, masked and capped at 280
   * characters. Treat as personal data.
   */
  explanation?: string | undefined;
}

/** What an evaluator sees of one successful interaction. Tool names only, never arguments or results. */
export interface EvaluationTurn {
  interactionId: string;
  conversationId: string;
  prompt: string | undefined;
  answer: string | undefined;
  toolNames: string[];
  /** Earlier messages, oldest first, within the classifier's character cap. */
  history: TurnMessage[];
}

/**
 * Your evaluator, for `configure({ evaluator })`: scores one successful interaction after its
 * answer is out. Return one score, several, or none. Nothing waits for it; its own model calls
 * are never tracked.
 */
export type EvaluateFn = (
  turn: EvaluationTurn,
) =>
  | Score
  | readonly Score[]
  | null
  | undefined
  | Promise<Score | readonly Score[] | null | undefined>;

const EVALUATORS: ReadonlySet<string> = new Set(['model', 'code', 'human']);
const EXPLANATION_CHARS = 280;
const EVALUATE_TIMEOUT_MS = 5000;

/** Validates `configure({ evaluator })`: a function, or `null` to turn it off. */
export function evaluatorConfig(evaluator: unknown): EvaluateFn | null {
  if (evaluator === null || evaluator === undefined) return null;
  if (typeof evaluator !== 'function')
    throw new TypeError('evaluator must be a function (turn) => score(s)');
  return evaluator as EvaluateFn;
}

/** `explanation` as sent: masked, then capped at 280 code points; `undefined` when masking fails. */
function explanationOf(raw: unknown): string | undefined {
  if (typeof raw !== 'string') return undefined;
  const masked = redactText(raw);
  if (masked === undefined) return undefined;
  const text = Array.from(masked.trim()).slice(0, EXPLANATION_CHARS).join('').trim();
  return text || undefined;
}

/** The score's properties, or why it cannot be sent. */
function scoreProperties(score: Score, captureContent: boolean): Record<string, unknown> | string {
  const s = (score ?? {}) as Partial<Score>;
  if (typeof s.evaluationName !== 'string' || !s.evaluationName)
    return 'evaluationName is required';
  if (typeof s.evaluator !== 'string' || !EVALUATORS.has(s.evaluator))
    return 'evaluator must be model, code or human';
  const value =
    typeof s.scoreValue === 'number' && Number.isFinite(s.scoreValue) ? s.scoreValue : undefined;
  const label = typeof s.scoreLabel === 'string' && s.scoreLabel ? s.scoreLabel : undefined;
  if (value === undefined && label === undefined) return 'scoreValue or scoreLabel is required';
  const p: Record<string, unknown> = { evaluation_name: s.evaluationName };
  if (value !== undefined) p.score_value = value;
  if (label !== undefined) p.score_label = label;
  p.evaluator = s.evaluator;
  if (typeof s.sampled === 'boolean') p.sampled = s.sampled;
  const explanation = captureContent ? explanationOf(s.explanation) : undefined;
  if (explanation) p.explanation = explanation;
  return p;
}

/**
 * Queues the configured evaluator for an ended, successful interaction. `send` gets each valid
 * score's properties; invalid scores are dropped with a warning. The promise settles when done.
 */
export function scheduleEvaluation(
  interaction: { id: string; conversationId: string; captureContent: boolean },
  snapshot: TurnSnapshot,
  send: (properties: Record<string, unknown>) => void,
): Promise<void> | undefined {
  const evaluate = state.config.evaluator;
  if (!evaluate) return undefined;
  const {
    intents: _intents,
    outcomes: _outcomes,
    ...turn
  } = buildTurn(interaction, snapshot, {
    client: undefined,
    model: undefined,
    classify: undefined,
    intents: undefined,
    outcomes: DEFAULT_OUTCOMES,
    intentSummary: false,
    timeoutMs: EVALUATE_TIMEOUT_MS,
  });
  return enqueue(async () => {
    let result: Awaited<ReturnType<EvaluateFn>>;
    try {
      result = await isolated(() => withTimeout(async () => evaluate(turn), EVALUATE_TIMEOUT_MS));
    } catch (err) {
      reportError('user_callback', 'evaluation', err);
      return;
    }
    const scores: readonly Score[] = Array.isArray(result)
      ? result
      : result
        ? [result as Score]
        : [];
    for (const score of scores) {
      const p = scoreProperties(score, interaction.captureContent);
      if (typeof p === 'string') warn(`ai_interaction_scored dropped: ${p}`);
      else send(p);
    }
  });
}

/** Options for {@link trackScore}: the score plus the interaction it is for. */
export interface TrackScoreOptions extends Score {
  /** The `interaction_id` of the answer scored. Required. */
  interactionId: string;
  /** The answer's `conversation_id`. Required (falls back to the enclosing `aiContext`). */
  conversationId?: string | undefined;
  userId?: string | undefined;
  anonymousId?: string | undefined;
  /** The answer's AI feature (`feature`). Falls back to the enclosing `aiContext`. */
  feature?: string | undefined;
  /** Where the user met the AI (`surface`). Falls back to the enclosing `aiContext`. */
  surface?: Surface | undefined;
  /** `user` or `system`: who started the scored answer. */
  trigger?: Trigger | undefined;
  /** Customer, workspace or tenant (`account_id`). Falls back to the enclosing `aiContext`. */
  accountId?: string | undefined;
  /** The human who owns the work scored (`on_behalf_of`). Falls back to the enclosing `aiContext`. */
  onBehalfOf?: string | undefined;
  /** Version of the agent or AI feature (`agent_version`). Falls back to the enclosing `aiContext`. */
  agentVersion?: string | undefined;
  /** Experiment arm or rollout variant (`variant`). Falls back to the enclosing `aiContext`. */
  variant?: string | undefined;
  /** RudderStack client for this event. Falls back to the context, then the global client. */
  analytics?: AnalyticsClient | undefined;
  /** Extra message context for this event. */
  context?: MessageContext | undefined;
}

/**
 * Emits `ai_interaction_scored` for a score from elsewhere: a human review, an offline judge.
 * Never throws: a score that cannot be made conformant (no `interactionId`, `conversationId`,
 * `evaluationName`, valid `evaluator`, or neither value nor label) is dropped with a warning.
 *
 * @example
 * ```ts
 * trackScore({
 *   interactionId, conversationId,
 *   evaluationName: 'helpfulness', scoreValue: 4, evaluator: 'human',
 * });
 * ```
 */
export function trackScore(options: TrackScoreOptions): void {
  safe(() => {
    const o = options ?? ({} as TrackScoreOptions);
    const ctx = state.contextStore.getStore() ?? {};
    const conversationId = nonEmpty(o.conversationId) ?? nonEmpty(ctx.conversationId);
    if (!nonEmpty(o.interactionId) || !conversationId) {
      warn('ai_interaction_scored dropped: interactionId and conversationId are required');
      return;
    }
    const capture =
      state.interactionStore.getStore()?.captureContent ?? state.config.captureContent;
    const score = scoreProperties(o, capture);
    if (typeof score === 'string') {
      warn(`ai_interaction_scored dropped: ${score}`);
      return;
    }
    const p: Record<string, unknown> = {
      conversation_id: conversationId,
      interaction_id: o.interactionId,
    };
    const feature = nonEmpty(o.feature) ?? nonEmpty(ctx.feature);
    if (feature) p.feature = feature;
    const surface = surfaceOf(o.surface) ?? surfaceOf(ctx.surface);
    if (surface) p.surface = surface;
    const accountId = nonEmpty(o.accountId) ?? nonEmpty(ctx.accountId);
    const onBehalfOf = nonEmpty(o.onBehalfOf) ?? nonEmpty(ctx.onBehalfOf);
    if (accountId) p.account_id = accountId;
    if (onBehalfOf) p.on_behalf_of = onBehalfOf;
    Object.assign(p, versions(o, ctx));
    if (o.trigger === 'user' || o.trigger === 'system') p.trigger = o.trigger;
    Object.assign(p, score);
    const identity = resolveIdentity({ userId: o.userId, anonymousId: o.anonymousId }, ctx);
    emit(
      o.analytics ?? ctx.analytics ?? state.config.analytics,
      'ai_interaction_scored',
      identity.userId,
      identity.anonymousId,
      p,
      {
        context: withSessionId(o.context ?? ctx.context, identity.sessionId),
        integration: 'manual',
      },
    );
  });
}
