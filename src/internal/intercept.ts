import { captureValue, contentProjection } from '../core/capture-value.js';
import { forcedToolName } from '../core/structured-output.js';
import {
  beginWrapperSpan,
  finishWrapperSpan,
  registerPendingWrapperSpan,
  withWrapperSpan,
} from '../core/span.js';
// Shared machinery for the provider client wrappers. Nothing here modifies the
// customer's client: a Proxy swaps in interceptors at specific method paths.

import { reportError, safe } from '../core/debug.js';
import {
  errorTypeForError,
  markRecorded,
  statusForErrorType,
  wasRecorded,
} from '../core/errors.js';
import {
  recordInteractionCall,
  currentCallDetails,
  interactionForCall,
  withCallDetails,
  type CallDetails,
  type Interaction,
} from '../core/interaction.js';
import { captureCallContent, type GenAiMessage, type GenAiToolCall } from '../core/call-content.js';
import { toolCallId } from '../core/genai-messages.js';
import { MAX_MASKED_CODE_POINTS } from '../core/redact.js';
import { state } from '../core/state.js';
import { parseToolValue } from '../core/tool-rules.js';
import type { AnalyticsClient, Integration } from '../core/types.js';
import {
  bindWrapperMethod,
  isWrapperMethod,
  takeWrapperInvocation,
  withWrapperInvocation,
  wrapperMethod,
} from './wrapper-invocation.js';

type AnyFn = (...args: never[]) => unknown;
type Interceptor = (original: (...args: unknown[]) => unknown) => (...args: unknown[]) => unknown;

/** A wrapped client: the same type, plus `unwrapped` for the original. */
export type Wrapped<T> = T & {
  /** The original, unwrapped client. */
  readonly unwrapped: T;
};

/** Proxies dotted method paths; resource helpers use the proxy as `this` and route `_client`
 * to the wrapper so their internal calls are tracked. Other methods bind to the real object
 * to preserve SDK private-field access. */
export function wrapClient<T extends object>(
  client: T,
  interceptors: Record<string, Interceptor>,
  rewrap?: (client: object) => object,
): Wrapped<T> {
  const keys = Object.keys(interceptors);
  const resources = new Set(keys.map((k) => k.split('.').slice(0, -1).join('.')));
  const proxies = new WeakMap<object, object>();
  const methods = new Map<string, { original: unknown; wrapped: unknown }>();

  const cached = (key: string, original: unknown, make: () => unknown): unknown => {
    const hit = methods.get(key);
    if (hit && hit.original === original) return hit.wrapped;
    const wrapped = make();
    methods.set(key, { original, wrapped });
    return wrapped;
  };

  const make = (target: object, path: string[]): object => {
    const existing = proxies.get(target);
    if (existing) return existing;
    const pathKey = path.join('.');
    const proxy: object = new Proxy(target, {
      get(obj, prop, receiver) {
        if (prop === 'unwrapped' && path.length === 0) return client;
        const value: unknown = Reflect.get(obj, prop, obj);
        if (typeof prop !== 'string') return value;
        if (prop === '_client' && value === client) return root;
        // `client.withOptions()` returns a new client: track it the same way.
        if (prop === 'withOptions' && path.length === 0 && rewrap && typeof value === 'function') {
          return cached('withOptions', value, () => (...args: unknown[]) => {
            const copy: unknown = (value as (...a: unknown[]) => unknown).apply(obj, args);
            return copy && typeof copy === 'object' ? rewrap(copy) : copy;
          });
        }
        const key = pathKey ? `${pathKey}.${prop}` : prop;
        const interceptor = interceptors[key];
        if (typeof value === 'function') {
          if (interceptor) {
            return cached(key, value, () =>
              interceptor(bindWrapperMethod(value as AnyFn, obj) as (...a: unknown[]) => unknown),
            );
          }
          const self: object = resources.has(pathKey) ? (receiver as object) : obj;
          return cached(`${key}#${resources.has(pathKey) ? 'proxy' : 'raw'}`, value, () =>
            (value as AnyFn).bind(self),
          );
        }
        if (value && typeof value === 'object' && keys.some((k) => k.startsWith(`${key}.`))) {
          return make(value, [...path, prop]);
        }
        return value;
      },
    });
    proxies.set(target, proxy);
    return proxy;
  };

  const root = make(client, []) as Wrapped<T>;
  return root;
}

/** How a provider stream ended. */
export type StreamEnd = 'completed' | 'cancelled' | 'error';

/** Sees every chunk of a provider stream and how it ended. */
export interface StreamObserver {
  /** Return `false` to hide the chunk from the caller. */
  onChunk(chunk: unknown): boolean | void;
  finish(end: StreamEnd, err?: unknown): void;
}

/**
 * Wraps a provider stream (an async iterable such as the SDKs' `Stream`). Iteration
 * is transparent; other properties pass through. The observer is told once how the
 * stream ended, including when the interaction ends while the stream is still open.
 */
