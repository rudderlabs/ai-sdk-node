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
  /** Only match calls from this provider (for example `anthropic`). Matches any provider when omitted. */
  provider?: string;
}

const round8 = (n: number): number => Math.round(n * 1e8) / 1e8;

/**
 * Adds or replaces the price for a model. No prices ship with this package: list
 * prices change and customers negotiate their own, so cost is only reported for
 * models you price.
 *
 * `model` matches by longest prefix, so `gpt-4o` also prices `gpt-4o-2024-08-06`.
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
  const { inputPerMtok, outputPerMtok, cachedInputPerMtok, cacheWritePerMtok, provider } =
    price ?? ({} as ModelPrice);
  const valid = (v: unknown) => typeof v === 'number' && Number.isFinite(v) && v >= 0;
  if (!valid(inputPerMtok) || !valid(outputPerMtok)) {
    throw new TypeError(
      'registerPrice: inputPerMtok and outputPerMtok must be finite numbers >= 0',
    );
  }
  for (const [name, v] of Object.entries({ cachedInputPerMtok, cacheWritePerMtok })) {
    if (v !== undefined && !valid(v))
      throw new TypeError(`registerPrice: ${name} must be a finite number >= 0`);
  }
  const entry: Price = { input: inputPerMtok, output: outputPerMtok };
  if (cachedInputPerMtok !== undefined) entry.cachedInput = cachedInputPerMtok;
  if (cacheWritePerMtok !== undefined) entry.cacheWrite = cacheWritePerMtok;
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

/**
 * Finds the registered price for a call: the longest matching model prefix wins, and
 * on equal prefixes a provider-specific price beats a generic one, whatever the
 * registration order. A provider-specific price only matches that provider.
 */
export function lookupPrice(
  provider: string | null | undefined,
  model: string | null | undefined,
): Price | undefined {
  if (!model) return undefined;
  const m = model.toLowerCase();
  const p = (provider ?? '').toLowerCase();
  let best: { len: number; specific: boolean; price: Price } | undefined;
  for (const [key, price] of state.prices) {
    const sep = key.indexOf('|');
    const kp = key.slice(0, sep);
    const km = key.slice(sep + 1);
    if ((kp && kp !== p) || !m.startsWith(km)) continue;
    const specific = kp !== '';
    if (!best || km.length > best.len || (km.length === best.len && specific && !best.specific)) {
      best = { len: km.length, specific, price };
    }
  }
  return best?.price;
}

/**
 * Estimates the cost of a call in USD. `inputTokens` includes cached and cache-write
 * tokens (spec v0.2). Returns `undefined` for an unpriced model so totals are never
 * silently understated.
 */
export function estimateCost(
  provider: string | null | undefined,
  model: string | null | undefined,
  inputTokens: number,
  outputTokens: number,
  cachedInputTokens = 0,
  cacheWriteTokens = 0,
): number | undefined {
  const price = lookupPrice(provider, model);
  if (!price) return undefined;
  const uncached = Math.max(inputTokens - cachedInputTokens - cacheWriteTokens, 0);
  const cost =
    (uncached * price.input +
      cachedInputTokens * (price.cachedInput ?? price.input) +
      cacheWriteTokens * (price.cacheWrite ?? price.input) +
      outputTokens * price.output) /
    1_000_000;
  return round8(cost);
}

export { round8 };
