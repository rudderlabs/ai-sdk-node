import { AIMessage } from '@langchain/core/messages';
import { BaseChatModel, type LangSmithParams } from '@langchain/core/language_models/chat_models';
import { RunnableLambda, type RunnableConfig } from '@langchain/core/runnables';
import { describe, expect, it } from 'vitest';
import { registerPrice, startInteraction, type PausedInteraction } from '../src/index.ts';
import { interactionOwners } from '../src/core/state.ts';
import { RudderStackCallbackHandler } from '../src/langchain/index.ts';
import { collect } from './tracing/completed-owner-helpers.ts';
import { setup } from './helpers.ts';

// A paused interaction the app drops and the GC collects releases its admission slot; its token
// stays in a capped, oldest-first map so an in-process restore can still find the saved work.
const json = (value: unknown): PausedInteraction =>
  JSON.parse(JSON.stringify(value)) as PausedInteraction;
const call = { provider: 'openai', model: 'mock', inputTokens: 2, outputTokens: 3 };

class PricedModel extends BaseChatModel {
  _llmType(): string {
    return 'priced';
  }
  override getLsParams(): LangSmithParams {
    return { ls_provider: 'openai', ls_model_name: 'priced-model', ls_model_type: 'chat' };
  }
  async _generate(): Promise<{ generations: Array<{ text: string; message: AIMessage }> }> {
    const message = new AIMessage('ok');
    (message as { usage_metadata?: unknown }).usage_metadata = {
      input_tokens: 5,
      output_tokens: 7,
      total_tokens: 12,
    };
    return { generations: [{ text: 'ok', message }] };
  }
}

/** Pause `n` interactions and keep only their snapshots, so the objects can be collected. */
function pauseAndDrop(n: number, prefix: string): PausedInteraction[] {
  const snapshots: PausedInteraction[] = [];
  for (let i = 0; i < n; i++) {
    const interaction = startInteraction({ interactionId: `${prefix}-${String(i)}`, userId: 'u' });
    snapshots.push(json(interaction.pause()));
  }
  return snapshots;
}

