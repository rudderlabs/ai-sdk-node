import { randomUUID } from 'node:crypto';
import type { SDKMessage } from '@anthropic-ai/claude-agent-sdk';
import { describe, expect, it, vi } from 'vitest';
import { startInteraction, type PausedInteraction } from '../src/index.ts';
import { trackMessages } from '../src/claude-agent-sdk/index.ts';
import titleFixture from '../spec/fixtures/claude-title-call-v0.1.json' with { type: 'json' };
import pausedFixture from '../spec/fixtures/pause-pending-usage-v0.1.json' with { type: 'json' };
import { setup } from './helpers.ts';

async function* turn(): AsyncGenerator<SDKMessage> {
  const session_id = randomUUID();
  yield* structuredClone(titleFixture.messages).map((m) => ({ ...m, session_id })) as SDKMessage[];
}

describe('SDK-6031 stream and restored content parity', () => {
  it('filters and warns on restored paused tool rule outcomes at dispatch', () => {
    const analytics = setup({
      eventRules: { tools: { 'late-tool': { event: 'searched' } } },
    });
    const snapshot = structuredClone(pausedFixture.snapshot) as unknown as PausedInteraction;
    const outcome = snapshot.pending_tools![0]!.rule_outcome as {
      properties: Record<string, unknown>;
    };
    outcome.properties = { explanation: 'private', feedback_text: 'private', label: 'kept' };
    const warning = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      const interaction = startInteraction({ resume: snapshot, captureContent: false });
      interaction.end({ status: 'success' });
      const properties = analytics.one('searched').properties;
      expect(properties).toMatchObject({ label: 'kept' });
      for (const key of ['explanation', 'feedback_text']) {
        expect(properties).not.toHaveProperty(key);
        expect(
          warning.mock.calls.some(([m]) => String(m).includes(`custom property ${key} `)),
        ).toBe(true);
      }
    } finally {
      warning.mockRestore();
    }
  });

  it('finishing tracker A after closing concurrent tracker B keeps the outer interaction successful', async () => {
    const analytics = setup();
    const interaction = startInteraction({ userId: 'u' });
    const a = trackMessages(turn(), { interaction });
    const b = trackMessages(turn(), { interaction });
    await a.next();
    await b.next();
    await b.return();
    for await (const _ of a);
    interaction.end();
    expect(analytics.response()).toMatchObject({ response_status: 'success', llm_call_count: 2 });
  });
});
