import { state } from './state.js';
import { readField } from './defensive.js';
import type { ResponseStatus } from './types.js';

/** A spec `error_type`, including provider and framework run-limit types. */
export type ErrorType = string;

/**
 * Classifies an error exactly as an interaction ended by that error would record it.
 * Preserves a recorded provider error in its cause chain; ordinary application errors
 * are `app_error`. Also returns `rate_limit`, `timeout`, `api_error`, `context_limit`,
 * `cancelled`, `auth_error`, `invalid_request`, `connection_error` and run-limit types.
 */
export function classifyError(error: unknown): ErrorType {
  return answerErrorType(error);
}

/**
 * Marks an error as recorded, with the `error_type` of its failed call. When a provider wrapper
 * and a framework callback both see the same failed call, the first records it and the second
 * skips it; an answer this error ends keeps that call's `error_type`.
 */
export function markRecorded(err: unknown, errorType?: string): void {
  if (!err || typeof err !== 'object') return;
  state.recordedErrors.add(err);
  noteCallErrorType(err, errorType);
}

/**
 * The `error_type` of the failed call `err` is, for an answer it ends, before the call itself is
 * recorded (a failed attempt the Vercel AI SDK middleware holds until it knows it was not retried).
 */
export function noteCallErrorType(err: unknown, errorType: string | undefined): void {
  if (err && typeof err === 'object' && errorType) state.recordedErrorTypes.set(err, errorType);
}

/** Whether another adapter already recorded this error as a failed call. */
export function wasRecorded(err: unknown): boolean {
  return Boolean(err && typeof err === 'object' && state.recordedErrors.has(err));
}

interface ErrorLike {
  name?: unknown;
  message?: unknown;
  status?: unknown;
  statusCode?: unknown;
  lastError?: unknown;
  cause?: unknown;
  code?: unknown;
  error?: { code?: unknown; error?: { code?: unknown } } | null;
  body?: { message?: unknown; error?: { code?: unknown; message?: unknown } | null } | null;
  constructor?: { name?: unknown };
  $metadata?: { httpStatusCode?: unknown } | null;
  /** An HTTP client's response (axios, got): its status. */
  response?: { status?: unknown; statusCode?: unknown } | null;
}

/** Classification reads each property separately, including nested provider response fields. */
function errorFields(error: unknown): ErrorLike {
  const source = Object(error ?? {}) as ErrorLike;
  const nested = (value: unknown, depth = 0): unknown => {
    if (value === null || !['object', 'function'].includes(typeof value) || depth >= 3)
      return value;
    return new Proxy(
      {},
      {
        get(_target, key) {
          return nested(
            readField(() => Reflect.get(value as object, key) as unknown),
            depth + 1,
          );
        },
      },
    );
  };
  // Leave cause/retry identity intact for recursion and recorded-error lookups.
  return new Proxy(
    {},
    {
      get(_target, key) {
        const value = readField(() => Reflect.get(source, key) as unknown);
        return key === 'cause' || key === 'lastError' ? value : nested(value);
      },
    },
  );
}

// Provider error codes of quota and rate limits, for errors without an HTTP status (stream events).
const RATE_LIMIT_CODES = new Set(['insufficient_quota', 'rate_limit_exceeded']);

// A rejected request that did not fit the context window: the OpenAI code, else the providers' own
// messages (Anthropic, Bedrock, Gemini, OpenAI-compatible servers).
const CONTEXT_LIMIT_CODES = new Set([
  'context_length_exceeded',
  'context_window_exceeded',
  'prompt_too_long',
]);
const CONTEXT_LIMIT_MESSAGES = [
  'prompt is too long',
  'input is too long',
  'exceeds the maximum number of tokens',
  'maximum context length',
  'context window',
  'context limit',
];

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
 * `auth_error`, `ValidationException` `invalid_request`. A rejected request that did not fit the
 * model's context window is `context_limit`.
 */
export function errorTypeForError(err: unknown): string {
  return errorType(err, 0);
}

function errorType(err: unknown, depth: number): string {
  const e = errorFields(err);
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
    const message = [e.message, e.body?.message, e.body?.error?.message]
      .filter((m): m is string => typeof m === 'string')
      .join(' ')
      .toLowerCase();
    if (
      codes.some((code) => typeof code === 'string' && CONTEXT_LIMIT_CODES.has(code)) ||
      CONTEXT_LIMIT_MESSAGES.some((m) => message.includes(m))
    )
      return 'context_limit';
    return 'invalid_request';
  }
  if (
    status == null &&
    codes.some((code) => typeof code === 'string' && CONTEXT_LIMIT_CODES.has(code))
  )
    return 'context_limit';
  if (name.includes('connection')) return 'connection_error';
  // The OpenAI Agents SDK stops a run at its turn limit.
  if (name.includes('maxturnsexceeded')) return 'max_turns';
  // The OpenAI SDK's parse helpers throw these on a completed (billed) call: name the finish reason.
  if (name.includes('lengthfinishreason')) return 'length';
  if (name.includes('contentfilterfinishreason')) return 'content_filter';
  // Retry wrappers (the Vercel AI SDK's RetryError) carry the provider error that ended them, and
  // framework errors (LangChain's ContextOverflowError) the provider error that caused them.
  // Bounded: a cycle of causes must not recurse forever.
  if (depth < MAX_ERROR_DEPTH && e.lastError && e.lastError !== err)
    return errorType(e.lastError, depth + 1);
  if (depth < MAX_ERROR_DEPTH && e.cause && e.cause !== err) return errorType(e.cause, depth + 1);
  return 'api_error';
}

