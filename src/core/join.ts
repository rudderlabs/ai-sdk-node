import type { AsyncLocalStorage } from 'node:async_hooks';
import { readField } from './defensive.js';
import { debug, debugError, safe, warnOnce } from './debug.js';
import { openInteraction, type Interaction } from './interaction.js';
import { joinedParent } from './span.js';
import { state } from './state.js';

/** Options for {@link joinInteraction}. */
export interface JoinInteractionOptions {
  /** ID of an interaction open in this process (`interaction.id`). */
  interactionId: string;
  /**
   * With `emitSpans`: the `spanId` of an SDK span of that interaction (a `span()` handle). New SDK
   * spans started directly in `fn` nest under it instead of the current context's parent.
   */
  parentSpanId?: string | undefined;
}

/** Shortest gap between two warnings of the same kind, so a hot worker cannot flood the log. */
const WARN_EVERY_MS = 60_000;

const UNREADABLE = Symbol('unreadable');

const UNKNOWN =
  'joinInteraction: no open, unpaused interaction has this ID in this process; fn runs in the current context';
const FOREIGN =
  'joinInteraction: the interaction belongs to another copy of @rudderstack/ai in this process that cannot join it; fn runs in the current context';

/**
 * Paused, by the interaction's own flag, or by the shared paused registry for an interaction of
 * another SDK copy in this process (an older version) that has no such flag.
 */
function isPaused(interaction: Interaction): boolean {
  const paused = readField(() => interaction.paused);
  if (typeof paused === 'boolean') return paused;
  return [...state.pausedInteractions.values()].some((ref) => ref.deref() === interaction);
}

const unavailable = (interaction: Interaction): boolean =>
  isPaused(interaction) ||
  readField(() => interaction.ended) === true ||
  openInteraction(interaction.id) !== interaction;

type RunIn = <T>(fn: () => T) => T;

/**
 * How to run work joined to `interaction`. The shared registry can hold an interaction of another,
 * older SDK copy loaded in this process, without `runJoined`: that copy's own `run` path still
 * reports the work into it, under the enclosing activation, as a join does. `undefined` when the
 * copy has neither.
 */
function joinPath(interaction: Interaction): RunIn | undefined {
  // Read as unknown members: another copy's class may have neither, or something else there.
  const member = (key: 'runJoined' | 'run'): unknown =>
    readField(() => (interaction as unknown as Record<string, unknown>)[key]);
  const runJoined = member('runJoined');
  if (typeof runJoined === 'function') {
    const method = runJoined as RunIn;
    return <T>(fn: () => T): T => method.call(interaction, fn) as T;
  }
  const run = member('run');
  if (typeof run !== 'function') return undefined;
  debug("joinInteraction: joining another SDK copy's interaction through its run()");
  const method = run as RunIn;
  // An unset store is restored as unset: a join never counts as an activation.
  const activations = state.activationStore as AsyncLocalStorage<object | undefined>;
  const activation = activations.getStore();
  return <T>(fn: () => T): T =>
    method.call(interaction, () => activations.run(activation, fn)) as T;
}

/** A caller's field; a getter that throws gives a malformed value, a usage problem. */
function field(options: unknown, key: keyof JoinInteractionOptions): unknown {
  try {
    return (options as Partial<JoinInteractionOptions> | null | undefined)?.[key];
  } catch {
    return UNREADABLE;
  }
}

/**
 * Runs `fn` in an open interaction found by its ID, for code that lost the SDK's async context
 * (callback libraries, worker pools). Wrapper calls, `span()` and integrations in `fn` report into
 * it as they would with ambient context; the joined interaction wins over the current one. An
 * unknown, paused or ended ID warns and runs `fn` unchanged. An interaction of another, older copy
 * of this package loaded in the same process is joined through that copy's own `run`; one that
 * cannot be joined warns the same way. Never throws; `fn`'s result and errors pass through as is.
 */
export function joinInteraction<T>(options: JoinInteractionOptions, fn: () => T): T {
  const joined = safe(() => {
    // JavaScript callers can pass anything: a bad input warns like an unknown ID.
    const id = field(options, 'interactionId');
    const found = typeof id === 'string' ? openInteraction(id) : undefined;
    // A paused run continues through its own resume, as in Python and Go.
    const interaction = found && !isPaused(found) ? found : undefined;
    if (!interaction) {
      warnOnce('join:unknown', UNKNOWN, WARN_EVERY_MS);
      return undefined;
    }
    const enter = joinPath(interaction);
    if (!enter) {
      warnOnce('join:copy', FOREIGN, WARN_EVERY_MS);
      return undefined;
    }
    // The parent matters only with spans on; an unreadable one is malformed, not fatal.
    const parentSpanId = state.config.emitSpans ? field(options, 'parentSpanId') : undefined;
    // Another SDK copy without an SDK trace for the interaction cannot take a parent.
    const validParent =
      typeof parentSpanId === 'string' &&
      /^[a-f0-9]{16}$/.test(parentSpanId) &&
      !/^0+$/.test(parentSpanId);
    const traceable = validParent && typeof readField(() => interaction.sdkTraceId) === 'string';
    const parent =
      parentSpanId !== undefined && traceable ? joinedParent(interaction, parentSpanId) : undefined;
    if (parentSpanId !== undefined && !parent)
      warnOnce(
        'join:parent',
        !validParent || traceable
          ? 'joinInteraction: parentSpanId must be 16 lowercase hex characters, not all zero; ignored'
          : 'joinInteraction: the interaction belongs to another copy of @rudderstack/ai that cannot parent spans; parentSpanId ignored',
        WARN_EVERY_MS,
      );
    // Resolve an enclosing framework span before replacing its invocation scope. A delayed
    // start callback must never acquire the joined interaction from a lazy wrapper lookup.
    for (const resolve of [...state.integrationSpanResolvers]) safe(resolve, 'join.framework');
    // Getters, parent resolvers and warning callbacks can synchronously pause/end the target.
    if (unavailable(interaction)) {
      warnOnce('join:unknown', UNKNOWN, WARN_EVERY_MS);
      return undefined;
    }
    return { interaction, parent, enter };
  }, 'join');
  if (!joined) return fn();
  const { interaction, parent, enter } = joined;
  const current = state.interactionStore.getStore();
  const scope = { interaction, outer: current === interaction ? undefined : current };
  // fn runs once, and its own result or error is what the caller gets. Another SDK copy's join
  // path that fails before running it, or never does, leaves it to run in the current context.
  const outcome: { ran?: { value: T } | { error: unknown } } = {};
  const body = (): T => {
    try {
      const value = fn();
      outcome.ran = { value };
      return value;
    } catch (error) {
      outcome.ran = { error };
      throw error;
    }
  };
  try {
    // Marks the scope, so framework runs started in it count for the joined interaction too.
    enter(() =>
      state.joinStore.run(scope, () => (parent ? state.spanStore.run(parent, body) : body())),
    );
  } catch (error) {
    if (!outcome.ran) debugError('joinInteraction: the join path failed', error);
  }
  if (!outcome.ran) {
    warnOnce('join:copy', FOREIGN, WARN_EVERY_MS);
    return fn();
  }
  if ('error' in outcome.ran) throw outcome.ran.error;
  return outcome.ran.value;
}
