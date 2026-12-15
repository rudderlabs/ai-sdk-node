import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import shipped from '../spec/model-prices-v1.json' with { type: 'json' };
import {
  clearPrices,
  configure,
  estimateCost,
  registerPrice,
  startInteraction,
  type LlmCall,
} from '../src/index.ts';
import * as emit from '../src/core/emit.ts';
import {
  modelPriceOf,
  setDefaultPrices,
  SHIPPED_DEFAULT_PRICES,
  type CreditCall,
  type DefaultPriceEntry,
} from '../src/core/pricing.ts';
import { setup } from './helpers.ts';

const entry = (model: string, provider = 'openai', input = 2, output = 8): DefaultPriceEntry => ({
  provider,
  model,
  input_per_mtok: input,
  output_per_mtok: output,
});

const call = (over: Partial<LlmCall> = {}): LlmCall => ({
  provider: 'openai',
  model: 'm',
  inputTokens: 1000,
  outputTokens: 100,
  ...over,
});

beforeEach(() => clearPrices());
afterEach(() => {
  configure({ defaultPrices: true, preferRegisteredPrices: false });
  setDefaultPrices([]);
});

it('uses default prices only when enabled', () => {
  setDefaultPrices([entry('m')]);
  configure({ defaultPrices: false });
  expect(estimateCost('openai', 'm', 1e6, 0)).toBeUndefined();
  registerPrice('m', { inputPerMtok: 3, outputPerMtok: 8 });
  expect(estimateCost('openai', 'm', 1e6, 0)).toBe(3);
  clearPrices();
  configure({ defaultPrices: true });
  expect(estimateCost('openai', 'm', 1e6, 0)).toBe(2);
});

describe('the shipped table', () => {
  it.each([
    ['gcp.gemini', 'gemini-2.5-flash-preview:thinking', 0.15],
    ['azure.ai.openai', 'gpt-4o:extended', 6],
  ])('prices the exact tagged key for %s: %s', (provider, model, inputRate) => {
    setDefaultPrices();
    expect(estimateCost(provider, model, 1e6, 0)).toBe(inputRate);
  });

  it.each(['gcp.gemini', 'gcp.vertex_ai'])(
    'does not price Gemini Live models or aliases on %s',
    (provider) => {
      setDefaultPrices();
      for (const model of [
        'gemini-live-2.5-flash',
        'gemini-2.5-flash-native-audio-latest',
        'gemini-2.5-flash-native-audio-preview',
        'gemini-3.1-flash-live-preview',
        'gemini-3.5-live-translate-preview',
        'gemini-3.8-live',
        'gemini-4-live',
      ]) {
        expect(estimateCost(provider, model, 1e6, 1e6), model).toBeUndefined();
      }
      expect(estimateCost(provider, 'gemini-2.5-flash', 1e6, 1e6)).toBeGreaterThan(0);
    },
  );

  it('does not price Nova Sonic speech models', () => {
    setDefaultPrices();
    for (const model of ['amazon.nova-sonic-v1:0', 'amazon.nova-2-sonic-v1:0']) {
      expect(estimateCost('aws.bedrock', model, 1e3, 1e3), model).toBeUndefined();
    }
    expect(estimateCost('aws.bedrock', 'amazon.nova-pro-v1:0', 1e3, 1e3)).toBeGreaterThan(0);
  });

  it('has a source and entries that all pass registerPrice validation', () => {
    expect(shipped.version).toBe(1);
    expect(shipped.source.name).toBeTruthy();
    expect(SHIPPED_DEFAULT_PRICES.length).toBeGreaterThan(0);
    for (const e of SHIPPED_DEFAULT_PRICES) {
      expect(e.provider, e.model).toBeTruthy();
      expect(
        () => registerPrice(e.model, modelPriceOf(e)),
        `${e.provider}/${e.model}`,
      ).not.toThrow();
    }
    clearPrices();
  });

  it('prices a call from its own entry once restored, and nothing when disabled', () => {
    const e = SHIPPED_DEFAULT_PRICES.find((x) => !x.long_context)!;
    setDefaultPrices();
    expect(estimateCost(e.provider, e.model, 1000, 0)).toBeCloseTo(
      (1000 * e.input_per_mtok) / 1e6,
      8,
    );
    setDefaultPrices([]);
    expect(estimateCost(e.provider, e.model, 1000, 0)).toBeUndefined();
  });

  it('is built on first use, not when set', () => {
    let reads = 0;
    const entries = new Proxy([entry('m')], {
      get(target, key, receiver) {
        if (key === Symbol.iterator) reads++;
        return Reflect.get(target, key, receiver);
      },
    });
    setDefaultPrices(entries);
    expect(reads).toBe(0);
    expect(estimateCost('openai', 'm', 1000, 0)).toBeDefined();
    estimateCost('openai', 'm', 1000, 0);
    expect(reads).toBe(1);
  });

  it('skips a malformed or provider-less entry without failing', () => {
    setDefaultPrices([
      { ...entry('bad'), input_per_mtok: -1 },
      { ...entry('anon'), provider: '' },
      entry('ok'),
    ]);
    expect(estimateCost('openai', 'bad', 1000, 0)).toBeUndefined();
    expect(estimateCost('', 'anon', 1000, 0)).toBeUndefined();
    expect(estimateCost('openai', 'ok', 1000, 0)).toBeDefined();
  });
});

