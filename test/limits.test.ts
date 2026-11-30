import { schemaErrors, type TrackedEvent } from '@internal/testkit';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { BoundedMap, BoundedSet } from '../src/core/bounded.ts';
import { DEFAULT_LIMITS } from '../src/core/config.ts';
import { state } from '../src/core/state.ts';
import { aiInteraction, configure, startInteraction, VERSION } from '../src/index.ts';
import { errorReports, setup } from './helpers.ts';

afterEach(() => {
  vi.useRealTimers();
  configure({ limits: null });
});

const reports = errorReports;

describe('spec: end_reason', () => {
  const event = (properties: Record<string, unknown>): TrackedEvent => ({
    event: 'ai_response_received',
    userId: 'u',
    properties: { interaction_id: 'i', conversation_id: 'c', trigger: 'user', ...properties },
    context: {
      wrapperLibrary: {
        name: '@rudderstack/ai',
        version: VERSION,
        specVersion: '0.4.0',
        integration: 'manual',
      },
    },
  });

  it('is shutdown or ttl_expired, only on an incomplete answer', () => {
    for (const reason of ['shutdown', 'ttl_expired'])
      expect(
        schemaErrors(event({ response_status: 'incomplete', end_reason: reason }), VERSION),
      ).toEqual([]);
    expect(
      schemaErrors(event({ response_status: 'incomplete', end_reason: 'other' }), VERSION),
    ).not.toEqual([]);
    expect(
      schemaErrors(event({ response_status: 'success', end_reason: 'shutdown' }), VERSION),
    ).not.toEqual([]);
  });

  it('is never taken from extra properties', () => {
    const analytics = setup();
    startInteraction({ userId: 'u' }).end({ extraProperties: { end_reason: 'shutdown' } });
    expect(analytics.response()).not.toHaveProperty('end_reason');
  });
});

describe('limits config', () => {
  it('defaults, merges and resets', () => {
    setup();
    expect(state.config.limits).toEqual(DEFAULT_LIMITS);
    expect(DEFAULT_LIMITS).toEqual({
      maxOpenInteractions: 10_000,
      interactionTtlMs: 3_600_000,
      maxCallsPerInteraction: 1_000,
      maxMapEntries: 10_000,
    });
    configure({ limits: { maxOpenInteractions: 5 } });
    expect(state.config.limits).toEqual({ ...DEFAULT_LIMITS, maxOpenInteractions: 5 });
    configure({ limits: null });
    expect(state.config.limits).toEqual(DEFAULT_LIMITS);
  });

  it('rejects a limit that is not a positive integer, changing nothing', () => {
    setup();
    for (const bad of [0, -1, 1.5, Number.NaN, '10'])
      expect(() => configure({ limits: { maxMapEntries: bad as number } })).toThrow(TypeError);
    expect(state.config.limits).toEqual(DEFAULT_LIMITS);
  });
});

describe('maxOpenInteractions', () => {
  it('runs interactions past the cap untracked and reports limit_reached', async () => {
    const { calls, onError } = reports();
    const analytics = setup({ onError, limits: { maxOpenInteractions: 2 } });
    const open = [startInteraction({ userId: 'u' }), startInteraction({ userId: 'u' })];
    const refused = startInteraction({ userId: 'u' });
    expect(state.openInteractions.size).toBe(2);
    expect(calls).toEqual([{ kind: 'limit_reached', where: 'maxOpenInteractions' }]);
    expect(refused.recordCall({ provider: 'openai', model: 'gpt-4o-mini' })).toBe(false);
    expect(refused.end()).toBeUndefined();
    await expect(aiInteraction({ userId: 'u' }, () => 'ran')).resolves.toBe('ran');
    expect(analytics.events).toEqual([]);
    // Open interactions keep their data; ending one makes room.
    open[0]!.recordCall({ provider: 'openai', model: 'gpt-4o-mini', inputTokens: 3 });
    open[0]!.end();
    expect(analytics.response().total_input_tokens).toBe(3);
    await aiInteraction({ userId: 'u' }, () => undefined);
    expect(analytics.named('ai_response_received')).toHaveLength(2);
    open[1]!.end();
  });
});

describe('interactionTtlMs', () => {
  it('ends an interaction open past the TTL as incomplete with end_reason ttl_expired', () => {
    vi.useFakeTimers();
    const { calls, onError } = reports();
    const analytics = setup({ onError, limits: { interactionTtlMs: 1000 } });
    const stale = startInteraction({ userId: 'u' });
    stale.recordCall({ provider: 'openai', model: 'gpt-4o-mini', inputTokens: 5 });
    vi.advanceTimersByTime(1001);
    const fresh = startInteraction({ userId: 'u' });
    expect(stale.ended).toBe(true);
    expect(fresh.ended).toBe(false);
    expect(analytics.response()).toMatchObject({
      interaction_id: stale.id,
      response_status: 'incomplete',
      end_reason: 'ttl_expired',
      total_input_tokens: 5,
    });
    expect(calls).toContainEqual({ kind: 'limit_reached', where: 'interactionTtlMs' });
    expect(state.openInteractions.has(stale.id)).toBe(false);
    fresh.end();
  });
});

