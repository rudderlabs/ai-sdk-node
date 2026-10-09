import { setPrices, type ModelPrice } from './pricing.js';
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
   * Model prices in USD per one million tokens, keyed by model name prefix.
   * Replaces the whole price table; use {@link registerPrice} to add one model.
   */
  prices?: Record<string, ModelPrice>;
  /** Send `prompt_text`, `response_text` and `feedback_text`. Off by default: treat these as personal data. */
  captureContent?: boolean;
  /** Also emit one `ai_llm_response_received` per model call. Off by default. */
  emitLlmCalls?: boolean;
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
  if ('prices' in options) setPrices(options.prices);
}

/** Whether content capture is on globally. */
export function isCaptureContentEnabled(): boolean {
  return state.config.captureContent;
}