describe('estimateCost', () => {
  it('uses default prices, and a registered price wins whatever the name lengths', () => {
    setDefaultPrices([entry('m-2025-01-01', 'openai', 2, 8)]);
    expect(estimateCost('openai', 'm-2025-01-01', 1_000_000, 0)).toBe(2);
    registerPrice('m', { inputPerMtok: 5, outputPerMtok: 20 });
    expect(estimateCost('openai', 'm-2025-01-01', 1_000_000, 0)).toBe(5);
  });

  it('matches a default price only for its own provider and its alias', () => {
    setDefaultPrices([entry('m', 'gcp.gemini')]);
    expect(estimateCost('gcp.gemini', 'm', 1_000_000, 0)).toBe(2);
    expect(estimateCost('google', 'm', 1_000_000, 0)).toBe(2);
    expect(estimateCost('gcp.vertex_ai', 'm', 1_000_000, 0)).toBeUndefined();
    expect(estimateCost('groq', 'm', 1_000_000, 0)).toBeUndefined();
    expect(estimateCost(undefined, 'm', 1_000_000, 0)).toBeUndefined();
  });

  it('prefers the longest default model match, then the exact provider', () => {
    setDefaultPrices([
      entry('model', 'gcp.vertex_ai', 3),
      entry('model', 'google.vertex', 5),
      entry('model@20261215', 'google.vertex', 7),
    ]);
    expect(estimateCost('gcp.vertex_ai', 'model', 1e6, 0)).toBe(3);
    expect(estimateCost('google.vertex', 'model', 1e6, 0)).toBe(5);
    expect(estimateCost('gcp.vertex_ai', 'model@20261215', 1e6, 0)).toBe(7);
    expect(estimateCost('gcp.vertex_ai', 'model@20261130', 1e6, 0)).toBe(3);
  });

  it('keeps the Bedrock version suffix and prefers the inference-profile price', () => {
    setDefaultPrices([
      entry('anthropic.claude-opus-4-5', 'aws.bedrock', 3),
      entry('global.anthropic.claude-opus-4-5', 'aws.bedrock', 2),
    ]);
    expect(
      estimateCost('aws.bedrock', 'global.anthropic.claude-opus-4-5-20251101-v1:0', 1e6, 0),
    ).toBe(2);
    expect(estimateCost('aws.bedrock', 'us.anthropic.claude-opus-4-5-20251101-v1:0', 1e6, 0)).toBe(
      3,
    );
  });

  it('keeps tier multipliers, long-context rates and server-tool fees of a default entry', () => {
    setDefaultPrices([
      {
        ...entry('m'),
        tier_multipliers: { batch: 0.5 },
        long_context: { threshold_tokens: 500, input_per_mtok: 4, output_per_mtok: 16 },
        server_tool_per_call: { web_search: 0.01 },
      },
    ]);
    expect(estimateCost('openai', 'm', 400, 0, 0, 0, 0, { serviceTier: 'batch' })).toBeCloseTo(
      0.0004,
      8,
    );
    expect(estimateCost('openai', 'm', 1000, 0)).toBeCloseTo(0.004, 8);
    expect(estimateCost('openai', 'm', 0, 0, 0, 0, 0, { serverToolCalls: { web_search: 2 } })).toBe(
      0.02,
    );
  });
});

