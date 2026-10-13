import { cookieHeader, rudderstackCookies } from './cookies.js';
import { state, type AiContextValues } from './state.js';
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
  const merged: AiContextValues = { ...(state.contextStore.getStore() ?? {}) };
  const { request, ...values } = ctx ?? {};
  // Only the RudderStack cookies are kept, never the request or the app's own cookies.
  values.cookies = rudderstackCookies(values.cookies ?? cookieHeader(request));
  for (const [key, value] of Object.entries(values)) {
    // Unset, null and empty values inherit (empty IDs would fail the spec).
    if (value !== undefined && value !== null && value !== '')
      (merged as Record<string, unknown>)[key] = value;
  }
  return state.contextStore.run(merged, fn);
}

/** The active `aiContext` values, if any. */
export function currentContext(): AiContextValues | undefined {
  return state.contextStore.getStore();
}

/** The active interaction, if any (inside `aiInteraction` or `interaction.run`). */
export function currentInteraction(): Interaction | undefined {
  return state.interactionStore.getStore();
}
