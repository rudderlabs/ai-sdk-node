import { ACTION_TYPES } from './constants.js';
import { resolveIdentity, withSessionId } from './cookies.js';
import { safe, warn } from './debug.js';
import { emit } from './emit.js';
import { debug } from './debug.js';
import { nonEmpty, surfaceOf } from './interaction.js';
import { redactText } from './redact.js';
import { state } from './state.js';
import type { ActionType, AnalyticsClient, MessageContext, Surface } from './types.js';

/** Options for {@link trackAction}. */
export interface TrackActionOptions {
  /** One of the standard action types. */
  actionType: ActionType;
  /** The `interaction_id` of the answer the user acted on. Required. */
  interactionId: string;
  /**
   * The answer's `conversation_id`. Required: pass it from your client along with
   * the interaction ID (falls back to the enclosing `aiContext`).
   */
  conversationId?: string | undefined;
  /**
   * Details such as `{ feedback_type: 'thumbs', feedback_value: 1 }`, or `{ card_kind, target_type }`
   * for `clicked_through`. `feedback_text` is free text and is dropped unless content capture is on.
   */
  actionDetails?: Record<string, unknown> | undefined;
  userId?: string | undefined;
  anonymousId?: string | undefined;
  /** Customer, workspace or tenant (`account_id`). Falls back to the enclosing `aiContext`. */
  accountId?: string | undefined;
  /** The human who owns the work acted on (`on_behalf_of`). Falls back to the enclosing `aiContext`. */
  onBehalfOf?: string | undefined;
  /** Where the user met the AI (`surface`). Falls back to the enclosing `aiContext`. */
  surface?: Surface | undefined;
  /** RudderStack client for this event. Falls back to the context, then the global client. */
  analytics?: AnalyticsClient | undefined;
  /** Extra message context for this event. */
  context?: MessageContext | undefined;
}

/**
 * Emits `ai_user_action` server-side, typically from a feedback endpoint. Never
 * throws: an event that cannot be made conformant (no `interactionId` or no
 * `conversationId`) is dropped with a warning. Sends nothing with `configure({ serverFeedback: false })`.
 * Never sets `source`: a server copy has none.
 *
 * @example
 * ```ts
 * trackAction({
 *   userId, interactionId, conversationId,
 *   actionType: 'feedback_given', actionDetails: { feedback_type: 'thumbs', feedback_value: 1 },
 * });
 * ```
 */
export function trackAction(options: TrackActionOptions): void {
  safe(() => {
    if (!state.config.serverFeedback) {
      debug('ai_user_action not sent: serverFeedback is off');
      return;
    }
    const { actionType, interactionId, actionDetails } = options ?? ({} as TrackActionOptions);
    const ctx = state.contextStore.getStore() ?? {};
    const conversationId = nonEmpty(options?.conversationId) ?? nonEmpty(ctx.conversationId);
    if (!interactionId || !conversationId) {
      warn('ai_user_action dropped: interactionId and conversationId are required');
      return;
    }
    // Custom action types are sent (the schema lists the standard ones), with a warning.
    if (!ACTION_TYPES.has(actionType)) warn(`non-standard action_type ${String(actionType)}`);
    const p: Record<string, unknown> = {
      conversation_id: conversationId,
      interaction_id: interactionId,
      action_type: actionType,
    };
    const accountId = nonEmpty(options.accountId) ?? nonEmpty(ctx.accountId);
    const onBehalfOf = nonEmpty(options.onBehalfOf) ?? nonEmpty(ctx.onBehalfOf);
    if (accountId) p.account_id = accountId;
    if (onBehalfOf) p.on_behalf_of = onBehalfOf;
    const surface = surfaceOf(options.surface) ?? surfaceOf(ctx.surface);
    if (surface) p.surface = surface;
    if (actionDetails) {
      const details = { ...actionDetails };
      // feedback_text is content: sent only when capture is on (the interaction's setting wins).
      const capture =
        state.interactionStore.getStore()?.captureContent ?? state.config.captureContent;
      if (!capture) delete details.feedback_text;
      // The spec types these fields as strings: drop a wrong-typed value rather than send an invalid event.
      const invalid = new Set(
        ['feedback_type', 'feedback_text', 'card_kind', 'target_type'].filter(
          (k) =>
            k in details &&
            (typeof details[k] !== 'string' ||
              (details[k] === '' && (k === 'card_kind' || k === 'target_type'))),
        ),
      );
      for (const key of invalid) warn(`action_details.${key} must be a string; dropped`);
      if (typeof details.feedback_text === 'string' && !invalid.has('feedback_text')) {
        const text = redactText(details.feedback_text);
        if (text === undefined) invalid.add('feedback_text');
        else details.feedback_text = text;
      }
      const kept = Object.entries(details).filter(([k]) => !invalid.has(k));
      // Absent rather than empty, like every other optional property.
      if (kept.length) p.action_details = Object.fromEntries(kept);
    }
    // Cookies come only from the enclosing context (middleware or interaction).
    const identity = resolveIdentity(
      { userId: options.userId, anonymousId: options.anonymousId },
      ctx,
    );
    emit(
      options.analytics ?? ctx.analytics ?? state.config.analytics,
      'ai_user_action',
      identity.userId,
      identity.anonymousId,
      p,
      {
        context: withSessionId(options.context ?? ctx.context, identity.sessionId),
        integration: 'manual',
      },
    );
  });
}
