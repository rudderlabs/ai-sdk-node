import { state, type Price } from './state.js';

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
}

const round8 = (n: number): number => Math.round(n * 1e8) / 1e8;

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
  const {
    inputPerMtok,
    outputPerMtok,
    cachedInputPerMtok,
    cacheWritePerMtok,
    cacheWrite1hPerMtok,
    provider,
  } = price ?? ({} as ModelPrice);
  const valid = (v: unknown) => typeof v === 'number' && Number.isFinite(v) && v >= 0;
  if (!valid(inputPerMtok) || !valid(outputPerMtok)) {
    throw new TypeError(
      'registerPrice: inputPerMtok and outputPerMtok must be finite numbers >= 0',
    );
  }
  for (const [name, v] of Object.entries({
    cachedInputPerMtok,
    cacheWritePerMtok,
    cacheWrite1hPerMtok,
  })) {
    if (v !== undefined && !valid(v))
      throw new TypeError(`registerPrice: ${name} must be a finite number >= 0`);
  }
  const entry: Price = { input: inputPerMtok, output: outputPerMtok };
  if (cachedInputPerMtok !== undefined) entry.cachedInput = cachedInputPerMtok;
  if (cacheWritePerMtok !== undefined) entry.cacheWrite = cacheWritePerMtok;
  if (cacheWrite1hPerMtok !== undefined) entry.cacheWrite1h = cacheWrite1hPerMtok;
  state.prices.set(`${(provider ?? '').toLowerCase()}|${model.toLowerCase()}`, entry);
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
const GOOGLE = new Set(['google', 'google.vertex']);

// The alternatives never overlap and a `:`/`@` tag only ends the suffix, so matching is linear.
const VERSION_SUFFIX =
  /^(?:-[0-9]{4}-[0-9]{2}-[0-9]{2}|-[0-9]{8}|-[0-9]{3,4}|-v[0-9]+(?:\.[0-9]+)*|-latest)*(?:[:@][0-9a-z._-]+)?$/;

/** Whether `name` is `base`, or `base` followed by a version suffix. */
export const isVersionOf = (name: string, base: string): boolean =>
  name.startsWith(base) &&
  (name.length === base.length || VERSION_SUFFIX.test(name.slice(base.length)));

// Bedrock cross-region inference profile prefixes (`us.anthropic.claude-...`).
const BEDROCK_PROFILES = ['us.', 'us-gov.', 'eu.', 'apac.', 'jp.', 'au.', 'global.'];

/**
 * Finds the registered price for a call: a registered name matches the model exactly or
 * followed by a version suffix; the longest such name wins, and on equal names a price for
 * the call's provider beats one for its alias, which beats a generic one, whatever the
 * registration order. A provider-specific price only matches that provider and its alias:
 * `google` and `google.vertex` (the Gemini API and Vertex AI) share prices.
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
    const rank = kp === p ? 2 : kp && GOOGLE.has(kp) && GOOGLE.has(p) ? 1 : kp ? -1 : 0;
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
 * tokens (spec v0.2); `cacheWrite1hTokens` is the part of `cacheWriteTokens` written to the
 * 1-hour cache. Returns `undefined` for an unpriced model so totals are never silently
 * understated.
 */
export function estimateCost(
  provider: string | null | undefined,
  model: string | null | undefined,
  inputTokens: number,
  outputTokens: number,
  cachedInputTokens = 0,
  cacheWriteTokens = 0,
  cacheWrite1hTokens = 0,
): number | undefined {
  const price = lookupPrice(provider, model);
  if (!price) return undefined;
  const uncached = Math.max(inputTokens - cachedInputTokens - cacheWriteTokens, 0);
  const write1h = Math.min(cacheWrite1hTokens, cacheWriteTokens);
  const writeRate = price.cacheWrite ?? price.input;
  const cost =
    (uncached * price.input +
      cachedInputTokens * (price.cachedInput ?? price.input) +
      (cacheWriteTokens - write1h) * writeRate +
      write1h * (price.cacheWrite1h ?? writeRate) +
      outputTokens * price.output) /
    1_000_000;
  return round8(cost);
}

export { round8 };
