import { ACTION_TYPES } from './constants.js';
import { safe, warn } from './debug.js';
import { emit } from './emit.js';
import { state } from './state.js';
import type { ActionType, AnalyticsClient, MessageContext } from './types.js';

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
   * Details such as `{ feedback_type: 'thumbs', feedback_value: 1 }`. `feedback_text`
   * is free text and is dropped unless content capture is on.
   */
  actionDetails?: Record<string, unknown> | undefined;
  userId?: string | undefined;
  anonymousId?: string | undefined;
  /** RudderStack client for this event. Falls back to the context, then the global client. */
  analytics?: AnalyticsClient | undefined;
  /** Extra message context for this event. */
  context?: MessageContext | undefined;
}

/**
 * Emits `ai_user_action` server-side, typically from a feedback endpoint. Never
 * throws: an event that cannot be made conformant (no `interactionId` or no
 * `conversationId`) is dropped with a warning.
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
    const { actionType, interactionId, actionDetails } = options ?? ({} as TrackActionOptions);
    const ctx = state.contextStore.getStore() ?? {};
    const conversationId = options?.conversationId ?? ctx.conversationId;
    if (!interactionId || !conversationId) {
      warn('ai_user_action dropped: interactionId and conversationId are required');
      return;
    }
    // The spec restricts action_type to the standard values: drop rather than send an invalid event.
    if (!ACTION_TYPES.has(actionType)) {
      warn(`ai_user_action dropped: non-standard action_type ${String(actionType)}`);
      return;
    }
    const p: Record<string, unknown> = {
      conversation_id: conversationId,
      interaction_id: interactionId,
      action_type: actionType,
    };
    if (actionDetails) {
      const details = { ...actionDetails };
      // free text is content: opt-in only
      // the active interaction's capture setting wins over the global one
      const capture =
        state.interactionStore.getStore()?.captureContent ?? state.config.captureContent;
      if (!capture) delete details.feedback_text;
      // The spec types these fields as strings: drop a wrong-typed value rather than send an invalid event.
      const invalid = new Set(
        ['feedback_type', 'feedback_text'].filter(
          (k) => k in details && typeof details[k] !== 'string',
        ),
      );
      for (const key of invalid) warn(`action_details.${key} must be a string; dropped`);
      p.action_details = Object.fromEntries(
        Object.entries(details).filter(([k]) => !invalid.has(k)),
      );
    }
    emit(
      options.analytics ?? ctx.analytics ?? state.config.analytics,
      'ai_user_action',
      options.userId ?? ctx.userId,
      options.anonymousId ?? ctx.anonymousId,
      p,
      { context: options.context ?? ctx.context, integration: 'manual' },
    );
  });
}
