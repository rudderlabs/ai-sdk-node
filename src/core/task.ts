import { pendingClassifications } from './classify.js';
import { debug } from './debug.js';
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
  /** Flush the analytics client when the task ends (default `true`), for workers and Lambdas that exit right after. */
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
  const {
    flush = true,
    parentInteractionId,
    request: _request,
    cookies: _cookies,
    identityFromCookies: _identityFromCookies,
    ...rest
  } = (options ?? {}) as TaskOptions &
    Pick<InteractionOptions, 'request' | 'cookies' | 'identityFromCookies'>;
  const current = state.interactionStore.getStore();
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
      await task?.classified();
      // Resolved at the end, so a client an adapter supplied during the task is flushed too.
      await flushClient(task?.analytics);
    }
  }
}

async function flushClient(client: Interaction['analytics'] | undefined): Promise<void> {
  try {
    await client?.flush?.();
  } catch (err) {
    debug('analytics flush failed (ignored)', err);
  }
}

/**
 * Waits for pending intent classifications (at most `timeoutMs`, default the classifier timeout
 * plus a second), then flushes the configured RudderStack client. Call it before a script,
 * worker or serverless handler exits.
 */
export async function flush({ timeoutMs }: { timeoutMs?: number } = {}): Promise<void> {
  await pendingClassifications(timeoutMs);
  await flushClient(state.config.analytics);
}

/** Like {@link flush}, for process shutdown. The RudderStack client itself is yours to close. */
export async function shutdown(options: { timeoutMs?: number } = {}): Promise<void> {
  await flush(options);
}