describe('cost_source', () => {
  const sourcesOf = (a: ReturnType<typeof setup>) => {
    const response = a.response();
    const calls = a.named('ai_llm_response_received').map((e) => e.properties);
    return {
      total: [response.total_cost_usd, response.total_cost_source],
      entries: (response.usage_breakdown as Array<Record<string, unknown>>).map((b) => [
        b.model,
        b.cost_usd,
        b.cost_source,
      ]),
      calls: calls.map((p) => [p.cost_usd, p.cost_source]),
    };
  };

  it.each([
    ['enabled', true, true, {}, 0.007, 'registered'],
    ['disabled', false, true, {}, 0.5, 'reported'],
    ['no registered price', true, false, {}, 0.5, 'reported'],
    ['unknown usage', true, true, { usageKnown: false }, 0.5, 'reported'],
    ['zero tokens', true, true, { inputTokens: 0, outputTokens: 0 }, 0.5, 'reported'],
    ['failed call', true, true, { errorType: 'api_error' }, 0.007, 'registered'],
    [
      'failed call without a reported cost',
      true,
      true,
      { errorType: 'api_error', costUsd: undefined },
      undefined,
      undefined,
    ],
    [
      'failed call without a registered price',
      true,
      false,
      { errorType: 'api_error' },
      0.5,
      'reported',
    ],
    [
      'cancelled call',
      true,
      true,
      { errorType: 'cancelled', costUsd: undefined },
      undefined,
      undefined,
    ],
  ] as const)(
    'prefers registered prices only when applicable (%s)',
    (_, preferRegisteredPrices, registered, fields, cost, source) => {
      const credits = vi.fn((_call: CreditCall) => undefined);
      const analytics = setup({ emitLlmCalls: true, preferRegisteredPrices, credits });
      setDefaultPrices([entry('m')]);
      if (registered) registerPrice('m', { inputPerMtok: 5, outputPerMtok: 20 });
      const interaction = startInteraction({ userId: 'u' });
      interaction.recordCall(call({ costUsd: 0.5, ...fields }));
      interaction.end();

      expect(sourcesOf(analytics)).toEqual({
        total: [cost, source],
        entries: [['m', cost, source]],
        calls: [[cost, source]],
      });
      if (!('errorType' in fields) && !('usageKnown' in fields))
        expect(credits).toHaveBeenCalledWith(
          expect.objectContaining({ costUsd: cost, costSource: source }),
        );
    },
  );

  it.each([
    [true, undefined, 'span first', 0.007, 'registered'],
    [false, undefined, 'span first', 0.5, 'reported'],
    [true, 'api_error', 'span first', 0.007, 'registered'],
    [true, 'api_error', 'wrapper first', 0.007, 'registered'],
    [false, 'api_error', 'span first', 0.5, 'reported'],
  ] as const)(
    'prices merged twins (prefer registered %s, error %s, %s)',
    (preferRegisteredPrices, errorType, order, cost, source) => {
      const credits = vi.fn((_call: CreditCall) => undefined);
      const analytics = setup({ preferRegisteredPrices, credits });
      registerPrice('m', { inputPerMtok: 5, outputPerMtok: 20 });
      const interaction = startInteraction({ userId: 'u' });
      const span = call({
        integration: 'tracing',
        responseId: 'twin',
        usageKnown: false,
        costUsd: errorType ? undefined : 0.5,
      });
      const wrapper = call({
        integration: 'openai',
        responseId: 'twin',
        errorType,
        costUsd: errorType ? 0.5 : undefined,
      });
      for (const report of order === 'span first' ? [span, wrapper] : [wrapper, span])
        interaction.recordCall(report);
      interaction.end();

      expect(sourcesOf(analytics).total).toEqual([cost, source]);
      expect(sourcesOf(analytics).entries).toEqual([['m', cost, source]]);
      if (errorType) expect(credits).not.toHaveBeenCalled();
      else {
        expect(credits).toHaveBeenCalledTimes(1);
        expect(credits).toHaveBeenCalledWith(
          expect.objectContaining({ costUsd: cost, costSource: source }),
        );
      }
    },
  );

  it.each(['span first', 'wrapper first'])(
    'keeps a twin’s reported cost over a zero-token registered estimate (%s)',
    (order) => {
      const credits = vi.fn((_call: CreditCall) => undefined);
      const analytics = setup({ preferRegisteredPrices: true, credits });
      registerPrice('m', { inputPerMtok: 5, outputPerMtok: 20 });
      const interaction = startInteraction({ userId: 'u' });
      const span = call({
        integration: 'tracing',
        responseId: 'twin',
        usageKnown: false,
        costUsd: 0.5,
      });
      const wrapper = call({
        integration: 'openai',
        responseId: 'twin',
        inputTokens: 0,
        outputTokens: 0,
      });
      for (const report of order === 'span first' ? [span, wrapper] : [wrapper, span])
        interaction.recordCall(report);
      interaction.end();

      const { total, entries } = sourcesOf(analytics);
      expect(total).toEqual([0.5, 'reported']);
      expect(entries).toEqual([['m', 0.5, 'reported']]);
      expect(credits).toHaveBeenLastCalledWith(
        expect.objectContaining({ costUsd: 0.5, costSource: 'reported' }),
      );
    },
  );

  describe.each(['span first', 'wrapper first'])('reconciles twin costs (%s)', (order) => {
    it.each([
      ['cancelled', 'm', { errorType: 'cancelled' }],
      ['zero tokens', 'm', { inputTokens: 0, outputTokens: 0 }],
      ['different models', 'm-2025-01-01', {}],
    ] as const)('prices the merged call with %s', (_, spanModel, wrapperFields) => {
      const analytics = setup({ emitLlmCalls: true, preferRegisteredPrices: true });
      setDefaultPrices([entry('m')]);
      registerPrice(spanModel, { inputPerMtok: 5, outputPerMtok: 20 });
      const interaction = startInteraction({ userId: 'u' });
      const span = call({
        integration: 'tracing',
        responseId: 'twin',
        model: spanModel,
        costUsd: 0.5,
      });
      const wrapper = call({ integration: 'openai', responseId: 'twin', ...wrapperFields });
      for (const report of order === 'span first' ? [span, wrapper] : [wrapper, span])
        interaction.recordCall(report);
      interaction.end();

      const model = order === 'span first' ? spanModel : 'm';
      expect(analytics.named('ai_llm_response_received')[0]?.properties.model).toBe(model);
      // The first report's call event is sent before its twin arrives; totals carry the merge.
      const { total, entries } = sourcesOf(analytics);
      expect({ total, entries }).toEqual({
        total: [0.5, 'reported'],
        entries: [[model, 0.5, 'reported']],
      });
    });

    it('prices failed twins using the retained tokens and tool counts', () => {
      const analytics = setup({ emitLlmCalls: true, preferRegisteredPrices: true });
      registerPrice('m', {
        inputPerMtok: 5,
        outputPerMtok: 20,
        serverToolPerCall: { web_search: 0.01 },
      });
      const interaction = startInteraction({ userId: 'u' });
      const span = call({
        integration: 'tracing',
        responseId: 'twin',
        errorType: 'api_error',
        costUsd: 0.5,
        serverToolCalls: { web_search: 1 },
      });
      const wrapper = call({
        integration: 'openai',
        responseId: 'twin',
        errorType: 'api_error',
        costUsd: 0.6,
        inputTokens: 2000,
        serverToolCalls: { web_search: 2 },
      });
      const [retained, twin] = order === 'span first' ? [span, wrapper] : [wrapper, span];
      interaction.recordCall(retained);
      interaction.recordCall(twin);
      interaction.end();

      const [cost, fee] = order === 'span first' ? [0.017, 0.01] : [0.032, 0.02];
      const usage = {
        input_tokens: retained.inputTokens,
        output_tokens: 100,
        server_tool_call_count: fee === 0.01 ? 1 : 2,
        server_tool_cost_usd: fee,
      };
      expect(analytics.named('ai_llm_response_received')[0]?.properties).toMatchObject(usage);
      expect(analytics.response().usage_breakdown).toMatchObject([usage]);
      expect(sourcesOf(analytics)).toEqual({
        total: [cost, 'registered'],
        entries: [['m', cost, 'registered']],
        calls: [[cost, 'registered']],
      });
    });

    it('uses the other twin’s model when the retained usage has none', () => {
      const analytics = setup({ preferRegisteredPrices: true });
      registerPrice('m', { inputPerMtok: 5, outputPerMtok: 20 });
      const interaction = startInteraction({ userId: 'u' });
      const span = call({ integration: 'tracing', responseId: 'twin', inputTokens: 10 });
      const wrapper = call({
        integration: 'openai',
        responseId: 'twin',
        model: null,
        costUsd: 0.5,
      });
      for (const report of order === 'span first' ? [span, wrapper] : [wrapper, span])
        interaction.recordCall(report);
      interaction.end();

      const { total, entries } = sourcesOf(analytics);
      expect(total).toEqual([0.007, 'registered']);
      expect(entries).toEqual([['m', 0.007, 'registered']]);
    });

    it('does not apply the discarded failed twin’s service tier', () => {
      const analytics = setup({ preferRegisteredPrices: true });
      registerPrice('m', {
        inputPerMtok: 1000,
        outputPerMtok: 5000,
        tierMultipliers: { fast: 2 },
        serverToolPerCall: { web_search: 0.25 },
      });
      const interaction = startInteraction({ userId: 'u' });
      const retained = call({
        integration: 'openai',
        responseId: 'twin',
        errorType: 'api_error',
        costUsd: 0.5,
        serverToolCalls: { web_search: 1 },
      });
      const discarded = call({
        integration: 'tracing',
        responseId: 'twin',
        errorType: 'api_error',
        costUsd: 0.6,
        serviceTier: 'fast',
        usageKnown: false,
      });
      for (const report of order === 'span first' ? [discarded, retained] : [retained, discarded])
        interaction.recordCall(report);
      interaction.end();

      const { total, entries } = sourcesOf(analytics);
      expect(total).toEqual([1.75, 'registered']);
      expect(entries).toEqual([['m', 1.75, 'registered']]);
    });
  });

  it('drops the registered cost when a merged call failed and neither twin reported a cost', () => {
    const analytics = setup({ preferRegisteredPrices: true });
    registerPrice('m', { inputPerMtok: 5, outputPerMtok: 20 });
    const interaction = startInteraction({ userId: 'u' });
    interaction.recordCall(call({ integration: 'tracing', responseId: 'twin' }));
    interaction.recordCall(
      call({ integration: 'openai', responseId: 'twin', errorType: 'api_error' }),
    );
    interaction.end();

    expect(sourcesOf(analytics).total).toEqual([undefined, undefined]);
    expect(sourcesOf(analytics).entries).toEqual([['m', undefined, undefined]]);
  });

  it('restores a failed pending call priced by the registered override with the option off', () => {
    const analytics = setup({ preferRegisteredPrices: true });
    registerPrice('m', { inputPerMtok: 5, outputPerMtok: 20 });
    const interaction = startInteraction({ userId: 'u' });
    const track = analytics.track.bind(analytics);
    analytics.track = (message) => {
      track(message);
      if (message.properties?.response_status === 'paused')
        interaction.recordCall(call({ errorType: 'api_error', costUsd: 0.5 }));
    };
    const snapshot = interaction.pause();
    analytics.track = track;
    configure({ preferRegisteredPrices: false });
    startInteraction({ resume: JSON.parse(JSON.stringify(snapshot)) }).end();

    expect(analytics.named('ai_response_received').at(-1)?.properties).toMatchObject({
      total_cost_usd: 0.007,
      total_cost_source: 'registered',
      usage_breakdown: [expect.objectContaining({ cost_usd: 0.007, cost_source: 'registered' })],
    });
  });

  it.each(['openrouter', 'litellm', 'gateway'])(
    'ignores default variant prices for %s, but still matches registered prices',
    (provider) => {
      const a = setup({ emitLlmCalls: true });
      setDefaultPrices([entry('gpt-oss-20b'), entry('deepseek-r1', 'deepseek')]);
      const i = startInteraction({ userId: 'u' });
      for (const model of [
        'openai/gpt-oss-20b:free',
        ...['free', 'nitro', 'online'].map((tag) => `deepseek/deepseek-r1:${tag}`),
      ]) {
        i.recordCall(call({ provider, model }));
      }
      i.recordCall(call({ provider, model: 'openai/gpt-oss-20b' }));
      registerPrice('deepseek-r1', { provider: 'deepseek', inputPerMtok: 5, outputPerMtok: 20 });
      i.recordCall(call({ provider, model: 'deepseek/deepseek-r1:free' }));
      i.end();
      expect(sourcesOf(a).calls).toEqual([
        ...Array.from({ length: 4 }, () => [undefined, undefined]),
        [0.0028, 'default'],
        [0.007, 'registered'],
      ]);
    },
  );

  it('lets the credits hook distinguish default, registered, reported and unknown costs', () => {
    const observed: unknown[] = [];
    const a = setup({
      emitLlmCalls: true,
      credits: ({ costUsd, costSource }) => {
        observed.push([costUsd, costSource]);
        return costSource === 'default' ? undefined : costUsd;
      },
    });
    setDefaultPrices([entry('m')]);
    registerPrice('registered', { inputPerMtok: 5, outputPerMtok: 20 });
    const i = startInteraction({ userId: 'u' });
    for (const details of [{}, { model: 'registered' }, { costUsd: 0 }, { model: 'unpriced' }]) {
      i.recordCall(call(details));
    }
    i.end();
    expect(observed).toEqual([
      [0.0028, 'default'],
      [0.007, 'registered'],
      [0, 'reported'],
      [undefined, undefined],
    ]);
    expect(a.named('ai_llm_response_received').map((event) => event.properties.credits)).toEqual([
      undefined,
      0.007,
      0,
      undefined,
    ]);
  });

  it('is default for a call priced from the default table', () => {
    const a = setup({ emitLlmCalls: true });
    setDefaultPrices([entry('m')]);
    const i = startInteraction({ userId: 'u' });
    i.recordCall(call());
    i.end();
    expect(sourcesOf(a)).toEqual({
      total: [0.0028, 'default'],
      entries: [['m', 0.0028, 'default']],
      calls: [[0.0028, 'default']],
    });
  });

  it('is registered when the app registered a price, even a shorter match than the default', () => {
    const a = setup({ emitLlmCalls: true });
    setDefaultPrices([entry('m-2025-01-01')]);
    registerPrice('m', { inputPerMtok: 5, outputPerMtok: 20 });
    const i = startInteraction({ userId: 'u' });
    i.recordCall(call({ model: 'm-2025-01-01' }));
    i.end();
    expect(sourcesOf(a).total).toEqual([0.007, 'registered']);
    expect(sourcesOf(a).calls).toEqual([[0.007, 'registered']]);
  });

  it('is reported when the call carries its cost, whatever prices exist', () => {
    const a = setup({ emitLlmCalls: true });
    setDefaultPrices([entry('m')]);
    registerPrice('m', { inputPerMtok: 5, outputPerMtok: 20 });
    const i = startInteraction({ userId: 'u' });
    i.recordCall(call({ costUsd: 0.5 }));
    i.end();
    expect(sourcesOf(a)).toEqual({
      total: [0.5, 'reported'],
      entries: [['m', 0.5, 'reported']],
      calls: [[0.5, 'reported']],
    });
  });

  it('is absent with no cost: another provider, a failed call, a cancelled call', () => {
    const a = setup({ emitLlmCalls: true });
    setDefaultPrices([entry('m')]);
    const i = startInteraction({ userId: 'u' });
    i.recordCall(call({ provider: 'groq' }));
    i.recordCall(call({ errorType: 'api_error' }));
    i.recordCall(call({ errorType: 'cancelled' }));
    i.end();
    expect(a.response()).not.toHaveProperty('total_cost_usd');
    expect(a.response()).not.toHaveProperty('total_cost_source');
    for (const e of a.named('ai_llm_response_received'))
      expect(e.properties).not.toHaveProperty('cost_source');
    for (const b of a.response().usage_breakdown as Array<Record<string, unknown>>)
      expect(b).not.toHaveProperty('cost_source');
  });

  it('keeps a failed call reported cost as reported, never priced', () => {
    const a = setup({ emitLlmCalls: true });
    setDefaultPrices([entry('m')]);
    const i = startInteraction({ userId: 'u' });
    i.recordCall(call({ errorType: 'api_error', costUsd: 0.25 }));
    i.end();
    expect(sourcesOf(a).calls).toEqual([[0.25, 'reported']]);
  });

  it.each([
    [
      'a reported and a default-priced call',
      [{ model: 'x', costUsd: 0.5 }, { model: 'd' }],
      'default',
    ],
    [
      'a reported and a registered call',
      [{ model: 'x', costUsd: 0.5 }, { model: 'r' }],
      'registered',
    ],
    ['a registered and a default-priced call', [{ model: 'r' }, { model: 'd' }], 'default'],
    [
      'two reported calls',
      [
        { model: 'x', costUsd: 0.5 },
        { model: 'y', costUsd: 0.25 },
      ],
      'reported',
    ],
  ] as const)('sums %s into the least certain source', (_name, calls, total) => {
    const a = setup({ emitLlmCalls: true });
    setDefaultPrices([entry('d')]);
    registerPrice('r', { inputPerMtok: 1, outputPerMtok: 1 });
    const i = startInteraction({ userId: 'u' });
    // Distinct models, so each call is its own breakdown entry.
    for (const c of calls) i.recordCall(call(c));
    i.end();
    expect(a.response().total_cost_source).toBe(total);
    const entries = a.response().usage_breakdown as Array<Record<string, unknown>>;
    expect(entries.map((b) => b.cost_source)).toEqual(
      calls.map((c) => ('costUsd' in c ? 'reported' : c.model === 'r' ? 'registered' : 'default')),
    );
  });

  it('takes the least certain source for a breakdown entry of several calls', () => {
    const a = setup({ emitLlmCalls: true });
    setDefaultPrices([entry('m')]);
    const i = startInteraction({ userId: 'u' });
    i.recordCall(call({ costUsd: 0.5, responseId: 'a' }));
    i.recordCall(call({ responseId: 'b' }));
    i.end();
    expect(sourcesOf(a).entries).toEqual([['m', 0.5028, 'default']]);
    expect(sourcesOf(a).total).toEqual([0.5028, 'default']);
  });

  it('survives calls folded past maxCallsPerInteraction', () => {
    const a = setup({ emitLlmCalls: true, limits: { maxCallsPerInteraction: 1 } });
    setDefaultPrices([entry('m')]);
    const i = startInteraction({ userId: 'u' });
    i.recordCall(call({ costUsd: 0.5, responseId: 'a', startedAt: 100, endedAt: 110 }));
    i.recordCall(call({ responseId: 'b', startedAt: 200, endedAt: 210 }));
    i.recordCall(call({ costUsd: 0.25, responseId: 'c', startedAt: 300, endedAt: 310 }));
    i.end();
    expect(a.response().total_cost_source).toBe('default');
    for (const e of a.named('ai_llm_response_received'))
      expect(e.properties.cost_source).toBeDefined();
  });

  it.each([false, true])('follows the kept report of a twin (span first %s)', (spanFirst) => {
    const a = setup({ emitLlmCalls: true });
    setDefaultPrices([entry('m')]);
    const s = call({ integration: 'tracing', inputTokens: 10, startedAt: 100, endedAt: 110 });
    const w = call({ integration: 'openai', startedAt: 100, endedAt: 110 });
    const i = startInteraction({ userId: 'u' });
    for (const c of spanFirst ? [s, w] : [w, s]) i.recordCall(c);
    i.end();
    expect(sourcesOf(a).calls).toEqual([[0.0028, 'default']]);
    expect(a.response().total_cost_source).toBe('default');
  });

  it.each([false, true])(
    'pairs credits with the reported twin cost (span first %s)',
    (spanFirst) => {
      const a = setup({ emitLlmCalls: true, credits: ({ costUsd }) => costUsd });
      registerPrice('m', { inputPerMtok: 2, outputPerMtok: 0 });
      const wrapper = call({ integration: 'openai', inputTokens: 1e6, responseId: 'twin' });
      const span = call({ integration: 'tracing', costUsd: 7, responseId: 'twin' });
      const i = startInteraction({ userId: 'u' });
      for (const report of spanFirst ? [span, wrapper] : [wrapper, span]) i.recordCall(report);
      i.end();
      expect(a.response()).toMatchObject({
        total_cost_usd: 7,
        total_cost_source: 'reported',
        total_credits: 7,
      });
    },
  );

  it.each([undefined, 0])(
    'prices the merged call when the reporting twin arrives during the wrapper hook (explicit credits %s)',
    (explicitCredits) => {
      const credits = vi.fn(({ costSource, inputTokens, serviceTier }: CreditCall) => {
        if (costSource === 'registered') i.recordCall(span);
        return serviceTier === 'fast' ? inputTokens * 2 : inputTokens;
      });
      const a = setup({ emitLlmCalls: true, credits });
      registerPrice('m', { inputPerMtok: 2, outputPerMtok: 0 });
      const span = call({
        integration: 'tracing',
        responseId: 'twin',
        startedAt: 100,
        inputTokens: 10,
        serviceTier: 'priority',
        costUsd: 0.5,
        credits: explicitCredits,
        callPurpose: 'answer',
      });
      const i = startInteraction({ userId: 'u' });
      i.recordCall(
        call({
          integration: 'openai',
          inputTokens: 100,
          responseId: 'twin',
          serviceTier: 'default',
        }),
      );
      i.end();
      const amounts = { cost_usd: 0.5, cost_source: 'reported', credits: explicitCredits ?? 100 };
      expect(a.named('ai_llm_response_received').map((event) => event.properties)).toMatchObject([
        { ...amounts, input_tokens: 100 },
      ]);
      expect(a.response()).toMatchObject({
        total_input_tokens: 100,
        total_cost_usd: 0.5,
        total_cost_source: 'reported',
        total_credits: amounts.credits,
        usage_breakdown: [{ ...amounts, input_tokens: 100 }],
      });
      if (explicitCredits === undefined) {
        expect(credits).toHaveBeenCalledTimes(2);
        expect(credits).toHaveBeenLastCalledWith(
          expect.objectContaining({
            inputTokens: 100,
            costUsd: 0.5,
            costSource: 'reported',
            serviceTier: 'standard',
            callPurpose: 'answer',
          }),
        );
      } else expect(credits).toHaveBeenCalledTimes(1);
    },
  );

  it.each([
    { explicit: undefined, fails: false, expected: 100 },
    { explicit: undefined, fails: true, expected: undefined },
    { explicit: 0, fails: false, expected: 0 },
  ])(
    'retries a span hook with wrapper usage (explicit $explicit, throws $fails)',
    ({ explicit, fails, expected }) => {
      const credits = vi.fn(({ inputTokens }: CreditCall) => {
        if (inputTokens === 10) i.recordCall(wrapper);
        if (inputTokens === 100 && fails) throw new Error('wrapper pricing failed');
        return inputTokens;
      });
      const a = setup({ emitLlmCalls: true, credits });
      const span = call({
        integration: 'tracing',
        startedAt: 100,
        inputTokens: 10,
        responseId: 'twin',
        costUsd: 0.5,
      });
      const wrapper = call({
        integration: 'openai',
        inputTokens: 100,
        responseId: 'twin',
        credits: explicit,
      });
      const i = startInteraction({ userId: 'u' });
      i.recordCall(span);
      i.end();

      const usage = { input_tokens: 100, cost_usd: 0.5, cost_source: 'reported' };
      const event = a.one('ai_llm_response_received').properties;
      const response = a.response();
      expect(event).toMatchObject(usage);
      expect(event.credits).toBe(expected);
      expect(response).toMatchObject({ total_cost_usd: 0.5, usage_breakdown: [usage] });
      expect(response.total_credits).toBe(expected);
      expect((response.usage_breakdown as Array<Record<string, unknown>>)[0]?.credits).toBe(
        expected,
      );
      expect(credits).toHaveBeenCalledTimes(explicit === undefined ? 2 : 1);
      if (explicit === undefined)
        expect(credits).toHaveBeenLastCalledWith(
          expect.objectContaining({ inputTokens: 100, costUsd: 0.5, costSource: 'reported' }),
        );
    },
  );

  it('drops span credits when pricing the retained wrapper usage throws', () => {
    const credits = vi.fn(({ inputTokens }: CreditCall) => {
      if (inputTokens === 100) throw new Error('wrapper pricing failed');
      return inputTokens;
    });
    const onError = vi.fn();
    const a = setup({ emitLlmCalls: true, credits, onError });
    const i = startInteraction({ userId: 'u' });
    i.recordCall(
      call({
        integration: 'tracing',
        startedAt: 100,
        inputTokens: 10,
        responseId: 'twin',
        costUsd: 3,
      }),
    );
    i.recordCall(call({ integration: 'openai', inputTokens: 100, responseId: 'twin' }));
    i.end();

    expect(credits.mock.results.map(({ type }) => type)).toEqual(['return', 'throw']);
    expect(onError).toHaveBeenCalledWith(expect.any(Error), {
      kind: 'user_callback',
      where: 'credits',
    });
    const usage = { input_tokens: 100, cost_usd: 3, cost_source: 'reported' };
    const event = a.one('ai_llm_response_received').properties;
    expect(event).toMatchObject(usage);
    expect(event).not.toHaveProperty('credits');
    expect(a.response()).toMatchObject({ total_cost_usd: 3, usage_breakdown: [usage] });
    expect(a.response()).not.toHaveProperty('total_credits');
    expect(a.response().usage_breakdown).not.toHaveProperty('0.credits');
  });

  it.each([0, 5])(
    'keeps explicit credits from a failed twin without reported USD (%s)',
    (amount) => {
      const credits = vi.fn(({ inputTokens }: CreditCall) => inputTokens);
      const a = setup({ emitLlmCalls: true, credits });
      const i = startInteraction({ userId: 'u' });
      i.recordCall(
        call({ integration: 'tracing', startedAt: 100, responseId: 'failed', costUsd: 0.5 }),
      );
      i.recordCall(
        call({
          integration: 'openai',
          responseId: 'failed',
          errorType: 'api_error',
          credits: amount,
        }),
      );
      i.end();

      const usage = { cost_usd: 0.5, cost_source: 'reported', credits: amount };
      expect(a.one('ai_llm_response_received').properties).toMatchObject(usage);
      expect(a.response()).toMatchObject({
        total_cost_usd: 0.5,
        total_credits: amount,
        usage_breakdown: [usage],
      });
      expect(credits).toHaveBeenCalledTimes(1);
    },
  );

  it('shares three credits attempts across a reentrant reported twin and flag changes', () => {
    let wrapperAttempts = 0;
    const credits = vi.fn(({ inputTokens, byok }: CreditCall) => {
      if (inputTokens === 100) {
        wrapperAttempts++;
        if (wrapperAttempts === 1) i.recordCall(span);
        else if (wrapperAttempts <= 3) i.recordCall({ ...span, byok: !byok });
      }
      return inputTokens;
    });
    const onError = vi.fn();
    const a = setup({ emitLlmCalls: true, credits, onError });
    const span = call({
      integration: 'tracing',
      startedAt: 100,
      inputTokens: 10,
      responseId: 'twin',
      costUsd: 0.5,
    });
    const i = startInteraction({ userId: 'u' });
    i.recordCall(call({ integration: 'openai', inputTokens: 100, responseId: 'twin' }));
    i.end();

    expect(
      credits.mock.calls.map(([input]) => [input.inputTokens, input.costSource, input.byok]),
    ).toEqual([
      [100, undefined, undefined],
      [100, 'reported', undefined],
      [100, 'reported', true],
    ]);
    expect(onError).toHaveBeenCalledExactlyOnceWith(expect.any(Error), {
      kind: 'credits_unstable',
      where: 'credits',
    });
    const usage = { input_tokens: 100, cost_usd: 0.5, cost_source: 'reported' };
    const event = a.one('ai_llm_response_received').properties;
    expect(event).toMatchObject(usage);
    expect(event).not.toHaveProperty('credits');
    expect(a.response()).toMatchObject({ total_cost_usd: 0.5, usage_breakdown: [usage] });
    expect(a.response()).not.toHaveProperty('total_credits');
    expect(a.response().usage_breakdown).not.toHaveProperty('0.credits');
  });

  const failureOrders = ['wrapper first', 'span first', 'overlap', 'overlap with explicit zero'];
  it.each(
    failureOrders.flatMap((order) => ['throw', 'NaN'].map((failure) => ({ order, failure }))),
  )(
    'merged hook failure ($failure, $order) adds no credits and preserves explicit zero',
    ({ order, failure }) => {
      const a = setup({
        emitLlmCalls: true,
        credits: ({ costSource, inputTokens }) => {
          if (costSource === 'registered' && order.startsWith('overlap')) i.recordCall(span);
          if (costSource !== 'reported' || inputTokens !== 100) return inputTokens;
          if (order === 'overlap with explicit zero')
            i.recordCall({ ...span, callPurpose: 'answer', credits: 0 });
          if (failure === 'throw') throw new Error('credits hook failed');
          return NaN;
        },
      });
      registerPrice('m', { inputPerMtok: 2, outputPerMtok: 0 });
      const span = call({
        integration: 'tracing',
        startedAt: 100,
        inputTokens: 10,
        responseId: 'twin',
        costUsd: 0.5,
      });
      const wrapper = call({ integration: 'openai', inputTokens: 100, responseId: 'twin' });
      const i = startInteraction({ userId: 'u' });
      if (order === 'span first') i.recordCall(span);
      i.recordCall(wrapper);
      if (order === 'wrapper first') i.recordCall(span);
      i.end();

      const response = a.response();
      const amounts = { cost_usd: 0.5, cost_source: 'reported', input_tokens: 100 };
      const expected = order === 'overlap with explicit zero' ? 0 : undefined;
      expect(response.total_credits).toBe(expected);
      expect(response.usage_breakdown).toMatchObject([amounts]);
      const [usage] = response.usage_breakdown as Array<Record<string, unknown>>;
      expect(usage?.credits).toBe(expected);
      if (order.startsWith('overlap')) {
        const event = a.one('ai_llm_response_received').properties;
        expect(event).toMatchObject(amounts);
        expect(event.credits).toBe(expected);
      }
    },
  );

  it.each([
    [false, false],
    [false, true],
    [true, false],
    [true, true],
  ])('keeps the twin’s reported cost (span first %s, registered %s)', (spanFirst, registered) => {
    const a = setup({
      emitLlmCalls: true,
      credits: ({ costSource, inputTokens }) =>
        costSource === 'reported' ? inputTokens : undefined,
    });
    setDefaultPrices([entry('m')]);
    if (registered) registerPrice('m', { inputPerMtok: 5, outputPerMtok: 20 });
    const s = call({
      integration: 'tracing',
      startedAt: 100,
      endedAt: 110,
      costUsd: 0.5,
      inputTokens: 10,
    });
    const w = call({ integration: 'openai', startedAt: 100, endedAt: 110 });
    const i = startInteraction({ userId: 'u' });
    for (const report of spanFirst ? [s, w] : [w, s]) i.recordCall(report);
    i.end();
    expect(sourcesOf(a).entries).toEqual([['m', 0.5, 'reported']]);
    expect(sourcesOf(a).calls).toEqual([
      spanFirst ? [0.5, 'reported'] : registered ? [0.007, 'registered'] : [0.0028, 'default'],
    ]);
    expect(a.response()).toMatchObject({
      total_cost_usd: 0.5,
      total_cost_source: 'reported',
      total_credits: 1000,
      total_input_tokens: 1000,
    });
  });

  it.each([false, true])(
    'keeps a wrapper’s reported cost with span usage (span first %s)',
    (spanFirst) => {
      const a = setup({ emitLlmCalls: true });
      setDefaultPrices([entry('m')]);
      const span = call({ integration: 'tracing', startedAt: 100, endedAt: 110 });
      const wrapper = call({
        integration: 'openai',
        startedAt: 100,
        endedAt: 110,
        costUsd: 0,
        usageKnown: false,
      });
      const i = startInteraction({ userId: 'u' });
      for (const report of spanFirst ? [span, wrapper] : [wrapper, span]) i.recordCall(report);
      i.end();
      expect(sourcesOf(a).calls).toEqual([[0, 'reported']]);
      expect(a.response()).toMatchObject({
        total_cost_usd: 0,
        total_cost_source: 'reported',
        total_input_tokens: 1000,
      });
    },
  );

  it('emits the response for 150,000 priced groups', () => {
    const a = setup({ limits: { maxCallsPerInteraction: 1 } });
    setDefaultPrices([entry('m')]);
    const i = startInteraction({ userId: 'u' });
    for (let index = 0; index < 149_999; index++) {
      i.recordCall(call({ model: `model${index}`, costUsd: 0 }));
    }
    i.recordCall(call());
    const fit = vi.spyOn(emit, 'fitResponseProperties').mockImplementation((properties) => {
      expect(properties.usage_breakdown).toHaveLength(150_000);
      return { ...properties, usage_breakdown: [] };
    });
    try {
      i.end();
    } finally {
      fit.mockRestore();
    }
    expect(a.response()).toMatchObject({
      llm_call_count: 150_000,
      total_cost_usd: 0.0028,
      total_cost_source: 'default',
    });
  }, 15_000);
});