export function wrapStream<S extends object>(
  stream: S,
  observer: StreamObserver,
  interaction: Interaction,
  closed: () => void = interaction.streamOpened(),
  cancellationSignal?: AbortSignal,
): S {
  let finished = false;
  let finishing = false;
  let removeAbortListener: (() => void) | undefined;
  const finish = (end: StreamEnd, err?: unknown): void => {
    if (finished || finishing) return;
    finishing = true;
    safe(() => removeAbortListener?.(), 'stream');
    safe(() => removeEndListener(), 'stream');
    const details =
      observer instanceof BaseStreamObserver
        ? { ...observer.details, firstTokenAt: observer.firstTokenAt }
        : undefined;
    safe(() => {
      try {
        withCallDetails(details, () => observer.finish(end, err));
      } catch (error) {
        if (observer instanceof BaseStreamObserver) {
          if (details?.wrapperSpan) details.wrapperSpan.error = error;
          finishWrapperSpan(details?.wrapperSpan, interaction, {
            provider: observer.provider,
            integration: observer.integration,
            model: observer.model,
            startedAt: observer.startedAt,
            errorType: errorTypeForError(error),
            usageKnown: false,
          });
        }
        throw error;
      } finally {
        finished = true;
        finishing = false;
      }
    }, 'stream');
    safe(closed, 'stream');
  };
  // An answer that ends while this stream is still open (never read, or read later) counts
  // this call as cancelled. The stream itself is the caller's: it is never closed here.
  const removeEndListener = interaction.beforeEnd(() => finish('cancelled'));
  if (observer instanceof BaseStreamObserver && observer.details?.wrapperSpan) {
    registerPendingWrapperSpan(observer.details.wrapperSpan, () => finish('cancelled'));
    // The end callback has already run when a response arrives after its owner ended.
    if (interaction.ended) finish('cancelled');
  }
  if (!finished && observer instanceof BaseStreamObserver && observer.details?.wrapperSpan) {
    safe(() => {
      const signals = new Set([
        cancellationSignal,
        (stream as { controller?: AbortController }).controller?.signal,
      ]);
      const abort = () => finish('cancelled');
      removeAbortListener = () => {
        for (const signal of signals) signal?.removeEventListener('abort', abort);
      };
      for (const signal of signals) signal?.addEventListener('abort', abort, { once: true });
      for (const signal of signals) if (signal?.aborted) abort();
    }, 'stream');
  }

  async function* iterate(): AsyncGenerator<unknown, void, undefined> {
    let completed = false;
    let threw = false;
    try {
      const ctx =
        observer instanceof BaseStreamObserver ? observer.details?.wrapperSpan : undefined;
      const iterator = withWrapperSpan(ctx, () =>
        (stream as AsyncIterable<unknown>)[Symbol.asyncIterator](),
      );
      try {
        while (true) {
          let next: IteratorResult<unknown>;
          try {
            next = await withWrapperSpan(ctx, () => iterator.next());
          } catch (err) {
            threw = true;
            throw err;
          }
          if (next.done) {
            completed = true;
            break;
          }
          const keep = safe(() => observer.onChunk(next.value), 'stream');
          if (keep !== false) {
            try {
              yield next.value;
            } catch (err) {
              // Explicit iterator.throw(): cleanup cannot replace or delay this error.
              threw = true;
              try {
                void Promise.resolve(withWrapperSpan(ctx, () => iterator.return?.())).catch(
                  () => undefined,
                );
              } catch {
                /* Ignore cleanup while an error is in flight. */
              }
              throw err;
            }
          }
        }
      } finally {
        if (!completed && !threw) {
          // A normal break/return awaits upstream cleanup, as for-await does.
          await withWrapperSpan(ctx, () => iterator.return?.());
        }
      }
    } catch (err) {
      finish('error', err);
      throw err;
    } finally {
      // The SDKs end an aborted stream quietly instead of throwing.
      const aborted = safe(
        () => (stream as { controller?: AbortController }).controller?.signal.aborted,
        'stream',
      );
      finish(completed && !aborted ? 'completed' : 'cancelled');
    }
  }

  return new Proxy(stream, {
    get(obj, prop) {
      if (prop === Symbol.asyncIterator) return () => iterate();
      // Same encoding as the SDKs' own toReadableStream(), but fed from the observed iterator.
      if (prop === 'toReadableStream')
        return () =>
          toReadableStream(iterate(), () => {
            if (!(observer instanceof BaseStreamObserver) || !observer.details?.wrapperSpan) return;
            finish('cancelled');
            safe(() => (stream as { controller?: AbortController }).controller?.abort(), 'stream');
          });
      const value: unknown = Reflect.get(obj, prop, obj);
      return typeof value === 'function' ? (value as AnyFn).bind(obj) : value;
    },
  });
}

function toReadableStream(
  iterator: AsyncGenerator<unknown, void, undefined>,
  cancel: () => void,
): ReadableStream<Uint8Array> {
  const encoder = new TextEncoder();
  return new ReadableStream({
    async pull(controller) {
      try {
        const { value, done } = await iterator.next();
        if (done) controller.close();
        else controller.enqueue(encoder.encode(`${JSON.stringify(value)}\n`));
      } catch (err) {
        controller.error(err);
      }
    },
    async cancel() {
      cancel();
      await iterator.return();
    },
  });
}

