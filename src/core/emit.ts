import { types } from 'node:util';
import { VERSION } from '../version.js';
import { LIBRARY_NAME, SPEC_VERSION, SYSTEM_ANONYMOUS_ID } from './constants.js';
import {
  debug,
  debugError,
  errorKind,
  reportError,
  RudderStackAiError,
  warnOnce,
} from './debug.js';
import { trimInputMessages, type GenAiMessage } from './call-content.js';
import { armExitFlush } from './exit.js';
import { sample, samplingProperties } from './sample.js';
import { state } from './state.js';
import type { AnalyticsClient, Integration, MessageContext, TrackMessage } from './types.js';

const FLUSH_GUARD = Symbol.for('@rudderstack/ai.flushGuard');
type GuardedFlush = NonNullable<AnalyticsClient['flush']> & { [FLUSH_GUARD]?: true };

/**
 * Adds `context.wrapperLibrary` (with the AI events `specVersion`). `context.library` belongs to the core RudderStack SDK;
 * a `wrapperLibrary` set by an outer layer is nested inside ours, never replaced.
 */
export function messageContext(
  context: MessageContext | undefined,
  integration: Integration | undefined,
): MessageContext {
  const ours: Record<string, unknown> = {
    name: LIBRARY_NAME,
    version: VERSION,
    specVersion: SPEC_VERSION,
    integration: integration ?? 'manual',
  };
  if (context?.wrapperLibrary) ours.wrapperLibrary = context.wrapperLibrary;
  return { ...(context ?? {}), wrapperLibrary: ours };
}

export interface EmitOptions {
  context?: MessageContext | undefined;
  integration?: Integration | undefined;
  timestamp?: Date | undefined;
}

/**
 * Byte budget for an event's serialized `properties`. RudderStack rejects an event over 32 KiB, so
 * the rest of the message (identity, context, timestamps) keeps about 2.7 KB. Identical in Python.
 */
export const MAX_PROPERTIES_BYTES = 30_000;

const propertiesBytes = (p: unknown): number => {
  try {
    return Buffer.byteLength(JSON.stringify(p), 'utf8');
  } catch {
    return -1; // not serializable here (a cycle, a BigInt): within any budget, left to the client
  }
};

/**
 * `properties` within {@link MAX_PROPERTIES_BYTES}, so an oversized event keeps its metrics rather
 * than being dropped whole: a call's `input_messages` shrink first (oldest after the system prompt,
 * then the longest strings), then captured text goes (`output_text`, `output_tool_calls`,
 * `response_text`, `prompt_text`, `action_details.feedback_text`), then `tool_breakdown` and `usage_breakdown` entries from the end.
 */