describe('maxCallsPerInteraction', () => {
  it('keeps totals past the cap while storing at most the cap of call details', () => {
    const { calls, onError } = reports();
    const analytics = setup({
      onError,
      limits: { maxCallsPerInteraction: 2 },
      prices: { 'gpt-4o-mini': { inputPerMtok: 1, outputPerMtok: 1 } },
    });
    const interaction = startInteraction({ userId: 'u' });
    for (let i = 0; i < 3; i++)
      interaction.recordCall({ provider: 'openai', model: 'gpt-4o-mini', inputTokens: 10 });
    interaction.recordCall({
      provider: 'anthropic',
      model: 'claude-x',
      inputTokens: 1,
      errorType: 'rate_limit',
    });
    interaction.recordToolCall(1, [{ id: 't1', name: 'a' }]);
    interaction.recordToolCall(1, [{ id: 't2', name: 'a' }]);
    interaction.recordToolCall(1, [{ id: 't3', name: 'b', error: true }]);
    expect(interaction.storedCalls).toBe(2);
    expect(interaction.storedTools).toBe(2);
    expect(calls).toEqual([{ kind: 'limit_reached', where: 'maxCallsPerInteraction' }]);
    interaction.end();
    const p = analytics.response();
    expect(p).toMatchObject({
      response_status: 'error',
      error_type: 'rate_limit',
      llm_call_count: 4,
      total_input_tokens: 31,
      tool_call_count: 3,
      primary_model: 'gpt-4o-mini',
    });
    expect(p.total_cost_usd).toBeCloseTo(30 / 1e6, 12);
    expect(p.usage_breakdown).toEqual([
      expect.objectContaining({ model: 'gpt-4o-mini', call_count: 3, input_tokens: 30 }),
      expect.objectContaining({ model: 'claude-x', call_count: 1, error_count: 1 }),
    ]);
  });

  it('sends no tool event for a tool call past the cap', () => {
    const analytics = setup({
      limits: { maxCallsPerInteraction: 1 },
      eventRules: { tools: { a: 'a_done' } },
    });
    const interaction = startInteraction({ userId: 'u' });
    interaction.recordToolCall(1, [{ id: 't1', name: 'a', error: false }]);
    interaction.recordToolCall(1, [{ id: 't2', name: 'a', error: false }]);
    interaction.recordToolResult('t2', { error: true });
    interaction.end();
    expect(analytics.named('a_done')).toHaveLength(1);
  });

  it('keeps the outcomes and durations of tool calls past the cap in tool_breakdown', () => {
    const analytics = setup({ limits: { maxCallsPerInteraction: 1 }, toolBreakdown: true });
    const interaction = startInteraction({ userId: 'u' });
    interaction.recordToolCall(1, [{ id: 't1', name: 'a', error: false }]);
    interaction.recordToolCall(1, [{ id: 't2', name: 'a', error: true, durationMs: 5 }]);
    interaction.recordToolCall(1, [{ id: 't3', name: 'a', error: true, durationMs: 7 }]);
    interaction.end();
    expect(analytics.response().tool_breakdown).toEqual([
      {
        tool_name: 'a',
        call_count: 3,
        error_count: 2,
        error_types: { api_error: 2 },
        duration_ms: 12,
        measured_count: 2,
        max_duration_ms: 7,
      },
    ]);
  });

  it('counts a past-cap failure once when its errorType getter reports the call again', () => {
    const analytics = setup({ limits: { maxCallsPerInteraction: 1 }, toolBreakdown: true });
    const interaction = startInteraction({ userId: 'u' });
    interaction.recordToolCall(1, [{ id: 't1', name: 'a', error: false }]);
    interaction.recordToolCall(1, [{ id: 't2', name: 'a' }]);
    interaction.recordToolCall(1, [{ id: 't3', name: 'a' }]);
    let reentered = false;
    interaction.recordToolResult('t3', {
      error: true,
      get errorType() {
        if (!reentered) {
          reentered = true;
          interaction.recordToolResult('t3', { error: true, errorType: 'timeout' });
        }
        return 'denied';
      },
    });
    interaction.end();
    expect(analytics.response().tool_breakdown).toEqual([
      { tool_name: 'a', call_count: 3, error_count: 1, error_types: { denied: 1 } },
    ]);
  });

  it('counts a past-cap failure reported again after its errorType getter threw', () => {
    const analytics = setup({ limits: { maxCallsPerInteraction: 1 }, toolBreakdown: true });
    const interaction = startInteraction({ userId: 'u' });
    for (const id of ['t1', 't2', 't3']) interaction.recordToolCall(1, [{ id, name: 'a' }]);
    interaction.recordToolResult('t1', { error: false });
    interaction.recordToolResult('t3', {
      error: true,
      get errorType(): string {
        throw new Error('boom');
      },
    });
    interaction.recordToolResult('t3', { error: true, errorType: 'denied' });
    interaction.end();
    expect(analytics.response().tool_breakdown).toEqual([
      { tool_name: 'a', call_count: 3, error_count: 1, error_types: { denied: 1 } },
    ]);
  });

  it('counts a folded call once when its outcome getter reports it again', () => {
    const analytics = setup({ limits: { maxCallsPerInteraction: 1 }, toolBreakdown: true });
    const interaction = startInteraction({ userId: 'u' });
    interaction.recordToolCall(1, [{ id: 't1', name: 'a', error: false }]);
    interaction.recordToolCall(1, [
      {
        id: 't2',
        name: 'a',
        error: true,
        get errorType(): string {
          interaction.recordToolCall(1, [{ id: 't2', name: 'a', error: true }]);
          return 'denied';
        },
      },
    ]);
    interaction.end();
    expect(analytics.response().tool_breakdown).toEqual([
      { tool_name: 'a', call_count: 2, error_count: 1, error_types: { denied: 1 } },
    ]);
  });

  it('keeps a duration a folded call outcome getter reports', () => {
    const analytics = setup({ limits: { maxCallsPerInteraction: 1 }, toolBreakdown: true });
    const interaction = startInteraction({ userId: 'u' });
    interaction.recordToolCall(1, [{ id: 't1', name: 'a', error: false }]);
    interaction.recordToolCall(1, [
      {
        id: 't2',
        name: 'a',
        error: false,
        get durationMs(): undefined {
          interaction.recordToolResult('t2', { durationMs: 42 });
          return undefined;
        },
      },
    ]);
    interaction.end();
    expect(analytics.response().tool_breakdown).toEqual([
      {
        tool_name: 'a',
        call_count: 2,
        error_count: 0,
        duration_ms: 42,
        measured_count: 1,
        max_duration_ms: 42,
      },
    ]);
  });

  it('counts count-only tool calls past the cap in tool_call_count', () => {
    const analytics = setup({ limits: { maxCallsPerInteraction: 1 }, toolBreakdown: true });
    const interaction = startInteraction({ userId: 'u' });
    interaction.recordToolCall(1, [{ id: 't1', name: 'a' }]);
    interaction.recordToolCall(2);
    interaction.end();
    const p = analytics.response();
    expect(p.tool_call_count).toBe(3);
    expect(p.tool_breakdown).toEqual([
      { tool_name: 'a', call_count: 1 },
      { tool_name: 'unknown', call_count: 2 },
    ]);
  });
});

