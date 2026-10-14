import { bareModelName, normalizeProvider } from './provider-normalization.js';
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
 * also prices `gpt-4o-2024-08-06` and vendor-prefixed `openai/gpt-4o`, but never
 * `gpt-4o-mini` (register that one too).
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
  state.prices.set(`${normalizeProvider(provider) ?? ''}|${model.toLowerCase()}`, entry);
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
// The alternatives never overlap and a `:`/`@` tag only ends the suffix, so matching is linear.
const VERSION_SUFFIX =
  /^(?:-[0-9]{4}-[0-9]{2}-[0-9]{2}|-[0-9]{8}|-[0-9]{3,4}|-v[0-9]+(?:\.[0-9]+)*|-latest)*(?:[:@][0-9a-z._-]+)?$/;

/**
 * Finds the registered price for a call: a registered name matches the model exactly or
 * followed by a version suffix; the longest such name wins, and on equal names a
 * provider-specific price beats a generic one, whatever the registration order. A
 * provider-specific price only matches that provider.
 */
export function lookupPrice(
  provider: string | null | undefined,
  model: string | null | undefined,
): Price | undefined {
  if (!model) return undefined;
  const full = model.toLowerCase();
  const bare = bareModelName(model).toLowerCase();
  const candidates = full === bare ? [full] : [full, bare];
  const p = normalizeProvider(provider) ?? '';
  let best: { len: number; specific: boolean; price: Price } | undefined;
  for (const [key, price] of state.prices) {
    const sep = key.indexOf('|');
    const kp = key.slice(0, sep);
    const km = key.slice(sep + 1);
    if (kp && kp !== p) continue;
    if (
      !candidates.some(
        (m) =>
          m.startsWith(km) && (m.length === km.length || VERSION_SUFFIX.test(m.slice(km.length))),
      )
    )
      continue;
    const specific = kp !== '';
    if (!best || km.length > best.len || (km.length === best.len && specific && !best.specific)) {
      best = { len: km.length, specific, price };
    }
  }
  return best?.price;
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