type Unwrap = (data: unknown, props?: { response?: Response }) => unknown;

interface ApiPromiseLike {
  _thenUnwrap(transform: Unwrap): unknown;
  responsePromise: PromiseLike<unknown>;
}

const isApiPromise = (p: unknown): p is ApiPromiseLike =>
  typeof (p as ApiPromiseLike | undefined)?._thenUnwrap === 'function' &&
  typeof (p as ApiPromiseLike | undefined)?.responsePromise?.then === 'function';

/** The response IDs the SDKs' own `_thenUnwrap` sets on its result (`_workspace_id`: Anthropic). */
const RESPONSE_IDS = ['_request_id', '_workspace_id'] as const;

/** A new object from a transform (`chat.completions.parse()` builds one) takes the parsed data's IDs. */
function withResponseIds(result: unknown, data: unknown): unknown {
  if (!result || typeof result !== 'object' || Array.isArray(result) || result === data)
    return result;
  if (!data || typeof data !== 'object') return result;
  for (const key of RESPONSE_IDS) {
    if (!(key in data) || Object.hasOwn(result, key)) continue;
    const value: unknown = (data as Record<string, unknown>)[key];
    safe(() => Object.defineProperty(result, key, { value, enumerable: false }), 'intercept');
  }
  return result;
}

/**
 * `source._thenUnwrap(transform)` without a second read of the response body. The SDK's own
 * `_thenUnwrap` parses the body again, which fails when something else also awaits `source` (an
 * OpenTelemetry instrumentation does); awaiting `source` shares its cached parse. Lazy, like the
 * SDK's, so `.asResponse()` callers still get an unread body.
 */
function thenUnwrap(source: ApiPromiseLike, transform: Unwrap): ApiPromiseFull {
  const target = source as ApiPromiseFull;
  let parsed: Promise<unknown> | undefined;
  const parse = () =>
    (parsed ??= Promise.all([target, target.responsePromise]).then(([data, props]) =>
      withResponseIds(transform(data, props as { response?: Response }), data),
    ));
  const view: ApiPromiseFull = new Proxy(target, {
    get(obj, prop) {
      switch (prop) {
        case 'then':
          return (ok?: (v: unknown) => unknown, ko?: (e: unknown) => unknown) =>
            parse().then(ok, ko);
        case 'catch':
          return (ko?: (e: unknown) => unknown) => parse().catch(ko);
        case 'finally':
          return (done?: () => void) => parse().finally(done);
        case 'parse':
          return parse;
        case 'withResponse':
          return async () => ({ ...((await obj.withResponse()) as object), data: await parse() });
        case '_thenUnwrap':
          return (next: Unwrap) => thenUnwrap(view, next);
        default: {
          const value: unknown = Reflect.get(obj, prop, obj);
          return typeof value === 'function' ? (value as AnyFn).bind(obj) : value;
        }
      }
    },
  });
  return view;
}

export interface InterceptorSpec {
  provider: string;
  integration: Integration;
  analytics: AnalyticsClient | undefined;
  /** App-set call fields from the wrapper's options. */
  details?: CallDetails | undefined;
  /**
   * The request's messages in the GenAI shape, for `input_messages`. Called only when the call's
   * content is captured (`captureContent` and either `emitLlmCalls` or `emitSpans`).
   */
  inputMessages?: (params: Record<string, unknown>) => GenAiMessage[];
  /** Sees the request, before it is sent (e.g. tool results of earlier calls). */
  onRequest?: (interaction: Interaction, params: Record<string, unknown>) => void;
  /** A request passed through untracked (e.g. a background response that is only queued). */
  untracked?: (params: Record<string, unknown>) => boolean;
  /** Records a non-streaming response; returns `false` for an unfinished call. */
  onResponse(
    interaction: Interaction,
    response: unknown,
    requestedModel: string | undefined,
    startedAt: number,
    /** The call's request options (e.g. the OpenAI SDK's `__metadata.helperMethod`). */
    options: unknown,
    /** The raw HTTP response, when the SDK exposes it (gateway headers). */
    httpResponse?: Response,
  ): boolean | void;
  /** Observe a streaming response. `state` comes from `prepareStream`. */
  makeObserver(
    interaction: Interaction,
    ephemeral: boolean,
    requestedModel: string | undefined,
    state: unknown,
    httpResponse?: Response,
  ): StreamObserver;
  /** Adjust streaming params (must not mutate the input). */
  prepareStream?: (params: Record<string, unknown>) => PreparedStream;
}

interface PreparedStream {
  params: Record<string, unknown>;
  state: unknown;
  /**
   * Set when params were added that a host may reject: a request the host refuses (see `refusal`)
   * is sent once more with these params (the caller's own), and `accepted()` runs when that works
   * and the error named one of `names`.
   */
  fallback?:
    | {
        params: Record<string, unknown>;
        state: unknown;
        accepted: () => void;
        names: readonly string[];
      }
    | undefined;
}

/**
 * `named`: an HTTP 400/422 naming a param we added. `unclear`: one with no error code, so possibly
 * ours. Otherwise undefined: a coded error (a content filter, a prompt too long) is never sent twice.
 */