export function fitProperties(
  event: string,
  properties: Record<string, unknown>,
  budget = MAX_PROPERTIES_BYTES,
): Record<string, unknown> {
  const bytes = propertiesBytes(properties);
  if (bytes < 0) return { ...properties }; // a copy, so emit() measures the whole message
  if (bytes <= budget) return properties;
  const p = { ...properties };
  const fits = (): boolean => propertiesBytes(p) <= budget;
  const trimmed = (): Record<string, unknown> => {
    // A smaller budget is the room the rest of the message leaves: the limit hit is the message's.
    const limit = budget === MAX_PROPERTIES_BYTES ? `${String(budget)} bytes` : '32 KiB';
    warnOnce('event-too-large', `${event} was over ${limit}; trimmed it`);
    return p;
  };
  if (Array.isArray(p.input_messages)) {
    // Output that overflows on its own goes first, so the input is not shortened for nothing.
    const { input_messages: input, ...rest } = p;
    for (const key of ['output_text', 'output_tool_calls']) {
      if (propertiesBytes(rest) <= budget) break;
      Reflect.deleteProperty(rest, key);
      Reflect.deleteProperty(p, key);
    }
    p.input_messages = input;
    if (fits()) return trimmed();
    // Oldest messages after the system prompt go first, then the longest strings are shortened.
    p.input_truncated = true;
    const fitted = trimInputMessages(
      p.input_messages as GenAiMessage[],
      propertiesBytes(p) - budget,
    );
    if (fitted) p.input_messages = fitted;
    else {
      Reflect.deleteProperty(p, 'input_messages');
      Reflect.deleteProperty(p, 'input_truncated');
    }
    if (fits()) return trimmed();
  }
  for (const key of ['output_text', 'output_tool_calls', 'response_text', 'prompt_text']) {
    if (!(key in p)) continue;
    Reflect.deleteProperty(p, key);
    if (fits()) return trimmed();
  }
  const details = p.action_details;
  if (details && typeof details === 'object' && 'feedback_text' in details) {
    const { feedback_text: _dropped, ...rest } = details as Record<string, unknown>;
    p.action_details = rest;
    if (fits()) return trimmed();
  }
  for (const key of ['tool_breakdown', 'usage_breakdown']) {
    const entries = p[key];
    if (!Array.isArray(entries)) continue;
    const kept: unknown[] = [...(entries as unknown[])];
    p[key] = kept;
    while (kept.length > 0 && !fits()) kept.pop();
    if (kept.length === 0) Reflect.deleteProperty(p, key);
    if (fits()) return trimmed();
  }
  return trimmed();
}

/**
 * The RudderStack client logs a message of 32 KiB or more, payload included. With a `beforeEnqueue`
 * hook it checks its own copy, with its envelope fields added, so 512 bytes are kept for those.
 */
const MAX_MESSAGE_BYTES = 32 * 1024 - 512;

/** The message's serialized size; `Infinity` when it can't be serialized (a cycle, a throwing `toJSON`). */
const messageBytes = (message: TrackMessage): number => {
  try {
    return Buffer.byteLength(JSON.stringify(message), 'utf8');
  } catch {
    return Infinity;
  }
};

/**
 * Keeps `message` under {@link MAX_MESSAGE_BYTES}, so the client never logs it: `properties` shrink
 * into the space the rest leaves, then the app's `context` goes (our `wrapperLibrary` stays), else the
 * event is dropped (false). The client measures the message as given, so this does too. Properties
 * already within {@link MAX_PROPERTIES_BYTES} need only the rest measured.
 */
function fitMessage(
  event: string,
  message: TrackMessage,
  propertiesFit: boolean,
  integration: Integration | undefined,
): boolean {
  let bound = restBound(message);
  if (bound === undefined || bound === Infinity) {
    // Only its own code can size the context, or the bound stopped (too large, too deep) before it
    // saw all of it: the context is serialized once, here, and the client is sent that JSON, so what
    // is sized is what is sent. Without a JSON form, the app's context goes.
    message.context = jsonForm(message.context) ?? messageContext(undefined, integration);
    bound = restBound(message);
  }
  if (bound === undefined) {
    message.context = messageContext(undefined, integration);
    bound = restBound(message) ?? Infinity;
  }
  if (propertiesFit && bound + MAX_PROPERTIES_BYTES < MAX_MESSAGE_BYTES) return true;
  const rest = (): number => propertiesBytes({ ...message, properties: {} }) - 2;
  let measured = 0;
  const fits = (): boolean => (measured = messageBytes(message)) < MAX_MESSAGE_BYTES;
  const refit = (): void => {
    const room = MAX_MESSAGE_BYTES - 1 - rest();
    message.properties = fitProperties(event, message.properties ?? {}, room);
  };
  if (fits()) return true;
  const untrimmed = message.properties ?? {};
  refit();
  if (fits()) return true;
  // The app's context goes, then a wrapperLibrary an outer layer set inside ours. The context's room
  // may fit what was trimmed for it.
  for (const fallback of [
    { wrapperLibrary: message.context?.wrapperLibrary },
    messageContext(undefined, integration),
  ]) {
    message.context = fallback;
    message.properties = untrimmed;
    refit();
    if (fits()) return true;
  }
  if (measured === Infinity)
    warnOnce('event-dropped-unserializable', `${event} could not be serialized; dropped it`);
  else warnOnce('event-dropped-too-large', `${event} was over 32 KiB after trimming; dropped it`);
  return false;
}

