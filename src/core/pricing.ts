import shippedPrices from '../../spec/model-prices-v1.json' with { type: 'json' };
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

/** Where a call's `cost_usd` came from: the call itself, a registered price or the default table. */
export type CostSource = 'reported' | 'registered' | 'default';

/**
 * Adds or replaces the price for a model. It wins over the SDK's default list prices, which
 * ignore negotiated discounts, for every call it matches.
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
  state.prices.set(priceKey(price?.provider, model), buildPrice(price));
}

const priceKey = (provider: string | undefined, model: string): string =>
  `${(provider ?? '').toLowerCase()}|${model.toLowerCase()}`;

/** The validated internal price of a {@link ModelPrice}. */
function buildPrice(price: ModelPrice): Price {
  const { tierMultipliers, longContext, serverToolPerCall } = price ?? ({} as ModelPrice);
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
  return entry;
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

/** @internal A rate block of a default-table entry, in the `model-prices-v1.json` (snake_case) shape. */
export interface DefaultTokenRates {
  input_per_mtok: number;
  output_per_mtok: number;
  cached_input_per_mtok?: number;
  cache_write_per_mtok?: number;
  cache_write_1h_per_mtok?: number;
}

/** @internal An entry of the default price table (`spec/model-prices-v1.json`). */
export interface DefaultPriceEntry extends DefaultTokenRates {
  provider: string;
  model: string;
  tier_multipliers?: Partial<Record<ServiceTier, number>>;
  long_context?: DefaultTokenRates & { threshold_tokens: number };
  server_tool_per_call?: Record<string, number>;
}

// Drops undefined values, which `exactOptionalPropertyTypes` does not allow on optional fields.
const defined = (o: object): never =>
  Object.fromEntries(Object.entries(o).filter(([, v]) => v !== undefined)) as never;

const tokenPrice = (r: DefaultTokenRates): TokenPrice =>
  defined({
    inputPerMtok: r.input_per_mtok,
    outputPerMtok: r.output_per_mtok,
    cachedInputPerMtok: r.cached_input_per_mtok,
    cacheWritePerMtok: r.cache_write_per_mtok,
    cacheWrite1hPerMtok: r.cache_write_1h_per_mtok,
  });

/** @internal A default-table entry as a {@link ModelPrice}, so it passes the `registerPrice` checks. */
export const modelPriceOf = (e: DefaultPriceEntry): ModelPrice =>
  defined({
    ...tokenPrice(e),
    provider: e.provider,
    tierMultipliers: e.tier_multipliers,
    longContext: e.long_context && {
      ...tokenPrice(e.long_context),
      thresholdTokens: e.long_context.threshold_tokens,
    },
    serverToolPerCall: e.server_tool_per_call,
  });

/** @internal The shipped default price entries. */
export const SHIPPED_DEFAULT_PRICES: readonly DefaultPriceEntry[] = (
  shippedPrices as unknown as { prices: DefaultPriceEntry[] }
).prices;

interface DefaultPrice {
  provider: string;
  model: string;
  price: Price;
}

let defaultEntries: readonly DefaultPriceEntry[] = SHIPPED_DEFAULT_PRICES;
let defaultTable: Map<string, Map<string, DefaultPrice>> | undefined;

/** Default prices indexed by service with pre-normalised providers and models, built on first use. */
function defaultPrices(): Map<string, Map<string, DefaultPrice>> {
  if (defaultTable) return defaultTable;
  const table = new Map<string, Map<string, DefaultPrice>>();
  for (const e of defaultEntries) {
    // Default prices only match their own provider, so an entry without one is never used.
    if (!e?.provider || !e.model) continue;
    try {
      const provider = e.provider.toLowerCase();
      const model = e.model.toLowerCase();
      const price = buildPrice(modelPriceOf(e));
      const label = service(provider);
      const bucket = table.get(label) ?? new Map<string, DefaultPrice>();
      bucket.set(priceKey(provider, model), { provider, model, price });
      table.set(label, bucket);
    } catch {
      // A malformed entry prices nothing; it never fails a call.
    }
  }
  return (defaultTable = table);
}

/**
 * @internal Test seam: replaces the default price table (`[]` disables it); `undefined` restores
 * the shipped one.
 */
export function setDefaultPrices(entries?: readonly DefaultPriceEntry[]): void {
  defaultEntries = entries ?? SHIPPED_DEFAULT_PRICES;
  defaultTable = undefined;
}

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
 * Finds the price for a call, searching the registered prices and only then the default table
 * (a registered price wins whatever the name lengths). A name matches the model exactly or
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
function lookupPrice(
  provider: string | null | undefined,
  model: string | null | undefined,
  registeredOnly: boolean,
): { price: Price; source: 'registered' | 'default' } | undefined {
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
  const registered = bestPrice(state.prices, p, candidates);
  if (registered) return { price: registered, source: 'registered' };
  if (registeredOnly || !state.config.defaultPrices) return undefined;
  const fallback = bestDefaultPrice(p, candidates);
  return fallback && { price: fallback, source: 'default' };
}

function bestDefaultPrice(provider: string, candidates: readonly string[]): Price | undefined {
  const bucket = defaultPrices().get(service(provider));
  if (!bucket) return undefined;
  let best: DefaultPrice | undefined;
  for (const candidate of candidates) {
    const tagged = /:[a-z]/.test(candidate);
    for (const entry of bucket.values()) {
      if (
        (!best ||
          entry.model.length > best.model.length ||
          (entry.model.length === best.model.length &&
            entry.provider === provider &&
            best.provider !== provider)) &&
        (candidate === entry.model || (!tagged && isVersionOf(candidate, entry.model)))
      ) {
        best = entry;
      }
    }
  }
  return best?.price;
}

function bestPrice(
  prices: ReadonlyMap<string, Price>,
  p: string,
  candidates: readonly string[],
): Price | undefined {
  let best: { len: number; rank: number; index: number; price: Price } | undefined;
  for (const [key, price] of prices) {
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
 * Estimates the cost of a call in USD from a registered price, else the SDK's default list
 * prices if enabled. `inputTokens` includes cached and cache-write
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
 * @internal The cost of a call, which table priced it and, separately, its server-tool fees
 * (`undefined` when it made no server-tool call or one of a kind without a fee); `undefined`
 * for an unpriced model.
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
  registeredOnly = false,
):
  | {
      costUsd: number;
      serverToolCostUsd: number | undefined;
      source: 'registered' | 'default';
    }
  | undefined {
  const found = lookupPrice(provider, model, registeredOnly);
  if (!found) return undefined;
  const { price, source } = found;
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
    source,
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
  /** Where the call's USD cost came from, when known. */
  costSource?: CostSource;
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