function refusal(err: unknown, names: readonly string[]): 'named' | 'unclear' | undefined {
  // An error the SDK cannot read is not a refusal: the caller gets it unchanged.
  return safe(() => {
    const e = err as {
      status?: unknown;
      code?: unknown;
      message?: unknown;
      error?: unknown;
    } | null;
    if (e?.status !== 400 && e?.status !== 422) return undefined;
    const text = `${String(e.message)} ${safe(() => JSON.stringify(e.error)) ?? ''}`;
    if (names.some((name) => text.includes(name))) return 'named';
    return e.code == null ? 'unclear' : undefined;
  }, 'intercept');
}

/**
 * Builds an interceptor for a provider `create(params, options)` method, streaming
 * or not. SDK `APIPromise`s are transformed with their own `_thenUnwrap`, so
 * `.withResponse()` keeps working on wrapped calls. Provider errors are recorded and
 * rethrown unchanged.
 */
export function buildInterceptor(spec: InterceptorSpec): Interceptor {
  const { provider, integration, analytics, details } = spec;
  return (original) =>
    wrapperMethod(function intercepted(...args: unknown[]): unknown {
      const invocation = takeWrapperInvocation();
      const delegate = state.config.emitSpans && isWrapperMethod(original);
      const inherited = currentCallDetails();
      const scopedDetails: CallDetails = {
        ...details,
        ...Object.fromEntries(
          Object.entries(inherited ?? {}).filter(([, value]) => value !== undefined),
        ),
      };
      let params = args[0] as Record<string, unknown> | undefined;
      let isStream = false;
      let streamState: unknown;
      let fallback: PreparedStream['fallback'];
      let interaction: Interaction | undefined;
      let ephemeral = false;
      let model: string | undefined;
      let opened: (() => void) | undefined;
      const startedAt = Date.now();
      try {
        const untracked = spec.untracked;
        const request = params;
        if (untracked && request && safe(() => untracked(request), 'intercept'))
          return original(...args);
        scopedDetails.forcedToolName = forcedToolName(params);
        isStream = params?.stream === true;
        const prepareStream = spec.prepareStream;
        if (!delegate && isStream && params && prepareStream) {
          const input = params;
          const prepared = safe(() => prepareStream(input), 'intercept');
          if (prepared) ({ params, state: streamState, fallback } = prepared);
        }
        // The SDK's own calls (the classifier) are never tracked.
        const resolved = safe(
          () =>
            state.untracked.getStore()
              ? undefined
              : invocation
                ? ([invocation.interaction, invocation.ephemeral] as const)
                : interactionForCall({ analytics, integration }),
          'intercept',
        );
        [interaction, ephemeral] = resolved ?? [undefined, false];
        if (interaction) {
          scopedDetails.wrapperSpan = invocation
            ? invocation.wrapperSpan
            : beginWrapperSpan(interaction, startedAt, {
                provider,
                integration,
                model: typeof params?.model === 'string' ? params.model : undefined,
              });
        }
        model = typeof params?.model === 'string' ? params.model : undefined;
        const onRequest = spec.onRequest;
        if (!delegate && interaction && params) {
          const tracked = interaction;
          const request = params;
          if (onRequest) safe(() => onRequest(tracked, request), 'intercept');
          const inputMessages = spec.inputMessages;
          if (inputMessages && tracked.capturesWrapperContent) {
            scopedDetails.capturedValues = new WeakMap();
            scopedDetails.inputMessages = tracked.captureCallback(() =>
              captureValue(
                contentProjection(
                  {
                    messages: request.messages,
                    input: request.input,
                    instructions: request.instructions,
                    system: request.system,
                    contents: request.contents,
                  },
                  inputMessages,
                ),
                undefined,
                [],
                scopedDetails.capturedValues,
              ),
            );
          }
          safe(() => tracked.keepMessages(request.messages ?? request.input), 'intercept');
        }
        // A streaming request counts as an open stream from the start, so an answer whose handler
        // returns a helper built on it (e.g. `messages.stream()`) stays open until it is read.
        const tracked = interaction;
        opened =
          !delegate && tracked && isStream
            ? safe(() => tracked.streamOpened(), 'intercept')
            : undefined;
      } catch (err) {
        // Nothing the SDK does before the request may stop it: sent as the caller wrote it.
        reportError('internal', 'intercept', err);
        safe(() => opened?.(), 'intercept');
        return original(...args);
      }
      if (delegate && interaction) {
        const tracked = interaction;
        return withWrapperSpan(scopedDetails.wrapperSpan, () =>
          withCallDetails({ ...scopedDetails, wrapperSpan: undefined }, () =>
            withWrapperInvocation(
              { interaction: tracked, ephemeral, wrapperSpan: scopedDetails.wrapperSpan },
              () => original(...args),
            ),
          ),
        );
      }
      const closeStream = opened && (() => safe(() => opened?.(), 'intercept'));
      let failed = false;
      // Runs on a provider error, which the caller then gets unchanged: never throws.
      const onError = (err: unknown): void => {
        safe(() => {
          closeStream?.();
          if (!interaction || failed) return;
          failed = true;
          const errorType = errorTypeForError(err);
          if (scopedDetails.wrapperSpan) scopedDetails.wrapperSpan.error = err;
          if (wasRecorded(err)) {
            finishWrapperSpan(
              scopedDetails.wrapperSpan,
              interaction,
              { provider, model, errorType, integration, startedAt, usageKnown: false },
              interaction.capturesWrapperContent
                ? interaction.captureCallback(() => captureCallContent(scopedDetails))
                : undefined,
            );
            return;
          }
          withCallDetails(scopedDetails, () =>
            recordInteractionCall(interaction, {
              provider,
              model,
              errorType,
              integration,
              startedAt,
            }),
          );
          markRecorded(err, errorType);
          if (ephemeral)
            interaction.end({
              status: statusForErrorType(errorType),
              errorType,
            });
        }, 'intercept');
      };
      const onSuccess = (result: unknown, httpResponse?: Response): unknown => {
        const tracked = interaction;
        if (!tracked) return result;
        if (isStream && result && typeof result === 'object') {
          let observerCreated = false;
          const wrapped = safe(() => {
            try {
              const observer = spec.makeObserver(
                tracked,
                ephemeral,
                model,
                streamState,
                httpResponse,
              );
              if (!observer) {
                finishWrapperSpan(scopedDetails.wrapperSpan, tracked, {
                  provider,
                  integration,
                  model,
                  startedAt,
                  usageKnown: false,
                });
                return undefined;
              }
              observerCreated = true;
              if (observer instanceof BaseStreamObserver) {
                observer.startedAt = startedAt;
                observer.details = scopedDetails;
              }
              return wrapStream(
                result,
                observer,
                tracked,
                closeStream,
                (args[1] as { signal?: AbortSignal } | undefined)?.signal,
              );
            } catch (err) {
              onParseError(err);
              throw err;
            }
          }, 'intercept');
          if (wrapped) return wrapped;
          closeStream?.();
          // Without an observer or wrapper span, response extraction can still record the call.
          if (observerCreated || scopedDetails.wrapperSpan) return result;
        }
        closeStream?.();
        safe(() => {
          try {
            const recorded = withCallDetails(scopedDetails, () =>
              spec.onResponse(tracked, result, model, startedAt, args[1], httpResponse),
            );
            if (ephemeral && recorded !== false) tracked.end();
          } catch (err) {
            onParseError(err);
            throw err;
          }
        }, 'intercept');
        return result;
      };

      let pending: unknown;
      try {
        pending = withWrapperSpan(scopedDetails.wrapperSpan, () =>
          withCallDetails({ ...scopedDetails, wrapperSpan: undefined }, () =>
            original(params, ...args.slice(1)),
          ),
        );
      } catch (err) {
        onError(err);
        throw err;
      }
      const onRawResponse = (response: Response): void => {
        if (!interaction) return;
        closeStream?.();
        finishWrapperSpan(
          scopedDetails.wrapperSpan,
          interaction,
          {
            provider,
            model,
            requestedModel: model,
            integration,
            startedAt,
            usageKnown: false,
            ...(response.ok ? {} : { errorType: 'api_error' }),
          },
          undefined,
          response.status,
        );
      };
      const onRawRequest = (): void => {
        if (scopedDetails.wrapperSpan) scopedDetails.wrapperSpan.rawResponse = true;
      };
      // Parse failures were never product calls. Finish only the invocation span, lazily when
      // the caller consumes parsed data, so raw-response callers retain the untouched body.
      const onParseError = (err: unknown): void => {
        if (!interaction) return;
        if (scopedDetails.wrapperSpan) scopedDetails.wrapperSpan.error = err;
        finishWrapperSpan(
          scopedDetails.wrapperSpan,
          interaction,
          {
            provider,
            model,
            integration,
            startedAt,
            usageKnown: false,
            errorType: errorTypeForError(err),
          },
          interaction.capturesWrapperContent
            ? interaction.captureCallback(() => captureCallContent(scopedDetails))
            : undefined,
        );
      };
      if (fallback && isApiPromise(pending))
        return withFallback(
          pending,
          fallback,
          onSuccess,
          onError,
          (retry) => {
            streamState = retry.state;
            return withWrapperSpan(scopedDetails.wrapperSpan, () =>
              withCallDetails({ ...scopedDetails, wrapperSpan: undefined }, () =>
                original(retry.params, ...args.slice(1)),
              ),
            );
          },
          onRawResponse,
          onParseError,
          onRawRequest,
        );
      if (isApiPromise(pending)) {
        // HTTP failures surface on responsePromise; the caller still gets the original rejection.
        pending.responsePromise.then(undefined, onError);
        // No eager parse here: it would consume the body that `.asResponse()` callers read. The
        // transform also gets the raw response, for gateway headers.
        return observeRawResponse(
          thenUnwrap(pending, (data, props) => onSuccess(data, props?.response)),
          onRawResponse,
          onParseError,
          onRawRequest,
        );
      }
      return Promise.resolve(pending).then(onSuccess, (err: unknown) => {
        onError(err);
        throw err;
      });
    });
}

