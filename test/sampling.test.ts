import { readFileSync } from 'node:fs';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  aiInteraction,
  configure,
  startInteraction,
  trackLimitReached,
  type PausedInteraction,
} from '../src/index.ts';
import { bundled, CLIENT_FILE, loadSchema, Schemas, SPEC_FILE } from '../src/check/schema.ts';
import { parseJson } from '../src/check/json.ts';
import { emit, fitToolEventProperties, MAX_PROPERTIES_BYTES } from '../src/core/emit.ts';
import { sample, sampleBucket } from '../src/core/sample.ts';
import { setup } from './helpers.ts';

const fixture = JSON.parse(
  readFileSync(new URL('../spec/fixtures/sampling-v0.1.json', import.meta.url), 'utf8'),
) as { cases: Array<{ interaction_id: string; hash: number; rate: number; keep: boolean }> };

const call = { provider: 'openai', model: 'gpt-4o-mini', inputTokens: 5, outputTokens: 5 };

/** One interaction with `calls` model calls under `interactionId`. */
const answer = (interactionId: string, calls = 1) =>
  aiInteraction({ userId: 'u', interactionId }, (i) => {
    for (let n = 0; n < calls; n++) i.recordCall(call);
  });

afterEach(() => {
  vi.restoreAllMocks();
});

describe('sampling (shared fixture)', () => {
  it.each(fixture.cases.map((c) => [`${c.interaction_id} at ${String(c.rate)}`, c] as const))(
    '%s',
    async (_name, c) => {
      expect(sampleBucket(c.interaction_id)).toBe(c.hash / 2 ** 32);
      const analytics = setup({
        emitLlmCalls: true,
        sampleRates: { ai_llm_response_received: c.rate },
      });
      await answer(c.interaction_id);
      expect(analytics.named('ai_llm_response_received')).toHaveLength(c.keep ? 1 : 0);
    },
  );
});

