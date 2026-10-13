import { pendingClassifications } from './classify.js';
import { debugError } from './debug.js';
import { rememberClient } from './emit.js';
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
   * Flush the analytics client when the task ends, for workers and Lambdas that exit right after.
   * Default `true`, except for a task that chains to the interaction it runs in (a sub-agent),
   * which should not wait on the network before returning to its caller.
   */
  flush?: boolean | undefined;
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
          return fn(interaction);
        },
      ),
    );
  } finally {
    if (flush) {
      // An opted-in classification goes out with the flush (bounded by its timeout).
      await task?.classification();
      // Resolved at the end, so a client an adapter supplied during the task is flushed too.
      await flushClient(task?.analytics);
    }
  }
}

export type FlushErrorLogger = (error: unknown) => void;

const logFlushError: FlushErrorLogger = (error) =>
  debugError('analytics flush failed (ignored)', error);

/** Flushes one RudderStack client; promise-, callback- and synchronous clients all settle. */
export function flushClient(
  client: { flush?: (callback?: (error?: unknown) => void) => unknown } | null | undefined,
  onError: FlushErrorLogger = logFlushError,
): Promise<void> {
  return new Promise((resolve) => {
    let settled = false;
    const done = (error?: unknown): void => {
      if (settled) return;
      settled = true;
      if (error) onError(error);
      resolve();
    };
    if (typeof client?.flush !== 'function') return done();
    try {
      const result = client.flush(done);
      // rudder-sdk-node returns a promise and also calls the callback; either settles us.
      if (result && typeof (result as PromiseLike<unknown>).then === 'function')
        (result as PromiseLike<unknown>).then(() => done(), done);
      else if (client.flush.length === 0) done();
    } catch (err) {
      done(err);
    }
  });
}

/**
 * Waits for pending intent classifications (at most `timeoutMs`, default the classifier timeout
 * plus a second), then flushes every RudderStack client the SDK has used: the configured one,
 * and those given to interactions, contexts, wrappers, handlers and tracing. Call it before a
 * script, worker or serverless handler exits. Resolves to whether every classification finished.
 */
export async function flush({ timeoutMs }: { timeoutMs?: number } = {}): Promise<boolean> {
  const finished = await pendingClassifications(timeoutMs);
  rememberClient(state.config.analytics);
  const clients: object[] = [];
  for (const ref of state.clients) {
    const client = ref.deref();
    if (client) clients.push(client);
    else state.clients.delete(ref);
  }
  await Promise.all(clients.map((c) => flushClient(c as Interaction['analytics'])));
  return finished;
}