type ApiPromiseFull = ApiPromiseLike &
  PromiseLike<unknown> & {
    withResponse(): Promise<unknown>;
    asResponse(): Promise<unknown>;
    finally(onFinally?: () => void): Promise<unknown>;
  };

function observeRawResponse(
  promise: ApiPromiseFull,
  onResponse: (response: Response) => void,
  onParseError: (err: unknown) => void,
  onRawRequest: () => void,
): ApiPromiseFull {
  const rejected = (err: unknown): never => {
    safe(() => onParseError(err), 'intercept');
    throw err;
  };
  const parsed = () => Promise.resolve(promise).catch(rejected);
  return new Proxy(promise, {
    get(target, prop) {
      if (prop === 'then')
        return (ok?: (value: unknown) => unknown, ko?: (err: unknown) => unknown) =>
          parsed().then(ok, ko);
      if (prop === 'catch') return (ko?: (err: unknown) => unknown) => parsed().catch(ko);
      if (prop === 'finally') return (done?: () => void) => parsed().finally(done);
      if (prop === 'withResponse') return () => target.withResponse().catch(rejected);
      if (prop === '_thenUnwrap')
        return (transform: Unwrap) =>
          observeRawResponse(thenUnwrap(target, transform), onResponse, onParseError, onRawRequest);
      if (prop === 'asResponse')
        return () => {
          onRawRequest();
          return target.asResponse().then((response) => {
            safe(() => onResponse(response as Response), 'intercept');
            return response;
          });
        };
      const value: unknown = Reflect.get(target, prop, target);
      return typeof value === 'function' ? (value as AnyFn).bind(target) : value;
    },
  });
}

