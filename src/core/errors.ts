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
  cause?: unknown;
  code?: unknown;
  error?: { code?: unknown; error?: { code?: unknown } } | null;
  body?: { error?: { code?: unknown } | null } | null;
  constructor?: { name?: unknown };
  $metadata?: { httpStatusCode?: unknown } | null;
}

// Provider error codes of quota and rate limits, for errors without an HTTP status (stream events).
const RATE_LIMIT_CODES = new Set(['insufficient_quota', 'rate_limit_exceeded']);

export const TOOL_ERROR_TYPES: ReadonlySet<string> = new Set([
  'rate_limit',
  'timeout',
  'cancelled',
  'denied',
  'auth_error',
  'invalid_request',
  'connection_error',
  'api_error',
]);

export function normalizeToolErrorType(value: unknown): string {
  return typeof value === 'string' && TOOL_ERROR_TYPES.has(value) ? value : 'api_error';
}

/**
 * Maps a provider or framework error to a spec `error_type`: `rate_limit`, `timeout`,
 * `cancelled`, `auth_error`, `invalid_request`, `connection_error` or `api_error`.
 * Every HTTP 429 is `rate_limit`, including OpenAI `insufficient_quota` and other
 * quota or credit exhaustion errors, and so is an error carrying the code `insufficient_quota` or
 * `rate_limit_exceeded` without a status (a streamed error event); HTTP 408 and 504 are `timeout`.
 * AWS SDK errors: status from `$metadata.httpStatusCode`; `*Throttling*` is `rate_limit`, `AccessDenied*`
 * `auth_error`, `ValidationException` `invalid_request`.
 */
export function errorTypeForError(err: unknown): string {
  return errorType(err, 0);
}

function errorType(err: unknown, depth: number): string {
  const e = (err ?? {}) as ErrorLike;
  const name =
    `${typeof e.name === 'string' ? e.name : ''} ${typeof e.constructor?.name === 'string' ? e.constructor.name : ''}`.toLowerCase();
  const status =
    typeof e.status === 'number' ? e.status : (e.statusCode ?? e.$metadata?.httpStatusCode);
  const codes = [e.code, e.error?.code, e.error?.error?.code, e.body?.error?.code];
  if (
    status === 429 ||
    name.includes('ratelimit') ||
    name.includes('throttling') ||
    codes.some((c) => typeof c === 'string' && RATE_LIMIT_CODES.has(c))
  )
    return 'rate_limit';
  if (status === 408 || status === 504 || name.includes('timeout')) return 'timeout';
  if (name.includes('abort') || name.includes('cancel')) return 'cancelled';
  if (
    status === 401 ||
    status === 403 ||
    name.includes('authentication') ||
    name.includes('permissiondenied') ||
    name.includes('accessdenied')
  ) {
    return 'auth_error';
  }
  if (
    status === 400 ||
    status === 422 ||
    name.includes('badrequest') ||
    name.includes('unprocessable') ||
    name.includes('validationexception')
  ) {
    return 'invalid_request';
  }
  if (name.includes('connection')) return 'connection_error';
  // The OpenAI Agents SDK stops a run at its turn limit.
  if (name.includes('maxturnsexceeded')) return 'max_turns';
  // The OpenAI SDK's parse helpers throw these on a completed (billed) call: name the finish reason.
  if (name.includes('lengthfinishreason')) return 'length';
  if (name.includes('contentfilterfinishreason')) return 'content_filter';
  // Retry wrappers (the Vercel AI SDK's RetryError) carry the provider error that ended them, and
  // framework errors (LangChain's ContextOverflowError) the provider error that caused them.
  // Bounded: a cycle of causes must not recurse forever.
  if (depth < 5 && e.lastError && e.lastError !== err) return errorType(e.lastError, depth + 1);
  if (depth < 5 && e.cause && e.cause !== err) return errorType(e.cause, depth + 1);
  return 'api_error';
}

/** The `response_status` an error ends an answer with. */
export function statusForError(err: unknown): ResponseStatus {
  return statusForErrorType(errorTypeForError(err));
}

/** Caps a run stops at before finishing: its answer is `incomplete`, not failed. */
const CAPS: ReadonlySet<string> = new Set(['max_turns', 'max_budget_usd', 'length']);

export function statusForErrorType(errorType: string): ResponseStatus {
  if (errorType === 'timeout') return 'timeout';
  if (errorType === 'cancelled') return 'cancelled';
  if (CAPS.has(errorType)) return 'incomplete';
  return 'error';
}