/** The context as the client would serialize it, taken fresh for each event; undefined without one. */
function jsonForm(context: MessageContext | undefined): MessageContext | undefined {
  try {
    // Under its key, as in the client's message, so a toJSON(key) gets the same argument.
    const form: unknown = (JSON.parse(JSON.stringify({ context })) as { context?: unknown })
      .context;
    if (form && typeof form === 'object' && !Array.isArray(form)) return form as MessageContext;
  } catch {
    // a BigInt, a cycle, a throwing getter or toJSON
  }
  return undefined;
}

const bufferToJSON: unknown = Reflect.get(Buffer.prototype, 'toJSON');
// The intrinsic element count, which Buffer's toJSON uses; an own `length` property can lie.
const lengthGetter: unknown = Reflect.get(
  Object.getOwnPropertyDescriptor(
    Object.getPrototypeOf(Uint8Array.prototype) as object,
    'length',
  ) ?? {},
  'get',
);
const typedLength = (view: Uint8Array): number =>
  Reflect.apply<Uint8Array, [], number>(lengthGetter as (this: Uint8Array) => number, view, []);

/**
 * Whether serializing `value` runs code besides reading its own data. Unlike capture, an
 * `Object.prototype.toJSON` counts: the client's serializer runs it.
 */
const runsCode = (value: object): boolean => {
  if (types.isBoxedPrimitive(value)) return true;
  for (let o: object | null = value; o; o = Object.getPrototypeOf(o) as object | null)
    if (types.isProxy(o) || Object.hasOwn(o, 'toJSON')) return true;
  return false;
};

/**
 * At least the serialized size of `message` without its `properties`, without serializing or
 * running app code: a UTF-16 unit takes at most 6 bytes in JSON. `Infinity` once past
 * {@link MAX_MESSAGE_BYTES} (which also ends a self-referencing object) or deeper than 64 levels;
 * `undefined` for a value only its own code can size (a `toJSON`, a getter, a proxy, a boxed value,
 * a BigInt).
 */
export function restBound(message: object): number | undefined {
  let n = 2;
  let opaque = false;
  const add = (bytes: number): boolean => (n += bytes) <= MAX_MESSAGE_BYTES;
  const unsized = (): false => {
    opaque = true;
    return false;
  };
  // Without a global toJSON, a plain object or array runs no code of its own but an own toJSON.
  const globalJson =
    Object.hasOwn(Object.prototype, 'toJSON') || Object.hasOwn(Array.prototype, 'toJSON');
  const entry = (value: object, key: string | number, depth: number): boolean => {
    const own = Object.getOwnPropertyDescriptor(value, key);
    // A getter could return something else to the client; an array hole is read through the prototype.
    if (!own || !('value' in own)) return unsized();
    return add(String(key).length * 6 + 4) && walk(own.value, depth + 1);
  };
  const walk = (value: unknown, depth: number): boolean => {
    if (value === null || value === undefined) return add(4);
    if (typeof value === 'string') return add(value.length * 6 + 2);
    if (typeof value === 'number' || typeof value === 'boolean') return add(24);
    if (typeof value === 'symbol') return add(4); // left out, or null
    if (typeof value === 'function')
      // left out, unless a toJSON turns it into something
      return types.isProxy(value) || runsCode(value) ? unsized() : add(4);
    if (typeof value === 'bigint') return unsized();
    if (typeof value !== 'object' || depth > 64) return false;
    if (types.isProxy(value)) return unsized(); // its traps are app code
    const proto: unknown = Object.getPrototypeOf(value);
    if (globalJson || (proto !== Object.prototype && proto !== Array.prototype && proto !== null)) {
      if (types.isDate(value) && proto === Date.prototype && Reflect.ownKeys(value).length === 0)
        return add(32);
      if (
        types.isUint8Array(value) &&
        proto === Buffer.prototype &&
        !Object.hasOwn(value, 'toJSON') &&
        Reflect.get(Buffer.prototype, 'toJSON') === bufferToJSON
      )
        return add(typedLength(value) * 4 + 32); // {"type":"Buffer","data":[255,…]}
      if (runsCode(value)) return unsized();
    } else if (Object.hasOwn(value, 'toJSON')) return unsized();
    if (Array.isArray(value)) {
      for (let i = 0; i < value.length; i++) if (!entry(value, i, depth)) return false;
    } else for (const key of Object.keys(value)) if (!entry(value, key, depth)) return false;
    return add(2);
  };
  for (const [key, value] of Object.entries(message))
    if (!add(key.length * 6 + 4) || !(key === 'properties' ? add(2) : walk(value, 0)))
      return opaque ? undefined : Infinity;
  return n;
}