/**
 * A request sent with params a host may reject: when the host refuses it (see `refusal`), it is sent
 * once more as the caller wrote it, and only the outcome of the request that answered is recorded.
 * The caller gets the first request's APIPromise, with `then`, `withResponse()` and `asResponse()`
 * settled by whichever request answered.
 */
function withFallback(
  first: ApiPromiseLike,
  fallback: NonNullable<PreparedStream['fallback']>,
  onSuccess: (data: unknown, httpResponse?: Response) => unknown,
  onError: (err: unknown) => void,
  resend: (retry: NonNullable<PreparedStream['fallback']>) => unknown,
  onRawResponse: (response: Response) => void,
  onParseError: (err: unknown) => void,
  onRawRequest: () => void,
): unknown {
  // Boxed: an APIPromise is thenable, and resolving with it would parse it here.
  const answered = first.responsePromise.then(
    () => ({ promise: first }),
    (err: unknown) => {
      const why = refusal(err, fallback.names);
      if (!why) throw err;
      const again = resend(fallback);
      if (!isApiPromise(again)) throw err;
      return again.responsePromise.then(() => {
        if (why === 'named') safe(fallback.accepted);
        return { promise: again };
      });
    },
  );
  answered.then(undefined, onError);
  const chosen = answered.then(({ promise }) => ({
    promise: observeRawResponse(
      thenUnwrap(promise, (data, props) => onSuccess(data, props?.response)),
      onRawResponse,
      onParseError,
      onRawRequest,
    ),
  }));
  chosen.then(undefined, () => undefined); // the caller sees the rejection when it awaits
  const settled = () => chosen.then(({ promise }) => promise as PromiseLike<unknown>);
  const base = thenUnwrap(first, (data) => data);
  return new Proxy(base, {
    get(obj, prop) {
      switch (prop) {
        case 'then':
          return (ok?: (v: unknown) => unknown, ko?: (e: unknown) => unknown) =>
            settled().then(ok, ko);
        case 'catch':
          return (ko?: (e: unknown) => unknown) => settled().then(undefined, ko);
        case 'finally':
          return (done?: () => void) => Promise.resolve(settled()).finally(done);
        case 'withResponse':
          return () => chosen.then(({ promise }) => promise.withResponse());
        case 'asResponse':
          return () => {
            onRawRequest();
            return chosen
              .then(({ promise }) => promise.asResponse())
              .then((response) => {
                safe(() => onRawResponse(response as Response), 'intercept');
                return response;
              });
          };
        default: {
          const value: unknown = Reflect.get(obj, prop, obj);
          return typeof value === 'function' ? (value as AnyFn).bind(obj) : value;
        }
      }
    },
  });
}