describe('sampleRates', () => {
  it.each([
    ['3f2c9a4e-8b1d-4c6f-9e2a-7d5b1c0e4a93', 0.5, true],
    ['11111111-1111-4111-8111-111111111111', 0.5, false],
    ['11111111-1111-4111-8111-111111111111', undefined, true],
  ] as const)(
    'keeps the sampling decision across pauses, resumes and JSON restore (%s, %s)',
    (interactionId, rate, keep) => {
      const analytics = setup({
        emitLlmCalls: true,
        sampleRates: {
          ai_llm_response_received: 0,
          ...(rate === undefined ? {} : { ai_response_received: rate }),
        },
      });
      const original = startInteraction({ userId: 'u', interactionId });
      original.recordCall(call);
      original.pause({ reason: 'approval' });
      original.resume();
      original.recordCall(call);
      const snapshot = JSON.parse(
        JSON.stringify(original.pause({ reason: 'human_input' })),
      ) as PausedInteraction;
      const restored = startInteraction({ resume: snapshot });
      restored.recordCall(call);
      restored.end();
      const segments = analytics.named('ai_response_received');
      expect(segments).toHaveLength(keep ? 3 : 0);
      expect(analytics.named('ai_llm_response_received')).toHaveLength(0);
      if (keep) {
        expect(segments.map((event) => event.properties.response_status)).toEqual([
          'paused',
          'paused',
          'success',
        ]);
        for (const event of segments) {
          expect(event.properties.interaction_id).toBe(interactionId);
          if (rate === undefined) expect(event.properties).not.toHaveProperty('sample_rate');
          else expect(event.properties.sample_rate).toBe(rate);
        }
      }
    },
  );

  it('samples limit events by interaction and validates the sampling stamp', () => {
    const analytics = setup({ sampleRates: { ai_limit_reached: 0.1 } });
    for (const interactionId of ['interaction-ü-✓', 'i1']) {
      trackLimitReached({ userId: 'u', limitType: 'credits', interactionId });
    }
    const properties = analytics.one('ai_limit_reached').properties;
    expect(properties).toMatchObject({ interaction_id: 'interaction-ü-✓', sample_rate: 0.1 });
    const server = loadSchema(bundled(SPEC_FILE));
    const schemas = new Schemas(server, loadSchema(bundled(CLIENT_FILE)));
    const errors = (sampleRate: number | string) =>
      schemas.errors(
        server,
        'ai_limit_reached',
        parseJson(JSON.stringify({ ...properties, sample_rate: sampleRate })),
      );
    expect(errors(0.1)).toEqual([]);
    for (const sampleRate of [0, -0.1, 1.1, '0.1']) expect(errors(sampleRate)).not.toEqual([]);
  });

  it('samples account-wide limit events at random', () => {
    const analytics = setup({ sampleRates: { ai_limit_reached: 0.5 } });
    vi.spyOn(Math, 'random').mockReturnValueOnce(0.4).mockReturnValueOnce(0.6);
    for (let n = 0; n < 2; n++) trackLimitReached({ userId: 'u', limitType: 'credits' });
    expect(analytics.one('ai_limit_reached').properties).toEqual({
      limit_type: 'credits',
      sample_rate: 0.5,
    });
  });

  it('stamps sample_rate on kept events', async () => {
    // Bucket 0.0175: kept at 0.1.
    const analytics = setup({ emitLlmCalls: true, sampleRates: { ai_llm_response_received: 0.1 } });
    await answer('interaction-ü-✓');
    expect(analytics.one('ai_llm_response_received').properties.sample_rate).toBe(0.1);
  });

  it('sends no sample_rate on events without a rate, or with rate 1', async () => {
    const analytics = setup({ emitLlmCalls: true, sampleRates: { ai_user_prompt_created: 1 } });
    await answer('i1');
    expect(analytics.events.length).toBeGreaterThan(0);
    for (const e of analytics.events) expect(e.properties).not.toHaveProperty('sample_rate');
  });

  it('leaves ai_response_received unsampled by default', async () => {
    const analytics = setup({
      emitLlmCalls: true,
      sampleRates: { ai_llm_response_received: 0, mcp_tool_called: 0 },
    });
    await answer('i1');
    expect(analytics.named('ai_llm_response_received')).toHaveLength(0);
    expect(analytics.response()).not.toHaveProperty('sample_rate');
    expect(analytics.named('ai_user_prompt_created')).toHaveLength(1);
  });

  it('keeps or drops every sampled event of one interaction together', async () => {
    const analytics = setup({ emitLlmCalls: true, sampleRates: { ai_llm_response_received: 0.5 } });
    await answer('3f2c9a4e-8b1d-4c6f-9e2a-7d5b1c0e4a93', 3); // bucket 0.39: kept
    await answer('11111111-1111-4111-8111-111111111111', 3); // bucket 0.74: dropped
    const kept = analytics.named('ai_llm_response_received');
    expect(kept).toHaveLength(3);
    expect(new Set(kept.map((e) => e.properties.interaction_id))).toEqual(
      new Set(['3f2c9a4e-8b1d-4c6f-9e2a-7d5b1c0e4a93']),
    );
    expect(analytics.named('ai_response_received')).toHaveLength(2);
  });

  it('keeps roughly the configured share of interactions', async () => {
    const analytics = setup({ emitLlmCalls: true, sampleRates: { ai_llm_response_received: 0.2 } });
    for (let n = 0; n < 2000; n++) await answer(`interaction-${String(n)}`);
    const share = analytics.named('ai_llm_response_received').length / 2000;
    expect(share).toBeGreaterThan(0.17);
    expect(share).toBeLessThan(0.23);
  });

  it('samples an event without an interaction_id at random', () => {
    const analytics = setup({ sampleRates: { mcp_client_seen: 0.5 } });
    const random = vi.spyOn(Math, 'random').mockReturnValueOnce(0.4).mockReturnValueOnce(0.6);
    emit(analytics, 'mcp_client_seen', 'u', undefined, { server_name: 's' });
    emit(analytics, 'mcp_client_seen', 'u', undefined, { server_name: 's' });
    expect(random).toHaveBeenCalledTimes(2);
    expect(analytics.named('mcp_client_seen').map((e) => e.properties.sample_rate)).toEqual([0.5]);
  });

  it('samples mcp_tool_called by its interaction_id', () => {
    const analytics = setup({ sampleRates: { mcp_tool_called: 0.1 } });
    const tool = (interactionId: string) => ({
      server_name: 's',
      interaction_id: interactionId,
      request_id: 'r',
      tool_name: 't',
      tool_status: 'success',
    });
    emit(analytics, 'mcp_tool_called', 'u', undefined, tool('interaction-ü-✓'));
    emit(analytics, 'mcp_tool_called', 'u', undefined, tool('i1'));
    expect(analytics.named('mcp_tool_called').map((e) => e.properties.interaction_id)).toEqual([
      'interaction-ü-✓',
    ]);
  });

  it("does not change the caller's properties", () => {
    const analytics = setup({ sampleRates: { mcp_tool_called: 0.5 } });
    const properties = {
      server_name: 's',
      interaction_id: '3f2c9a4e-8b1d-4c6f-9e2a-7d5b1c0e4a93', // kept
      request_id: 'r',
      tool_name: 't',
      tool_status: 'success',
    };
    emit(analytics, 'mcp_tool_called', 'u', undefined, properties);
    expect(analytics.one('mcp_tool_called').properties.sample_rate).toBe(0.5);
    expect(properties).not.toHaveProperty('sample_rate');
  });

  it('can sample ai_response_received when asked', async () => {
    const analytics = setup({ sampleRates: { ai_response_received: 0.5 } });
    await answer('3f2c9a4e-8b1d-4c6f-9e2a-7d5b1c0e4a93');
    await answer('11111111-1111-4111-8111-111111111111');
    expect(analytics.named('ai_response_received').map((e) => e.properties.sample_rate)).toEqual([
      0.5,
    ]);
  });

  it('replaces the rates; null clears them', async () => {
    const analytics = setup({ emitLlmCalls: true, sampleRates: { ai_llm_response_received: 0 } });
    configure({ sampleRates: { ai_user_prompt_created: 0 } });
    await answer('i1');
    expect(analytics.named('ai_llm_response_received')).toHaveLength(1);
    expect(analytics.named('ai_user_prompt_created')).toHaveLength(0);
    configure({ sampleRates: null });
    await answer('i1');
    expect(analytics.named('ai_user_prompt_created')).toHaveLength(1);
  });

  it.each([
    ['a rate above 1', { mcp_tool_called: 1.5 }],
    ['a negative rate', { mcp_tool_called: -0.1 }],
    ['NaN', { mcp_tool_called: Number.NaN }],
    ['a string rate', { mcp_tool_called: '0.5' }],
    ['an empty event name', { '': 0.5 }],
    ['an array', [0.5]],
  ])('throws on %s and changes nothing', async (_name, rates) => {
    const analytics = setup({ emitLlmCalls: true, sampleRates: { ai_llm_response_received: 0 } });
    expect(() => {
      configure({ sampleRates: rates as unknown as Record<string, number> });
    }).toThrow(TypeError);
    await answer('i1');
    expect(analytics.named('ai_llm_response_received')).toHaveLength(0);
  });
});

