import type { Interaction } from './interaction.js';

type Index = Map<string, WeakRef<Interaction>>;
interface Slot {
  ref: WeakRef<Interaction>;
  order: number;
  sequence: number;
}

/** One weak slot per object; application IDs are routing keys, never ownership tokens. */
export class InteractionRegistry {
  readonly #slots = new Map<string, Set<Slot>>();
  readonly #objects = new WeakMap<Interaction, Slot>();
  readonly #forgotten = new FinalizationRegistry<string>((id) => this.#refresh(id));
  #order = 0;
  #count = 0;

  constructor(
    readonly open: Index,
    readonly paused: Index,
  ) {
    // Observe writes on the existing Map objects, including references held by older
    // loaded SDK copies. Their keyed-only registrations must join the same order.
    for (const index of [open, paused]) {
      for (const ref of index.values()) {
        const owner = ref.deref();
        if (owner && !owner.ended) this.#slot(owner);
      }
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
      slot = { ref: new WeakRef(owner), order: ++this.#order, sequence: this.#order };
      this.#objects.set(owner, slot);
      this.#forgotten.register(owner, owner.id);
    }
    const slots = this.#slots.get(owner.id) ?? new Set<Slot>();
    if (!slots.has(slot)) {
      slots.add(slot);
      this.#count++;
    }
    this.#slots.set(owner.id, slots);
    return slot;
  }

  /** Reopening a pinned object preserves its original lookup position. */
  register(owner: Interaction): void {
    this.#slot(owner);
    this.#refresh(owner.id);
  }

  unregister(owner: Interaction): void {
    const slot = this.#objects.get(owner);
    if (slot) this.#remove(owner.id, slot);
    this.#refresh(owner.id);
  }

  /** Transfer only the paused run represented by this snapshot, retaining its order. */
  restoredSlot(owner: Interaction): Slot | undefined {
    let match: Slot | undefined;
    for (const slot of this.#slots.get(owner.id) ?? []) {
      const candidate = slot.ref.deref();
      if (
        candidate &&
        !candidate.ended &&
        candidate.paused &&
        candidate.conversationId === owner.conversationId &&
        candidate.userId === owner.userId &&
        candidate.anonymousId === owner.anonymousId &&
        (!match || slot.order > match.order)
      )
        match = slot;
    }
    return match;
  }

  restore(owner: Interaction, previous: Slot): void {
    this.#remove(owner.id, previous);
    this.#slot(owner).order = previous.order;
    this.#refresh(owner.id);
  }

  lookup(id: string): Interaction | undefined {
    return this.#refresh(id);
  }

  /** Also used for admission, TTL and shutdown: displaced objects retain their own slots. */
  *values(): IterableIterator<Interaction> {
    for (const [id, slots] of this.#slots) {
      for (const slot of slots) {
        const owner = slot.ref.deref();
        if (owner && !owner.ended) yield owner;
        else this.#remove(id, slot);
      }
      if (!slots.size) this.#slots.delete(id);
    }
  }

  get size(): number {
    return this.#count;
  }

  #remove(id: string, slot: Slot): void {
    if (this.#slots.get(id)?.delete(slot)) this.#count--;
  }

  #newer(slot: Slot, previous: Slot): boolean {
    return (
      slot.order > previous.order ||
      (slot.order === previous.order && slot.sequence > previous.sequence)
    );
  }

  #refresh(id: string): Interaction | undefined {
    let latest: Slot | undefined;
    let open: Slot | undefined;
    let paused: Slot | undefined;
    const slots = this.#slots.get(id);
    for (const slot of slots ?? []) {
      const owner = slot.ref.deref();
      if (!owner || owner.ended) {
        this.#remove(id, slot);
        continue;
      }
      if (!latest || this.#newer(slot, latest)) latest = slot;
      if (owner.paused) {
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
    return latest?.ref.deref();
  }

  /** @internal Test isolation, without changing the observed shared Map objects. */
  reset(): void {
    this.#slots.clear();
    this.#count = 0;
    this.open.clear();
    this.paused.clear();
  }
}