describe('bounded maps', () => {
  it('evicts the oldest entry past maxMapEntries and reports limit_reached', () => {
    const { calls, onError } = reports();
    setup({ onError, limits: { maxMapEntries: 2 } });
    const map = new BoundedMap<string, number>('test.map');
    map.set('a', 1).set('b', 2);
    map.get('a');
    map.set('a', 1); // refreshed: b is now the oldest
    map.set('c', 3);
    expect([...map.keys()]).toEqual(['a', 'c']);
    const set = new BoundedSet<string>('test.set');
    set.add('x').add('y').add('z');
    expect([...set]).toEqual(['y', 'z']);
    expect(calls).toEqual([{ kind: 'limit_reached', where: 'test.map' }]);
  });
});

describe('remembered clients', () => {
  it('keeps at most maxMapEntries clients for flush() and reports limit_reached', async () => {
    const { calls, onError } = reports();
    setup({ onError, limits: { maxMapEntries: 2 } });
    const { rememberClient } = await import('../src/core/emit.ts');
    state.clients.clear();
    const clients = [1, 2, 3].map(() => ({ track: () => undefined }));
    for (const client of clients) rememberClient(client);
    expect(state.clients.size).toBe(2);
    expect([...state.clients].map((ref) => ref.deref())).toEqual(clients.slice(1));
    expect(calls).toEqual([{ kind: 'limit_reached', where: 'clients' }]);
    rememberClient(clients[0]);
    // An evicted client is remembered again when the SDK next sends through it.
    expect([...state.clients].map((ref) => ref.deref())).toEqual([clients[2], clients[0]]);
  });
});
