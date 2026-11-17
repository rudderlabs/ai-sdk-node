import { isVersionOf } from './provider-normalization.js';
import { SERVICE_TIERS } from './constants.js';
import { state, type Price, type TokenRates } from './state.js';
import type { ServiceTier } from './types.js';

/** Token rates in USD per one million tokens. */
export interface TokenPrice {
  /** Price of uncached input tokens. */
  inputPerMtok: number;
  /** Price of output tokens. */
  outputPerMtok: number;
  /** Price of cache-read input tokens. Defaults to `inputPerMtok`. */
  cachedInputPerMtok?: number;
  /** Price of cache-write input tokens. Defaults to `inputPerMtok`. */
  cacheWritePerMtok?: number;
  /** Price of Anthropic 1-hour cache-write input tokens. Defaults to `cacheWritePerMtok`. */
  cacheWrite1hPerMtok?: number;
}

/** A model price in USD per one million tokens. */
export interface ModelPrice {
  /** Price of uncached input tokens. */
  inputPerMtok: number;
  /** Price of output tokens. */
  outputPerMtok: number;
  /** Price of cache-read input tokens. Defaults to `inputPerMtok`. */
  cachedInputPerMtok?: number;
  /** Price of cache-write input tokens. Defaults to `inputPerMtok`. */
  cacheWritePerMtok?: number;
  /** Price of Anthropic 1-hour cache-write input tokens. Defaults to `cacheWritePerMtok`. */
  cacheWrite1hPerMtok?: number;
  /** Only match calls from this provider (for example `anthropic`). Matches any provider when omitted. */
  provider?: string;
  /**
   * Token-cost multiplier per service tier, for example `{ batch: 0.5, flex: 0.5, fast: 2 }`.
   * A tier without one is priced at 1.
   */
  tierMultipliers?: Partial<Record<ServiceTier, number>>;
  /**
   * Rates for every token of a call whose input tokens exceed `thresholdTokens` (long-context
   * pricing, for example above 200K tokens). Its cache rates default to its own `inputPerMtok`
   * (1-hour writes to its `cacheWritePerMtok`). The tier multiplier still applies.
   */
  longContext?: TokenPrice & { thresholdTokens: number };
  /**
   * USD per call of a provider-hosted tool, by tool kind: `{ web_search: 0.01 }`. Fees are added
   * to the call's cost (`server_tool_cost_usd`) only when every kind the call used has one.
   */
  serverToolPerCall?: Record<string, number>;
}

/** Usage detail {@link estimateCost} prices beyond tokens. */
export interface CostOptions {
  /** Normalised service tier of the call; applies the price's `tierMultipliers`. */
  serviceTier?: ServiceTier | undefined;
  /** Provider-hosted tool calls by kind (`{ web_search: 2 }`), priced with `serverToolPerCall`. */
  serverToolCalls?: Record<string, number> | undefined;
}

const round8 = (n: number): number =>
  Math.abs(n) > Number.MAX_VALUE / 1e8 ? n : Math.round(n * 1e8) / 1e8;

/**
 * Adds or replaces the price for a model. No prices ship with this package: list
 * prices change and customers negotiate their own, so cost is only reported for
 * models you price.
 *
 * `model` prices calls to exactly that model, or to that model with a version suffix: `gpt-4o`
 * also prices `gpt-4o-2024-08-06` and a router's `openai/gpt-4o`, but never `gpt-4o-mini`
 * (register that one too).
 *
 * @example
 * ```ts
 * registerPrice('claude-sonnet-4-5', {
 *   inputPerMtok: 3, outputPerMtok: 15, cachedInputPerMtok: 0.3, cacheWritePerMtok: 3.75, provider: 'anthropic',
 * });
 * ```
 */
export function registerPrice(model: string, price: ModelPrice): void {
  if (typeof model !== 'string' || !model) throw new TypeError('registerPrice: model is required');
  const { provider, tierMultipliers, longContext, serverToolPerCall } = price ?? ({} as ModelPrice);
  const entry: Price = tokenRates(price ?? ({} as ModelPrice), '');
  if (tierMultipliers !== undefined) {
    entry.tiers = {};
    for (const [tier, v] of Object.entries(tierMultipliers ?? {})) {
      if (!SERVICE_TIERS.has(tier as ServiceTier))
        throw new TypeError(`registerPrice: unknown service tier in tierMultipliers (${tier})`);
      if (!valid(v)) throw new TypeError(`registerPrice: tierMultipliers.${tier} must be >= 0`);
      entry.tiers[tier] = v;
    }
  }
  if (longContext !== undefined) {
    const { thresholdTokens } = longContext ?? {};
    if (!valid(thresholdTokens))
      throw new TypeError('registerPrice: longContext.thresholdTokens must be a number >= 0');
    entry.longContext = { ...tokenRates(longContext, 'longContext.'), threshold: thresholdTokens };
  }
  if (serverToolPerCall !== undefined) {
    entry.serverTools = {};
    for (const [kind, v] of Object.entries(serverToolPerCall ?? {})) {
      if (!valid(v)) throw new TypeError(`registerPrice: serverToolPerCall.${kind} must be >= 0`);
      entry.serverTools[kind] = v;
    }
  }
  state.prices.set(`${(provider ?? '').toLowerCase()}|${model.toLowerCase()}`, entry);
}

