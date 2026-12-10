import { createHash } from 'node:crypto';
import { debug } from './debug.js';
import { state } from './state.js';
import { mergeAppMaps, ownCopy } from './normalize.js';

/** `configure({ sampleRates })` validated: event name to rate, or a `TypeError`. */
export function sampleRatesOf(
  value: Record<string, number> | null | undefined,
): Map<string, number> {
  const rates = new Map<string, number>();
  if (value === null || value === undefined) return rates;
  if (typeof value !== 'object' || Array.isArray(value))
    throw new TypeError('sampleRates must map event names to rates from 0 to 1');
  for (const [event, rate] of Object.entries(value)) {
    if (!event || typeof rate !== 'number' || !(rate >= 0 && rate <= 1))
      throw new TypeError(`sampleRates: ${JSON.stringify(event)} needs a rate from 0 to 1`);
    rates.set(event, rate);
  }
  return rates;
}

/**
 * Where an interaction falls in [0, 1): the first 4 bytes of SHA-256 over its id. Every event of
 * the interaction gets the same draw, so they are kept or dropped together. Identical in Python and Go.
 */
export function sampleBucket(interactionId: string): number {
  return createHash('sha256').update(interactionId, 'utf8').digest().readUInt32BE(0) / 2 ** 32;
}

/**
 * The properties to send under `sampleRates`: unchanged when the event has no rate below 1, with
 * `sample_rate` when kept, `undefined` when sampled out. Events without an `interaction_id` draw at random.
 */
export function sample(
  event: string,
  properties: Record<string, unknown>,
): Record<string, unknown> | undefined {
  properties = samplingProperties(event, properties);
  const rate = state.config.sampleRates.get(event);
  if (rate === undefined || rate >= 1) return properties;
  const id = properties.interaction_id;
  const draw = typeof id === 'string' && id ? sampleBucket(id) : Math.random();
  if (draw >= rate) {
    debug('sampled out', event);
    return undefined;
  }
  return ownCopy(properties);
}

/** SDK-owned sampling metadata, included before declared-tool size fitting. */
export function samplingProperties(
  event: string,
  properties: Record<string, unknown>,
): Record<string, unknown> {
  const p = ownCopy(properties);
  delete p.sample_rate;
  const rate = state.config.sampleRates.get(event);
  if (rate !== undefined && rate > 0 && rate < 1) return mergeAppMaps(p, { sample_rate: rate });
  return p;
}
