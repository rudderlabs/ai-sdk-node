import { state } from './state.js';
import type { ResponseStatus } from './types.js';

/**
 * Marks an error as recorded. When a provider wrapper and a framework callback both see
 * the same failed call, the first records it and the second skips it.
 */
export function markRecorded(err: unknown): void {
  if (err && typeof err === 'object') state.recordedErrors.add(err);
}

/** Whether another adapter already recorded this error as a failed call. */
export function wasRecorded(err: unknown): boolean {
  return Boolean(err && typeof err === 'object' && state.recordedErrors.has(err));
}

interface ErrorLike {
  name?: unknown;
  status?: unknown;
  statusCode?: unknown;
  lastError?: unknown;
  constructor?: { name?: unknown };
}

/**
 * Maps a provider or framework error to a spec `error_type`: `rate_limit`, `timeout`,
 * `cancelled`, `auth_error`, `invalid_request`, `connection_error` or `api_error`.
 * Every HTTP 429 is `rate_limit`, including OpenAI `insufficient_quota` and other
 * quota or credit exhaustion errors; HTTP 408 and 504 are `timeout`.
 */
export function errorTypeForError(err: unknown): string {
  const e = (err ?? {}) as ErrorLike;
  const name =
    `${typeof e.name === 'string' ? e.name : ''} ${typeof e.constructor?.name === 'string' ? e.constructor.name : ''}`.toLowerCase();
  const status = typeof e.status === 'number' ? e.status : e.statusCode;
  if (status === 429 || name.includes('ratelimit')) return 'rate_limit';
  if (status === 408 || status === 504 || name.includes('timeout')) return 'timeout';
  if (name.includes('abort') || name.includes('cancel')) return 'cancelled';
  if (
    status === 401 ||
    status === 403 ||
    name.includes('authentication') ||
    name.includes('permissiondenied')
  ) {
    return 'auth_error';
  }
  if (
    status === 400 ||
    status === 422 ||
    name.includes('badrequest') ||
    name.includes('unprocessable')
  ) {
    return 'invalid_request';
  }
  if (name.includes('connection')) return 'connection_error';
  // Retry wrappers (the Vercel AI SDK's RetryError) carry the provider error that ended them.
  if (e.lastError && e.lastError !== err) return errorTypeForError(e.lastError);
  return 'api_error';
}

/** The `response_status` an error ends an answer with. */
export function statusForError(err: unknown): ResponseStatus {
  return statusForErrorType(errorTypeForError(err));
}

export function statusForErrorType(errorType: string): ResponseStatus {
  if (errorType === 'timeout') return 'timeout';
  if (errorType === 'cancelled') return 'cancelled';
  return 'error';
}