// Provider SDK error base classes (by class or error name): openai and @anthropic-ai/sdk
// APIError, @google/genai ApiError, the AWS SDK's ServiceException, the AI SDK's APICallError.
const PROVIDER_ERRORS: ReadonlySet<string> = new Set([
  'APIError',
  'ApiError',
  'ServiceException',
  'APICallError',
  'AI_APICallError',
]);

// Members of an error group visited per level: enough for parallel steps, bounded for huge groups.
const MAX_GROUP_MEMBERS = 20;
// Inspect up to 100 errors along a cause/retry chain, matching Python's error-tree budget.
const MAX_ERROR_DEPTH = 99;

/**
 * The errors behind `err`, other than itself: a retry wrapper's `lastError`, its `cause`, an
 * `AggregateError`'s members, and a `SuppressedError`'s `error` and `suppressed`.
 */
function linked(err: object): unknown[] {
  const e = err as ErrorLike & { errors?: unknown; error?: unknown; suppressed?: unknown };
  const out: unknown[] = [e.lastError, e.cause];
  if (err instanceof AggregateError && Array.isArray(e.errors))
    out.push(...(e.errors as unknown[]).slice(0, MAX_GROUP_MEMBERS));
  if (typeof SuppressedError === 'function' && err instanceof SuppressedError)
    out.push(e.error, e.suppressed);
  return out.filter((next) => next && next !== err);
}

/** A provider signal: HTTP status, response shape, known provider code, or SDK error class. */
function providerSignal(err: unknown, depth: number, seen = new Set<object>()): boolean {
  if (!err || typeof err !== 'object' || seen.has(err)) return false;
  seen.add(err);
  const e = err as ErrorLike;
  const status = [
    e.status,
    e.statusCode,
    e.$metadata?.httpStatusCode,
    e.response?.status,
    e.response?.statusCode,
  ];
  if (status.some((s) => Number.isInteger(s))) return true;
  // Unknown top-level codes also belong to native runtime/system errors (ENOENT, etc.).
  // Only nested provider response codes or recognized provider codes identify an API error.
  const codes = [e.error?.code, e.error?.error?.code, e.body?.error?.code];
  if (codes.some((c) => (typeof c === 'string' && c !== '') || Number.isInteger(c))) return true;
  if (
    typeof e.code === 'string' &&
    (RATE_LIMIT_CODES.has(e.code) || CONTEXT_LIMIT_CODES.has(e.code))
  )
    return true;
  if (typeof e.name === 'string' && PROVIDER_ERRORS.has(e.name)) return true;
  for (let p: unknown = Object.getPrototypeOf(err), i = 0; p && i < 10; i++) {
    const name = (p as { constructor?: { name?: unknown } }).constructor?.name;
    if (typeof name === 'string' && PROVIDER_ERRORS.has(name)) return true;
    p = Object.getPrototypeOf(p);
  }
  if (depth >= MAX_ERROR_DEPTH) return false;
  return linked(err).some((next) => providerSignal(next, depth + 1, seen));
}

/** The `error_type` of a recorded failed call anywhere in the error's `lastError` / `cause` chain. */
function recordedType(err: unknown, depth: number, seen = new Set<object>()): string | undefined {
  if (!err || typeof err !== 'object' || seen.has(err)) return undefined;
  seen.add(err);
  const known = state.recordedErrorTypes.get(err);
  if (known) return known;
  if (state.recordedErrors.has(err)) return errorTypeForError(err);
  if (depth >= MAX_ERROR_DEPTH) return undefined;
  for (const next of linked(err)) {
    const type = recordedType(next, depth + 1, seen);
    if (type) return type;
  }
  return undefined;
}

/**
 * The answer's `error_type` for an exception that ended it: the failed call's own `error_type`
 * when a wrapper recorded this error or one in its chain, else {@link errorTypeForError}, except that an `api_error`
 * with no provider signal anywhere in its chain is `app_error` (the app's own code failed).
 */
export function answerErrorType(err: unknown): string {
  const recorded = recordedType(err, 0);
  if (recorded) return recorded;
  const type = errorTypeForError(err);
  return type === 'api_error' && !providerSignal(err, 0) ? 'app_error' : type;
}

/** How an exception that ended an answer ends it: status and {@link answerErrorType}. */
export function answerEnd(err: unknown): { status: ResponseStatus; errorType: string } {
  const errorType = answerErrorType(err);
  return { status: statusForErrorType(errorType), errorType };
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
