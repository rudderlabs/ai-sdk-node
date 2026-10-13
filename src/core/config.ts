import { classifierConfig, type ClassifierOptions, type ClassifyFn } from './classify.js';
import { registerPrices, type ModelPrice } from './pricing.js';
import type { RedactFn } from './redact.js';
import { toolRules, type EventRules } from './tool-rules.js';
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
  /**
   * Masking of the opt-in text fields (`prompt_text`, `response_text`, `feedback_text`,
   * `intent_summary`). On by default: emails, phone numbers, payment cards, IP addresses and
   * API keys/tokens become `[email]`, `[phone]`, `[card]`, `[ip]`, `[secret]`. A function
   * `(text) => string` runs after the built-ins (if it throws, the field is dropped);
   * `false` turns masking off. Names and addresses are not caught.
   */
  redact?: boolean | RedactFn;
  /**
   * Declared tool events: `{ tools: { save_memory: 'memory_captured', create_ticket: { event,
   * properties, when } } }`. Each call of a listed tool sends one track event with that name,
   * `tool_name`, `tool_call_id`, `tool_status` and `tool_duration_ms` plus the interaction's IDs.
   * Replaces earlier rules; event names starting with `ai_` throw.
   */
  eventRules?: EventRules | null;
  /**
   * Intent classification (opt-in): after each answer, your own Anthropic or OpenAI client labels
   * the interaction with one of your `intents` and an outcome, sent as `ai_interaction_classified`.
   * Nothing waits for it. `null` turns it off.
   */
  classifier?: ClassifierOptions | null;
  /** Your own classifier instead of a model client: `(turn) => ({ intent, outcome, intentSummary? })`. */
  classify?: ClassifyFn | null;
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
  // Validated first, so an invalid rule changes nothing.
  const rules = 'eventRules' in options ? toolRules(options.eventRules) : undefined;
  const classifying = 'classifier' in options || 'classify' in options;
  const classifier = classifying
    ? classifierConfig(
        'classifier' in options ? options.classifier : (state.config.classifierOptions ?? null),
        'classify' in options ? options.classify : state.config.classify,
      )
    : undefined;
  if ('analytics' in options) state.config.analytics = options.analytics ?? null;
  if ('captureContent' in options) state.config.captureContent = Boolean(options.captureContent);
  if ('emitLlmCalls' in options) state.config.emitLlmCalls = Boolean(options.emitLlmCalls);
  if ('toolBreakdown' in options) state.config.toolBreakdown = Boolean(options.toolBreakdown);
  if ('identityFromCookies' in options)
    state.config.identityFromCookies = Boolean(options.identityFromCookies);
  // Only an explicit `false` turns masking off.
  if ('redact' in options) state.config.redact = options.redact ?? true;
  if (rules) state.config.toolRules = rules;
  if (classifying) {
    if ('classifier' in options) state.config.classifierOptions = options.classifier ?? null;
    if ('classify' in options) state.config.classify = options.classify ?? null;
    state.config.classifier = classifier ?? null;
  }
  if ('prices' in options) registerPrices(options.prices);
}

/** Whether content capture is on globally. */
export function isCaptureContentEnabled(): boolean {
  return state.config.captureContent;
}
