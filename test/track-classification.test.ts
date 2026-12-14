import { describe, expect, it } from 'vitest';
import {
  aiContext,
  aiInteraction,
  configure,
  flush,
  trackClassification,
  type TrackClassificationOptions,
} from '../src/index.ts';
import { rearmWarning } from '../src/core/debug.ts';
import { sampleBucket } from '../src/core/sample.ts';
import { captureWarnings, checkedClient, setup } from './helpers.ts';

const base: TrackClassificationOptions = {
  interactionId: 'i',
  conversationId: 'c',
  intent: 'refund',
  outcome: 'resolved',
};

describe('trackClassification', () => {
  it('sends every field and common context through the explicit client', async () => {
    const global = setup();
    const ambient = checkedClient();
    const explicit = Object.assign(checkedClient(), {
      flush: () => {
        flushed++;
      },
    });
    let flushed = 0;
    aiContext({ analytics: ambient, userId: 'ambient', feature: 'ambient' }, () =>
      trackClassification({
        ...base,
        intentSummary: 'Asked about a refund.',
        classifier: 'custom',
        classifierModel: 'judge',
        classifierDurationMs: 12.6,
        classifierCostUsd: 0.004,
        trigger: 'system',
        userId: 'u',
        anonymousId: 'a',
        accountId: 'acme',
        onBehalfOf: 'owner',
        feature: 'support',
        surface: 'web',
        agentVersion: 'v1',
        variant: 'treatment',
        analytics: explicit,
        context: { custom: 'value' },
      }),
    );
    expect(explicit.one('ai_interaction_classified')).toMatchObject({
      userId: 'u',
      anonymousId: 'a',
      context: { custom: 'value', wrapperLibrary: { integration: 'manual' } },
      properties: {
        interaction_id: 'i',
        conversation_id: 'c',
        intent: 'refund',
        outcome: 'resolved',
        intent_summary: 'Asked about a refund.',
        classifier: 'custom',
        classifier_model: 'judge',
        classifier_duration_ms: 13,
        classifier_cost_usd: 0.004,
        classifier_cost_source: 'reported',
        trigger: 'system',
        account_id: 'acme',
        on_behalf_of: 'owner',
        feature: 'support',
        surface: 'web',
        agent_version: 'v1',
        variant: 'treatment',
      },
    });
    expect(global.events).toEqual([]);
    expect(ambient.events).toEqual([]);
    expect(flushed).toBe(0);
    await flush();
    expect(flushed).toBe(1);
  });

  it('inherits score identity and context defaults, including cookie sessions', () => {
    const global = setup();
    const analytics = checkedClient();
    aiContext(
      {
        analytics,
        conversationId: 'ambient-c',
        userId: 'ambient-u',
        anonymousId: 'ambient-a',
        accountId: 'acme',
        onBehalfOf: 'owner',
        feature: 'support',
        surface: 'slack',
        agentVersion: 'v2',
        variant: 'control',
        context: { request: 'r' },
        cookies: { rl_session: JSON.stringify({ id: 123 }) },
      },
      () => trackClassification({ ...base, conversationId: undefined }),
    );
    expect(analytics.one('ai_interaction_classified')).toMatchObject({
      userId: 'ambient-u',
      anonymousId: 'ambient-a',
      context: { request: 'r', sessionId: 123 },
      properties: {
        conversation_id: 'ambient-c',
        account_id: 'acme',
        on_behalf_of: 'owner',
        feature: 'support',
        surface: 'slack',
        agent_version: 'v2',
        variant: 'control',
        classifier: 'model',
      },
    });
    expect(global.events).toEqual([]);
  });

  it.each(['resolved', 'partial', 'unresolved', 'escalated', 'unclear', 'unsupported', 'invalid'])(
    'normalizes the default outcome %s without restricting intents',
    (outcome) => {
      const analytics = setup();
      trackClassification({ ...base, outcome });
      expect(analytics.one('ai_interaction_classified').properties).toMatchObject({
        intent: 'refund',
        outcome: outcome === 'invalid' ? 'unclear' : outcome,
      });
    },
  );

  it('uses configured labels and the hook fallbacks', () => {
    const analytics = setup({
      classifier: {
        classify: () => ({}),
        intents: ['refund'],
        outcomes: ['done', 'unsupported'],
      },
    });
    trackClassification({ ...base, outcome: 'done' });
    trackClassification({ ...base, outcome: 'unsupported' });
    trackClassification({ ...base, intent: 'unknown' });
    expect(
      analytics
        .named('ai_interaction_classified')
        .map((e) => [e.properties.intent, e.properties.outcome]),
    ).toEqual([
      ['refund', 'done'],
      ['refund', 'unsupported'],
      ['other', 'unclear'],
    ]);
  });

  it('masks summaries with capture off, caps code points and withholds sensitive text', () => {
    const analytics = setup();
    trackClassification({
      ...base,
      intentSummary: 'User jane@example.com requested a refund. More.',
    });
    trackClassification({ ...base, intentSummary: '😀'.repeat(300) });
    configure({ redact: false });
    trackClassification({ ...base, intentSummary: 'Mail jane@example.com.' });
    configure({ redact: () => 'call +1 415 555 0123' });
    trackClassification({ ...base, intentSummary: 'Anything.' });
    configure({
      redact: () => {
        throw new Error('masking failed');
      },
      onError: () => {},
    });
    trackClassification({ ...base, intentSummary: 'Anything.' });
    expect(
      analytics.named('ai_interaction_classified').map((e) => e.properties.intent_summary),
    ).toEqual([
      'User [email] requested a refund.',
      '😀'.repeat(280),
      undefined,
      undefined,
      undefined,
    ]);
  });

  it.each([
    ['ids', { interactionId: '' }],
    ['ids', { conversationId: '' }],
    ['intent', { intent: '' }],
    ['intent', { intent: 123 }],
    ['outcome', { outcome: undefined }],
    ['outcome', { outcome: 123 }],
  ])('drops invalid required fields with one warning (%s)', async (reason, invalid) => {
    const analytics = setup();
    rearmWarning(`track-classification-${reason}`);
    const warnings = await captureWarnings(() => {
      for (let n = 0; n < 2; n++)
        trackClassification({ ...base, ...invalid } as TrackClassificationOptions);
    });
    expect(analytics.events).toEqual([]);
    expect(warnings).toHaveLength(1);
  });

  it('drops an invalid classifier value and uses model with one warning', async () => {
    const analytics = setup();
    rearmWarning('track-classification-classifier');
    const warnings = await captureWarnings(() => {
      for (let n = 0; n < 2; n++) trackClassification({ ...base, classifier: 'robot' as never });
    });
    expect(warnings).toHaveLength(1);
    expect(
      analytics.named('ai_interaction_classified').map((e) => e.properties.classifier),
    ).toEqual(['model', 'model']);
  });

  it.each([-1, NaN, Infinity, -Infinity, 'invalid'])(
    'drops invalid optional metrics %s',
    async (value) => {
      const analytics = setup();
      const warnings = await captureWarnings(() =>
        trackClassification({
          ...base,
          classifierDurationMs: value as number,
          classifierCostUsd: value as number,
          classifierModel: '',
          trigger: 'invalid' as never,
        }),
      );
      const properties = analytics.one('ai_interaction_classified').properties;
      for (const key of [
        'classifier_duration_ms',
        'classifier_cost_usd',
        'classifier_cost_source',
        'classifier_model',
        'trigger',
      ])
        expect(properties).not.toHaveProperty(key);
      expect(warnings.length).toBeLessThanOrEqual(2);
    },
  );

  it('keeps zero metrics', () => {
    const analytics = setup();
    trackClassification({ ...base, classifierDurationMs: 0, classifierCostUsd: 0 });
    expect(analytics.one('ai_interaction_classified').properties).toMatchObject({
      classifier_duration_ms: 0,
      classifier_cost_usd: 0,
      classifier_cost_source: 'reported',
    });
  });

  it('uses score sampling and works with the classifier hook switched off', () => {
    const analytics = setup({ classifier: null, sampleRates: { ai_interaction_classified: 0 } });
    trackClassification(base);
    expect(analytics.events).toEqual([]);
    const bucket = sampleBucket(base.interactionId);
    configure({ sampleRates: { ai_interaction_classified: bucket / 2 } });
    trackClassification(base);
    expect(analytics.events).toEqual([]);
    const rate = (bucket + 1) / 2;
    configure({ sampleRates: { ai_interaction_classified: rate } });
    trackClassification(base);
    expect(analytics.one('ai_interaction_classified').properties.sample_rate).toBe(rate);
  });

  it.each(['success', 'error', 'cancelled'] as const)(
    'works inside and after a %s interaction without adding cost',
    async (status) => {
      const analytics = setup();
      let id = '';
      await aiInteraction({ userId: 'u', conversationId: 'c' }, (i) => {
        id = i.id;
        i.recordCall({
          provider: 'openai',
          model: 'judge',
          inputTokens: 1,
          outputTokens: 1,
          costUsd: 0.25,
        });
        trackClassification({ ...base, interactionId: id, classifierCostUsd: 100 });
        i.end({ status });
        trackClassification({ ...base, interactionId: id, classifierCostUsd: 200 });
      });
      trackClassification({ ...base, interactionId: id, classifierCostUsd: 300 });
      expect(analytics.named('ai_interaction_classified')).toHaveLength(3);
      expect(analytics.response().total_cost_usd).toBe(0.25);
    },
  );

  it('never throws for absent options or a broken client', async () => {
    setup({ onError: () => {} });
    await captureWarnings(() => {
      expect(() => trackClassification(undefined as never)).not.toThrow();
      expect(() =>
        trackClassification({
          ...base,
          analytics: {
            track: () => {
              throw new Error('offline');
            },
          },
        }),
      ).not.toThrow();
    });
  });
});
