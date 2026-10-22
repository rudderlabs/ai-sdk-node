import { reportError, RudderStackAiError } from './debug.js';
import { state } from './state.js';

/** The configured `limits.maxMapEntries`. */
const maxEntries = (): number => state.config.limits.maxMapEntries;

function evicted(where: string, max: number): void {
  reportError(
    'limit_reached',
    where,
    new RudderStackAiError(
      `${where} reached limits.maxMapEntries (${String(max)}); dropped its oldest entries`,
    ),
  );
}

/**
 * A Map kept within `limits.maxMapEntries` (read on every write): setting a key makes it the
 * newest, and past the cap the oldest entries go, reported as `limit_reached`.
 */
export class BoundedMap<K, V> extends Map<K, V> {
  constructor(
    private readonly where: string,
    private readonly max: () => number = maxEntries,
    /** Runs for each entry dropped at the cap (e.g. to clear a timer). */
    private readonly onEvict?: (value: V) => void,
  ) {
    super();
  }

  override set(key: K, value: V): this {
    if (this.has(key)) this.delete(key);
    super.set(key, value);
    const max = this.max();
    if (this.size <= max) return this;
    for (const [oldest, dropped] of this) {
      if (this.size <= max) break;
      this.delete(oldest);
      this.onEvict?.(dropped);
    }
    evicted(this.where, max);
    return this;
  }
}

/** A Set kept within `limits.maxMapEntries`, as {@link BoundedMap}. */
export class BoundedSet<T> extends Set<T> {
  constructor(
    private readonly where: string,
    private readonly max: () => number = maxEntries,
  ) {
    super();
  }

  override add(value: T): this {
    if (this.has(value)) this.delete(value);
    super.add(value);
    const max = this.max();
    if (this.size <= max) return this;
    while (this.size > max) this.delete(this.values().next().value as T);
    evicted(this.where, max);
    return this;
  }
}
