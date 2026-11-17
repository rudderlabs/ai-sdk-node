import { writeFileSync } from 'node:fs';
import { expect, it } from 'vitest';
import { configure, startInteraction, type PausedInteraction } from '../src/index.ts';
import { state } from '../src/core/state.ts';
import { setup } from './helpers.ts';

const call = {
  provider: 'openai',
  model: 'gpt-4o',
  inputTokens: 10,
  responseId: 'pricing-pending',
  integration: 'tracing',
  startedAt: 100,
  endedAt: 110,
  byok: false,
} as const;

it.each(['segment', 'in-process', 'json'])(
  'holds a pricing revision across pause and restore (%s)',
  (mode) => {
    for (const restore of [false, true]) {
      let armed = false;
      let snapshot: PausedInteraction | undefined;
      const analytics = setup({
        emitLlmCalls: true,
        credits: (basis) => {
          if (armed) {
            armed = false;
            snapshot = interaction.pause();
            expect(snapshot?.pending_calls?.[0]).toMatchObject({
              pricing_pending: true,
              byok: true,
              call_event_pending: true,
            });
            expect(snapshot?.pending_calls?.[0]?.credits).toBeUndefined();
            if (process.env.PRICING_PENDING_SNAPSHOT)
              writeFileSync(process.env.PRICING_PENDING_SNAPSHOT, JSON.stringify(snapshot));
          }
          return basis.byok ? 20 : 10;
        },
      });
      let interaction = startInteraction({ userId: 'u' });
      if (mode === 'segment') interaction.recordCall(call);
      else {
        const track = analytics.track.bind(analytics);
        analytics.track = (message) => {
          track(message);
          if (message.event === 'ai_response_received') interaction.recordCall(call);
        };
        const pending = interaction.pause();
        analytics.track = track;
        if (mode === 'json')
          interaction = startInteraction({
            resume: JSON.parse(JSON.stringify(pending)) as PausedInteraction,
          });
        else interaction.resume();
      }
      armed = true;
      interaction.recordCall({ ...call, byok: true });
      expect(analytics.named('ai_response_received').at(-1)?.properties.llm_call_count).toBe(0);
      expect(analytics.named('ai_llm_response_received')).toHaveLength(0);
      if (restore)
        interaction = startInteraction({
          resume: JSON.parse(JSON.stringify(snapshot)) as PausedInteraction,
        });
      else interaction.resume();
      interaction.end();
      const segments = analytics.named('ai_response_received').map((event) => event.properties);
      expect(segments.reduce((sum, segment) => sum + Number(segment.total_credits ?? 0), 0)).toBe(
        20,
      );
      expect(segments.reduce((sum, segment) => sum + Number(segment.llm_call_count), 0)).toBe(1);
      expect(segments.at(-1)).toMatchObject({ llm_call_count: 1, total_credits: 20 });
      expect(analytics.named('ai_llm_response_received')).toHaveLength(1);
      expect(analytics.one('ai_llm_response_received').properties).toMatchObject({
        byok: true,
        credits: 20,
      });
    }
  },
);

it('round-trips a pricing_pending snapshot through another pause during restored pricing', () => {
  let armed = false;
  let snapshot: PausedInteraction | undefined;
  const analytics = setup({
    emitLlmCalls: true,
    credits: (basis) => {
      if (armed) {
        armed = false;
        snapshot = interaction.pause();
      }
      return basis.byok ? 20 : 10;
    },
  });
  const interaction = startInteraction({ userId: 'u' });
  interaction.recordCall(call);
  armed = true;
  interaction.recordCall({ ...call, byok: true });
  // Restore's callback can reenter the registered run before startInteraction returns.
  configure({
    emitLlmCalls: true,
    analytics,
    credits: (basis) => {
      const restored = state.openInteractions.get(snapshot!.interaction_id)?.deref();
      snapshot = restored?.pause();
      return basis.byok ? 20 : 10;
    },
  });
  startInteraction({ resume: JSON.parse(JSON.stringify(snapshot)) as PausedInteraction });
  expect(snapshot?.pending_calls?.[0]).toMatchObject({ pricing_pending: true, byok: true });
  configure({ emitLlmCalls: true, analytics, credits: (basis) => (basis.byok ? 20 : 10) });
  startInteraction({ resume: JSON.parse(JSON.stringify(snapshot)) as PausedInteraction }).end();
  expect(
    analytics
      .named('ai_response_received')
      .reduce((sum, event) => sum + Number(event.properties.total_credits ?? 0), 0),
  ).toBe(20);
  expect(analytics.one('ai_llm_response_received').properties).toMatchObject({
    byok: true,
    credits: 20,
  });
});

it.each([false, true])(
  'End while pricing is active counts held usage without credits (resume=%s)',
  (resume) => {
    let armed = false;
    const analytics = setup({
      emitLlmCalls: true,
      credits: (basis) => {
        if (armed) {
          armed = false;
          interaction.pause();
          if (resume) interaction.resume();
          interaction.end();
        }
        return basis.byok ? 20 : 10;
      },
    });
    const interaction = startInteraction({ userId: 'u' });
    interaction.recordCall(call);
    armed = true;
    interaction.recordCall({ ...call, byok: true });
    const segments = analytics.named('ai_response_received');
    expect(segments.map((event) => event.properties.llm_call_count)).toEqual([0, 1]);
    expect(segments.every((event) => event.properties.total_credits === undefined)).toBe(true);
    expect(analytics.one('ai_llm_response_received').properties.byok).toBe(true);
    expect(analytics.one('ai_llm_response_received').properties.credits).toBeUndefined();
  },
);

it.each(['retry', 'unstable', 'throw'])(
  'restored pricing observes revision and callback failure rules (%s)',
  (mode) => {
    let armed = false;
    let snapshot: PausedInteraction | undefined;
    const analytics = setup({
      emitLlmCalls: true,
      credits: (basis) => {
        if (armed) {
          armed = false;
          snapshot = interaction.pause();
        }
        return basis.byok ? 20 : 10;
      },
    });
    const interaction = startInteraction({ userId: 'u' });
    interaction.recordCall(call);
    armed = true;
    interaction.recordCall({ ...call, byok: true });
    let attempts = 0;
    const errors: string[] = [];
    configure({
      onError: (_error, info) => errors.push(info.kind),
      credits: (basis) => {
        attempts++;
        if (mode !== 'retry' || attempts === 1) {
          state.openInteractions
            .get(snapshot!.interaction_id)!
            .deref()!
            .recordCall({ ...call, byok: !basis.byok });
        }
        if (mode === 'throw') throw new Error('credits callback failed');
        return basis.byok ? 20 : 10;
      },
    });
    startInteraction({ resume: JSON.parse(JSON.stringify(snapshot)) as PausedInteraction }).end();
    expect(attempts).toBe(mode === 'retry' ? 2 : mode === 'unstable' ? 3 : 1);
    expect(errors).toEqual(
      mode === 'retry' ? [] : [mode === 'unstable' ? 'credits_unstable' : 'user_callback'],
    );
    const event = analytics.one('ai_llm_response_received').properties;
    expect(event.byok).toBe(false);
    expect(event.credits).toBe(mode === 'retry' ? 10 : undefined);
    expect(analytics.named('ai_response_received').at(-1)?.properties.total_credits).toBe(
      mode === 'retry' ? 10 : undefined,
    );
  },
);
