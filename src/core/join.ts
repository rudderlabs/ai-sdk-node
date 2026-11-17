import { safe, warnOnce } from './debug.js';
import { openInteraction } from './interaction.js';
import { integrationParent, joinedParent } from './span.js';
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
 * unknown, paused or ended ID warns and runs `fn` unchanged. Never throws; `fn`'s result and errors pass
 * through as is.
 */
export function joinInteraction<T>(options: JoinInteractionOptions, fn: () => T): T {
  const joined = safe(() => {
    // JavaScript callers can pass anything: a bad input warns like an unknown ID.
    const id = field(options, 'interactionId');
    const found = typeof id === 'string' ? openInteraction(id) : undefined;
    // A paused run continues through its own resume, as in Python and Go.
    const interaction = found?.paused ? undefined : found;
    if (!interaction) {
      warnOnce(
        'join:unknown',
        'joinInteraction: no open, unpaused interaction has this ID in this process; fn runs in the current context',
        WARN_EVERY_MS,
      );
      return undefined;
    }
    // The parent matters only with spans on; an unreadable one is malformed, not fatal.
    const parentSpanId = state.config.emitSpans ? field(options, 'parentSpanId') : undefined;
    const parent = parentSpanId !== undefined ? joinedParent(interaction, parentSpanId) : undefined;
    if (parentSpanId !== undefined && !parent)
      warnOnce(
        'join:parent',
        'joinInteraction: parentSpanId must be 16 lowercase hex characters, not all zero; ignored',
        WARN_EVERY_MS,
      );
    // Resolve an enclosing framework span before replacing its invocation scope. A delayed
    // start callback must never acquire the joined interaction from a lazy wrapper lookup.
    const current = state.interactionStore.getStore();
    if (current && current !== interaction) integrationParent(current);
    // Getters, parent resolvers and warning callbacks can synchronously pause/end the target.
    if (
      interaction.paused ||
      interaction.ended ||
      openInteraction(interaction.id) !== interaction
    ) {
      warnOnce(
        'join:unknown',
        'joinInteraction: no open, unpaused interaction has this ID in this process; fn runs in the current context',
        WARN_EVERY_MS,
      );
      return undefined;
    }
    return { interaction, parent };
  }, 'join');
  if (!joined) return fn();
  const { interaction, parent } = joined;
  const current = state.interactionStore.getStore();
  const scope = { interaction, outer: current === interaction ? undefined : current };
  // Marks the scope, so framework runs started in it count for the joined interaction too.
  return interaction.runJoined(() =>
    state.joinStore.run(scope, () => (parent ? state.spanStore.run(parent, fn) : fn())),
  );
}
