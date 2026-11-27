import type { Interaction } from './interaction.js';
import { reportError, RudderStackAiError } from './debug.js';

type Index = Map<string, WeakRef<Interaction>>;
export interface Slot {
  ref: WeakRef<Interaction>;
  /** The interaction restored from this slot's own pause token, even after the original is collected. */
  restored?: WeakRef<Interaction>;
  /** The restore chain this live original continues in, until it resumes on its own. */
  continuation?: WeakRef<{ current: Interaction }>;
  /** Independently resumed since its last restore: collection must retire this original. */
  resumed?: boolean;
  order: number;
  sequence: number;
  id: string;
  pauseToken?: string;
}

/** One weak slot per object; application IDs are routing keys, never ownership tokens. */
export class InteractionRegistry {
  readonly #slots = new Map<string, Set<Slot>>();
  // A snapshot may take over a routing slot while its original object is still live.
  readonly #live = new Map<string, Set<Slot>>();
  // Tokens of paused objects that are still alive; they count as slots.
  readonly #pauses = new Map<string, Slot>();
  // Tokens of collected pauses: uncounted, weak on the slot (kept alive only by its saved work), capped.
  readonly #collected = new Map<string, WeakRef<Slot>>();
  #collectedAdds = 0;
  readonly #objects = new WeakMap<Interaction, Slot>();
  // Runs refused at the cap: in `#live` only, so a shared ID stays ambiguous.
  readonly #watched = new WeakMap<Interaction, Slot>();
  readonly #forgotten = new FinalizationRegistry<string>((id) => this.#refresh(id));
  #unsafeLookup = new WeakSet<Interaction>();
  #order = 0;
  #count = 0;
  // When an object with each ID last left `#live` (ended or collected), for late span IDs.
  readonly #retired = new Map<string, number>();
  // The newest evicted tick: an ID missing from `#retired` may have left up to then.
  #retiredFloor = 0;
  #tick = 0;

  constructor(
    readonly open: Index,
    readonly paused: Index,
    /** Cap for collected-pause tokens: `limits.maxOpenInteractions`. */
    readonly limit: () => number = () => 10_000,
    /** Cap for retirement ticks: `limits.maxMapEntries`. */
    readonly retiredLimit: () => number = () => 10_000,
  ) {
    // Legacy owners with missing or equal timestamps require explicit object context.
    const existing = new Set<Interaction>();
    for (const index of [open, paused]) {
      for (const ref of index.values()) {
        const owner = ref.deref();
        if (owner && !owner.ended) existing.add(owner);
      }
    }
    const owners = [...existing].sort((a, b) => a.startedAt - b.startedAt);
    const groups = new Map<string, Interaction[]>();
    for (const owner of owners) {
      const group = groups.get(owner.id) ?? [];
      group.push(owner);
      groups.set(owner.id, group);
    }
    for (const group of groups.values()) {
      const missing = group.some((owner) => !Number.isFinite(owner.startedAt));
      const times = new Map<number, number>();
      for (const owner of group) times.set(owner.startedAt, (times.get(owner.startedAt) ?? 0) + 1);
      for (const owner of group) {
        if (group.length > 1 && (missing || (times.get(owner.startedAt) ?? 0) > 1))
          this.#unsafeLookup.add(owner);
      }
    }
    for (const owner of owners) this.#slot(owner);
    // Intercept existing Maps' writes so older SDK copies' registrations join the same order.
    for (const index of [open, paused]) {
      index.set = (id, ref) => {
        const owner = ref.deref();
        if (owner && !owner.ended) this.register(owner);
        else Map.prototype.set.call(index, id, ref);
        return index;
      };
      index.delete = (id) => {
        const deleted: boolean = Map.prototype.delete.call(index, id);
        this.#refresh(id);
        return deleted;
      };
    }
  }

  #slot(owner: Interaction): Slot {
    let slot = this.#objects.get(owner);
    if (!slot) {
      slot = { ref: new WeakRef(owner), order: ++this.#order, sequence: this.#order, id: owner.id };
      this.#objects.set(owner, slot);
      this.#forgotten.register(owner, owner.id);
    }
    const slots = this.#slots.get(owner.id) ?? new Set<Slot>();
    if (!slots.has(slot)) {
      slots.add(slot);
      this.#count++;
    }
    this.#slots.set(owner.id, slots);
    const live = this.#live.get(owner.id) ?? new Set<Slot>();
    live.add(slot);
    this.#live.set(owner.id, live);
    return slot;
  }

  /** Reopening a pinned object preserves its original lookup position. */
  register(owner: Interaction): void {
    const slot = this.#slot(owner);
    if (!owner.paused && slot.pauseToken) {
      this.#pauses.delete(slot.pauseToken);
      delete slot.pauseToken;
    }
    // A resumed original runs on its own: its end retires it.
    if (!owner.paused) {
      if (slot.restored) slot.resumed = true;
      delete slot.continuation;
    }
    this.#refresh(owner.id);
  }

