import type { ActionType, ResponseStatus } from './types.js';

/** Version of the AI events spec the events follow, sent as `context.wrapperLibrary.specVersion`. */
export const SPEC_VERSION = '0.2.0';

/** `anonymousId` used for system-triggered events that have no user identity. */
export const SYSTEM_ANONYMOUS_ID = 'ai_system';

/** Package name sent as `context.wrapperLibrary.name`. */
export const LIBRARY_NAME = '@rudderstack/ai';

export const ACTION_TYPES: ReadonlySet<ActionType> = new Set([
  'feedback_given',
  'feedback_retracted',
  'copied_response',
  'shared',
  'reported',
  'regenerated',
]);

export const RESPONSE_STATUSES: ReadonlySet<ResponseStatus> = new Set([
  'success',
  'error',
  'timeout',
  'cancelled',
  'paused',
]);