const valid = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v) && v >= 0;

/** Validated token rates of a price (or of its long-context block, named by `prefix`). */
function tokenRates(price: TokenPrice, prefix: string): TokenRates {
  const {
    inputPerMtok,
    outputPerMtok,
    cachedInputPerMtok,
    cacheWritePerMtok,
    cacheWrite1hPerMtok,
  } = price;
  if (!valid(inputPerMtok) || !valid(outputPerMtok)) {
    throw new TypeError(
      `registerPrice: ${prefix}inputPerMtok and ${prefix}outputPerMtok must be finite numbers >= 0`,
    );
  }
  for (const [name, v] of Object.entries({
    cachedInputPerMtok,
    cacheWritePerMtok,
    cacheWrite1hPerMtok,
  })) {
    if (v !== undefined && !valid(v))
      throw new TypeError(`registerPrice: ${prefix}${name} must be a finite number >= 0`);
  }
  const rates: TokenRates = { input: inputPerMtok, output: outputPerMtok };
  if (cachedInputPerMtok !== undefined) rates.cachedInput = cachedInputPerMtok;
  if (cacheWritePerMtok !== undefined) rates.cacheWrite = cacheWritePerMtok;
  if (cacheWrite1hPerMtok !== undefined) rates.cacheWrite1h = cacheWrite1hPerMtok;
  return rates;
}

/** Registers several prices at once, keeping the ones already registered. */
export function registerPrices(prices: Record<string, ModelPrice> | undefined): void {
  for (const [model, price] of Object.entries(prices ?? {})) registerPrice(model, price);
}

/** Removes every registered price. */
export function clearPrices(): void {
  state.prices.clear();
}

// What may follow a registered name on the same model: dates, snapshot numbers, versions and
// tags (`-2024-08-06`, `-20251001`, `-0613`, `-001`, `-v2`, `:0`, `@20241022`, `-latest`), never
// a word such as `-mini`, which names another model. Shared with the Python SDK.
// Labels naming the same service share prices: `google` and `google.vertex` (the Google Gen AI
// labels before 0.5.0) stay accepted for `gcp.gemini` and `gcp.vertex_ai`. The Gemini API and
// Vertex AI are priced separately.
const SAME_SERVICE = new Map([
  ['gcp.gemini', 'google'],
  ['gcp.vertex_ai', 'google.vertex'],
]);
const service = (provider: string): string => SAME_SERVICE.get(provider) ?? provider;

// Bedrock cross-region inference profile prefixes (`us.anthropic.claude-...`).
const BEDROCK_PROFILES = ['us.', 'us-gov.', 'eu.', 'apac.', 'jp.', 'au.', 'in.', 'global.'];

/**
 * Finds the registered price for a call: a registered name matches the model exactly or
 * followed by a version suffix; the longest such name wins, and on equal names a price for
 * the call's provider beats one for its alias, which beats a generic one, whatever the
 * registration order. A provider-specific price only matches that provider and its alias:
 * `gcp.gemini` and its alias `google` (the Gemini API), `gcp.vertex_ai` and its alias
 * `google.vertex` (Vertex AI).
 *
 * Cloud model IDs: for `aws.bedrock` the model also matches without its inference-profile
 * prefix and then without its vendor prefix (`us.anthropic.claude-sonnet-4-5-20250929-v1:0` as
 * `claude-sonnet-4-5`; the literal ID wins a tie); for `azure.ai.openai` a deployment name
 * mapped with `configure({ azureDeploymentModels })` is priced as its base model.
 */
export function lookupPrice(
  provider: string | null | undefined,
  model: string | null | undefined,
): Price | undefined {
  if (!model) return undefined;
  const p = (provider ?? '').toLowerCase();
  let m = model.toLowerCase();
  if (p === 'azure.ai.openai') m = state.config.azureDeploymentModels.get(m) ?? m;
  const candidates = [m];
  if (p === 'aws.bedrock') {
    const profile = BEDROCK_PROFILES.find((prefix) => m.startsWith(prefix));
    if (profile) {
      m = m.slice(profile.length);
      candidates.push(m);
    }
    const dot = m.indexOf('.');
    if (dot >= 0) candidates.push(m.slice(dot + 1));
  }
  // A router's vendor-prefixed name (`openai/gpt-4o`) also matches the bare name's price.
  const slash = m.lastIndexOf('/');
  if (slash >= 0 && slash < m.length - 1) candidates.push(m.slice(slash + 1));
  let best: { len: number; rank: number; index: number; price: Price } | undefined;
  for (const [key, price] of state.prices) {
    const sep = key.indexOf('|');
    const kp = key.slice(0, sep);
    const km = key.slice(sep + 1);
    const rank = kp === p ? 2 : kp && service(kp) === service(p) ? 1 : kp ? -1 : 0;
    if (rank < 0) continue;
    candidates.forEach((c, index) => {
      if (!isVersionOf(c, km)) return;
      if (
        !best ||
        km.length > best.len ||
        (km.length === best.len && (rank !== best.rank ? rank > best.rank : index < best.index))
      )
        best = { len: km.length, rank, index, price };
    });
  }
  return best?.price;
}

