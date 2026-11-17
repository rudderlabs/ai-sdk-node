import { Interaction, type InteractionOptions } from '../../src/index.ts';
import { state } from '../../src/core/state.ts';

/** The keyed registry protocol used by older loaded SDK copies, with real core recording. */
export function keyedCopyInteraction(options: InteractionOptions): Interaction {
  const id = options.interactionId!;
  // Keep the recorder separate from the legacy copy's routing registration.
  const recorder = new Interaction({
    ...options,
    interactionId: `recorder-${id}-${options.userId}`,
  });
  const sync = () => {
    if (state.openInteractions.get(id)?.deref() === owner) state.openInteractions.delete(id);
    if (state.pausedInteractions.get(id)?.deref() === owner) state.pausedInteractions.delete(id);
    if (!recorder.ended)
      (recorder.paused ? state.pausedInteractions : state.openInteractions).set(
        id,
        new WeakRef(owner),
      );
  };
  const owner = new Proxy(recorder, {
    get(target, key) {
      if (key === 'id') return id;
      if (key === 'run') return <T>(fn: () => T): T => state.interactionStore.run(owner, fn);
      const value: unknown = Reflect.get(target, key, target);
      if (typeof value !== 'function') return value;
      return (...args: unknown[]) => {
        const result: unknown = Reflect.apply(value, target, args);
        if (['pause', 'resume', 'end', 'recordCall', 'recordToolCall'].includes(String(key)))
          sync();
        return result;
      };
    },
  });
  sync();
  return owner;
}