/** Common stream bookkeeping: tokens seen so far, and recording when the stream ends. */
export class BaseStreamObserver implements StreamObserver {
  responseId: string | undefined;
  inputTokens: number | undefined;
  outputTokens: number | undefined;
  reasoningTokens: number | undefined;
  /**
   * Provider requests the stream spans: more with Google automatic function calling, where some
   * of them may report no usage (`usageComplete` false).
   */
  callCount = 1;
  usageComplete = true;
  cachedInputTokens = 0;
  cacheWriteTokens = 0;
  cacheWrite1hTokens = 0;
  finishReason: string | undefined;
  /**
   * Tool calls seen so far: a local key (e.g. choice and index) to the provider's tool-call ID,
   * name and arguments (streamed JSON text, or a complete value).
   */
  readonly tools = new Map<
    string,
    {
      id: string | undefined;
      name: string | undefined;
      mcpServer: string | undefined;
      args?: unknown;
    }
  >();
  readonly capturedTools = new Map<
    string,
    { id?: string | undefined; name?: string | undefined; args?: unknown } | undefined
  >();
  /** Set when the stream ended without the provider's terminal event. */
  incomplete = false;
  /** A provider terminal already observed takes precedence over later cancellation. */
  terminalObserved = false;
  /** When the call started (epoch ms). */
  startedAt: number | undefined;
  /** When the first streamed output arrived (epoch ms). */
  firstTokenAt: number | undefined;
  /** App-set call fields from the wrapper's options. */
  details: CallDetails | undefined;
  /** Answer text streamed so far, kept only for the classifier and for `output_text`. */
  text = '';
  #points = 0;
  #capturedValues = new WeakMap<object, unknown>();
  /** Gateway/provider-reported cost, when exposed in the stream. */
  costUsd: number | undefined;
  /** Service tier the provider reported (raw; the core normalises it). */
  serviceTier: string | undefined;
  /** Provider-hosted tool calls billed per call, by kind. */
  serverToolCalls: Record<string, number> | undefined;

  constructor(
    readonly provider: string,
    readonly integration: Integration,
    readonly interaction: Interaction,
    readonly ephemeral: boolean,
    public model: string | undefined,
    readonly requestedModel?: string,
  ) {}

  onChunk(_chunk: unknown): boolean | void {
    return true;
  }

  /** Marks the first streamed output, for the call's and the answer's time to first token. */
  noteFirstToken(): void {
    this.firstTokenAt ??= Date.now();
    this.interaction.firstTokenAt();
  }

  /** Records a tool call; a later sighting with the provider ID or name fills it in. */
  noteTool(
    key: string,
    id: string | undefined,
    name?: string,
    args?: unknown,
    mcpServer?: string,
  ): void {
    const tool = this.tools.get(key);
    if (!tool) this.tools.set(key, { id, name, mcpServer, args });
    else {
      if (id && !tool.id) tool.id = id;
      if (name && !tool.name) tool.name = name;
      if (mcpServer && !tool.mcpServer) tool.mcpServer = mcpServer;
      if (args !== undefined) tool.args = args;
    }
  }

  /** Content is observed only while a consumer still needs text. */
  get needsText(): boolean {
    return (
      this.interaction.keepsText ||
      (this.#points < MAX_MASKED_CODE_POINTS &&
        ((!this.interaction.ended && this.interaction.capture.answerText) ||
          this.interaction.capturesCallContent ||
          (state.config.emitSpans && this.interaction.capture.spans.messages)))
    );
  }

  noteProjectedText<T>(value: T, project: (view: T) => unknown): void {
    if (!this.needsText) return;
    const captured = this.details?.capturedValues ?? this.#capturedValues;
    const text = this.interaction.captureCallback(() =>
      captureValue(contentProjection(value, project), undefined, captured, captured),
    );
    this.noteText(text);
  }

  /** Tool content shares the chunk's resolved view; accounting keeps the original tool. */
  noteProjectedTool<T>(
    key: string,
    value: T,
    project: (
      view: T,
    ) => { id?: string | undefined; name?: string | undefined; args?: unknown } | undefined,
  ): void {
    if (!this.interaction.capturesWrapperContent) return;
    const captured = this.details?.capturedValues ?? this.#capturedValues;
    const tool = this.interaction.captureCallback(() =>
      captureValue<ReturnType<typeof project>>(
        contentProjection(value, project),
        undefined,
        captured,
        captured,
      ),
    );
    const prior = this.capturedTools.get(key);
    // The first ID stays, as the tool accounting keeps it.
    this.capturedTools.set(key, tool ? { ...prior, ...tool, id: prior?.id ?? tool.id } : undefined);
  }

  noteProjectedToolArgs<T>(key: string, value: T, project: (view: T) => unknown): void {
    if (!this.tools.has(key) || !this.interaction.capturesWrapperContent) return;
    const captured = this.details?.capturedValues ?? this.#capturedValues;
    const chunk = this.interaction.captureCallback(() =>
      captureValue(contentProjection(value, project), undefined, captured, captured),
    );
    if (this.capturedTools.has(key) && !this.capturedTools.get(key)) return;
    const tool = this.capturedTools.get(key) ?? this.tools.get(key);
    if (!tool) return;
    this.capturedTools.set(key, {
      ...tool,
      args:
        typeof chunk === 'string'
          ? (typeof tool.args === 'string' ? tool.args : '') + chunk
          : chunk === null
            ? null
            : tool.args,
    });
  }

  /** Appends streamed answer text, when the interaction's classifier needs it. */
  noteText(chunk: unknown): void {
    if (typeof chunk !== 'string') return;
    if (this.interaction.keepsText) this.text += chunk;
    // `output_text` is cut at the masking cap, so stop buffering once it is reached.
    else if (this.needsText) {
      this.text += chunk;
      this.#points += Array.from(chunk).length;
    }
  }

  /** Appends a streamed chunk of a tool call's JSON arguments. */
  noteToolArgs(key: string, chunk: unknown): void {
    const tool = this.tools.get(key);
    if (!tool || typeof chunk !== 'string' || chunk === '') return;
    tool.args = (typeof tool.args === 'string' ? tool.args : '') + chunk;
  }

