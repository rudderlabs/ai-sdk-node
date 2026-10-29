import type {
  ActionType,
  AttachmentType,
  BlockReason,
  Confidence,
  PauseReason,
  ResponseStatus,
  ServiceTier,
  Surface,
} from './types.js';

/** Version of the AI events spec the events follow, sent as `context.wrapperLibrary.specVersion`. */
export const SPEC_VERSION = '0.3.0';

/** `anonymousId` used for system-triggered events that have no user identity. */
export const SYSTEM_ANONYMOUS_ID = 'ai_system';

/** Package name sent as `context.wrapperLibrary.name`. */
export const LIBRARY_NAME = '@rudderstack/ai';

export const ACTION_TYPES: ReadonlySet<ActionType> = new Set([
  'feedback_given',
  'feedback_retracted',
  'feedback_dismissed',
  'copied_response',
  'shared',
  'exported',
  'reported',
  'regenerated',
  'accepted',
  'rejected',
  'edited',
  'reverted',
  'clicked_through',
]);

export const RESPONSE_STATUSES: ReadonlySet<ResponseStatus> = new Set([
  'success',
  'error',
  'timeout',
  'cancelled',
  'paused',
  'incomplete',
  'blocked',
]);

export const PAUSE_REASONS: ReadonlySet<PauseReason> = new Set([
  'approval',
  'human_input',
  'deferred_tool',
  'auth_required',
  'other',
]);

export const BLOCK_REASONS: ReadonlySet<BlockReason> = new Set([
  'guardrail',
  'policy',
  'unsupported',
  'skipped',
  'other',
]);

export const CONFIDENCES: ReadonlySet<Confidence> = new Set(['low', 'medium', 'high']);

export const SURFACES: ReadonlySet<Surface> = new Set([
  'web',
  'mobile',
  'slack',
  'teams',
  'email',
  'chatgpt_app',
  'claude_app',
  'ide',
  'api',
  'other',
]);

export const SERVICE_TIERS: ReadonlySet<ServiceTier> = new Set([
  'batch',
  'flex',
  'standard',
  'fast',
  'other',
]);

export const ATTACHMENT_TYPES: ReadonlySet<AttachmentType> = new Set([
  'image',
  'audio',
  'video',
  'pdf',
  'file',
]);
