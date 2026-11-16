import { checkCaptureContent } from './capture.js';
import { pendingClassifications } from './classify.js';
import { debugError, reportError, RudderStackAiError, safe } from './debug.js';
import { rememberClient } from './emit.js';
import { flushClient as settleFlush } from '../internal/flush.js';
import {
  aiInteraction,
  nonEmpty,
  type Interaction,
  type InteractionOptions,
} from './interaction.js';
import { state } from './state.js';

/** Options for {@link aiTask}. */
export interface TaskOptions extends Omit<
  InteractionOptions,
  'taskName' | 'trigger' | 'parentInteractionId' | 'request' | 'cookies' | 'identityFromCookies'
> {
  /**
   * The interaction that started this task. Defaults to the current interaction when called
   * inside one (sub-agents chain automatically); `null` opts out.
   */
  parentInteractionId?: string | null | undefined;
  /**
   * Flush the analytics client when the task ends, for workers and Lambdas that exit right after,
   * waiting at most 2 s for the classification and the flush together (`{ timeoutMs }` changes
   * it). Default on, except for a task that chains to the interaction it runs in (a sub-agent),
   * which should not wait on the network before returning to its caller.
   */
  flush?: boolean | { timeoutMs?: number | undefined } | undefined;
}

/**
 * Runs a background job (no UI: a schedule, webhook, queue or another agent) as one
 * system-triggered interaction named `taskName`, then flushes the analytics client.
 * Returns `fn`'s result; errors from `fn` fail the answer and are rethrown unchanged.
 *
 * The task's actor is the system: `userId` / `anonymousId` are never inherited from an
 * enclosing interaction or context, and request cookies are never read. Put the human the work is for in `onBehalfOf`.
 *
 * @example
 * ```ts
 * await aiTask('alert-triage', { accountId: workspaceId, triggerSource: 'schedule' }, () =>
 *   anthropic.messages.create({ model, max_tokens: 500, messages }),
 * );
 * ```
 */
export async function aiTask<T>(
  taskName: string,
  options: TaskOptions,
  fn: (interaction: Interaction) => T | Promise<T>,
): Promise<T> {
  checkCaptureContent(options);
  // A task never reads cookies, even when the caller passes them anyway.
  const current = state.interactionStore.getStore();
  const {
    flush = options?.parentInteractionId !== undefined || !current || current.ended,
    parentInteractionId,
    request: _request,
    cookies: _cookies,
    identityFromCookies: _identityFromCookies,
    ...rest
  } = (options ?? {}) as TaskOptions &
    Pick<InteractionOptions, 'request' | 'cookies' | 'identityFromCookies'>;
  const chained = parentInteractionId === undefined ? current : undefined;
  const parent =
    parentInteractionId === null ? undefined : (nonEmpty(parentInteractionId) ?? chained?.id);
  // A task acts as the system: identity and conversation come only from its own options or its parent.
  const ctx = {
    ...(state.contextStore.getStore() ?? {}),
    userId: undefined,
    anonymousId: undefined,
    conversationId: undefined,
    cookies: undefined,
  };
  let task: Interaction | undefined;
  try {
    return await state.contextStore.run(ctx, () =>
      aiInteraction(
        {
          ...rest,
          conversationId: nonEmpty(rest.conversationId) ?? chained?.conversationId,
          triggerSource: nonEmpty(rest.triggerSource) ?? (parent ? 'agent' : undefined),
          taskName,
          parentInteractionId: parent,
          trigger: 'system',
          emitPrompt: false,
        },
        (interaction) => {
          task = interaction;
          interaction.taskStarted();
          return fn(interaction);
        },
      ),
    );
  } finally {
    if (flush) {
      // Classification and flush share one short deadline: a task never waits long on them.
      const ms = validTimeout(
        typeof flush === 'object' ? flush.timeoutMs : undefined,
        TASK_FLUSH_TIMEOUT_MS,
      );
      const until = deadline(ms);
      const failures = new Failures('aiTask');
      try {
        // An opted-in classification goes out with the flush.
        await Promise.race([task?.classification(), until.wait]);
        // Resolved at the end, so a client an adapter supplied during the task is flushed too.
        if (!(await drainClient(task?.analytics, until, failures.add)))
          reportError(
            'flush_timeout',
            'aiTask',
            new RudderStackAiError(
              `aiTask's flush did not finish within ${String(ms)} ms; not waiting`,
            ),
          );
        noFailure(failures.close(), 'aiTask');
      } catch (err) {
        // Never replaces the task's result or error.
        reportError('internal', 'aiTask', err);
      } finally {
        failures.close();
        until.clear();
      }
    }
  }
}