  /** A run refused at the cap: visible to ID lookup only, with no slot and no count. */
  watch(owner: Interaction): void {
    const slot: Slot = { ref: new WeakRef(owner), order: 0, sequence: 0, id: owner.id };
    this.#watched.set(owner, slot);
    this.#forgotten.register(owner, owner.id);
    const live = this.#live.get(owner.id) ?? new Set<Slot>();
    live.add(slot);
    this.#live.set(owner.id, live);
  }

  unregister(owner: Interaction): void {
    const slot = this.#objects.get(owner);
    if (slot) {
      this.#remove(owner.id, slot);
      this.#leave(owner.id, slot);
    }
    const watched = this.#watched.get(owner);
    if (watched) this.#leave(owner.id, watched);
    this.#refresh(owner.id);
  }

  /** Each pause has its own restore token, independent of public routing IDs. */
  pause(owner: Interaction, token: string): void {
    const slot = this.#slot(owner);
    if (slot.pauseToken) this.#pauses.delete(slot.pauseToken);
    slot.pauseToken = token;
    this.#pauses.set(token, slot);
    this.#refresh(owner.id);
  }

  /** The slot of the pause a token names; without a token, never one (ambiguous matches are marked). */
  restoredSlot(owner: Interaction, token?: string): Slot | undefined {
    if (token !== undefined) {
      const slot = this.#pauses.get(token) ?? this.#collected.get(token)?.deref();
      const candidate = slot?.ref.deref();
      return slot?.id === owner.id && (!candidate || (candidate.paused && !candidate.ended))
        ? slot
        : undefined;
    }
    const matches: Slot[] = [];
    for (const slot of this.#live.get(owner.id) ?? []) {
      const candidate = slot.ref.deref();
      // A run refused at the cap is no restore candidate.
      if (
        candidate &&
        !candidate.ended &&
        !this.#watched.has(candidate) &&
        candidate.conversationId === owner.conversationId &&
        candidate.userId === owner.userId &&
        candidate.anonymousId === owner.anonymousId
      )
        matches.push(slot);
    }
    if (matches.length > 1) {
      // Retain original slots/order: ID-only follow-ups remain ambiguous even after one ends.
      this.#unsafeLookup.add(owner);
      for (const slot of matches) {
        const candidate = slot.ref.deref();
        if (candidate) this.#unsafeLookup.add(candidate);
      }
      return undefined;
    }
    // A snapshot without a token never takes over a paused slot: it goes through normal admission.
    return undefined;
  }

  /** The slot of an interaction already registered, never creating one. */
  slotOf(owner: Interaction): Slot | undefined {
    return this.#objects.get(owner);
  }

  /** Whether this original still stands for its restored run instead of running on its own. */
  displaced(owner: Interaction): boolean {
    return this.#objects.get(owner)?.continuation !== undefined;
  }

  restore(
    owner: Interaction,
    previous: Slot,
    token?: string,
    continuation?: { current: Interaction },
  ): void {
    if (token !== undefined) previous.restored = new WeakRef(owner);
    if (continuation) previous.continuation = new WeakRef(continuation);
    delete previous.resumed;
    this.#remove(owner.id, previous);
    this.#slot(owner).order = previous.order;
    this.#refresh(owner.id);
  }

  lookup(id: string): Interaction | undefined {
    return this.#refresh(id);
  }

