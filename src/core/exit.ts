import { reportError } from './debug.js';
import { state } from './state.js';
import { flush } from './task.js';

/** Longest the exit flush keeps a finished process alive. */
export const EXIT_FLUSH_TIMEOUT_MS = 2_000;

/**
 * `beforeExit`: flushes what was sent since the last flush, at most once per batch, so the
 * event loop empties again and the process exits. Exported for tests.
 */
export async function onBeforeExit(): Promise<void> {
  if (!state.config.flushOnExit || !state.unflushed) return;
  try {
    await flush({ timeoutMs: EXIT_FLUSH_TIMEOUT_MS });
  } catch (err) {
    reportError('internal', 'flushOnExit', err);
  }
}

/** Registers the exit flush once per process, when the SDK first sends through a client. */
export function armExitFlush(): void {
  if (state.exitHook || typeof process === 'undefined' || typeof process.on !== 'function') return;
  state.exitHook = true;
  process.on('beforeExit', function rudderstackAiExit() {
    void onBeforeExit();
  });
}