  /** The tools seen so far as `output_tool_calls`, only when the call's content is captured. */
  #toolCalls(): GenAiToolCall[] | undefined {
    if (!this.tools.size || !this.interaction.capturesWrapperContent) return undefined;
    return [...this.tools.entries()].flatMap(([key, original]) => {
      const t = this.capturedTools.has(key) ? this.capturedTools.get(key) : original;
      return t?.name
        ? [{ ...toolCallId(t.id), name: t.name, arguments: parseToolValue(t.args) }]
        : [];
    });
  }

  #recordTools(): void {
    if (!this.tools.size) return;
    this.interaction.recordToolCall(
      this.tools.size,
      [...this.tools.values()].map((t) => ({ ...t, args: parseToolValue(t.args) })),
    );
    this.recordToolResults();
  }

  /** Results of tools the provider SDK ran during the stream (Google automatic function calling). */
  protected recordToolResults(): void {
    // Other providers' streams report no tool results.
  }

  finish(end: StreamEnd, err?: unknown): void {
    if (
      this.details?.wrapperSpan &&
      this.terminalObserved &&
      (end === 'cancelled' || (end === 'error' && errorTypeForError(err) === 'cancelled'))
    ) {
      end = 'completed';
      err = undefined;
    }
    if (end === 'completed' && this.incomplete) {
      // The stream ended without the provider's terminal event: the answer was cut off.
      end = 'error';
      err = { name: 'APIError' };
    }
    if (end === 'error') {
      if (this.details?.wrapperSpan) this.details.wrapperSpan.error = err;
      const errorType = errorTypeForError(err);
      // An aborted request is the consumer going away, not a provider failure.
      if (errorType !== 'cancelled') {
        if (!wasRecorded(err)) {
          // Tokens seen before a provider error or a cut-off are reported, unpriced.
          recordInteractionCall(this.interaction, {
            provider: this.provider,
            model: this.model,
            requestedModel: this.requestedModel,
            responseId: this.responseId,
            errorType,
            integration: this.integration,
            startedAt: this.startedAt,
            // Requests that finished earlier in the stream (Google automatic function calling) still count.
            callCount: this.callCount,
            errorCount: 1,
            inputTokens: this.inputTokens ?? 0,
            outputTokens: this.outputTokens ?? 0,
            reasoningTokens: this.reasoningTokens,
            cachedInputTokens: this.cachedInputTokens,
            cacheWriteTokens: this.cacheWriteTokens,
            cacheWrite1hTokens: this.cacheWrite1hTokens,
            usageKnown: false,
            // What arrived before the failure or cut-off.
            outputText: this.text || undefined,
            outputToolCalls: this.#toolCalls(),
          });
          markRecorded(err, errorType);
        } else {
          // Error identity deduplicates product calls, not separate stream invocations.
          finishWrapperSpan(
            this.details?.wrapperSpan,
            this.interaction,
            {
              provider: this.provider,
              model: this.model,
              requestedModel: this.requestedModel,
              responseId: this.responseId,
              errorType,
              integration: this.integration,
              startedAt: this.startedAt,
              usageKnown: false,
            },
            this.interaction.capturesWrapperContent
              ? captureCallContent({
                  inputMessages: this.details?.inputMessages,
                  outputText: this.text || undefined,
                  outputToolCalls: this.#toolCalls(),
                })
              : undefined,
          );
        }
        // tools the model already invoked still count
        this.#recordTools();
        if (this.ephemeral)
          this.interaction.end({ status: statusForErrorType(errorType), errorType });
        return;
      }
      end = 'cancelled';
    }
    const cancelled = end === 'cancelled';
    const recorded = recordInteractionCall(this.interaction, {
      integration: this.integration,
      provider: this.provider,
      model: this.model,
      requestedModel: this.requestedModel,
      inputTokens: this.inputTokens ?? 0,
      outputTokens: this.outputTokens ?? 0,
      reasoningTokens: this.reasoningTokens,
      callCount: this.callCount,
      cachedInputTokens: this.cachedInputTokens,
      cacheWriteTokens: this.cacheWriteTokens,
      cacheWrite1hTokens: this.cacheWrite1hTokens,
      // A cut-off stream is unpriced, even when a gateway already named a cost.
      costUsd: cancelled ? undefined : this.costUsd,
      serviceTier: this.serviceTier,
      serverToolCalls: this.serverToolCalls,
      responseId: this.responseId,
      finishReason: this.finishReason,
      // A stream closed before it completed is a cancelled call: its partial tokens are
      // kept but left unpriced, since that is not what the provider bills.
      errorType: cancelled ? 'cancelled' : undefined,
      usageKnown:
        !cancelled &&
        this.usageComplete &&
        (this.inputTokens !== undefined || this.outputTokens !== undefined),
      startedAt: this.startedAt,
      outputText: this.text || undefined,
      outputToolCalls: this.#toolCalls(),
    });
    if (recorded) this.#recordTools();
    if (this.ephemeral) this.interaction.end();
  }
}
