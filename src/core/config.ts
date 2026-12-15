import { classifierConfig, type ClassifierOptions } from './classify.js';
import { ERROR_KINDS, rearmError, rearmWarning, type OnErrorFn } from './debug.js';
import { registerPrices, type CreditsFn, type ModelPrice } from './pricing.js';
import { sampleRatesOf } from './sample.js';
import { evaluatorConfig, type EvaluateFn } from './score.js';
import type { RedactFn } from './redact.js';
import { captureContentOf, resolveCapture, type CaptureContent } from './capture.js';
import { toolRules, type EventRules } from './tool-rules.js';
import { DEFAULT_LIMITS, state, type Limits } from './state.js';

export { DEFAULT_LIMITS, type Limits };
import type { AnalyticsClient } from './types.js';

/** Options for {@link configure}. Every key is optional; only the keys you pass change. */
export interface ConfigureOptions {
  /**
   * Your existing RudderStack client, used when no interaction, context or adapter
   * names one. Pass `null` to clear it.
   */
  analytics?: AnalyticsClient | null;
  /**
   * Model prices in USD per one million tokens, keyed by model name: a name prices that exact model
   * or the model plus a version suffix (`gpt-4o` prices `gpt-4o-2024-08-06`, not `gpt-4o-mini`). Merged into
   * the registered prices (same as {@link registerPrice} for each); call
   * {@link clearPrices} first to start from an empty table.
   */
  prices?: Record<string, ModelPrice>;
  /** Use the SDK's default list prices when no cost was reported or registered. On by default. */
  defaultPrices?: boolean;
  /** Use a matching registered price over reported cost when usage is known. Off by default. */
  preferRegisteredPrices?: boolean;
  /**
   * Prices each successful model call in your own credits: `(call) => credits`, given the call's
   * provider, model, tokens, USD cost and app-set fields. Return a number >= 0, or `undefined` when
   * the call has no credit price. Sent as `credits` per call and `usage_breakdown` entry and as
   * `total_credits` (only when every successful call has credits). Credits set on `recordCall` win.
   * Must be side-effect free and idempotent: re-entrant or concurrent usage/pricing enrichment
   * can run it more than once per call. After 3 attempts, credits are omitted and onError receives
   * kind `credits_unstable`, where `credits`. `null` turns it off.
   */
  credits?: CreditsFn | null;
  /**
   * Azure OpenAI deployment name to base model (`{ 'support-prod': 'gpt-4o' }`), used only to price
   * calls with provider `azure.ai.openai`; events keep the deployment name. Nothing is inferred.
   * Replaces the previous mapping; `{}` or `undefined` clears it. `clearPrices()` leaves it.
   */
  azureDeploymentModels?: Record<string, string> | undefined;
  /**
   * Send agent and user text: `true` for every kind, or per kind (`{ default: false, callReason:
   * true }`); see {@link CaptureContentPolicy}. Off by default: treat these as personal data. Masking
   * and length caps always apply.
   */
  captureContent?: CaptureContent;
  /**
   * Also emit one `ai_llm_response_received` per model call. Off by default.
   * Retained, timed tracing or unknown-usage reports wait for a twin or End/Pause,
   * so the event includes merged usage and cost. Later call events wait behind
   * them to keep call order; otherwise known wrapper reports emit immediately.
   */
  emitLlmCalls?: boolean;
  /** Emit wrapper chat spans and manual spans. Off by default; independent of emitLlmCalls. */
  emitSpans?: boolean;
  /** Also emit `ai_task_started` when an `aiTask` run starts (not when it resumes). Off by default. */
  emitTaskStarted?: boolean;
  /**
   * Add `tool_breakdown` (calls, failures and durations per agent, MCP server, tool and parent
   * tool) to `ai_response_received`.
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
   * `intent_summary`). On by default: emails, phone numbers, payment cards, IP addresses, API
   * keys/tokens, US Social Security numbers and IBANs become `[email]`, `[phone]`, `[card]`, `[ip]`,
   * `[secret]`, `[ssn]`, `[iban]`. A function
   * `(text) => string` runs after the built-ins (if it throws, the field is dropped);
   * `false` turns masking off. Names and addresses are not caught.
   */
  redact?: boolean | RedactFn;
  /**
   * Declared tool events: `{ tools: { save_memory: 'memory_captured', create_ticket: { event,
   * properties, when } } }`. Each call of a listed tool sends one track event with that name,
   * `tool_name`, `tool_call_id`, `tool_status` and `tool_duration_ms` plus the interaction's IDs.
   * Replaces earlier rules; event names starting with `ai_` or `mcp_` throw.
   */
  eventRules?: EventRules | null;
  /**
   * Intent classification (opt-in): after each answer of an interaction you open, your own
   * Anthropic or OpenAI client (`{ client, model, intents }`) or your own function
   * (`{ classify }`) labels it with an intent and an outcome, sent as `ai_interaction_classified`.
   * Nothing waits for it. Invalid options log a warning and leave it off; `null` turns it off.
   */
  classifier?: ClassifierOptions | null;
  /**
   * Production evaluation (opt-in): your function scores each successful answer after it is out,
   * sent as `ai_interaction_scored`, one event per score. Nothing waits for it; its own model
   * calls are never tracked. `null` turns it off.
   */
  evaluator?: EvaluateFn | null;
  /**
   * Send `ai_user_action` from `trackAction`. On by default; turn it off when the browser sends
   * its own copy (`source: client`) and you want no server copy.
   */
  serverFeedback?: boolean;
  /**
   * Told about every failure the SDK contained (it never throws into your code), as
   * `(error, { kind, where })`; at most one call per kind per minute, and a hook that throws is
   * ignored. Without it, the SDK logs one console warning per kind, never the error's message.
   * `null` restores the warnings.
   */
  onError?: OnErrorFn | null;
  /**
   * Memory limits, merged into the current ones; `null` restores the defaults:
   * `{ maxOpenInteractions: 10000, interactionTtlMs: 3600000, maxCallsPerInteraction: 1000,
   * maxMapEntries: 10000 }`. Each must be a positive integer. Hitting one is reported as
   * `limit_reached` (see `onError`).
   */
  limits?: Partial<Limits> | null;
  /**
   * On by default: when the event loop empties (`beforeExit`) with events sent since the last
   * flush, flush for at most 2 s, so a script that just ends still delivers. No signal handlers:
   * call `shutdown()` from your own SIGTERM handler.
   */
  flushOnExit?: boolean;
  /**
   * Share of each event to send, by event name, from 0 to 1: `{ ai_llm_response_received: 0.1,
   * mcp_tool_called: 0.05 }`. The draw is keyed on `interaction_id`, so the sampled events of one
   * interaction are kept or dropped together (at random for events without one); kept events carry
   * `sample_rate`. Events not listed are all sent: leave `ai_response_received` out, as cost totals
   * need every answer. Replaces the previous rates; `null` clears them.
   */
  sampleRates?: Record<string, number> | null;
}