/** Fits response extras with the SDK sampling stamp included in the byte budget. */
export function fitResponseProperties(
  properties: Record<string, unknown>,
  custom: Iterable<string>,
): Record<string, unknown> {
  const sampled = samplingProperties('ai_response_received', properties);
  const fitted = fitProperties('ai_response_received', sampled);
  if (propertiesBytes(fitted) <= MAX_PROPERTIES_BYTES) return fitted;
  const p = { ...fitted };
  for (const key of custom) if (key !== 'sample_rate') Reflect.deleteProperty(p, key);
  return p;
}

/**
 * A declared tool event's `properties` within {@link MAX_PROPERTIES_BYTES}: when over, the rule's
 * `properties()` output (`custom` keys) is dropped and the SDK-owned fields are kept, as when
 * `properties()` throws. {@link fitProperties} has nothing of its own to trim on these events.
 */
export function fitToolEventProperties(
  event: string,
  properties: Record<string, unknown>,
  custom: Iterable<string>,
): Record<string, unknown> {
  properties = samplingProperties(event, properties);
  if (propertiesBytes(properties) <= MAX_PROPERTIES_BYTES) return properties;
  const p = { ...properties };
  for (const key of custom) if (key !== 'sample_rate') Reflect.deleteProperty(p, key);
  warnOnce(
    'tool-event-too-large',
    `${event} was over ${MAX_PROPERTIES_BYTES} bytes; sent without its properties() output`,
  );
  return p;
}

/** Marks a promise rejection handled without exposing its potentially secret-bearing reason. */
export function ignoreRejection(result: unknown, message: string): void {
  if (!result || typeof (result as PromiseLike<unknown>).then !== 'function') return;
  (result as PromiseLike<unknown>).then(undefined, (error: unknown) => {
    debugError(message, error);
  });
}

/**
 * Rudder's Node client can call its async `flush()` without observing the returned promise. Guard
 * every flush invocation so a data-plane outage cannot become an unhandled rejection in the host.
 */
function guardFlush(analytics: AnalyticsClient): void {
  let flush: unknown;
  try {
    flush = Reflect.get(analytics, 'flush');
  } catch {
    return;
  }
  if (typeof flush !== 'function' || (flush as GuardedFlush)[FLUSH_GUARD]) return;
  try {
    const originalFlush = flush as (
      this: AnalyticsClient,
      callback?: (error?: unknown) => void,
    ) => unknown;
    const guardedFlush = function (callback?: (error?: unknown) => void): unknown {
      const result =
        callback === undefined
          ? originalFlush.call(analytics)
          : originalFlush.call(analytics, callback);
      ignoreRejection(result, 'analytics flush rejected (ignored)');
      return result;
    } as GuardedFlush;
    for (const [key, descriptor] of Object.entries(Object.getOwnPropertyDescriptors(flush))) {
      if (key !== 'length' && key !== 'name' && key !== 'prototype')
        Object.defineProperty(guardedFlush, key, descriptor);
    }
    Object.defineProperty(guardedFlush, 'length', { value: flush.length });
    Object.defineProperty(guardedFlush, FLUSH_GUARD, { value: true });
    analytics.flush = guardedFlush;
  } catch {
    // A frozen/custom client cannot be patched; explicit SDK flushes are still guarded by flushClient.
  }
}

