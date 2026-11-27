import { cookieHeader, rudderstackCookies } from './cookies.js';
import { safe } from './debug.js';
import { activeInteraction, state, type AiContextValues } from './state.js';
import type { Interaction } from './interaction.js';

export type { AiContextValues };

/**
 * Runs `fn` with request-wide defaults: identity, conversation, feature, the
 * RudderStack client and extra message context. Interactions, adapters and
 * `trackAction` inside `fn` use them. Nested contexts inherit fields they do not set.
 * With `request` (or `cookies`), the RudderStack JavaScript SDK cookies supply identity.
 *
 * @example
 * ```ts
 * app.use((req, res, next) => aiContext({ userId: req.user.id }, next));
 * ```
 */
export function aiContext<T>(ctx: AiContextValues, fn: () => T): T {
  const outer = currentContext() ?? {};
  // Values the SDK cannot read are dropped: `fn` always runs.
  const merged =
    safe(() => {
      const next: AiContextValues = { ...outer };
      const { request, ...values } = ctx ?? {};
      // Only the RudderStack cookies are kept, never the request or the app's own cookies.
      values.cookies = rudderstackCookies(values.cookies ?? cookieHeader(request));
      for (const [key, value] of Object.entries(values)) {
        // Unset, null and empty values inherit (empty IDs would fail the spec).
        if (value !== undefined && value !== null && value !== '')
          (next as Record<string, unknown>)[key] = value;
      }
      return next;
    }, 'aiContext') ?? outer;
  const active = activeInteraction();
  if (active && active !== state.interactionStore.getStore())
    return state.interactionStore.run(active, () => state.contextStore.run(merged, fn));
  return state.contextStore.run(merged, fn);
}

/** The active `aiContext` values, if any. */
export function currentContext(): AiContextValues | undefined {
  const active = activeInteraction();
  return active && active !== state.interactionStore.getStore()
    ? active.savedContext
    : state.contextStore.getStore();
}

/** The active interaction, if any (inside `aiInteraction` or `interaction.run`). */
export function currentInteraction(): Interaction | undefined {
  return activeInteraction();
}
