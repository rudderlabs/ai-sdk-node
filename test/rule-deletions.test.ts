import { describe, expect, it } from 'vitest';
import { Budget } from '../src/core/normalize.ts';
import { liveGraph, withoutDeleted } from '../src/core/rule-deletions.ts';

describe('liveGraph', () => {
  it('E1: visits a shared child once', () => {
    let child: object = { leaf: true };
    for (let level = 0; level < 20; level++) child = { a: child, b: child };
    const graph = liveGraph([child]);
    // One node per level, not one per path (2^20).
    expect(graph.nodes.size).toBe(21);
    expect(graph.complete).toBe(true);
  });

  it('leaves what the budget did not reach without keys', () => {
    const tail = { secret: true };
    const root = { filler: Array(10).fill(0), tail };
    // Enough for the root's two keys and three of the ten items.
    const graph = liveGraph([root], { budget: new Budget(6) });
    expect(graph.complete).toBe(false);
    expect(graph.nodes.get(root)?.edges?.has('tail')).toBe(true);
    expect(graph.nodes.get(tail)?.edges).toBeUndefined();
    // Unknown keys never count as deleted.
    expect(withoutDeleted({ secret: true }, graph.nodes.get(tail))).toEqual({ secret: true });
  });
});

describe('withoutDeleted', () => {
  it('does not touch a proxy in a replacement child’s prototype chain', () => {
    let traps = 0;
    const trap = () => {
      traps++;
      return null as never;
    };
    const child: object = Object.create(
      new Proxy({}, { getPrototypeOf: trap, has: trap, get: trap, getOwnPropertyDescriptor: trap }),
    );
    const live = { child };
    const copy = { child: { name: 'Ada' } };
    expect(withoutDeleted(copy, liveGraph([live]).nodes.get(live))).toEqual({
      child: { name: 'Ada' },
    });
    expect(traps).toBe(0);
  });

  it('drops only keys the live object had before', () => {
    const live = { name: 'Ada' };
    const node = liveGraph([live]).nodes.get(live);
    const had = () => new Map([['ssn', undefined]]);
    expect(withoutDeleted({ name: 'Ada', ssn: '1', tier: 'gold' }, node, had)).toEqual({
      name: 'Ada',
      tier: 'gold',
    });
  });

  it('leaves a list of another length as captured', () => {
    const live = { items: [{ id: 1 }] };
    const node = liveGraph([live]).nodes.get(live);
    const copy = {
      items: [
        { id: 1, ssn: '1' },
        { id: 2, ssn: '2' },
      ],
      gone: true,
    };
    expect(withoutDeleted(copy, node)).toEqual({
      items: [
        { id: 1, ssn: '1' },
        { id: 2, ssn: '2' },
      ],
    });
  });
});