/**
 * A cost a provider or gateway reported, which wins over registered prices: a number, or a
 * decimal string (`"0.0012"`, `"1.2e-05"`). Anything else (null, blank, negative) is no cost.
 */
export function reportedCost(value: unknown): number | undefined {
  const cost =
    typeof value === 'number'
      ? value
      : typeof value === 'string' && value.trim()
        ? Number(value)
        : Number.NaN;
  return Number.isFinite(cost) && cost >= 0 ? cost : undefined;
}

/**
 * Estimates the cost of a call in USD. `inputTokens` includes cached and cache-write
 * tokens; `cacheWrite1hTokens` is the part of `cacheWriteTokens` written to the 1-hour cache.
 * Applies the price's long-context rates, the service tier's multiplier and, when every kind
 * used is priced, server-tool fees. Returns `undefined` for an unpriced model so totals are
 * never silently understated.
 */
export function estimateCost(
  provider: string | null | undefined,
  model: string | null | undefined,
  inputTokens: number,
  outputTokens: number,
  cachedInputTokens = 0,
  cacheWriteTokens = 0,
  cacheWrite1hTokens = 0,
  options: CostOptions = {},
): number | undefined {
  return priceCall(
    provider,
    model,
    inputTokens,
    outputTokens,
    cachedInputTokens,
    cacheWriteTokens,
    cacheWrite1hTokens,
    options,
  )?.costUsd;
}

/**
 * @internal The cost of a call and, separately, its server-tool fees (`undefined` when it made
 * no server-tool call or one of a kind without a fee); `undefined` for an unpriced model.
 */
export function priceCall(
  provider: string | null | undefined,
  model: string | null | undefined,
  inputTokens: number,
  outputTokens: number,
  cachedInputTokens: number,
  cacheWriteTokens: number,
  cacheWrite1hTokens: number,
  { serviceTier, serverToolCalls }: CostOptions,
): { costUsd: number; serverToolCostUsd: number | undefined } | undefined {
  const price = lookupPrice(provider, model);
  if (!price) return undefined;
  const rates: TokenRates =
    price.longContext && inputTokens > price.longContext.threshold ? price.longContext : price;
  const uncached = Math.max(inputTokens - cachedInputTokens - cacheWriteTokens, 0);
  const write1h = Math.min(cacheWrite1hTokens, cacheWriteTokens);
  const writeRate = rates.cacheWrite ?? rates.input;
  const tokens =
    (uncached * rates.input +
      cachedInputTokens * (rates.cachedInput ?? rates.input) +
      (cacheWriteTokens - write1h) * writeRate +
      write1h * (rates.cacheWrite1h ?? writeRate) +
      outputTokens * rates.output) /
    1_000_000;
  const multiplier = (serviceTier && price.tiers?.[serviceTier]) ?? 1;
  let serverToolCostUsd: number | undefined;
  const used = Object.entries(serverToolCalls ?? {}).filter(([, n]) => n > 0);
  if (used.length && used.every(([kind]) => price.serverTools?.[kind] !== undefined))
    serverToolCostUsd = round8(
      used.reduce((sum, [kind, n]) => sum + n * (price.serverTools?.[kind] ?? 0), 0),
    );
  return {
    costUsd: round8(tokens * multiplier + (serverToolCostUsd ?? 0)),
    serverToolCostUsd,
  };
}

/** A successful model call, as the `credits` hook of `configure()` sees it. */
export interface CreditCall {
  provider: string | null | undefined;
  model: string | null | undefined;
  /** Input tokens, including cached and cache-write tokens. */
  inputTokens: number;
  outputTokens: number;
  reasoningTokens: number | undefined;
  cachedInputTokens: number;
  cacheWriteTokens: number;
  /** Normalised service tier. */
  serviceTier: string | undefined;
  /** The call's USD cost, when known. */
  costUsd: number | undefined;
  /** Calls this record stands for. */
  callCount: number;
  agentName: string | undefined;
  callPurpose: string | undefined;
  fallbackUsed: boolean | undefined;
  byok: boolean | undefined;
}

/** Prices a successful call; must be side-effect free and idempotent.
 * Re-entrant or concurrent usage/pricing enrichment can retry it for the same call.
 * After 3 attempts credits are omitted and onError receives kind `credits_unstable`. */
export type CreditsFn = (call: CreditCall) => number | null | undefined;

/** A credit amount as sent: a finite number >= 0, else `undefined`. */
export const creditsOf = (value: unknown): number | undefined =>
  typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : undefined;

export { round8 };