describe.skipIf(!globalThis.gc)('collected paused interactions', () => {
  it('20,000 collected pauses keep the registry bounded and admission free', async () => {
    const cap = 1000;
    setup({ limits: { maxOpenInteractions: cap, interactionTtlMs: 60000 }, onError: () => {} });
    let maxTokens = 0;
    for (let batch = 0; batch < 40; batch++) {
      pauseAndDrop(500, `b${String(batch)}`);
      await collect();
      expect(interactionOwners.size).toBe(0);
      maxTokens = Math.max(maxTokens, interactionOwners.tokenCount);
    }
    expect(maxTokens).toBeLessThanOrEqual(cap);
    expect(interactionOwners.tokenCount).toBeLessThanOrEqual(cap);
    const next = startInteraction({ userId: 'next' });
    try {
      expect(next.recordCall(call)).toBe(true);
      expect(interactionOwners.size).toBe(1);
    } finally {
      next.end();
    }
  }, 120_000); // 20,000 pause/collect cycles take ~20 s under coverage instrumentation

  it('a collected pause restores under normal admission, evicted or not', async () => {
    setup({ limits: { maxOpenInteractions: 2, interactionTtlMs: 60000 }, onError: () => {} });
    const snapshots: PausedInteraction[] = [];
    for (const n of [2, 2, 1]) {
      snapshots.push(...pauseAndDrop(n, `e${String(snapshots.length)}`));
      await collect();
    }
    expect(interactionOwners.size).toBe(0);
    expect(interactionOwners.tokenCount).toBeLessThanOrEqual(2);
    const open = [startInteraction({ userId: 'x' }), startInteraction({ userId: 'y' })];
    // At the cap a collected pause, kept (last) or evicted (first), is a new admission: untracked.
    for (const snapshot of [snapshots[0]!, snapshots[4]!]) {
      const refused = startInteraction({ resume: snapshot });
      expect(refused.recordCall(call)).toBe(false);
      refused.end();
    }
    open.forEach((o) => o.end());
    for (const snapshot of [snapshots[0]!, snapshots[4]!]) {
      const restored = startInteraction({ resume: snapshot });
      expect(restored.recordCall(call)).toBe(true);
      restored.end();
    }
  });

  it('an evicted token never reaches another tenant saved LangChain work', async () => {
    const analytics = setup({
      emitLlmCalls: true,
      limits: { maxOpenInteractions: 1, interactionTtlMs: 60000 },
    });
    const handler = new RudderStackCallbackHandler();
    const pauseWithConfig = async (userId: string) => {
      const original = startInteraction({ interactionId: 'shared', userId });
      let config: RunnableConfig | undefined;
      await original.run(() =>
        RunnableLambda.from(async (_i, c) => {
          config = c;
          return 'saved';
        }).invoke(`${userId}-private-input`, { callbacks: [handler], runName: `${userId}-parent` }),
      );
      return { config, snapshot: json(original.pause()) };
    };
    const a = await pauseWithConfig('tenant-a');
    await collect();
    const b = await pauseWithConfig('tenant-b');
    await collect();
    // B's collected token evicted A's (cap 1): A's restore is normal admission, no continuation.
    const restoredA = startInteraction({ resume: a.snapshot });
    const restoredB = startInteraction({ resume: b.snapshot });
    await new PricedModel({}).invoke('hi', a.config);
    restoredA.end();
    restoredB.end();
    const answerB = analytics
      .named('ai_response_received')
      .filter((e) => e.userId === 'tenant-b')
      .at(-1)!.properties;
    expect(answerB).toMatchObject({ llm_call_count: 0 });
    expect(JSON.stringify(analytics.events.filter((e) => e.userId === 'tenant-b'))).not.toContain(
      'tenant-a',
    );
  });

  it('a live paused object keeps counting and its own restore succeeds at the cap', () => {
    setup({ limits: { maxOpenInteractions: 1, interactionTtlMs: 60000 }, onError: () => {} });
    const paused = startInteraction({ interactionId: 'live', userId: 'a' });
    const snapshot = json(paused.pause());
    expect(interactionOwners.size).toBe(1);
    const refused = startInteraction({ userId: 'other' });
    expect(refused.recordCall(call)).toBe(false);
    refused.end();
    const restored = startInteraction({ resume: snapshot });
    try {
      expect(restored.recordCall(call)).toBe(true);
      expect(interactionOwners.size).toBe(1);
    } finally {
      restored.end();
      paused.end();
    }
  });

  it('a collected pause still continues its saved LangChain work: calls, tokens and cost', async () => {
    const analytics = setup({ emitLlmCalls: true });
    registerPrice('priced-model', { inputPerMtok: 1000, outputPerMtok: 2000 });
    const handler = new RudderStackCallbackHandler();
    const saved = await (async () => {
      const original = startInteraction({ userId: 'tenant-a' });
      let config: RunnableConfig | undefined;
      await original.run(() =>
        RunnableLambda.from(async (_i, c) => {
          config = c;
          return 'saved';
        }).invoke('in', { callbacks: [handler], runName: 'saved-parent' }),
      );
      return { config, snapshot: json(original.pause()) };
    })();
    await collect();
    expect(interactionOwners.size).toBe(0);
    const own = startInteraction({ resume: saved.snapshot });
    await new PricedModel({}).invoke('hi', saved.config);
    own.end();
    const answer = analytics
      .named('ai_response_received')
      .filter((e) => e.userId === 'tenant-a')
      .at(-1)!.properties;
    expect(answer).toMatchObject({
      llm_call_count: 1,
      total_input_tokens: 5,
      total_output_tokens: 7,
    });
    expect(answer.total_cost_usd).toBeCloseTo((5 * 1000 + 7 * 2000) / 1e6, 10);
  });
});

describe('snapshot without pause_token', () => {
  it('restores under normal admission and takes over neither of two same-identity paused tenants', () => {
    setup({ limits: { maxOpenInteractions: 3, interactionTtlMs: 60000 }, onError: () => {} });
    const identity = { interactionId: 'same', userId: 'u', anonymousId: 'an', conversationId: 'c' };
    const a = startInteraction(identity);
    const b = startInteraction(identity);
    const snapshotA = json(a.pause());
    const snapshotB = json(b.pause());
    delete snapshotA.pause_token;
    delete snapshotB.pause_token;
    expect(interactionOwners.size).toBe(2);
    const restored = startInteraction({ resume: snapshotA });
    try {
      expect(restored.recordCall(call)).toBe(true);
      expect(interactionOwners.size).toBe(3);
      expect(a.paused).toBe(true);
      expect(b.paused).toBe(true);
      // At the cap the next token-less restore is refused like any new interaction.
      const refused = startInteraction({ resume: snapshotB });
      expect(refused.recordCall(call)).toBe(false);
      refused.end();
    } finally {
      restored.end();
      a.end();
      b.end();
    }
  });

  it('a single same-identity paused original is not taken over at the cap', () => {
    setup({ limits: { maxOpenInteractions: 1, interactionTtlMs: 60000 }, onError: () => {} });
    const original = startInteraction({ interactionId: 'solo', userId: 'u' });
    const snapshot = json(original.pause());
    delete snapshot.pause_token;
    const restored = startInteraction({ resume: snapshot });
    try {
      expect(restored.recordCall(call)).toBe(false);
      expect(interactionOwners.size).toBe(1);
      expect(original.paused).toBe(true);
    } finally {
      restored.end();
      original.end();
    }
  });
});