/** `configure({ limits })` validated: the new limits, or a `TypeError`. */
function limitsOf(value: Partial<Limits> | null | undefined): Limits {
  if (value === null || value === undefined) return { ...DEFAULT_LIMITS };
  if (typeof value !== 'object') throw new TypeError('limits must be an object');
  const next: Limits = { ...state.config.limits };
  for (const key of Object.keys(DEFAULT_LIMITS) as Array<keyof Limits>) {
    const v = value[key];
    if (v === undefined) continue;
    if (typeof v !== 'number' || !Number.isSafeInteger(v) || v < 1)
      throw new TypeError(`limits.${key} must be a positive integer`);
    next[key] = v;
  }
  return next;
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
  // Validated first, so an invalid option changes nothing.
  const rules = 'eventRules' in options ? toolRules(options.eventRules) : undefined;
  const evaluator = 'evaluator' in options ? evaluatorConfig(options.evaluator) : undefined;
  const limits = 'limits' in options ? limitsOf(options.limits) : undefined;
  const sampleRates = 'sampleRates' in options ? sampleRatesOf(options.sampleRates) : undefined;
  const captureContent =
    'captureContent' in options ? (captureContentOf(options.captureContent) ?? false) : undefined;
  let azureDeploymentModels: Map<string, string> | undefined;
  if ('azureDeploymentModels' in options) {
    azureDeploymentModels = new Map();
    for (const [deployment, model] of Object.entries(options.azureDeploymentModels ?? {})) {
      if (!deployment || typeof model !== 'string' || !model)
        throw new TypeError('azureDeploymentModels must map non-empty deployment names to models');
      azureDeploymentModels.set(deployment.toLowerCase(), model.toLowerCase());
    }
  }
  const { redact } = options;
  if (
    redact !== undefined &&
    redact !== null &&
    typeof redact !== 'boolean' &&
    typeof redact !== 'function'
  )
    throw new TypeError('redact must be a boolean or a function');
  if (
    options.onError !== undefined &&
    options.onError !== null &&
    typeof options.onError !== 'function'
  )
    throw new TypeError('onError must be a function');
  if (
    options.credits !== undefined &&
    options.credits !== null &&
    typeof options.credits !== 'function'
  )
    throw new TypeError('credits must be a function');
  if ('analytics' in options) {
    state.config.analytics = options.analytics ?? null;
    rearmWarning('no-client');
    rearmWarning('track-failed');
  }
  if (captureContent !== undefined) state.config.captureContent = captureContent;
  if ('emitSpans' in options) state.config.emitSpans = Boolean(options.emitSpans);
  if ('emitLlmCalls' in options) state.config.emitLlmCalls = Boolean(options.emitLlmCalls);
  if ('emitTaskStarted' in options) state.config.emitTaskStarted = Boolean(options.emitTaskStarted);
  if ('toolBreakdown' in options) state.config.toolBreakdown = Boolean(options.toolBreakdown);
  if ('identityFromCookies' in options)
    state.config.identityFromCookies = Boolean(options.identityFromCookies);
  // Only an explicit `false` turns masking off.
  if ('redact' in options) state.config.redact = options.redact ?? true;
  if (rules) state.config.toolRules = rules;
  if ('classifier' in options) {
    state.config.classifier = classifierConfig(options.classifier);
    rearmError('user_callback');
  }
  if (evaluator !== undefined) state.config.evaluator = evaluator;
  if ('onError' in options) {
    state.config.onError = options.onError ?? null;
    for (const kind of ERROR_KINDS) rearmError(kind);
  }
  if (limits) state.config.limits = limits;
  if ('flushOnExit' in options) state.config.flushOnExit = options.flushOnExit ?? true;
  if ('serverFeedback' in options) state.config.serverFeedback = options.serverFeedback ?? true;
  if ('prices' in options) registerPrices(options.prices);
  if ('defaultPrices' in options) state.config.defaultPrices = options.defaultPrices ?? true;
  if ('preferRegisteredPrices' in options)
    state.config.preferRegisteredPrices = options.preferRegisteredPrices ?? false;
  if ('credits' in options) state.config.credits = options.credits ?? null;
  if (azureDeploymentModels) state.config.azureDeploymentModels = azureDeploymentModels;
  if (sampleRates) state.config.sampleRates = sampleRates;
}

/**
 * Whether content capture is on globally.
 * @deprecated Internal, removed in 1.0.
 */
export function isCaptureContentEnabled(): boolean {
  return resolveCapture([state.config.captureContent]).any;
}