export type FlushErrorLogger = (error: unknown) => void;

const logFlushError: FlushErrorLogger = (error) =>
  debugError('analytics flush failed (ignored)', error);

/**
 * Errors from clients' flush() while the caller waits. One that arrives after the caller stopped
 * waiting (a flush that outlived the deadline) is reported as `flush_failed` right away, so it still
 * reaches `onError`. Each error is reported once.
 */
class Failures {
  readonly #items: unknown[] = [];
  #closed = false;

  constructor(readonly where: string) {}

  readonly add: FlushErrorLogger = (error) => {
    if (this.#closed) reportError('flush_failed', this.where, error);
    else this.#items.push(error);
  };

  /** Stops collecting; the errors collected so far. */
  close(): unknown[] {
    this.#closed = true;
    return this.#items.splice(0);
  }
}

/**
 * Hands the first error a client's flush() failed with to `onError` as `flush_failed`, unchanged;
 * `false` when there was one. The SDK's flush already sent (or dropped) what the client held, so the
 * app's own later flush() finds an empty queue: without this, the client's error would be lost to it.
 */
export function noFailure(failures: unknown[], where: string): boolean {
  if (!failures.length) return true;
  reportError('flush_failed', where, failures[0]);
  return false;
}

/** Default for `flush()` and `shutdown()`: one deadline for classifications and every client. */
export const CLIENT_FLUSH_TIMEOUT_MS = 10_000;
/** Longest an `aiTask` waits on its classification and flush when it ends. */
export const TASK_FLUSH_TIMEOUT_MS = 2_000;
/** Pause before flushing again when a flush left the queue as it was (a failing data plane). */
const RETRY_DELAY_MS = 50;

/** One timer for a whole flush: `expired` turns true when it fires; `wait` settles then. */
export interface Deadline {
  readonly expired: boolean;
  readonly wait: Promise<false>;
  clear(): void;
}

export function deadline(ms: number): Deadline {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const d = {
    expired: false,
    wait: new Promise<false>((resolve) => {
      timer = setTimeout(
        () => {
          d.expired = true;
          resolve(false);
        },
        Math.max(0, ms),
      );
      timer.unref?.(); // never keeps the process alive
    }),
    clear: () => clearTimeout(timer),
  };
  return d;
}

const queued = (client: unknown): number | undefined => {
  const queue = (client as { queue?: unknown } | null | undefined)?.queue;
  return Array.isArray(queue) ? queue.length : undefined;
};

/**
 * Flushes one RudderStack client until its queue is empty, by `until`: rudder-sdk-node before
 * 3.0.16 sends one batch per `flush()`, so it is called again while events are queued. Promise-,
 * callback- and synchronous clients all settle. Never rejects; `false` when the deadline came first
 * (the flush itself goes on). A flush() that fails ends the drain; its error goes to `onError`.
 */
export async function drainClient(
  client: { flush?: (callback?: (error?: unknown) => void) => unknown } | null | undefined,
  until: Deadline,
  onError: FlushErrorLogger = logFlushError,
): Promise<boolean> {
  for (;;) {
    if (until.expired) return false;
    const before = queued(client);
    let failed = false;
    const settled = await Promise.race([
      settleFlush(
        client,
        (error) => {
          failed = true;
          onError(error);
        },
        true,
      ).then(() => true),
      until.wait,
    ]);
    if (!settled) return false;
    if (failed) return true;
    const left = queued(client);
    if (!left) return true;
    if (before !== undefined && left >= before)
      await Promise.race([
        new Promise((resolve) => setTimeout(resolve, RETRY_DELAY_MS)),
        until.wait,
      ]);
  }
}

/**
 * Flushes one client within `timeoutMs` (default {@link CLIENT_FLUSH_TIMEOUT_MS}), draining its
 * queue. Resolves `false` when it did not finish in time.
 */
export async function flushClient(
  client: { flush?: (callback?: (error?: unknown) => void) => unknown } | null | undefined,
  onError: FlushErrorLogger = logFlushError,
  timeoutMs = CLIENT_FLUSH_TIMEOUT_MS,
): Promise<boolean> {
  const until = deadline(timeoutMs);
  try {
    return await drainClient(client, until, onError);
  } finally {
    until.clear();
  }
}

/** Options for {@link flush} and {@link shutdown}. */
export interface FlushOptions {
  /** Longest wait, for classifications and every client together. Default 10,000 ms. */
  timeoutMs?: number | undefined;
}

/**
 * Waits for pending classifications and evaluations, then sends everything queued in every
 * RudderStack client the SDK has used (the configured one, and those given to interactions,
 * contexts, wrappers, handlers and tracing) until their queues are empty, all within one
 * `timeoutMs` (default 10 s). Call it before a script, worker or serverless handler exits.
 * Does not end open interactions (see {@link shutdown}). Never throws. Resolves `true` when
 * everything finished in time and no client's flush() failed; otherwise `false`: a timeout is
 * reported as `flush_timeout`, and a client's flush() error is passed, unchanged, to `onError` as
 * `flush_failed` (your own later flush() finds an empty queue and could not report it).
 */
export async function flush({ timeoutMs }: FlushOptions = {}): Promise<boolean> {
  const ms = validTimeout(timeoutMs, CLIENT_FLUSH_TIMEOUT_MS);
  const until = deadline(ms);
  const failures = new Failures('flush');
  try {
    for (const finish of [...state.pendingWrapperSpans.values()]) safe(finish, 'span.flush');
    state.unflushed = false;
    const finished = await Promise.race([pendingClassifications(ms), until.wait]);
    rememberClient(state.config.analytics);
    const clients: object[] = [];
    for (const ref of state.clients) {
      const client = ref.deref();
      if (client) clients.push(client);
      else state.clients.delete(ref);
    }
    const flushed = await Promise.all(
      clients.map((c) => drainClient(c as Interaction['analytics'], until, failures.add)),
    );
    const done = finished && flushed.every(Boolean);
    if (!done)
      reportError(
        'flush_timeout',
        'flush',
        new RudderStackAiError(
          `flush did not finish within ${String(ms)} ms; events still queued are sent later`,
        ),
      );
    // a timeout never hides a client's own flush error: both are reported
    return noFailure(failures.close(), 'flush') && done;
  } catch (err) {
    reportError('internal', 'flush', err);
    return false;
  } finally {
    failures.close();
    until.clear();
  }
}

/**
 * For a process that is about to stop (a SIGTERM handler): stops queueing classifications and
 * evaluations, ends every open interaction as `response_status: incomplete` with
 * `end_reason: shutdown`, then {@link flush}es, within `timeoutMs` (default 10 s). Never closes
 * your RudderStack client, and never throws; safe to call more than once.
 */
export async function shutdown({ timeoutMs }: FlushOptions = {}): Promise<boolean> {
  state.shuttingDown = true;
  for (const ref of [...state.openInteractions.values()]) {
    const interaction = ref.deref();
    if (interaction && !interaction.ended && !interaction.paused)
      safe(() => interaction.end({ status: 'incomplete', endReason: 'shutdown' }), 'shutdown');
  }
  return flush({ timeoutMs });
}

const validTimeout = (ms: unknown, fallback: number): number =>
  typeof ms === 'number' && Number.isFinite(ms) && ms >= 0 ? ms : fallback;