describe('review regressions', () => {
  it.each([undefined, 1])('drops app stamps at rate %s without mutating input', (rate) => {
    setup({ sampleRates: rate === undefined ? {} : { Tool: rate } });
    const p = { interaction_id: 'i1', sample_rate: 0.1 };
    expect(sample('Tool', p)).not.toHaveProperty('sample_rate');
    expect(p.sample_rate).toBe(0.1);
  });
  it('fits the SDK stamp before dropping oversized custom tool output', () => {
    setup({ sampleRates: { Tool: 0.5 } });
    const p = { interaction_id: 'i1', padding: '' };
    p.padding = 'x'.repeat(MAX_PROPERTIES_BYTES - Buffer.byteLength(JSON.stringify(p)));
    const fitted = fitToolEventProperties('Tool', p, ['padding', 'sample_rate']);
    expect(fitted).toMatchObject({ sample_rate: 0.5 });
    expect(fitted).not.toHaveProperty('padding');
    expect(Buffer.byteLength(JSON.stringify(fitted))).toBeLessThanOrEqual(MAX_PROPERTIES_BYTES);
  });
});

it('fits response extras including the sampling stamp at the byte boundary', async () => {
  const plain = setup();
  await aiInteraction(
    { userId: 'u', interactionId: 'interaction-ü-✓', conversationId: 'c' },
    (i) => {
      i.end({ extraProperties: { padding: '' } });
    },
  );
  const paddingBytes = MAX_PROPERTIES_BYTES - Buffer.byteLength(JSON.stringify(plain.response()));
  const analytics = setup({ sampleRates: { ai_response_received: 0.1 } });
  await aiInteraction(
    { userId: 'u', interactionId: 'interaction-ü-✓', conversationId: 'c' },
    (i) => {
      i.end({ extraProperties: { padding: 'x'.repeat(paddingBytes) } });
    },
  );
  const p = analytics.response();
  expect(p.sample_rate).toBe(0.1);
  expect(Buffer.byteLength(JSON.stringify(p))).toBeLessThanOrEqual(MAX_PROPERTIES_BYTES);
});

it('keeps SDK-built optional fields when oversized extras are dropped', async () => {
  const analytics = setup();
  await aiInteraction(
    {
      userId: 'u',
      interactionId: 'i1',
      conversationId: 'c',
      variant: 'control',
      agentVersion: 'v2',
    },
    (i) => {
      i.end({
        extraProperties: {
          variant: 'app',
          agent_version: 'app',
          padding: 'x'.repeat(MAX_PROPERTIES_BYTES),
        },
      });
    },
  );
  const p = analytics.response();
  expect(p).toMatchObject({ variant: 'control', agent_version: 'v2' });
  expect(p).not.toHaveProperty('padding');
});

it('drops an oversized extra named like an Object.prototype member', async () => {
  const analytics = setup();
  await aiInteraction({ userId: 'u' }, (i) => {
    i.end({ extraProperties: { constructor: 'x'.repeat(MAX_PROPERTIES_BYTES) } });
  });
  const p = analytics.response();
  expect(Buffer.byteLength(JSON.stringify(p))).toBeLessThanOrEqual(MAX_PROPERTIES_BYTES);
});