describe('pause snapshots', () => {
  const paused = (...calls: Partial<LlmCall>[]) => {
    const a = setup({ limits: { maxCallsPerInteraction: 1 } });
    setDefaultPrices([entry('m')]);
    const original = startInteraction({ userId: 'u' });
    const track = a.track.bind(a);
    a.track = (message) => {
      track(message);
      // Accepted during paused delivery: pending for the next segment.
      if (message.properties?.response_status === 'paused') {
        calls.forEach((details, index) =>
          original.recordCall(call({ responseId: `late-${index}`, ...details })),
        );
      }
    };
    const snapshot = original.pause()!;
    a.track = track;
    return { a, snapshot: JSON.parse(JSON.stringify(snapshot)) as typeof snapshot };
  };
  const resumed = (
    snapshot: ReturnType<typeof paused>['snapshot'],
    a: ReturnType<typeof setup>,
  ) => {
    const i = startInteraction({ resume: snapshot });
    i.end();
    return a.events.filter((e) => e.event === 'ai_response_received').at(-1)!.properties;
  };

  it.each([
    ['a default price', {}, 'default'],
    ['a reported cost', { costUsd: 0.5 }, 'reported'],
  ] as const)('persists the source of a pending call priced by %s', (_name, c, source) => {
    const { a, snapshot } = paused(c);
    expect(snapshot.pending_calls?.[0]).toMatchObject({ cost_source: source });
    setDefaultPrices([]);
    expect(resumed(snapshot, a).total_cost_source).toBe(source);
  });

  it.each([undefined, 'invalid'])(
    'falls back to the legacy cost source when stored cost_source is %s',
    (stored) => {
      for (const [c, source] of [
        [{ costUsd: 0.5 }, 'reported'],
        [{}, 'registered'],
      ] as const) {
        const { a, snapshot } = paused(c);
        const pending: Record<string, unknown> | undefined = snapshot.pending_calls?.[0];
        if (pending && stored !== undefined) pending.cost_source = stored;
        else delete pending?.cost_source;
        expect(resumed(snapshot, a).total_cost_source).toBe(source);
      }
    },
  );

  it('restores a folded group with a stored default source even if its first cost was reported', () => {
    const { a, snapshot } = paused({ model: 'first', costUsd: 0 }, { costUsd: 0.5 }, {});
    expect(snapshot.pending_calls).toContainEqual(
      expect.objectContaining({
        model: 'm',
        call_count: 2,
        cost_explicit: true,
        cost_source: 'default',
      }),
    );
    const response = resumed(snapshot, a);
    expect(response.total_cost_source).toBe('default');
    expect(response.usage_breakdown).toContainEqual(
      expect.objectContaining({
        model: 'm',
        cost_source: 'default',
      }),
    );
  });
});