  /** Product routing requires exactly one live object, whether open or paused. */
  uniqueLookup(id: string): Interaction | undefined {
    this.#refresh(id);
    let match: Interaction | undefined;
    for (const slot of this.#live.get(id) ?? []) {
      const owner = slot.ref.deref();
      if (!owner || owner.ended) {
        this.#leave(id, slot);
        continue;
      }
      if (match) return undefined;
      match = owner;
    }
    if (!this.#live.get(id)?.size) this.#live.delete(id);
    return match;
  }

  /** TTL and shutdown enumerate objects; admission reads the counted size without scanning. */
  *values(): IterableIterator<Interaction> {
    for (const [id, slots] of this.#slots) {
      for (const slot of slots) {
        const owner = slot.ref.deref();
        if (owner && !owner.ended) yield owner;
        else this.#drop(id, slot, owner);
      }
      if (!slots.size) this.#slots.delete(id);
    }
  }

  get size(): number {
    return this.#count;
  }

  /** @internal Pause tokens kept (live pauses plus capped collected ones). */
  get tokenCount(): number {
    return this.#pauses.size + this.#collected.size;
  }

  /** The retirement clock, read when a span without an interaction ID starts. */
  get tick(): number {
    return this.#tick;
  }

  /** Whether an object with this ID ended or was collected after `tick`; evicted history counts. */
  retiredSince(id: string, tick: number): boolean {
    return (this.#retired.get(id) ?? this.#retiredFloor) > tick;
  }

  /** The only way a slot leaves `#live`, so every retirement is ticked. */
  #leave(id: string, slot: Slot): void {
    if (!this.#live.get(id)?.delete(slot)) return;
    // An original has not retired while its run continues in the newest run of its restore chain;
    // one collected before its restore has no chain, so its direct restore stands for it.
    const chain = slot.continuation?.deref();
    const continued = chain
      ? chain.current
      : slot.ref.deref() || slot.resumed
        ? undefined
        : slot.restored?.deref();
    if (continued && !continued.ended) return;
    // Re-insert so eviction order is tick order and the floor is the newest evicted tick.
    this.#retired.delete(id);
    this.#retired.set(id, ++this.#tick);
    const max = Math.max(this.retiredLimit(), 1);
    if (this.#retired.size <= max) return;
    for (const [oldest, tick] of this.#retired) {
      if (this.#retired.size <= max) break;
      this.#retired.delete(oldest);
      this.#retiredFloor = tick;
    }
    reportError(
      'limit_reached',
      'interaction.retired',
      new RudderStackAiError(
        `interaction.retired reached limits.maxMapEntries (${String(max)}); dropped its oldest entries`,
      ),
    );
  }

  #remove(id: string, slot: Slot): void {
    if (this.#slots.get(id)?.delete(slot)) this.#count--;
    if (slot.pauseToken) {
      this.#pauses.delete(slot.pauseToken);
      this.#collected.delete(slot.pauseToken);
      delete slot.pauseToken;
    }
  }

  /** A dead slot: an ended owner is removed; a collected paused one frees its slot but keeps its token. */
  #drop(id: string, slot: Slot, owner: Interaction | undefined): void {
    if (owner || !slot.pauseToken) {
      this.#remove(id, slot);
      return;
    }
    if (this.#slots.get(id)?.delete(slot)) this.#count--;
    const token = slot.pauseToken;
    this.#pauses.delete(token);
    this.#collected.set(token, new WeakRef(slot));
    this.#trimCollected();
  }

  #trimCollected(): void {
    const max = this.limit();
    // Entries whose saved work is gone have a dead slot; sweep them once per `max` additions.
    if (++this.#collectedAdds >= Math.max(max, 1)) {
      this.#collectedAdds = 0;
      for (const [token, ref] of this.#collected) if (!ref.deref()) this.#collected.delete(token);
    }
    while (this.#collected.size > max) {
      const oldest = this.#collected.keys().next().value;
      if (oldest === undefined) break;
      const evicted = this.#collected.get(oldest)?.deref();
      if (evicted?.pauseToken === oldest) delete evicted.pauseToken;
      this.#collected.delete(oldest);
    }
  }

  #newer(slot: Slot, previous: Slot): boolean {
    return (
      slot.order > previous.order ||
      (slot.order === previous.order && slot.sequence > previous.sequence)
    );
  }

  #refresh(id: string): Interaction | undefined {
    for (const slot of this.#live.get(id) ?? []) {
      const owner = slot.ref.deref();
      if (!owner || owner.ended) this.#leave(id, slot);
    }
    if (!this.#live.get(id)?.size) this.#live.delete(id);
    let latest: Slot | undefined;
    let open: Slot | undefined;
    let paused: Slot | undefined;
    const slots = this.#slots.get(id);
    for (const slot of slots ?? []) {
      const owner = slot.ref.deref();
      if (!owner || owner.ended) {
        this.#drop(id, slot, owner);
        continue;
      }
      if (!latest || this.#newer(slot, latest)) latest = slot;
      if (owner.paused || slot.pauseToken) {
        if (!paused || this.#newer(slot, paused)) paused = slot;
      } else if (!open || this.#newer(slot, open)) open = slot;
    }
    if (!slots?.size) this.#slots.delete(id);
    for (const [index, slot] of [
      [this.open, open],
      [this.paused, paused],
    ] as const) {
      if (slot) Map.prototype.set.call(index, id, slot.ref);
      else Map.prototype.delete.call(index, id);
    }
    const owner = latest?.ref.deref();
    return owner && !this.#unsafeLookup.has(owner) ? owner : undefined;
  }

  /** @internal Test isolation, without changing the observed shared Map objects. */
  reset(): void {
    this.#slots.clear();
    this.#pauses.clear();
    this.#collected.clear();
    this.#live.clear();
    this.#retired.clear();
    this.#retiredFloor = 0;
    this.#count = 0;
    this.#unsafeLookup = new WeakSet();
    this.open.clear();
    this.paused.clear();
  }
}
