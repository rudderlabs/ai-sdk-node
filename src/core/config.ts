import { registerPrices, type ModelPrice } from './pricing.js';
import { state } from './state.js';
import type { AnalyticsClient } from './types.js';

/** Options for {@link configure}. Every key is optional; only the keys you pass change. */
export interface ConfigureOptions {
  /**
   * Your existing RudderStack client, used when no interaction, context or adapter
   * names one. Pass `null` to clear it.
   */
  analytics?: AnalyticsClient | null;
  /**
   * Model prices in USD per one million tokens, keyed by model name prefix. Merged into
   * the registered prices (same as {@link registerPrice} for each); call
   * {@link clearPrices} first to start from an empty table.
   */
  prices?: Record<string, ModelPrice>;
  /** Send `prompt_text`, `response_text` and `feedback_text`. Off by default: treat these as personal data. */
  captureContent?: boolean;
  /** Also emit one `ai_llm_response_received` per model call. Off by default. */
  emitLlmCalls?: boolean;
  /**
   * Add `tool_breakdown` (calls, failures and duration per tool name) to `ai_response_received`.
   * Off by default. Tool names only, never inputs or outputs.
   */
  toolBreakdown?: boolean;
  /**
   * Read identity from the RudderStack JavaScript SDK cookies of a `request` or `cookies` input
   * (`rl_anonymous_id`, `rl_user_id`, `rl_session`). On by default; an interaction's own
   * `identityFromCookies` overrides it.
   */
  identityFromCookies?: boolean;
}

/**
 * Sets process-wide defaults. Only the keys you pass change.
 *
 * @example
 * ```ts
 * import Analytics from '@rudderstack/rudder-sdk-node';
 * import { configure } from '@rudderstack/ai';
 *
 * configure({ analytics: new Analytics(WRITE_KEY, { dataPlaneUrl: DATA_PLANE_URL }) });
 * ```
 */
export function configure(options: ConfigureOptions = {}): void {
  if ('analytics' in options) state.config.analytics = options.analytics ?? null;
  if ('captureContent' in options) state.config.captureContent = Boolean(options.captureContent);
  if ('emitLlmCalls' in options) state.config.emitLlmCalls = Boolean(options.emitLlmCalls);
  if ('toolBreakdown' in options) state.config.toolBreakdown = Boolean(options.toolBreakdown);
  if ('identityFromCookies' in options)
    state.config.identityFromCookies = Boolean(options.identityFromCookies);
  if ('prices' in options) registerPrices(options.prices);
}

/** Whether content capture is on globally. */
export function isCaptureContentEnabled(): boolean {
  return state.config.captureContent;
}
