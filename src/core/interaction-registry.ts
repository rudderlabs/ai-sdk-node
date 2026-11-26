import type { Interaction } from './interaction.js';

type Index = Map<string, WeakRef<Interaction>>;
export interface Slot {
  ref: WeakRef<Interaction>;
  /** The interaction restored from this slot's own pause token, even after the original is collected. */
  restored?: WeakRef<Interaction>;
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
  readonly #pauses = new Map<string, Slot>();
  readonly #objects = new WeakMap<Interaction, Slot>();
  readonly #forgotten = new FinalizationRegistry<string>((id) => this.#refresh(id));
  #unsafeLookup = new WeakSet<Interaction>();
  #order = 0;
  #count = 0;

  constructor(
    readonly open: Index,
    readonly paused: Index,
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
    this.#refresh(owner.id);
  }

  unregister(owner: Interaction): void {
    const slot = this.#objects.get(owner);
    if (slot) {
      this.#remove(owner.id, slot);
      this.#live.get(owner.id)?.delete(slot);
    }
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

  /** Transfer a paused identity match only when no other live object shares its identity. */
  restoredSlot(owner: Interaction, token?: string): Slot | undefined {
    if (token !== undefined) {
      const slot = this.#pauses.get(token);
      const candidate = slot?.ref.deref();
      return slot?.id === owner.id && (!candidate || (candidate.paused && !candidate.ended))
        ? slot
        : undefined;
    }
    const matches: Slot[] = [];
    for (const slot of this.#live.get(owner.id) ?? []) {
      const candidate = slot.ref.deref();
      if (
        candidate &&
        !candidate.ended &&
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
    // Transfer only a unique paused match's counted slot; an open match makes it ambiguous.
    const previous = matches[0];
    return previous && this.#slots.get(owner.id)?.has(previous) && previous.ref.deref()?.paused
      ? previous
      : undefined;
  }

  /** The slot of an interaction already registered, never creating one. */
  slotOf(owner: Interaction): Slot | undefined {
    return this.#objects.get(owner);
  }

  restore(owner: Interaction, previous: Slot, token?: string): void {
    if (token !== undefined) previous.restored = new WeakRef(owner);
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
        this.#live.get(id)?.delete(slot);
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
        else if (!slot.pauseToken || owner?.ended) this.#remove(id, slot);
      }
      if (!slots.size) this.#slots.delete(id);
    }
  }

  get size(): number {
    return this.#count;
  }

  #remove(id: string, slot: Slot): void {
    if (this.#slots.get(id)?.delete(slot)) this.#count--;
    if (slot.pauseToken) {
      this.#pauses.delete(slot.pauseToken);
      delete slot.pauseToken;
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
      if (!owner || owner.ended) this.#live.get(id)?.delete(slot);
    }
    if (!this.#live.get(id)?.size) this.#live.delete(id);
    let latest: Slot | undefined;
    let open: Slot | undefined;
    let paused: Slot | undefined;
    const slots = this.#slots.get(id);
    for (const slot of slots ?? []) {
      const owner = slot.ref.deref();
      if (!owner || owner.ended) {
        if (!slot.pauseToken || owner?.ended) this.#remove(id, slot);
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
    this.#live.clear();
    this.#count = 0;
    this.#unsafeLookup = new WeakSet();
    this.open.clear();
    this.paused.clear();
  }
}
