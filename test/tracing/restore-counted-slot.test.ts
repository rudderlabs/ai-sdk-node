import { describe, expect, it } from 'vitest';
import { Interaction } from '../../src/index.ts';
import { interactionOwners } from '../../src/core/state.ts';
import { portable } from './duplicate-id-helpers.ts';
import { setup } from '../helpers.ts';

const call = { provider: 'openai', model: 'mock', inputTokens: 2, outputTokens: 3 };
function counted(owners: Interaction[]): void {
  expect([...interactionOwners.values()]).toEqual(owners);
  expect(interactionOwners.size).toBe(owners.length);
  expect(interactionOwners.size).toBeLessThanOrEqual(1);
}

describe.each(['in-process', 'JSON'])('restore counted slot: %s snapshot', (format) => {
  function pause(a: Interaction) {
    const snapshot = a.pause()!;
    return format === 'JSON' ? portable(snapshot) : snapshot;
  }
  function configureLimit() {
    setup({ limits: { maxOpenInteractions: 1, interactionTtlMs: 60000 }, onError: () => {} });
  }

  it('a plain single restore transfers the paused counted slot', () => {
    configureLimit();
    const a = new Interaction({ interactionId: 'A', userId: 'tenant-a' });
    const snapshot = pause(a);
    counted([a]);
    const restored = new Interaction({ resume: snapshot });
    try {
      expect(a.paused).toBe(true);
      expect(restored.recordCall(call)).toBe(true);
      counted([restored]);
      // The retained original still participates in detached ownership ambiguity.
      expect(interactionOwners.uniqueLookup(a.id)).toBeUndefined();
    } finally {
      restored.end();
      a.end();
    }
  });

  it.each([false, true])(
    'replay after replacement ended, another interaction open=%s, then third replay',
    (otherOpen) => {
      configureLimit();
      const a = new Interaction({ interactionId: 'A', userId: 'tenant-a' });
      const snapshot = pause(a);
      const replacement = new Interaction({ resume: snapshot });
      expect(replacement.recordCall(call)).toBe(true);
      counted([replacement]);
      replacement.end();
      counted([]);
      const b = otherOpen ? new Interaction({ interactionId: 'B', userId: 'tenant-b' }) : undefined;
      if (b) expect(b.recordCall(call)).toBe(true);
      const second = new Interaction({ resume: snapshot });
      try {
        expect(a.paused).toBe(true);
        expect(replacement.recordCall(call)).toBe(false);
        expect(second.recordCall(call)).toBe(!otherOpen);
        counted(b ? [b] : [second]);
        const thirdWhileOpen = new Interaction({ resume: snapshot });
        expect(thirdWhileOpen.recordCall(call)).toBe(false);
        counted(b ? [b] : [second]);
        thirdWhileOpen.end();
        second.end();
        const thirdAfterEnd = new Interaction({ resume: snapshot });
        expect(thirdAfterEnd.recordCall(call)).toBe(!otherOpen);
        counted(b ? [b] : [thirdAfterEnd]);
        thirdAfterEnd.end();
        if (b) expect(b.recordCall(call)).toBe(true);
      } finally {
        second.end();
        b?.end();
        replacement.end();
        a.end();
      }
    },
  );
});