/**
 * Warns once about `@rudderstack/rudder-sdk-node` before 3.0.15: it re-serialises its whole queue
 * on every event (a burst of N events costs O(N²) on the host's event loop) and sends one batch
 * per flush. Detected by its in-memory `queue` without the `queueBytes` that 3.0.15 added.
 */
function outdated(client: object): void {
  if (state.outdatedClientReported) return;
  if (!Array.isArray((client as { queue?: unknown }).queue) || 'queueBytes' in client) return;
  state.outdatedClientReported = true;
  reportError(
    'client_outdated',
    'client',
    new RudderStackAiError(
      '@rudderstack/rudder-sdk-node is older than 3.0.15, which slows bursts of events; upgrade to 3.0.16 or later',
    ),
  );
}

/** Remembers and guards a client the SDK sent through, so `flush()` reaches it safely. */
export function rememberClient(analytics: AnalyticsClient | null | undefined): void {
  if (!analytics || typeof analytics !== 'object') return;
  guardFlush(analytics);
  if (state.clientSeen.has(analytics)) return;
  armExitFlush();
  outdated(analytics);
  const max = state.config.limits.maxMapEntries;
  if (state.clients.size >= max)
    for (const ref of state.clients) if (!ref.deref()) state.clients.delete(ref);
  if (state.clients.size >= max) {
    // The oldest go; one is remembered again when the SDK next sends through it.
    for (const ref of state.clients) {
      if (state.clients.size < max) break;
      state.clients.delete(ref);
      const client = ref.deref();
      if (client) state.clientSeen.delete(client);
    }
    reportError(
      'limit_reached',
      'clients',
      new RudderStackAiError(
        `more than limits.maxMapEntries (${String(max)}) RudderStack clients; flush() forgets the oldest`,
      ),
    );
  }
  state.clientSeen.add(analytics);
  state.clients.add(new WeakRef(analytics));
}

/** Sends one track call, unless `sampleRates` samples it out. Never throws. */
export function emit(
  analytics: AnalyticsClient | null | undefined,
  event: string,
  userId: string | undefined,
  anonymousId: string | undefined,
  properties: Record<string, unknown>,
  { context, integration, timestamp }: EmitOptions = {},
): void {
  if (!analytics || typeof analytics.track !== 'function') {
    warnOnce(
      'no-client',
      'no RudderStack client configured (configure({ analytics })); AI events are dropped',
    );
    debug('dropped', event);
    return;
  }
  rememberClient(analytics);
  const sampled = sample(event, properties);
  if (!sampled) return;
  const fitted = fitProperties(event, sampled);
  const message: TrackMessage = {
    event,
    properties: fitted,
    context: messageContext(context, integration),
  };
  message.timestamp = timestamp ?? new Date();
  if (userId) message.userId = userId;
  if (anonymousId) message.anonymousId = anonymousId;
  if (!userId && !anonymousId) message.anonymousId = SYSTEM_ANONYMOUS_ID;
  if (!fitMessage(event, message, fitted === sampled, integration)) return;
  let result: unknown;
  try {
    result = analytics.track(message);
  } catch (err) {
    warnOnce(
      'track-failed',
      `RudderStack client track() failed (${errorKind(err)}); events may be lost`,
    );
    debugError('track() threw', err);
    return;
  }
  state.unflushed = true;
  // An async client's rejection must not become an unhandled rejection in the caller's process.
  ignoreRejection(result, 'analytics client rejected (ignored)');
}
