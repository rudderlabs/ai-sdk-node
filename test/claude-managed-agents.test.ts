import { readFileSync, writeFileSync } from 'node:fs';
import Anthropic from '@anthropic-ai/sdk';
import { readCassette, type Cassette } from '@internal/testkit';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import {
  aiContext,
  aiInteraction,
  configure,
  registerPrice,
  startInteraction,
} from '../src/index.ts';
import type { PausedInteraction } from '../src/core/interaction.ts';
import { isolated } from '../src/core/classify.ts';
import { rearmWarning } from '../src/core/debug.ts';
import {
  resetSessions,
  SessionTracker,
  STREAM_LOCAL_TURN_KEYS,
  TURN_FIELD_COVERAGE,
  inspectSessions,
  trackSessionEvents,
  type ManagedAgentsSession,
  type ManagedAgentsTrackingOptions,
} from '../src/claude-managed-agents/index.ts';
import { checkedClient, setup, type Emitted } from './helpers.ts';

type Json = Record<string, unknown>;

interface Stream {
  events?: Json[];
  cassette?: string;
  stop_after?: number;
  /** After this stream the caller pauses its interaction and restores it from the JSON snapshot. */
  caller?: 'pause_restore';
}
interface Expected {
  event: string;
  interaction?: string;
  properties: Json;
}
interface Scenario {
  name: string;
  /** Warn-once keys the scenario must warn under, once each, with a fragment of the warning's text. */
  warnings?: { key: string; text: string }[];
  options?: {
    tool_breakdown?: boolean;
    capture_content?: boolean;
    session?: null;
    max_map_entries?: number;
    /** Every stream is read inside one caller interaction, ended without a status after the last. */
    caller?: 'interaction';
  };
  streams: Stream[];
  expected: Expected[];
}
interface Fixture {
  session: ManagedAgentsSession;
  price: {
    model: string;
    provider: string;
    input_per_mtok: number;
    output_per_mtok: number;
    cached_input_per_mtok: number;
    cache_write_per_mtok: number;
  };
  scenarios: Scenario[];
}

const FIXTURE = new URL('../spec/fixtures/claude-managed-agents-v0.1.json', import.meta.url);
const fixture = JSON.parse(readFileSync(FIXTURE, 'utf8')) as Fixture;
// Values that differ between runs.
const VOLATILE = new Set(['interaction_id', 'latency_ms', 'total_paused_ms']);

/** Serves a cassette's interactions by method and path, in order: only the network is replaced. */
function cassetteFetch(cassette: Cassette): typeof fetch {
  const queue = [...cassette.interactions];
  return (input, init) => {
    const url = new URL(input instanceof Request ? input.url : String(input));
    const method = init?.method ?? (input instanceof Request ? input.method : 'GET');
    const index = queue.findIndex(
      (i) => i.request.method === method && i.request.path === url.pathname,
    );
    if (index < 0) return Promise.resolve(new Response('not recorded', { status: 404 }));
    const [{ response }] = queue.splice(index, 1) as [Cassette['interactions'][number]];
    const body = response.events
      ? response.events
          .map(
            (e) => `${e.event ? `event: ${e.event}\n` : ''}data: ${JSON.stringify(e.payload)}\n\n`,
          )
          .join('')
      : JSON.stringify(response.body);
    return Promise.resolve(
      new Response(body, { status: response.status, headers: response.headers }),
    );
  };
}

async function* list(events: Json[]): AsyncGenerator<Json> {
  for (const event of events) yield event;
}

/** Feeds one stream to the adapter, the way an app reads it. */
async function consume(stream: Stream, options: ManagedAgentsTrackingOptions): Promise<void> {
  let source: AsyncIterable<unknown>;
  let tracking = options;
  if (stream.cassette) {
    const client = new Anthropic({
      apiKey: 'test',
      fetch: cassetteFetch(readCassette(stream.cassette)),
    });
    const session = await client.beta.sessions.create({
      agent: 'agent_x',
      environment_id: 'env_x',
    });
    tracking = { ...options, session };
    source = await client.beta.sessions.events.stream(session.id);
  } else source = list(stream.events ?? []);
  let read = 0;
  for await (const _ of trackSessionEvents(source, tracking)) {
    read++;
    if (stream.stop_after !== undefined && read >= stream.stop_after) break;
  }
}

async function run(scenario: Scenario): Promise<Emitted[]> {
  const analytics = setup({
    toolBreakdown: scenario.options?.tool_breakdown === true,
    captureContent: scenario.options?.capture_content === true,
    ...(scenario.options?.max_map_entries !== undefined && {
      limits: { maxMapEntries: scenario.options.max_map_entries },
    }),
  });
  const { price } = fixture;
  registerPrice(price.model, {
    provider: price.provider,
    inputPerMtok: price.input_per_mtok,
    outputPerMtok: price.output_per_mtok,
    cachedInputPerMtok: price.cached_input_per_mtok,
    cacheWritePerMtok: price.cache_write_per_mtok,
  });
  const options: ManagedAgentsTrackingOptions = { userId: 'user_1' };
  if (scenario.options?.session !== null) options.session = fixture.session;
  if (scenario.options?.caller !== 'interaction') {
    for (const stream of scenario.streams) await consume(stream, options);
    return analytics.events;
  }
  const streams = [...scenario.streams];
  let resume: PausedInteraction | undefined;
  while (streams.length) {
    const opened = resume
      ? { resume }
      : { userId: 'user_1', conversationId: fixture.session.id ?? undefined };
    await aiInteraction(opened, async (caller) => {
      resume = undefined;
      while (streams.length) {
        const stream = streams.shift()!;
        await consume(stream, options);
        if (stream.caller === 'pause_restore') {
          resume = JSON.parse(JSON.stringify(caller.pause())) as PausedInteraction;
          return;
        }
      }
    });
  }
  return analytics.events;
}

/** Event properties without the values that differ between runs. */
const stable = (scenario: Scenario, properties: Json): Json =>
  Object.fromEntries(
    Object.entries(properties).filter(
      ([k]) => !VOLATILE.has(k) && !(k === 'conversation_id' && scenario.options?.session === null),
    ),
  );

function expectedOf(scenario: Scenario, events: Emitted[]): Expected[] {
  const labels = new Map<string, string>();
  return events.map((e) => {
    const id = String(e.properties.interaction_id);
    if (!labels.has(id)) labels.set(id, String.fromCharCode(65 + labels.size));
    return {
      event: e.event,
      interaction: labels.get(id)!,
      properties: stable(scenario, e.properties),
    };
  });
}

// Every test reads its sessions afresh: no paused turn or read event of another test is left.
beforeEach(() => {
  resetSessions();
});

describe('claude-managed-agents fixture', () => {
  it.each(fixture.scenarios.map((s) => [s.name, s] as const))('%s', async (_, scenario) => {
    for (const { key } of scenario.warnings ?? []) rearmWarning(key);
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    let events: Emitted[];
    let warned: string[];
    try {
      events = await run(scenario);
    } finally {
      warned = warn.mock.calls.map(([message]) => String(message));
      warn.mockRestore();
    }
    for (const { key, text } of scenario.warnings ?? [])
      expect(
        warned.filter((message) => message.includes(text)),
        key,
      ).toHaveLength(1);
    for (const e of events)
      expect((e.context.wrapperLibrary as Json).integration).toBe('claude-managed-agents');
    if (process.env.UPDATE_FIXTURES) {
      scenario.expected = expectedOf(scenario, events);
      return;
    }
    expect(events.map((e) => e.event)).toEqual(scenario.expected.map((e) => e.event));
    const ids = new Map<string, string>();
    scenario.expected.forEach((want, i) => {
      const got = events[i]!.properties;
      expect(stable(scenario, got), want.event).toEqual(want.properties);
      if (want.interaction) {
        const id = String(got.interaction_id);
        const seen = ids.get(want.interaction);
        if (seen) expect(id).toBe(seen);
        else {
          expect([...ids.values()]).not.toContain(id);
          ids.set(want.interaction, id);
        }
      }
    });
  });

  it.runIf(process.env.UPDATE_FIXTURES)('writes the fixture', () => {
    writeFileSync(FIXTURE, JSON.stringify(fixture, null, 2) + '\n');
  });
});

describe('trackSessionEvents', () => {
  it.each(
    ['clean EOF', 'AbortError', 'TimeoutError', 'APIConnectionError', 'Error'].flatMap((ending) =>
      [false, true].map((borrowed) => [ending, borrowed] as const),
    ),
  )('pauses a waiting answer across %s (borrowed %s)', async (ending, borrowed) => {
    const analytics = setup({ toolBreakdown: true, limits: null });
    const session = { ...fixture.session, id: `sesn_wait_${ending}_${String(borrowed)}` };
    const first = [
      { id: 'wait_running', type: 'session.status_running' },
      { id: 'wait_prompt', type: 'user.message', content: [] },
      {
        id: 'wait_call',
        type: 'span.model_request_end',
        is_error: false,
        model_usage: { input_tokens: 10, output_tokens: 2 },
      },
      { id: 'wait_tool', type: 'agent.custom_tool_use', name: 'lookup', input: {} },
      {
        id: 'wait_idle',
        type: 'session.status_idle',
        stop_reason: { type: 'requires_action', event_ids: ['wait_tool'] },
      },
    ];
    async function* source() {
      yield* first;
      if (ending !== 'clean EOF') throw Object.assign(new Error('stream failed'), { name: ending });
    }
    const read = async () => {
      for await (const _ of trackSessionEvents(source(), { session }));
    };
    const finish = async () => {
      for await (const _ of trackSessionEvents(
        list([
          {
            id: 'wait_result',
            type: 'user.custom_tool_result',
            custom_tool_use_id: 'wait_tool',
            is_error: true,
          },
          { id: 'wait_end', type: 'session.status_idle', stop_reason: { type: 'end_turn' } },
        ]),
        { session },
      ));
    };
    if (borrowed) {
      await aiInteraction({ userId: 'u' }, async (caller) => {
        const hint = vi.spyOn(caller, 'hintOutcome');
        if (ending === 'clean EOF') await read();
        else await expect(read()).rejects.toThrow('stream failed');
        expect(hint).toHaveBeenLastCalledWith('paused', undefined, 'deferred_tool');
        expect(analytics.named('ai_response_received')).toHaveLength(0);
        await finish();
      });
    } else {
      if (ending === 'clean EOF') await read();
      else await expect(read()).rejects.toThrow('stream failed');
      expect(analytics.response()).toMatchObject({
        response_status: 'paused',
        tool_call_count: 0,
      });
      await finish();
    }
    const responses = analytics.named('ai_response_received').map((r) => r.properties);
    expect(responses.map((r) => r.response_status)).toEqual(
      borrowed ? ['success'] : ['paused', 'success'],
    );
    expect(new Set(responses.map((r) => r.interaction_id)).size).toBe(1);
    expect(responses.reduce((n, r) => n + Number(r.tool_call_count), 0)).toBe(1);
    expect(responses.at(-1)!.tool_breakdown).toEqual([
      expect.objectContaining({ tool_name: 'lookup', call_count: 1, error_count: 1 }),
    ]);
  });

  it.each(['clean EOF', 'AbortError', 'TimeoutError', 'APIConnectionError', 'Error'])(
    'carries an unfinished caller turn across %s and replay',
    async (ending) => {
      const analytics = setup({
        toolBreakdown: true,
        captureContent: true,
        emitLlmCalls: true,
        limits: null,
      });
      const session = fixture.session;
      const first = [
        { id: 'carry_prompt', type: 'user.message', content: [] },
        {
          id: 'carry_call',
          type: 'span.model_request_end',
          is_error: false,
          model_usage: { input_tokens: 10, output_tokens: 2 },
        },
        { id: 'carry_tool', type: 'agent.tool_use', name: 'bash', input: {} },
        { id: 'carry_start', type: 'span.model_request_start' },
        {
          id: 'carry_text',
          type: 'agent.message',
          content: [{ type: 'text', text: 'carried output' }],
        },
      ];
      async function* source() {
        yield* first;
        if (ending !== 'clean EOF')
          throw Object.assign(new Error('stream failed'), { name: ending });
      }
      await aiInteraction({ userId: 'u' }, async () => {
        const read = async () => {
          for await (const _ of trackSessionEvents(source(), { session }));
        };
        if (ending === 'clean EOF') await read();
        else await expect(read()).rejects.toThrow('stream failed');
        for await (const _ of trackSessionEvents(
          list([
            ...first,
            {
              id: 'carry_result',
              type: 'agent.tool_result',
              tool_use_id: 'carry_tool',
              is_error: true,
            },
            {
              id: 'carry_call_end',
              type: 'span.model_request_end',
              is_error: false,
              model_request_start_id: 'carry_start',
              model_usage: { input_tokens: 5, output_tokens: 1 },
            },
            { id: 'carry_end', type: 'session.status_idle', stop_reason: { type: 'end_turn' } },
          ]),
          { session },
        ));
        expect(inspectSessions().borrowedTurns.size).toBe(0);
      });
      expect(analytics.response()).toMatchObject({
        response_status: 'success',
        llm_call_count: 2,
        tool_call_count: 1,
      });
      expect
        .soft(analytics.response().tool_breakdown)
        .toEqual([expect.objectContaining({ tool_name: 'bash', call_count: 1, error_count: 1 })]);
      expect(analytics.named('ai_llm_response_received').at(-1)!.properties.output_text).toBe(
        'carried output',
      );
    },
  );

  it('cancels a primary-thread interrupt after the cassette thread statuses', async () => {
    const analytics = setup();
    const cassette = readCassette('claude-managed-agents-tools.json');
    const events = cassette.interactions.flatMap(
      (i) => i.response.events?.map((e) => e.payload as Json) ?? [],
    );
    const idle = events.findIndex((e) => e.type === 'session.thread_status_idle');
    const primary = events[idle]!.session_thread_id;
    expect(events[1]!.type).toBe('session.thread_status_running');
    expect(events[1]!.session_thread_id).toBe(primary);
    for await (const _ of trackSessionEvents(
      list([
        ...events.slice(0, idle + 1),
        { id: 'primary_interrupt', type: 'user.interrupt', session_thread_id: primary },
        { id: 'primary_end', type: 'session.status_idle', stop_reason: { type: 'end_turn' } },
      ]),
      { session: fixture.session },
    ));
    expect(analytics.response()).toMatchObject({
      response_status: 'cancelled',
      error_type: 'cancelled',
    });
  });

  it.each([
    ['option', 'context', 'session', 'option'],
    [undefined, 'context', 'session', 'context'],
    [undefined, undefined, 'session', 'session'],
    [undefined, undefined, undefined, undefined],
  ])(
    'resolves conversation IDs in order (%s, %s, %s)',
    async (option, context, sessionId, expected) => {
      const analytics = setup();
      const streams = fixture.scenarios.find((s) => s.name === 'two_turns')!.streams;
      const read = async () => {
        for await (const _ of trackSessionEvents(list(streams[0]!.events!), {
          conversationId: option,
          session: sessionId ? { id: sessionId } : undefined,
          model: fixture.price.model,
        }));
      };
      await aiContext({ conversationId: context }, read);
      const ids = analytics.named('ai_response_received').map((r) => r.properties.conversation_id);
      expect(ids).toHaveLength(2);
      expect(ids[0]).toEqual(expected ?? expect.any(String));
      expect(ids[1]).toBe(ids[0]);
      if (!expected) {
        await read();
        const next = analytics
          .named('ai_response_received')
          .slice(2)
          .map((r) => r.properties.conversation_id);
        expect(next).toHaveLength(2);
        expect(next[0]).not.toBe(ids[0]);
        expect(next[1]).toBe(next[0]);
      }
    },
  );

  it.each([
    ['billing_error', 'rate_limit'],
    ['credential_host_unreachable_error', 'connection_error'],
    ['repository_forbidden_error', 'auth_error'],
  ])('maps session %s to %s', async (kind, errorType) => {
    const analytics = setup();
    for await (const _ of trackSessionEvents(
      list([
        { id: 'mapping_prompt', type: 'user.message', content: [] },
        { id: 'mapping_error', type: 'session.error', error: { type: kind } },
        {
          id: 'mapping_idle',
          type: 'session.status_idle',
          stop_reason: { type: 'retries_exhausted' },
        },
      ]),
      { session: fixture.session },
    ));
    expect(analytics.response()).toMatchObject({ response_status: 'error', error_type: errorType });
  });

  it('reports into the active aiInteraction without ending it', async () => {
    const analytics = setup();
    const events = fixture.scenarios.find((s) => s.name === 'two_turns')!.streams[0]!.events!;
    await aiInteraction({ userId: 'u' }, async () => {
      for await (const _ of trackSessionEvents(list(events), {
        session: { ...fixture.session, id: 'sesn_borrowed' },
      }));
      expect(analytics.names()).toEqual(['ai_user_prompt_created']);
    });
    expect(analytics.response()).toMatchObject({ llm_call_count: 2, response_status: 'success' });
  });

  it('passes events through unchanged, and a failing stream ends the turn as an error', async () => {
    const analytics = setup();
    const events = fixture.scenarios.find((s) => s.name === 'text_turn_capture')!.streams[0]!
      .events!;
    async function* failing() {
      yield* events.slice(0, 3);
      throw Object.assign(new Error('socket hang up'), { name: 'APIConnectionError' });
    }
    const seen: unknown[] = [];
    await expect(async () => {
      for await (const e of trackSessionEvents(failing(), {
        session: { ...fixture.session, id: 'sesn_failing' },
      }))
        seen.push(e);
    }).rejects.toThrow('socket hang up');
    expect(seen).toEqual(events.slice(0, 3));
    expect(analytics.response()).toMatchObject({
      response_status: 'error',
      error_type: 'connection_error',
    });
  });

  it('counts every tool past the call cap', async () => {
    const analytics = setup({ toolBreakdown: true });
    configure({ limits: { maxCallsPerInteraction: 2 } });
    const at = (n: number) => `2026-11-16T10:00:0${String(n)}.000Z`;
    const tools = [0, 1, 2, 3, 4].map((n) => ({
      id: `sevt_cap_tool_${String(n)}`,
      type: 'agent.tool_use',
      name: 'bash',
      input: { command: 'x'.repeat(1000) },
      processed_at: at(2),
    }));
    const events = [
      { id: 'sevt_cap_1', type: 'user.message', content: [], processed_at: at(1) },
      ...tools,
      {
        id: 'sevt_cap_2',
        type: 'session.status_idle',
        stop_reason: { type: 'end_turn' },
        processed_at: at(3),
      },
    ];
    for await (const _ of trackSessionEvents(list(events), { session: { id: 'sesn_cap' } }));
    expect(analytics.response()).toMatchObject({ tool_call_count: 5 });
    configure({ limits: null });
  });

  it('sums calls past the call cap', async () => {
    const analytics = setup();
    configure({ limits: { maxCallsPerInteraction: 2 } });
    const at = '2026-11-16T10:00:01.000Z';
    const calls = [0, 1, 2, 3, 4].map((n) => ({
      id: `sevt_fold_${String(n)}`,
      type: 'span.model_request_end',
      is_error: false,
      model_usage: { input_tokens: 10, output_tokens: 1 },
      processed_at: at,
    }));
    const events = [
      { id: 'sevt_fold_u', type: 'user.message', content: [], processed_at: at },
      ...calls,
      {
        id: 'sevt_fold_i',
        type: 'session.status_idle',
        stop_reason: { type: 'end_turn' },
        processed_at: at,
      },
    ];
    for await (const _ of trackSessionEvents(list(events), { session: { id: 'sesn_fold' } }));
    configure({ limits: null });
    expect(analytics.response()).toMatchObject({
      llm_call_count: 5,
      total_input_tokens: 50,
      total_output_tokens: 5,
    });
  });

  it("tracks nothing inside the SDK's own isolated work", async () => {
    const analytics = setup();
    const events = fixture.scenarios.find((s) => s.name === 'text_turn_capture')!.streams[0]!
      .events!;
    await isolated(async () => {
      for await (const _ of trackSessionEvents(list(events), { session: { id: 'sesn_isolated' } }));
    });
    expect(analytics.events).toHaveLength(0);
  });

  it('closes an unread Anthropic stream on return', async () => {
    setup();
    const abort = vi.fn();
    const source = { controller: { abort }, [Symbol.asyncIterator]: () => list([]) };
    const tracked = trackSessionEvents(source, { session: { id: 'sesn_unread' } });
    await tracked.return?.();
    expect(abort).toHaveBeenCalledOnce();
    expect(await tracked.next()).toEqual({ done: true, value: undefined });
  });

  it('keeps a turn in the answer it opened in, wherever the rest is read', async () => {
    const analytics = setup();
    const events = fixture.scenarios.find((s) => s.name === 'text_turn_capture')!.streams[0]!
      .events!;
    const tracked = trackSessionEvents(list(events), { session: { id: 'sesn_owner' } });
    await tracked.next();
    await tracked.next();
    await aiInteraction({ userId: 'caller' }, async (caller) => {
      for await (const _ of tracked);
      caller.end({ status: 'success' });
    });
    const responses = analytics.named('ai_response_received');
    expect(responses).toHaveLength(2);
    expect(responses.map((r) => r.properties.llm_call_count)).toEqual([1, 0]);
  });

  it('prices each call past the call cap on its own', async () => {
    const analytics = setup();
    configure({ limits: { maxCallsPerInteraction: 2 } });
    registerPrice('claude-long', {
      provider: 'anthropic',
      inputPerMtok: 1,
      outputPerMtok: 1,
      longContext: { thresholdTokens: 200_000, inputPerMtok: 2, outputPerMtok: 2 },
    });
    const at = '2026-11-16T10:00:01.000Z';
    const calls = [0, 1, 2, 3, 4].map((n) => ({
      id: `sevt_long_${String(n)}`,
      type: 'span.model_request_end',
      is_error: false,
      model_usage: { input_tokens: 150_000, output_tokens: 0 },
      processed_at: at,
    }));
    const events = [
      { id: 'sevt_long_u', type: 'user.message', content: [], processed_at: at },
      ...calls,
      {
        id: 'sevt_long_i',
        type: 'session.status_idle',
        stop_reason: { type: 'end_turn' },
        processed_at: at,
      },
    ];
    for await (const _ of trackSessionEvents(list(events), {
      session: { id: 'sesn_long' },
      model: 'claude-long',
    }));
    configure({ limits: null });
    expect(analytics.response()).toMatchObject({ llm_call_count: 5, total_cost_usd: 0.75 });
  });

  it('settles tools recorded past the call cap', async () => {
    const analytics = setup({ toolBreakdown: true });
    configure({ limits: { maxCallsPerInteraction: 2 } });
    const at = (n: number) => `2026-11-16T10:00:0${String(n)}.000Z`;
    const uses = [0, 1, 2].map((n) => ({
      id: `sevt_spill_t${String(n)}`,
      type: 'agent.tool_use',
      name: 'bash',
      input: {},
      processed_at: at(1),
    }));
    const results = [0, 1, 2].map((n) => ({
      id: `sevt_spill_r${String(n)}`,
      type: 'agent.tool_result',
      tool_use_id: `sevt_spill_t${String(n)}`,
      is_error: n === 0,
      processed_at: at(2),
    }));
    const events = [
      { id: 'sevt_spill_u', type: 'user.message', content: [], processed_at: at(1) },
      ...uses,
      ...results,
      {
        id: 'sevt_spill_i',
        type: 'session.status_idle',
        stop_reason: { type: 'end_turn' },
        processed_at: at(3),
      },
    ];
    for await (const _ of trackSessionEvents(list(events), { session: { id: 'sesn_spill' } }));
    configure({ limits: null });
    expect(analytics.response()).toMatchObject({
      tool_call_count: 3,
      tool_breakdown: [expect.objectContaining({ call_count: 3, error_count: 1 })],
    });
  });

  it('keeps a resumed segment read from history to its own latency', async () => {
    const analytics = setup();
    const [first, second] = fixture.scenarios.find(
      (s) => s.name === 'custom_tool_pause_resume',
    )!.streams;
    const session = { id: 'sesn_history', agent: { model: 'claude-haiku-5-5' } };
    vi.useFakeTimers({ toFake: ['Date', 'performance'] });
    try {
      for await (const _ of trackSessionEvents(list(first!.events!), { session }));
      vi.advanceTimersByTime(60_000);
      for await (const _ of trackSessionEvents(list(second!.events!), { session }));
    } finally {
      vi.useRealTimers();
    }
    const final = analytics.named('ai_response_received').at(-1)!.properties;
    // The segment ran 610 ms on the server (01.810 -> 02.420); the rest of the minute was paused.
    expect(final.latency_ms).toBe(610);
    expect(final.total_paused_ms).toBe(60_000 - 610);
  });

  it('waits for the event being read when a hook closes the stream', async () => {
    const analytics = setup();
    configure({ limits: { maxCallsPerInteraction: 2 } });
    const at = (n: number) => `2026-11-16T10:00:0${String(n)}.000Z`;
    const events = [
      { id: 'sevt_hook_u', type: 'user.message', content: [], processed_at: at(0) },
      ...[1, 2, 3].map((n) => ({
        id: `sevt_hook_${String(n)}`,
        type: 'span.model_request_end',
        is_error: false,
        model_usage: { input_tokens: 1, output_tokens: 1 },
        processed_at: at(n),
      })),
    ];
    const tracked = trackSessionEvents(list(events), { session: { id: 'sesn_hook_close' } });
    const track = analytics.track.bind(analytics);
    // The spill at the second call opens the answer: its prompt event's hook stops reading.
    analytics.track = (message) => {
      track(message);
      if (message.event === 'ai_user_prompt_created') void tracked.return?.();
    };
    for await (const _ of tracked);
    configure({ limits: null });
    expect(analytics.named('ai_response_received').map((r) => r.properties)).toEqual([
      expect.objectContaining({ response_status: 'cancelled', llm_call_count: 2 }),
    ]);
  });

  it('leaves the events untracked when an option getter throws', async () => {
    const analytics = setup();
    const events = fixture.scenarios.find((s) => s.name === 'text_turn_capture')!.streams[0]!
      .events!;
    const options = {
      get session(): never {
        throw new Error('getter failed');
      },
    };
    const seen: unknown[] = [];
    for await (const event of trackSessionEvents(list(events), options)) seen.push(event);
    expect(seen).toEqual(events);
    expect(analytics.events).toHaveLength(0);
  });

  it('closes an unread iterable on return and throw', async () => {
    setup();
    const closed: string[] = [];
    const source = (name: string) => ({
      [Symbol.asyncIterator]: () => ({
        next: () => Promise.resolve({ done: true as const, value: undefined }),
        return: () => {
          closed.push(name);
          return Promise.resolve({ done: true as const, value: undefined });
        },
      }),
    });
    const syncSource = {
      [Symbol.iterator]: () => ({
        next: () => ({ done: true as const, value: undefined }),
        return: () => {
          closed.push('sync');
          return { done: true as const, value: undefined };
        },
      }),
    };
    await trackSessionEvents(source('return'), { session: { id: 'sesn_unread_r' } }).return?.();
    await expect(
      trackSessionEvents(source('throw'), { session: { id: 'sesn_unread_t' } }).throw?.(
        new Error('stop'),
      ),
    ).rejects.toThrow('stop');
    await trackSessionEvents(syncSource, { session: { id: 'sesn_unread_s' } }).return?.();
    expect(closed).toEqual(['return', 'throw', 'sync']);
  });

  it('keeps a waiting tool out of a spill so the resumed segment counts it', async () => {
    const analytics = setup({ toolBreakdown: true });
    configure({ limits: { maxCallsPerInteraction: 1 } });
    const [first, second] = fixture.scenarios.find(
      (s) => s.name === 'custom_tool_error_after_resume',
    )!.streams;
    const session = { id: 'sesn_spill_pause', agent: { model: 'claude-haiku-5-5' } };
    for await (const _ of trackSessionEvents(list(first!.events!), { session }));
    for await (const _ of trackSessionEvents(list(second!.events!), { session }));
    configure({ limits: null });
    const responses = analytics.named('ai_response_received').map((r) => r.properties);
    expect(responses.map((r) => r.tool_call_count)).toEqual([0, 1]);
    expect(responses[1]!.tool_breakdown).toEqual([
      expect.objectContaining({ call_count: 1, error_count: 1, duration_ms: 1600 }),
    ]);
  });

  it("keeps a history turn's latency after a spill", async () => {
    const analytics = setup();
    configure({ limits: { maxCallsPerInteraction: 2 } });
    const at = (n: number) => `2026-11-16T10:00:0${String(n)}.000Z`;
    const events = [
      { id: 'sevt_hist_u', type: 'user.message', content: [], processed_at: at(0) },
      ...[1, 2, 3, 4, 5].map((n) => ({
        id: `sevt_hist_${String(n)}`,
        type: 'span.model_request_end',
        is_error: false,
        model_usage: { input_tokens: 1, output_tokens: 1 },
        processed_at: at(n),
      })),
      {
        id: 'sevt_hist_i',
        type: 'session.status_idle',
        stop_reason: { type: 'end_turn' },
        processed_at: at(6),
      },
    ];
    for await (const _ of trackSessionEvents(list(events), { session: { id: 'sesn_hist_spill' } }));
    configure({ limits: null });
    const latency = analytics.response().latency_ms as number;
    expect(latency).toBeGreaterThanOrEqual(5990);
    expect(latency).toBeLessThan(6500);
  });

  it("keeps a resumed history segment's latency after a spill", async () => {
    const analytics = setup();
    configure({ limits: { maxCallsPerInteraction: 1 } });
    const [first, second] = fixture.scenarios.find(
      (s) => s.name === 'custom_tool_pause_resume',
    )!.streams;
    const session = { id: 'sesn_hist_resume_spill', agent: { model: 'claude-haiku-5-5' } };
    vi.useFakeTimers({ toFake: ['Date', 'performance'] });
    try {
      for await (const _ of trackSessionEvents(list(first!.events!), { session }));
      vi.advanceTimersByTime(60_000);
      for await (const _ of trackSessionEvents(list(second!.events!), { session }));
    } finally {
      vi.useRealTimers();
      configure({ limits: null });
    }
    const final = analytics.named('ai_response_received').at(-1)!.properties;
    expect([final.latency_ms, final.total_paused_ms]).toEqual([610, 60_000 - 610]);
  });

  it("ends a turn the app's own exception stopped as app_error", async () => {
    const analytics = setup();
    const events = fixture.scenarios.find((s) => s.name === 'text_turn_capture')!.streams[0]!
      .events!;
    async function* failing() {
      yield* events.slice(0, 3);
      throw new Error('boom');
    }
    await expect(async () => {
      for await (const _ of trackSessionEvents(failing(), { session: { id: 'sesn_app_error' } }));
    }).rejects.toThrow('boom');
    expect(analytics.response()).toMatchObject({
      response_status: 'error',
      error_type: 'app_error',
    });
  });

  it('keeps a turn in the AI context it opened in, wherever the rest is read', async () => {
    setup();
    const clientA = checkedClient();
    const clientB = checkedClient();
    const events = fixture.scenarios.find((s) => s.name === 'text_turn_capture')!.streams[0]!
      .events!;
    const tracked = trackSessionEvents(list(events), { session: { id: 'sesn_context' } });
    await aiContext({ userId: 'a', analytics: clientA }, async () => {
      await tracked.next();
      await tracked.next();
    });
    await aiContext({ userId: 'b', analytics: clientB }, async () => {
      for await (const _ of tracked);
    });
    expect(clientA.names()).toEqual(['ai_user_prompt_created', 'ai_response_received']);
    expect(clientA.events.map((e) => e.userId)).toEqual(['a', 'a']);
    expect(clientB.events).toEqual([]);
  });

  it("records a borrowed answer's work as it arrives, so the caller's pause holds it", async () => {
    const analytics = setup({ toolBreakdown: true });
    const source = fixture.scenarios.find((s) => s.name === 'custom_tool_pause_resume')!.streams[0]!
      .events!;
    // running, user, request start, request end, tool use: the idle is never read.
    const tracked = trackSessionEvents(list(source.slice(0, 5)), {
      session: { ...fixture.session, id: 'sesn_borrowed_pause' },
    });
    let snapshot: PausedInteraction | undefined;
    await aiInteraction({ userId: 'u' }, async (interaction) => {
      for (let i = 0; i < 5; i++) await tracked.next();
      snapshot = interaction.pause();
      await tracked.return?.();
    });
    const paused = analytics.named('ai_response_received').map((r) => r.properties);
    expect(paused).toHaveLength(1);
    // The custom tool waits on the app: it counts in the segment that resumes the pause.
    expect(paused[0]).toMatchObject({
      response_status: 'paused',
      llm_call_count: 1,
      tool_call_count: 0,
      total_input_tokens: 30,
      total_output_tokens: 8,
    });
    // The paused segment holds the call; restoring the snapshot counts nothing twice.
    expect(snapshot).toMatchObject({ pause_count: 1 });
    await aiInteraction({ resume: snapshot! }, async (resumed) => {
      resumed.end({ status: 'success' });
    });
    expect(analytics.named('ai_response_received').at(-1)!.properties).toMatchObject({
      llm_call_count: 0,
      tool_call_count: 1,
      total_input_tokens: 0,
    });
  });

  it('gives a tool the permission policy refused no duration, and a spilled denial its wait', async () => {
    const analytics = setup({ toolBreakdown: true });
    const [first, second] = fixture.scenarios.find((s) => s.name === 'denied_after_wait')!.streams;
    configure({ limits: { maxCallsPerInteraction: 1 } });
    const session = { id: 'sesn_denied_spill', agent: { model: 'claude-haiku-5-5' } };
    for await (const _ of trackSessionEvents(list(first!.events!), { session }));
    for await (const _ of trackSessionEvents(list(second!.events!), { session }));
    configure({ limits: null });
    const [, last] = analytics.named('ai_response_received').map((r) => r.properties);
    expect(last!.tool_breakdown).toEqual([
      expect.objectContaining({ error_types: { denied: 1 }, duration_ms: 10_000 }),
    ]);
  });

  it('gives a tool the permission policy refused up front no duration', async () => {
    const analytics = setup({ toolBreakdown: true });
    const base = Date.parse('2026-11-16T10:00:00Z');
    const at = (ms: number) => new Date(base + ms).toISOString();
    const events = [
      { id: 'e1', type: 'session.status_running', processed_at: at(0) },
      { id: 'e2', type: 'user.message', processed_at: at(100), content: [] },
      {
        id: 'e3',
        type: 'agent.tool_use',
        processed_at: at(200),
        name: 'bash',
        evaluated_permission: 'deny',
      },
      {
        id: 'e4',
        type: 'session.status_idle',
        processed_at: at(900),
        stop_reason: { type: 'end_turn' },
      },
    ];
    for await (const _ of trackSessionEvents(list(events), { session: { id: 'sesn_refused' } }));
    expect(analytics.response().tool_breakdown).toEqual([
      { tool_name: 'bash', call_count: 1, error_count: 1, error_types: { denied: 1 } },
    ]);
  });

  it('aborts a pending Anthropic read on return and throw', async () => {
    setup();
    for (const stop of ['return', 'throw'] as const) {
      const controller = new AbortController();
      // An SDK stream's generator, waiting for its next SSE event.
      async function* waiting(): AsyncGenerator {
        yield await new Promise((_, reject) => {
          controller.signal.addEventListener('abort', () => reject(new Error('aborted')));
        });
      }
      const iterator = waiting();
      const source = { controller, [Symbol.asyncIterator]: () => iterator };
      const tracked = trackSessionEvents(source, { session: { id: `sesn_pending_${stop}` } });
      const read = tracked.next().catch(() => 'rejected');
      if (stop === 'return') await tracked.return?.();
      else await expect(tracked.throw?.(new Error('stop'))).rejects.toThrow('stop');
      expect(controller.signal.aborted).toBe(true);
      expect(await read).toBe('rejected');
    }
  });

  it('settles tools across a reconnect in the same caller interaction', async () => {
    const analytics = setup({ toolBreakdown: true });
    const [first, second] = fixture.scenarios.find(
      (s) => s.name === 'custom_tool_error_after_resume',
    )!.streams;
    const session = { id: 'sesn_borrowed_reconnect', agent: { model: 'claude-haiku-5-5' } };
    await aiInteraction({ userId: 'u' }, async (caller) => {
      for await (const _ of trackSessionEvents(list(first!.events!), { session }));
      for await (const _ of trackSessionEvents(list(second!.events!), { session }));
      caller.end({ status: 'success' });
    });
    expect(analytics.response().tool_breakdown).toEqual([
      expect.objectContaining({ call_count: 1, error_count: 1, duration_ms: 1600 }),
    ]);
  });

  it('opens no answer for a read that resolves after close', async () => {
    const analytics = setup();
    configure({ limits: { maxCallsPerInteraction: 1 } });
    let release: () => void = () => undefined;
    const gate = new Promise<void>((resolve) => (release = resolve));
    async function* source() {
      yield { id: 'sevt_late_u', type: 'user.message', content: [] };
      await gate;
      yield {
        id: 'sevt_late_c',
        type: 'span.model_request_end',
        is_error: false,
        model_usage: { input_tokens: 1, output_tokens: 1 },
      };
    }
    const tracked = trackSessionEvents(source(), { session: { id: 'sesn_late_read' } });
    await tracked.next();
    const pending = tracked.next();
    const closing = tracked.return?.();
    release();
    await pending;
    await closing;
    configure({ limits: null });
    expect(analytics.events.map((e) => e.event)).toEqual([
      'ai_user_prompt_created',
      'ai_response_received',
    ]);
  });

  it('ends a turn a stream timeout stopped with the timeout status', async () => {
    const analytics = setup();
    const events = fixture.scenarios.find((s) => s.name === 'text_turn_capture')!.streams[0]!
      .events!;
    async function* timingOut() {
      yield* events.slice(0, 3);
      throw new Anthropic.APIConnectionTimeoutError();
    }
    await expect(async () => {
      for await (const _ of trackSessionEvents(timingOut(), { session: { id: 'sesn_timeout' } }));
    }).rejects.toThrow();
    expect(analytics.response()).toMatchObject({
      response_status: 'timeout',
      error_type: 'timeout',
    });
  });

  it('backdates a segment restored from a snapshot like one resumed in process', async () => {
    const analytics = setup();
    vi.useFakeTimers({ toFake: ['Date', 'performance'] });
    try {
      const first = startInteraction({ userId: 'u' });
      const snapshot = JSON.parse(JSON.stringify(first.pause()));
      vi.advanceTimersByTime(60_000);
      const restored = startInteraction({ userId: 'u', resume: snapshot });
      restored.backdate(Date.now() - 10_000);
      restored.end({ status: 'success' });
    } finally {
      vi.useRealTimers();
    }
    const final = analytics.named('ai_response_received').at(-1)!.properties;
    expect([final.latency_ms, final.total_paused_ms]).toEqual([10_000, 50_000]);
  });

  it('keeps at most limits.maxMapEntries event IDs for the whole process', async () => {
    const events = fixture.scenarios.find((s) => s.name === 'text_turn_capture')!.streams[0]!
      .events!;
    // One session's events fit; a second session's push the first one's oldest out.
    const analytics = setup({ limits: { maxMapEntries: events.length + 2 } });
    const read = async (id: string) => {
      for await (const _ of trackSessionEvents(list(events), { session: { id } }));
    };
    await read('sesn_ids_a');
    await read('sesn_ids_b');
    await read('sesn_ids_a');
    expect(analytics.named('ai_response_received')).toHaveLength(3);
  });

  it('ends a turn whose stream ended after a terminal session.error as that error', async () => {
    const analytics = setup();
    const [first, second] = fixture.scenarios.find((s) => s.name === 'paused_then_error')!.streams;
    const terminal = second!.events!.filter((e) => e.type === 'session.error');
    // Fresh: the error ends the stream mid-turn. Resumed: a paused session's later stream.
    const fresh = [...first!.events!.slice(0, 2), ...terminal];
    for await (const _ of trackSessionEvents(list(fresh), { session: { id: 'sesn_eof_fresh' } }));
    const session = { id: 'sesn_eof_resumed' };
    for await (const _ of trackSessionEvents(list(first!.events!), { session }));
    for await (const _ of trackSessionEvents(list(terminal), { session }));
    const ends = analytics
      .named('ai_response_received')
      .map((r) => [r.properties.response_status, r.properties.error_type]);
    expect(ends).toEqual([
      ['error', 'connection_error'],
      ['paused', undefined],
      ['error', 'connection_error'],
    ]);
  });

  it('closes the source when its controller getter throws', async () => {
    setup();
    let closed = 0;
    const source = {
      get controller(): never {
        throw new Error('getter failed');
      },
      [Symbol.asyncIterator]: () => ({
        next: () => Promise.resolve({ done: true as const, value: undefined }),
        return: () => {
          closed++;
          return Promise.resolve({ done: true as const, value: undefined });
        },
      }),
    };
    await trackSessionEvents(source, { session: { id: 'sesn_getter_r' } }).return?.();
    const read = trackSessionEvents(source, { session: { id: 'sesn_getter_t' } });
    await expect(read.throw?.(new Error('stop'))).rejects.toThrow('stop');
    expect(closed).toBe(2);
  });

  it("keeps a history turn's latency when the reader falls behind after a spill", async () => {
    const analytics = setup();
    configure({ limits: { maxCallsPerInteraction: 1 } });
    const at = (n: number) => `2026-11-16T10:00:0${String(n)}.000Z`;
    vi.useFakeTimers({ toFake: ['Date', 'performance'] });
    async function* stalled() {
      yield { id: 'sevt_stall_u', type: 'user.message', content: [], processed_at: at(0) };
      yield {
        id: 'sevt_stall_c',
        type: 'span.model_request_end',
        is_error: false,
        model_usage: { input_tokens: 1, output_tokens: 1 },
        processed_at: at(1),
      };
      vi.advanceTimersByTime(60_000); // the app reads the rest a minute later
      yield {
        id: 'sevt_stall_i',
        type: 'session.status_idle',
        stop_reason: { type: 'end_turn' },
        processed_at: at(2),
      };
    }
    try {
      for await (const _ of trackSessionEvents(stalled(), { session: { id: 'sesn_stall' } }));
    } finally {
      vi.useRealTimers();
      configure({ limits: null });
    }
    expect(analytics.response().latency_ms).toBe(2000);
  });

  it('closes the source on return and throw after it ended or failed', async () => {
    setup();
    const closed: string[] = [];
    const source = (name: string, fail: boolean) => ({
      [Symbol.asyncIterator]: () => ({
        next: () =>
          fail
            ? Promise.reject(new Error('read failed'))
            : Promise.resolve({ done: true as const, value: undefined }),
        return: () => {
          closed.push(name);
          return Promise.resolve({ done: true as const, value: undefined });
        },
      }),
    });
    const ended = trackSessionEvents(source('ended', false), { session: { id: 'sesn_eof_r' } });
    await ended.next();
    await ended.return?.();
    await ended.return?.();
    const failed = trackSessionEvents(source('failed', true), { session: { id: 'sesn_fail_t' } });
    await expect(failed.next()).rejects.toThrow('read failed');
    await expect(failed.throw?.(new Error('stop'))).rejects.toThrow('stop');
    expect(closed).toEqual(['ended', 'failed']);
  });

  it('closes an unread source when its abort() throws', async () => {
    setup();
    let closed = 0;
    const source = {
      controller: {
        abort: () => {
          throw new Error('abort failed');
        },
      },
      [Symbol.asyncIterator]: () => ({
        next: () => Promise.resolve({ done: true as const, value: undefined }),
        return: () => {
          closed++;
          return Promise.resolve({ done: true as const, value: undefined });
        },
      }),
    };
    await trackSessionEvents(source, { session: { id: 'sesn_abort_r' } }).return?.();
    await expect(
      trackSessionEvents(source, { session: { id: 'sesn_abort_t' } }).throw?.(new Error('stop')),
    ).rejects.toThrow('stop');
    expect(closed).toBe(2);
  });

  it('knows a subagent thread from its cross-posted events alone', async () => {
    const analytics = setup();
    const at = '2026-11-16T10:00:01.000Z';
    const turn = [
      { id: 'sevt_kid_u', type: 'user.message', content: [], processed_at: at },
      {
        id: 'sevt_kid_s',
        type: 'agent.thinking',
        session_thread_id: 'sthr_kid',
        processed_at: at,
      },
      { id: 'sevt_kid_x', type: 'user.interrupt', session_thread_id: 'sthr_kid', processed_at: at },
      {
        id: 'sevt_kid_i',
        type: 'session.status_idle',
        stop_reason: { type: 'end_turn' },
        processed_at: at,
      },
    ];
    // A subagent's custom tool, answered without naming its thread, after the turn ended.
    const after = [
      {
        id: 'ctu_kid',
        type: 'agent.custom_tool_use',
        name: 'lookup',
        input: {},
        session_thread_id: 'sthr_kid',
        processed_at: at,
      },
      {
        id: 'sevt_kid_a',
        type: 'user.custom_tool_result',
        custom_tool_use_id: 'ctu_kid',
        content: [],
        processed_at: at,
      },
    ];
    const session = { id: 'sesn_kid' };
    for await (const _ of trackSessionEvents(list(turn), { session }));
    for await (const _ of trackSessionEvents(list(after), { session }));
    expect(
      analytics.named('ai_response_received').map((r) => r.properties.response_status),
    ).toEqual(['success']);
  });

  it('opens no second answer when the caller ends its interaction mid-turn', async () => {
    const analytics = setup();
    const at = '2026-11-16T10:00:01.000Z';
    const events = [
      { id: 'sevt_end_u', type: 'user.message', content: [], processed_at: at },
      {
        id: 'sevt_end_c',
        type: 'span.model_request_end',
        is_error: false,
        model_usage: { input_tokens: 1, output_tokens: 1 },
        processed_at: at,
      },
      {
        id: 'sevt_end_i',
        type: 'session.status_idle',
        stop_reason: { type: 'end_turn' },
        processed_at: at,
      },
    ];
    const tracked = trackSessionEvents(list(events), { session: { id: 'sesn_caller_end' } });
    await aiInteraction({ userId: 'u' }, async (caller) => {
      await tracked.next();
      caller.end({ status: 'success' });
    });
    for await (const _ of tracked);
    const responses = analytics.named('ai_response_received');
    expect(responses).toHaveLength(1);
    expect(responses[0]!.properties.llm_call_count).toBe(0);
  });

  it("reads each iterator result once and classifies a throwing getter as the app's error", async () => {
    const analytics = setup();
    const at = '2026-11-16T10:00:01.000Z';
    let reads = 0;
    const changing = {
      [Symbol.asyncIterator]: () => ({
        next: () =>
          Promise.resolve({
            done: false,
            get value() {
              reads++;
              return {
                id: `sevt_get_${String(reads)}`,
                type: 'user.message',
                content: [],
                processed_at: at,
              };
            },
          }),
      }),
    };
    const tracked = trackSessionEvents(changing, { session: { id: 'sesn_getter_value' } });
    const { value } = await tracked.next();
    await tracked.return?.();
    expect([reads, (value as { id: string }).id]).toEqual([1, 'sevt_get_1']);
    let calls = 0;
    const throwing = {
      [Symbol.asyncIterator]: () => ({
        next: () => {
          calls++;
          if (calls === 1)
            return Promise.resolve({
              done: false,
              value: { id: 'sevt_get_u', type: 'user.message', content: [], processed_at: at },
            });
          return Promise.resolve({
            get done(): boolean {
              throw new Error('done failed');
            },
            value: undefined,
          });
        },
      }),
    };
    await expect(async () => {
      for await (const _ of trackSessionEvents(throwing, { session: { id: 'sesn_getter_done' } }));
    }).rejects.toThrow('done failed');
    expect(analytics.named('ai_response_received').at(-1)!.properties).toMatchObject({
      response_status: 'error',
      error_type: 'app_error',
    });
  });

  it('never reads the value of a finished read', async () => {
    setup();
    const source = {
      [Symbol.asyncIterator]: () => ({
        next: () =>
          Promise.resolve({
            done: true as const,
            get value(): undefined {
              throw new Error('terminal value read');
            },
          }),
      }),
    };
    for await (const _ of trackSessionEvents(source, { session: { id: 'sesn_terminal_value' } }));
  });

  it('ends the turn of a running session whose stream stops before any other event', async () => {
    const analytics = setup();
    const at = '2026-11-16T10:00:01.000Z';
    const running = [{ id: 'sevt_only_running', type: 'session.status_running', processed_at: at }];
    for await (const _ of trackSessionEvents(list(running), { session: { id: 'sesn_only_eof' } }));
    const closing = trackSessionEvents(list([{ ...running[0]!, id: 'sevt_only_r2' }]), {
      session: { id: 'sesn_only_throw' },
    });
    await closing.next();
    await expect(closing.throw?.(new Error('stop'))).rejects.toThrow('stop');
    expect(
      analytics
        .named('ai_response_received')
        .map((r) => [r.properties.response_status, r.properties.error_type]),
    ).toEqual([
      ['cancelled', 'cancelled'],
      ['error', 'app_error'],
    ]);
  });

  it('keeps primary_model when the caller pauses right after a grader cycle', async () => {
    const analytics = setup();
    const events = fixture.scenarios.find((s) => s.name === 'grader_then_failed_call')!.streams[0]!
      .events!;
    const beforeIdle = events.filter((e) => e.type !== 'session.status_idle');
    await aiInteraction({ userId: 'u' }, async (caller) => {
      for await (const _ of trackSessionEvents(list(beforeIdle), {
        session: { id: 'sesn_grader_pause', agent: { model: 'claude-haiku-5-5' } },
      }));
      caller.pause();
    });
    expect(analytics.response()).toMatchObject({
      response_status: 'paused',
      llm_call_count: 3,
      primary_model: 'claude-haiku-5-5',
    });
  });

  it("ends a turn whose source rejected with undefined as the app's error", async () => {
    const analytics = setup();
    const at = '2026-11-16T10:00:01.000Z';
    async function* failing() {
      yield { id: 'sevt_undef_u', type: 'user.message', content: [], processed_at: at };
      // eslint-disable-next-line @typescript-eslint/only-throw-error -- the case under test
      throw undefined;
    }
    let caught = false;
    try {
      for await (const _ of trackSessionEvents(failing(), { session: { id: 'sesn_undefined' } }));
    } catch {
      caught = true;
    }
    expect(caught).toBe(true);
    expect(analytics.response()).toMatchObject({
      response_status: 'error',
      error_type: 'app_error',
    });
  });

  it('keeps a turn in the AI context its session.status_running was read in', async () => {
    setup();
    const clientA = checkedClient();
    const clientB = checkedClient();
    const events = fixture.scenarios.find((s) => s.name === 'text_turn_capture')!.streams[0]!
      .events!;
    expect(events[0]!.type).toBe('session.status_running');
    const tracked = trackSessionEvents(list(events), { session: { id: 'sesn_running_owner' } });
    await aiContext({ userId: 'a', analytics: clientA }, async () => {
      await tracked.next();
    });
    await aiContext({ userId: 'b', analytics: clientB }, async () => {
      for await (const _ of tracked);
    });
    expect(clientA.names()).toEqual(['ai_user_prompt_created', 'ai_response_received']);
    expect(clientB.events).toEqual([]);
  });

  it('reads a source whose async iterator method is nullish as a sync iterable', async () => {
    setup();
    let closed = 0;
    const sync = (n: number) => ({
      [Symbol.asyncIterator]: n === 0 ? undefined : null,
      [Symbol.iterator]: () => ({
        next: () => ({ done: true as const, value: undefined }),
        return: () => {
          closed++;
          return { done: true as const, value: undefined };
        },
      }),
    });
    for await (const _ of trackSessionEvents(sync(0) as unknown as Iterable<unknown>, {
      session: { id: 'sesn_nullish_read' },
    }));
    await trackSessionEvents(sync(1) as unknown as Iterable<unknown>, {
      session: { id: 'sesn_nullish_close' },
    }).return?.();
    expect(closed).toBe(1);
  });

  it('treats any truthy done as finished and passes next() arguments on', async () => {
    setup();
    const truthy = {
      [Symbol.asyncIterator]: () => ({
        next: () =>
          Promise.resolve({
            done: 1 as unknown as true,
            get value(): undefined {
              throw new Error('finished value read');
            },
          }),
      }),
    };
    for await (const _ of trackSessionEvents(truthy, { session: { id: 'sesn_truthy_done' } }));
    function* echo(): Generator<unknown, void, unknown> {
      const answer = yield 'question';
      yield answer;
    }
    const tracked = trackSessionEvents(echo(), { session: { id: 'sesn_next_arg' } });
    await tracked.next();
    expect((await tracked.next('answer')).value).toBe('answer');
  });

  it('reads a tool result as the Anthropic wrapper does, vendor failures included', async () => {
    const analytics = setup({ toolBreakdown: true });
    const at = '2026-11-16T10:00:01.000Z';
    const failure = [{ type: 'text', text: '{"successful":false,"temperature":21}' }];
    const events = [
      { id: 'sevt_vendor_u', type: 'user.message', content: [], processed_at: at },
      { id: 'sevt_vendor_t', type: 'agent.tool_use', name: 'weather', input: {}, processed_at: at },
      {
        id: 'sevt_vendor_r',
        type: 'agent.tool_result',
        tool_use_id: 'sevt_vendor_t',
        is_error: false,
        content: failure,
        processed_at: at,
      },
      {
        id: 'sevt_vendor_i',
        type: 'session.status_idle',
        stop_reason: { type: 'end_turn' },
        processed_at: at,
      },
    ];
    for await (const _ of trackSessionEvents(list(events), { session: { id: 'sesn_vendor' } }));
    expect(analytics.response().tool_breakdown).toEqual([
      expect.objectContaining({ tool_name: 'weather', call_count: 1, error_count: 1 }),
    ]);
  });

  it('awaits the promised values of a sync source, as for await does', async () => {
    const analytics = setup();
    const at = '2026-11-16T10:00:01.000Z';
    const user = { id: 'sevt_promised_u', type: 'user.message', content: [], processed_at: at };
    function* promised() {
      yield Promise.resolve(user);
      yield Promise.reject(new Error('promised failure'));
    }
    const seen: unknown[] = [];
    await expect(async () => {
      for await (const event of trackSessionEvents(promised(), {
        session: { id: 'sesn_promised' },
      }))
        seen.push(event);
    }).rejects.toThrow('promised failure');
    expect(seen).toEqual([user]);
    expect(analytics.response()).toMatchObject({
      response_status: 'error',
      error_type: 'app_error',
    });
  });

  it('fails as for await does when the source returns a result that is not an object', async () => {
    const analytics = setup();
    const at = '2026-11-16T10:00:01.000Z';
    let calls = 0;
    const source = {
      [Symbol.asyncIterator]: () => ({
        next: () =>
          Promise.resolve(
            calls++ === 0
              ? {
                  done: false,
                  value: { id: 'sevt_prim_u', type: 'user.message', content: [], processed_at: at },
                }
              : (42 as unknown as IteratorResult<unknown>),
          ),
      }),
    };
    await expect(async () => {
      for await (const _ of trackSessionEvents(source, { session: { id: 'sesn_primitive' } }));
    }).rejects.toThrow(TypeError);
    expect(analytics.response()).toMatchObject({
      response_status: 'error',
      error_type: 'app_error',
    });
  });

  it('closes a sync generator when its promised value rejects', async () => {
    setup();
    let closed = 0;
    function* rejecting() {
      try {
        yield Promise.reject(new Error('rejected value'));
      } finally {
        closed++;
      }
    }
    await expect(async () => {
      for await (const _ of trackSessionEvents(rejecting(), {
        session: { id: 'sesn_reject_close' },
      }));
    }).rejects.toThrow('rejected value');
    expect(closed).toBe(1);
  });

  it("passes the source's cleanup failure to the caller", async () => {
    setup();
    const failing = (kind: 'sync' | 'async') => {
      const iterator = {
        next: () => ({
          done: false,
          value: { id: `sevt_cleanup_${kind}`, type: 'session.status_running' },
        }),
        return: () => {
          throw new Error(`customer cleanup failed (${kind})`);
        },
      };
      return kind === 'sync'
        ? { [Symbol.iterator]: () => iterator }
        : {
            [Symbol.asyncIterator]: () => ({
              ...iterator,
              next: () => Promise.resolve(iterator.next()),
            }),
          };
    };
    for (const kind of ['sync', 'async'] as const) {
      const tracked = trackSessionEvents(failing(kind) as Iterable<unknown>, {
        session: { id: `sesn_cleanup_${kind}` },
      });
      await tracked.next();
      await expect(tracked.return?.()).rejects.toThrow(`customer cleanup failed (${kind})`);
    }
  });

  it('reads the source iterator next method once, as for await does', async () => {
    setup();
    let reads = 0;
    let calls = 0;
    const iterator = {
      get next() {
        reads++;
        return () =>
          Promise.resolve(
            calls++ < 2
              ? {
                  done: false,
                  value: { id: `sevt_next_${String(calls)}`, type: 'session.status_running' },
                }
              : { done: true, value: undefined },
          );
      },
    };
    const source = { [Symbol.asyncIterator]: () => iterator };
    for await (const _ of trackSessionEvents(source, { session: { id: 'sesn_next_once' } }));
    expect(reads).toBe(1);
  });

  it('passes the return() argument to the source and returns its result', async () => {
    setup();
    const received: unknown[][] = [];
    const source = {
      [Symbol.asyncIterator]: () => ({
        next: () => Promise.resolve({ done: true as const, value: undefined }),
        return: (...args: unknown[]) => {
          received.push(args);
          return Promise.resolve({ done: true as const, value: args[0] });
        },
      }),
    };
    const tracked = trackSessionEvents(source, { session: { id: 'sesn_return_arg' } });
    expect(await tracked.return?.('stop-token')).toEqual({ done: true, value: 'stop-token' });
    expect(received).toEqual([['stop-token']]);
  });

  it('keeps the capture policy a turn opened with when the caller changes it', async () => {
    const analytics = setup();
    const events = fixture.scenarios.find((s) => s.name === 'text_turn_capture')!.streams[0]!
      .events!;
    const policy: { default: boolean } = { default: false };
    const tracked = trackSessionEvents(list(events), {
      session: { id: 'sesn_policy_frozen' },
      captureContent: policy,
    });
    await tracked.next();
    await tracked.next(); // the user.message opens the turn
    policy.default = true;
    for await (const _ of tracked);
    const json = JSON.stringify(analytics.events);
    expect(analytics.named('ai_response_received')).toHaveLength(1);
    expect(json).not.toContain('prompt_text');
    expect(json).not.toContain('response_text');
  });

  it('carries a tool the session waits on across the pause, built-in tools too', async () => {
    const analytics = setup({ toolBreakdown: true });
    const at = (ms: number) => new Date(Date.parse('2026-11-16T10:00:00.000Z') + ms).toISOString();
    const first = [
      { id: 'sevt_wait_u', type: 'user.message', content: [], processed_at: at(0) },
      {
        id: 'sevt_wait_t',
        type: 'agent.tool_use',
        name: 'bash',
        input: {},
        evaluated_permission: 'allow',
        processed_at: at(100),
      },
      {
        id: 'sevt_wait_i',
        type: 'session.status_idle',
        stop_reason: { type: 'requires_action', event_ids: ['sevt_wait_t'] },
        processed_at: at(200),
      },
    ];
    const second = [
      {
        id: 'sevt_wait_r',
        type: 'user.tool_result',
        tool_use_id: 'sevt_wait_t',
        is_error: true,
        processed_at: at(2100),
      },
      {
        id: 'sevt_wait_e',
        type: 'session.status_idle',
        stop_reason: { type: 'end_turn' },
        processed_at: at(2200),
      },
    ];
    const session = { id: 'sesn_wait_builtin' };
    for await (const _ of trackSessionEvents(list(first), { session }));
    for await (const _ of trackSessionEvents(list(second), { session }));
    const responses = analytics.named('ai_response_received').map((r) => r.properties);
    expect(responses.map((r) => r.tool_call_count)).toEqual([0, 1]);
    expect(responses[1]!.tool_breakdown).toEqual([
      expect.objectContaining({
        tool_name: 'bash',
        call_count: 1,
        error_count: 1,
        duration_ms: 2000,
      }),
    ]);
  });

  it("keeps a resumed segment's latency when history is read back to back", async () => {
    const analytics = setup();
    const [first, second] = fixture.scenarios.find(
      (s) => s.name === 'custom_tool_pause_resume',
    )!.streams;
    const session = { id: 'sesn_back_to_back', agent: { model: 'claude-haiku-5-5' } };
    for await (const _ of trackSessionEvents(list(first!.events!), { session }));
    for await (const _ of trackSessionEvents(list(second!.events!), { session }));
    const final = analytics.named('ai_response_received').at(-1)!.properties;
    // The resumed segment ran 610 ms on the server; the pause between the reads was ~0.
    expect(final.latency_ms).toBeGreaterThanOrEqual(605);
    expect(final.latency_ms).toBeLessThan(1000);
    expect(final.total_paused_ms).toBeGreaterThanOrEqual(0);
  });

  it("keeps a tool's outcome across the caller's own pause and resume", async () => {
    const analytics = setup({ toolBreakdown: true });
    const at = (ms: number) => new Date(Date.parse('2026-11-16T10:00:00.000Z') + ms).toISOString();
    const first = [
      { id: 'sevt_cp_u', type: 'user.message', content: [], processed_at: at(0) },
      {
        id: 'sevt_cp_t',
        type: 'agent.custom_tool_use',
        name: 'lookup',
        input: {},
        processed_at: at(100),
      },
      {
        id: 'sevt_cp_i',
        type: 'session.status_idle',
        stop_reason: { type: 'requires_action', event_ids: ['sevt_cp_t'] },
        processed_at: at(200),
      },
    ];
    const second = [
      {
        id: 'sevt_cp_r',
        type: 'user.custom_tool_result',
        custom_tool_use_id: 'sevt_cp_t',
        is_error: true,
        content: [],
        processed_at: at(2100),
      },
      {
        id: 'sevt_cp_e',
        type: 'session.status_idle',
        stop_reason: { type: 'end_turn' },
        processed_at: at(2200),
      },
    ];
    const session = { id: 'sesn_caller_pause' };
    await aiInteraction({ userId: 'u' }, async (caller) => {
      for await (const _ of trackSessionEvents(list(first), { session }));
      caller.pause();
      caller.resume();
      for await (const _ of trackSessionEvents(list(second), { session }));
      caller.end({ status: 'success' });
    });
    const final = analytics.named('ai_response_received').at(-1)!.properties;
    expect(final.tool_breakdown).toEqual([
      expect.objectContaining({
        tool_name: 'lookup',
        call_count: 1,
        error_count: 1,
        duration_ms: 2000,
      }),
    ]);
  });

  it('keeps the capture policy in force when the turn started, also global defaults', async () => {
    const analytics = setup();
    const at = (n: number) => `2026-11-16T10:00:0${String(n)}.000Z`;
    const turn = (prefix: string) => [
      { id: `${prefix}_r`, type: 'session.status_running', processed_at: at(0) },
      {
        id: `${prefix}_u`,
        type: 'user.message',
        content: [{ type: 'text', text: 'customer-secret' }],
        processed_at: at(1),
      },
      {
        id: `${prefix}_a`,
        type: 'agent.message',
        content: [{ type: 'text', text: 'answer-secret' }],
        processed_at: at(2),
      },
      {
        id: `${prefix}_i`,
        type: 'session.status_idle',
        stop_reason: { type: 'end_turn' },
        processed_at: at(3),
      },
    ];
    // The caller's policy object changes after the running event started the turn.
    const policy: { default: boolean } = { default: false };
    const byOption = trackSessionEvents(list(turn('sevt_pol')), {
      session: { id: 'sesn_policy_running' },
      captureContent: policy,
    });
    await byOption.next();
    policy.default = true;
    for await (const _ of byOption);
    // The global setting changes after the prompt opened the turn.
    const byConfig = trackSessionEvents(list(turn('sevt_cfg')), {
      session: { id: 'sesn_policy_global' },
    });
    await byConfig.next();
    await byConfig.next();
    configure({ captureContent: true });
    for await (const _ of byConfig);
    configure({ captureContent: false });
    const json = JSON.stringify(analytics.events);
    expect(analytics.named('ai_response_received')).toHaveLength(2);
    expect(json).not.toContain('customer-secret');
    expect(json).not.toContain('answer-secret');
  });

  it.each([1, 2])(
    'carries a built-in tool a pause names after the call cap (cap %i)',
    async (cap) => {
      const analytics = setup({ toolBreakdown: true });
      configure({ limits: { maxCallsPerInteraction: cap } });
      const at = (ms: number) =>
        new Date(Date.parse('2026-11-16T10:00:00.000Z') + ms).toISOString();
      const first = [
        { id: 'sevt_cap_u', type: 'user.message', content: [], processed_at: at(0) },
        {
          id: 'sevt_cap_c',
          type: 'span.model_request_end',
          is_error: false,
          model_usage: { input_tokens: 1, output_tokens: 1 },
          processed_at: at(50),
        },
        {
          id: 'sevt_cap_t',
          type: 'agent.tool_use',
          name: 'bash',
          input: {},
          evaluated_permission: 'allow',
          processed_at: at(100),
        },
        {
          id: 'sevt_cap_i',
          type: 'session.status_idle',
          stop_reason: { type: 'requires_action', event_ids: ['sevt_cap_t'] },
          processed_at: at(200),
        },
      ];
      const second = [
        {
          id: 'sevt_cap_r',
          type: 'user.tool_result',
          tool_use_id: 'sevt_cap_t',
          is_error: true,
          processed_at: at(2100),
        },
        {
          id: 'sevt_cap_e',
          type: 'session.status_idle',
          stop_reason: { type: 'end_turn' },
          processed_at: at(2200),
        },
      ];
      const session = { id: `sesn_cap_builtin_${String(cap)}` };
      for await (const _ of trackSessionEvents(list(first), { session }));
      for await (const _ of trackSessionEvents(list(second), { session }));
      configure({ limits: null });
      const responses = analytics.named('ai_response_received').map((r) => r.properties);
      expect(responses.map((r) => r.tool_call_count)).toEqual([0, 1]);
      expect(responses[1]!.tool_breakdown).toEqual([
        expect.objectContaining({
          tool_name: 'bash',
          call_count: 1,
          error_count: 1,
          duration_ms: 2000,
        }),
      ]);
    },
  );

  it('sends the same events, in the same order and with the same fields, as an aiInteraction run', async () => {
    const at = (n: number) => `2026-11-16T10:00:0${String(n)}.000Z`;
    const usage = { input_tokens: 10, output_tokens: 2 };
    const events = [
      { id: 'sevt_par_r', type: 'session.status_running', processed_at: at(0) },
      {
        id: 'sevt_par_u',
        type: 'user.message',
        content: [{ type: 'text', text: 'Hi' }],
        processed_at: at(1),
      },
      { id: 'sevt_par_s', type: 'span.model_request_start', processed_at: at(2) },
      {
        id: 'sevt_par_a',
        type: 'agent.message',
        content: [{ type: 'text', text: 'Hello' }],
        processed_at: at(3),
      },
      {
        id: 'sevt_par_e',
        type: 'span.model_request_end',
        is_error: false,
        model_request_start_id: 'sevt_par_s',
        model_usage: usage,
        processed_at: at(4),
      },
      {
        id: 'sevt_par_i',
        type: 'session.status_idle',
        stop_reason: { type: 'end_turn' },
        processed_at: at(5),
      },
    ];
    const shape = (emitted: Emitted[]) =>
      emitted.map((e) => [e.event, Object.keys(e.properties).sort()] as const);
    const adapter = setup({ captureContent: true });
    for await (const _ of trackSessionEvents(list(events), {
      session: { id: 'sesn_parity', agent: { model: 'claude-haiku-5-5' } },
      userId: 'u',
    }));
    const viaAdapter = shape(adapter.events);
    const wrapper = setup({ captureContent: true });
    await aiInteraction({ userId: 'u', conversationId: 'sesn_parity', promptText: 'Hi' }, (i) => {
      i.recordCall({
        provider: 'anthropic',
        model: 'claude-haiku-5-5',
        inputTokens: 10,
        outputTokens: 2,
        cachedInputTokens: 0,
        cacheWriteTokens: 0,
        outputText: 'Hello',
        serviceTier: undefined,
      });
      i.end({ status: 'success', responseText: 'Hello' });
    });
    expect(viaAdapter).toEqual(shape(wrapper.events));
  });

  it('resolves every setting when the turn starts at its running event', async () => {
    const analytics = setup({ identityFromCookies: false });
    const at = (n: number) => `2026-11-16T10:00:0${String(n)}.000Z`;
    const turn = (prefix: string, first: string) => [
      { id: `${prefix}_f`, type: first, processed_at: at(0) },
      {
        id: `${prefix}_u`,
        type: 'user.message',
        content: [{ type: 'text', text: 'customer-secret' }],
        processed_at: at(1),
      },
      {
        id: `${prefix}_a`,
        type: 'agent.message',
        content: [{ type: 'text', text: 'answer-secret' }],
        processed_at: at(2),
      },
      {
        id: `${prefix}_i`,
        type: 'session.status_idle',
        stop_reason: { type: 'end_turn' },
        processed_at: at(3),
      },
    ];
    // Capture and cookie identity turned on after the turn's first event: neither applies to it.
    for (const first of ['session.status_running', 'agent.thinking']) {
      const tracked = trackSessionEvents(list(turn(`sevt_start_${first}`, first)), {
        session: { id: `sesn_start_${first}` },
        cookies: 'rl_anonymous_id=%22cookie-secret%22',
      });
      await tracked.next();
      configure({ captureContent: true, identityFromCookies: true });
      for await (const _ of tracked);
      configure({ captureContent: false, identityFromCookies: false });
    }
    // The emitPrompt option as given: the caller's object changing later has no effect.
    const options = { session: { id: 'sesn_start_emit' }, emitPrompt: false };
    const tracked = trackSessionEvents(
      list(turn('sevt_start_emit', 'session.status_running')),
      options,
    );
    options.emitPrompt = true;
    for await (const _ of tracked);
    const json = JSON.stringify(analytics.events);
    expect(analytics.named('ai_response_received')).toHaveLength(3);
    expect(analytics.named('ai_user_prompt_created')).toHaveLength(2);
    expect(json).not.toContain('customer-secret');
    expect(json).not.toContain('answer-secret');
    expect(json).not.toContain('cookie-secret');
  });

  it("keeps a request's state across a reconnect in the caller's interaction", async () => {
    const analytics = setup({ emitLlmCalls: true });
    const at = (ms: number) => new Date(Date.parse('2026-11-16T10:00:00.000Z') + ms).toISOString();
    const first = [
      { id: 'sevt_rq_u', type: 'user.message', content: [], processed_at: at(0) },
      { id: 'sevt_rq_s', type: 'span.model_request_start', processed_at: at(100) },
      {
        id: 'sevt_rq_x',
        type: 'session.error',
        error: {
          type: 'model_rate_limited_error',
          message: 'slow down',
          retry_status: { type: 'retrying' },
        },
        processed_at: at(200),
      },
    ];
    const second = [
      {
        id: 'sevt_rq_e',
        type: 'span.model_request_end',
        is_error: true,
        model_request_start_id: 'sevt_rq_s',
        model_usage: { input_tokens: 0, output_tokens: 0 },
        processed_at: at(2100),
      },
      {
        id: 'sevt_rq_i',
        type: 'session.status_idle',
        stop_reason: { type: 'end_turn' },
        processed_at: at(2200),
      },
    ];
    const session = { id: 'sesn_request_state', agent: { model: 'claude-haiku-5-5' } };
    await aiInteraction({ userId: 'u' }, async (caller) => {
      for await (const _ of trackSessionEvents(list(first), { session }));
      for await (const _ of trackSessionEvents(list(second), { session }));
      caller.end({ status: 'success' });
    });
    expect(analytics.named('ai_llm_response_received').map((e) => e.properties)).toEqual([
      expect.objectContaining({ error_type: 'rate_limit', latency_ms: 2000 }),
    ]);
  });

  it('times an outcome grader cycle from its start event', async () => {
    const analytics = setup({ emitLlmCalls: true });
    const at = (ms: number) => new Date(Date.parse('2026-11-16T10:00:00.000Z') + ms).toISOString();
    const events = [
      { id: 'sevt_gr_u', type: 'user.message', content: [], processed_at: at(0) },
      {
        id: 'sevt_gr_s',
        type: 'span.outcome_evaluation_start',
        outcome_id: 'o1',
        iteration: 0,
        processed_at: at(100),
      },
      {
        id: 'sevt_gr_e',
        type: 'span.outcome_evaluation_end',
        outcome_evaluation_start_id: 'sevt_gr_s',
        outcome_id: 'o1',
        iteration: 0,
        result: 'satisfied',
        usage: { input_tokens: 5, output_tokens: 1 },
        processed_at: at(2100),
      },
      {
        id: 'sevt_gr_i',
        type: 'session.status_idle',
        stop_reason: { type: 'end_turn' },
        processed_at: at(2200),
      },
    ];
    for await (const _ of trackSessionEvents(list(events), {
      session: { id: 'sesn_grader_time' },
    }));
    expect(analytics.named('ai_llm_response_received').map((e) => e.properties.latency_ms)).toEqual(
      [2000],
    );
  });

  // The tool is in the core before the pause; its result after the pause still settles it there.
  it('carries a tool already recorded at the call cap when a pause names it', async () => {
    const analytics = setup({
      toolBreakdown: true,
      limits: { maxCallsPerInteraction: 2, maxMapEntries: 1 },
    });
    const at = (ms: number) => new Date(Date.parse('2026-11-16T10:00:00.000Z') + ms).toISOString();
    const first = [
      { id: 'sevt_rec_u', type: 'user.message', content: [], processed_at: at(0) },
      // A request's tool uses follow its end, as the session stream sends them.
      {
        id: 'sevt_rec_c',
        type: 'span.model_request_end',
        is_error: false,
        model_usage: { input_tokens: 1, output_tokens: 1 },
        processed_at: at(50),
      },
      { id: 'sevt_rec_h', type: 'agent.tool_use', name: 'held', input: {}, processed_at: at(100) },
      {
        id: 'sevt_rec_t',
        type: 'agent.tool_use',
        name: 'bash',
        input: {},
        processed_at: at(150),
      },
      {
        id: 'sevt_rec_i',
        type: 'session.status_idle',
        stop_reason: { type: 'requires_action', event_ids: ['sevt_rec_t'] },
        processed_at: at(200),
      },
    ];
    const second = [
      {
        id: 'sevt_rec_r',
        type: 'user.tool_result',
        tool_use_id: 'sevt_rec_t',
        is_error: true,
        processed_at: at(2000),
      },
      {
        id: 'sevt_rec_e',
        type: 'session.status_idle',
        stop_reason: { type: 'end_turn' },
        processed_at: at(2100),
      },
    ];
    const session = { id: 'sesn_recorded_pause' };
    for await (const _ of trackSessionEvents(list(first), { session }));
    for await (const _ of trackSessionEvents(list(second), { session }));
    const bash = analytics
      .named('ai_response_received')
      .flatMap((r) => (r.properties.tool_breakdown as Json[] | undefined) ?? [])
      .filter((t) => t.tool_name === 'bash');
    // Counted once across the segments, with its outcome.
    expect(bash.reduce((n, t) => n + (t.call_count as number), 0)).toBe(1);
    expect(bash.reduce((n, t) => n + ((t.error_count as number | undefined) ?? 0), 0)).toBe(1);
  });

  it('ends the answer of a running event without a time, once', async () => {
    const analytics = setup();
    const events = [
      { id: 'sevt_notime_r1', type: 'session.status_running' },
      { id: 'sevt_notime_r2', type: 'session.status_running' },
    ];
    for await (const _ of trackSessionEvents(list(events), { session: { id: 'sesn_no_time' } }));
    expect(
      analytics.named('ai_response_received').map((r) => r.properties.response_status),
    ).toEqual(['cancelled']);
  });

  it("reports the caller's answer through the stream's client and tags it", async () => {
    const global = setup();
    const client = checkedClient();
    const events = fixture.scenarios.find((s) => s.name === 'text_turn_capture')!.streams[0]!
      .events!;
    await aiInteraction({ userId: 'u', emitPrompt: false }, async () => {
      for await (const _ of trackSessionEvents(list(events), {
        session: { id: 'sesn_borrowed_client' },
        analytics: client,
      }));
    });
    expect(global.events).toEqual([]);
    expect(client.names()).toEqual(['ai_response_received']);
    expect((client.events[0]!.context.wrapperLibrary as Json).integration).toBe(
      'claude-managed-agents',
    );
  });

  it.each([
    ['ambient', false],
    ['explicit', true],
  ] as const)(
    "resumes a paused answer read inside another caller's %s interaction as itself",
    async (_, explicit) => {
      const analytics = setup({ toolBreakdown: true });
      const streams = fixture.scenarios.find((s) => s.name === 'custom_tool_pause_resume')!.streams;
      const session = { ...fixture.session, id: `sesn_resume_owner_${String(explicit)}` };
      await aiContext({ userId: 'owner' }, async () => {
        for await (const _ of trackSessionEvents(list(streams[0]!.events!), { session }));
      });
      await aiInteraction({ userId: 'other', emitPrompt: false }, async (caller) => {
        const options = explicit ? { session, interaction: caller } : { session };
        for await (const _ of trackSessionEvents(list(streams[1]!.events!), options));
      });
      const responses = analytics.named('ai_response_received');
      const own = responses.filter((r) => r.userId === 'owner');
      expect(own.map((r) => r.properties.response_status)).toEqual(['paused', 'success']);
      expect(new Set(own.map((r) => r.properties.interaction_id)).size).toBe(1);
      expect(own.map((r) => r.properties.tool_call_count)).toEqual([0, 1]);
      expect(
        responses.filter((r) => r.userId === 'other').map((r) => r.properties.tool_call_count),
      ).toEqual([0]);
    },
  );

  it("keeps the options' nested objects as they were when the stream was wrapped", async () => {
    const analytics = setup({ identityFromCookies: true });
    const events = fixture.scenarios.find((s) => s.name === 'text_turn_capture')!.streams[0]!
      .events!;
    const captureContent: { default: boolean } = { default: false };
    const cookies: Record<string, string> = { rl_anonymous_id: '%22original%22' };
    const attachmentTypes = ['image'];
    const tracked = trackSessionEvents(list(events), {
      session: { id: 'sesn_nested_options' },
      captureContent,
      cookies,
      attachmentCount: 1,
      attachmentTypes,
    });
    captureContent.default = true;
    cookies.rl_anonymous_id = '%22later%22';
    attachmentTypes[0] = 'audio';
    for await (const _ of tracked);
    expect(analytics.events.map((e) => e.anonymousId)).toEqual(['original', 'original']);
    expect(analytics.named('ai_user_prompt_created')[0]!.properties.attachment_types).toEqual([
      'image',
    ]);
    expect(analytics.response().prompt_text).toBeUndefined();
    expect(analytics.response().response_text).toBeUndefined();
  });

  it.each([
    ['session.status_running', {}],
    ['session.status_rescheduled', {}],
    [
      'session.error',
      { error: { type: 'unknown_error', message: 'x', retry_status: { type: 'terminal' } } },
    ],
  ] as const)('keeps server latency up to a last %s event', async (last, fields) => {
    const analytics = setup();
    const at = (ms: number) => new Date(Date.parse('2026-11-16T10:00:00.000Z') + ms).toISOString();
    const events = [
      { id: 'sevt_last_r', type: 'session.status_running', processed_at: at(0) },
      { id: 'sevt_last_u', type: 'user.message', content: [], processed_at: at(0) },
      { id: 'sevt_last_s', type: 'span.model_request_start', processed_at: at(1000) },
      { id: 'sevt_last_x', type: last, ...fields, processed_at: at(3000) },
    ];
    for await (const _ of trackSessionEvents(list(events), {
      session: { id: `sesn_last_${last}` },
    }));
    // Server time maps onto the local clock to the millisecond: allow rounding, not the 1000 ms bug.
    const latency = analytics.response().latency_ms as number;
    expect(latency).toBeGreaterThan(2900);
    expect(latency).toBeLessThan(3500);
  });

  it("keeps the request's cookies as they were when the stream was wrapped", async () => {
    const analytics = setup({ identityFromCookies: true });
    const events = fixture.scenarios.find((s) => s.name === 'text_turn_capture')!.streams[0]!
      .events!;
    const request = new Request('http://x', {
      headers: { cookie: 'rl_anonymous_id=%22original%22' },
    });
    const tracked = trackSessionEvents(list(events), {
      session: { id: 'sesn_request_cookies' },
      request,
    });
    request.headers.set('cookie', 'rl_anonymous_id=%22later%22');
    for await (const _ of tracked);
    expect(analytics.events.map((e) => e.anonymousId)).toEqual(['original', 'original']);
  });

  it.each(['session.status_running', 'session.status_rescheduled'])(
    'pauses a turn whose %s event is followed by requires_action',
    async (running) => {
      const analytics = setup();
      const at = (ms: number) =>
        new Date(Date.parse('2026-11-16T10:00:00.000Z') + ms).toISOString();
      const session = { id: `sesn_running_pause_${running}` };
      const first = [
        { id: `sevt_rp_r_${running}`, type: running, processed_at: at(0) },
        {
          id: `sevt_rp_i_${running}`,
          type: 'session.status_idle',
          stop_reason: { type: 'requires_action', event_ids: ['sevt_child_tool'] },
          processed_at: at(200),
        },
      ];
      for await (const _ of trackSessionEvents(list(first), { session }));
      const second = [
        { id: `sevt_rp_r2_${running}`, type: running, processed_at: at(1000) },
        {
          id: `sevt_rp_i2_${running}`,
          type: 'session.status_idle',
          stop_reason: { type: 'requires_action', event_ids: ['sevt_child_tool'] },
          processed_at: at(1200),
        },
      ];
      for await (const _ of trackSessionEvents(list(second), { session }));
      const responses = analytics.named('ai_response_received').map((r) => r.properties);
      expect(responses.map((r) => r.response_status)).toEqual(['paused', 'paused']);
      expect(new Set(responses.map((r) => r.interaction_id)).size).toBe(1);
      // Server time maps onto the local clock to the millisecond: allow rounding.
      expect(responses[0]!.latency_ms).toBeGreaterThan(190);
      expect(responses[0]!.latency_ms).toBeLessThan(250);
    },
  );

  it('ignores a resume option: each turn is its own answer', async () => {
    const analytics = setup();
    const snapshot = startInteraction({ userId: 'u', emitPrompt: false }).pause()!;
    const events = fixture.scenarios.find((s) => s.name === 'text_turn_capture')!.streams[0]!
      .events!;
    for (const id of ['sesn_resume_a', 'sesn_resume_b'])
      for await (const _ of trackSessionEvents(list(events), {
        session: { id },
        resume: snapshot,
      } as never));
    const ids = analytics
      .named('ai_response_received')
      .filter((r) => r.properties.response_status === 'success')
      .map((r) => r.properties.interaction_id);
    expect(ids).toHaveLength(2);
    expect(new Set([...ids, snapshot.interaction_id]).size).toBe(3);
  });

  it("keeps a request's output across a reconnect when its start was not read", async () => {
    const analytics = setup({ emitLlmCalls: true, captureContent: true });
    const at = (ms: number) => new Date(Date.parse('2026-11-16T10:00:00.000Z') + ms).toISOString();
    const first = [
      {
        id: 'sevt_rt_u',
        type: 'user.message',
        content: [{ type: 'text', text: 'Q' }],
        processed_at: at(0),
      },
      {
        id: 'sevt_rt_a',
        type: 'agent.message',
        content: [{ type: 'text', text: 'Hi' }],
        processed_at: at(100),
      },
    ];
    const second = [
      {
        id: 'sevt_rt_e',
        type: 'span.model_request_end',
        is_error: false,
        model_usage: { input_tokens: 10, output_tokens: 2 },
        processed_at: at(200),
      },
      {
        id: 'sevt_rt_i',
        type: 'session.status_idle',
        stop_reason: { type: 'end_turn' },
        processed_at: at(300),
      },
    ];
    const session = { id: 'sesn_reconnect_text', agent: { model: 'claude-haiku-5-5' } };
    await aiInteraction({ userId: 'u' }, async () => {
      for await (const _ of trackSessionEvents(list(first), { session }));
      for await (const _ of trackSessionEvents(list(second), { session }));
    });
    expect(
      analytics.named('ai_llm_response_received').map((e) => e.properties.output_text),
    ).toEqual(['Hi']);
  });
});

describe('blocking call pause regressions', () => {
  const idle = (ids: string[]): Json => ({
    type: 'session.status_idle',
    stop_reason: { type: 'requires_action', event_ids: ids },
  });
  const reply = (kind: string, id: string, eventId = `reply-${id}`): Json =>
    kind === 'confirmation'
      ? { type: 'user.tool_confirmation', id: eventId, tool_use_id: id, result: 'allow' }
      : {
          type: kind === 'tool' ? 'user.tool_result' : 'user.custom_tool_result',
          id: eventId,
          [kind === 'tool' ? 'tool_use_id' : 'custom_tool_use_id']: id,
          content: [{ type: 'text', text: 'done' }],
        };
  const opening = (kinds: string[]): Json[] => [
    { type: 'user.message', id: 'prompt' },
    {
      type: 'span.model_request_end',
      id: 'model',
      model_usage: { input_tokens: 10, output_tokens: 2 },
    },
    ...kinds.map((kind, i) => ({
      type: kind === 'custom' ? 'agent.custom_tool_use' : 'agent.tool_use',
      id: `tool-${i}`,
      name: `tool_${i}`,
      evaluated_permission: kind === 'confirmation' ? 'ask' : 'allow',
    })),
    idle(kinds.map((_, i) => `tool-${i}`)),
  ];
  const options = {
    userId: 'u',
    session: { id: 'blocking-regression' },
    model: 'claude-haiku-5-5',
  };
  const failure = new Error('stream disconnected');

  async function stream(events: Json[], end: 'clean' | 'closed' | 'failed' = 'clean') {
    async function* source() {
      yield* events;
      if (end === 'failed') throw failure;
    }
    const read = async () => {
      let count = 0;
      for await (const _ of trackSessionEvents(source(), options))
        if (end === 'closed' && ++count === events.length) break;
    };
    if (end === 'failed') await expect(read()).rejects.toBe(failure);
    else await read();
  }

  async function runOwned(owner: string, run: () => Promise<void>) {
    if (owner === 'interaction') await aiInteraction({ userId: 'u' }, run);
    else await run();
  }

  function countedOnce(analytics: ReturnType<typeof setup>, count = 2) {
    const responses = analytics.named('ai_response_received').map((e) => e.properties);
    expect(new Set(responses.map((r) => r.interaction_id)).size).toBe(1);
    expect(responses.every((r) => ['paused', 'success'].includes(String(r.response_status)))).toBe(
      true,
    );
    expect(responses.at(-1)!.response_status).toBe('success');
    for (const [key, expected] of Object.entries({
      tool_call_count: count,
      llm_call_count: 1,
      total_input_tokens: 10,
      total_output_tokens: 2,
    }))
      expect(
        responses.reduce((n, r) => n + Number(r[key] ?? 0), 0),
        key,
      ).toBe(expected);
    expect(analytics.named('ai_user_prompt_created')).toHaveLength(1);
  }

  const replyKinds = ['confirmation', 'custom', 'tool'];
  const pairs = replyKinds.flatMap((first) =>
    replyKinds.map((second) => ({
      kind: `${first}+${second}`,
      kinds: [first, second],
    })),
  );
  const reason = (kind: string) => (kind === 'confirmation' ? 'approval' : 'deferred_tool');

  const cases = (['adapter', 'interaction'] as const).flatMap((owner) =>
    pairs.flatMap(({ kind, kinds }) =>
      (['forward', 'reverse'] as const).flatMap((order) =>
        (['clean', 'closed', 'failed'] as const).map((end) => ({ owner, kind, kinds, order, end })),
      ),
    ),
  );
  it.each(cases)(
    'split replies: $owner / $kind / $order / $end',
    async ({ owner, kinds, order, end }) => {
      const analytics = setup({ toolBreakdown: true, limits: null });
      const [first, second] = order === 'forward' ? [0, 1] : [1, 0];
      await runOwned(owner, async () => {
        const initial = [...opening(kinds), reply(kinds[first]!, `tool-${first}`)];
        await stream(initial, end);
        // The remaining call keeps the turn waiting, including for caller-owned answers.
        const carried = (
          owner === 'adapter' ? inspectSessions().pausedTurns : inspectSessions().borrowedTurns
        ).get(options.session.id);
        if (owner === 'adapter') expect(analytics.response().response_status).toBe('paused');
        expect(carried).toBeDefined();
        expect(carried!.state).toMatchObject({
          waiting: reason(kinds[second]!),
        });
        expect([...carried!.state.outstanding.keys()]).toEqual([`tool-${second}`]);
        // Replayed history must not record tools, replies or model usage a second time.
        await stream([
          ...initial,
          reply(kinds[second]!, `tool-${second}`),
          { type: 'session.status_running' },
          { type: 'session.status_idle', stop_reason: { type: 'end_turn' } },
        ]);
      });
      countedOnce(analytics);
    },
  );

  // An approved call runs only after the reconnect: its result there keeps its outcome and time,
  // as an app reply does.
  it.each(cases)(
    'results after split replies keep their outcome: $owner / $kind / $order / $end',
    async ({ owner, kinds, order, end }) => {
      const analytics = setup({ toolBreakdown: true, limits: null });
      const [first, second] = order === 'forward' ? [0, 1] : [1, 0];
      const at = (ms: number) => new Date(Date.parse('2026-11-16T10:00:00Z') + ms).toISOString();
      const timed = (event: Json, ms: number): Json => ({ ...event, processed_at: at(ms) });
      // An app reply is the call's error result; a confirmation lets the agent run it later.
      const answer = (i: number, ms: number): Json =>
        timed(
          kinds[i] === 'confirmation'
            ? reply('confirmation', `tool-${i}`)
            : { ...reply(kinds[i]!, `tool-${i}`), is_error: true },
          ms,
        );
      const ran = kinds.flatMap((kind, i) =>
        kind === 'confirmation'
          ? [
              timed(
                {
                  type: 'agent.tool_result',
                  id: `ran-${i}`,
                  tool_use_id: `tool-${i}`,
                  is_error: true,
                },
                1500,
              ),
            ]
          : [],
      );
      await runOwned(owner, async () => {
        const initial = opening(kinds).map((event) =>
          timed(event, String(event.type).includes('tool_use') ? 100 : 0),
        );
        await stream([...initial, answer(first, 600)], end);
        await stream([
          answer(second, 1000),
          timed({ type: 'session.status_running', id: 'running' }, 1100),
          ...ran,
          timed(
            { type: 'session.status_idle', id: 'done', stop_reason: { type: 'end_turn' } },
            1600,
          ),
        ]);
      });
      countedOnce(analytics);
      const breakdown = analytics
        .named('ai_response_received')
        .flatMap((r) => (r.properties.tool_breakdown as Json[] | undefined) ?? []);
      for (const i of [0, 1]) {
        const replyAt = i === first ? 600 : 1000;
        expect(
          breakdown.filter((t) => t.tool_name === `tool_${i}`),
          `tool_${i}`,
        ).toEqual([
          expect.objectContaining({
            call_count: 1,
            error_count: 1,
            duration_ms: (kinds[i] === 'confirmation' ? 1500 : replyAt) - 100,
          }),
        ]);
      }
    },
  );

  // A reconnect that missed the session-wide transition still reads the threads' own statuses.
  it.each(
    (['adapter', 'interaction'] as const).flatMap((owner) =>
      ['session.thread_status_running', 'session.thread_status_rescheduled'].flatMap((type) =>
        (['child', 'primary'] as const).map((thread) => ({ owner, type, thread })),
      ),
    ),
  )(
    'thread status is resumption evidence: $owner / $type / $thread',
    async ({ owner, type, thread }) => {
      const analytics = setup({ toolBreakdown: true, limits: null });
      await runOwned(owner, async () => {
        const initial = opening(['custom', 'custom']);
        initial[2]!.session_thread_id = 'child';
        await stream([...initial, reply('custom', 'tool-0')]);
        // tool-1 was answered while disconnected; the session went on running.
        await stream([
          {
            type,
            id: 'thread-status',
            session_thread_id: thread === 'child' ? 'child' : 'sthr_main',
          },
        ]);
        if (owner === 'interaction') {
          const carried = inspectSessions().borrowedTurns.get(options.session.id);
          expect(carried!.state.waiting).toBeUndefined();
          expect(carried!.state.outstanding.size).toBe(0);
        }
      });
      expect(inspectSessions().pausedTurns.size).toBe(0);
      const statuses = analytics
        .named('ai_response_received')
        .map((e) => e.properties.response_status);
      expect(statuses.at(-1)).toBe('cancelled');
      expect(statuses.includes('paused')).toBe(owner === 'adapter');
    },
  );

  // Recorded order: the session's running status, the primary thread's, then the prompt.
  const recorded = (type: string, p: string): Json[] => [
    { type: 'session.status_running', id: `${p}-running` },
    { type, id: `${p}-thread`, session_thread_id: 'sthr_main' },
    { type: 'user.message', id: `${p}-prompt`, content: [{ type: 'text', text: `${p} prompt` }] },
    {
      type: 'span.model_request_end',
      id: `${p}-model`,
      model_usage: { input_tokens: 10, output_tokens: 2 },
    },
  ];
  const endTurn = (p: string): Json => ({
    type: 'session.status_idle',
    id: `${p}-done`,
    stop_reason: { type: 'end_turn' },
  });

  it.each(['session.thread_status_running', 'session.thread_status_rescheduled'])(
    'a %s before the prompt leaves the prompt to the evaluator',
    async (type) => {
      const prompts: Array<string | undefined> = [];
      setup({
        limits: null,
        evaluator: (t) => {
          prompts.push(t.prompt);
          return null;
        },
      });
      await stream([...recorded(type, 'one'), endTurn('one')]);
      await vi.waitFor(() => expect(prompts).toEqual(['one prompt']));
    },
  );

  it.each(['session.thread_status_running', 'session.thread_status_rescheduled'])(
    'a %s before a new prompt leaves a cancelled caller-owned turn behind',
    async (type) => {
      const analytics = setup({ limits: null });
      await runOwned('interaction', async () => {
        await stream([
          ...recorded(type, 'one'),
          { type: 'user.interrupt', id: 'one-interrupt' },
          endTurn('one'),
        ]);
        await stream([...recorded(type, 'two'), endTurn('two')]);
      });
      expect(analytics.response()).toMatchObject({
        response_status: 'success',
        llm_call_count: 2,
      });
    },
  );

  // A turn that finished cancelled is over: the next turn starts fresh, also when its stream opened
  // after its prompt was sent, so it has no prompt echo.
  it.each([
    ['running statuses first', true],
    ['a call first', false],
  ])(
    'a finished interrupted caller-owned turn leaves the next one alone: %s',
    async (_, statuses) => {
      const analytics = setup({ limits: null });
      await runOwned('interaction', async () => {
        await stream([
          ...recorded('session.thread_status_running', 'one'),
          { type: 'user.interrupt', id: 'one-interrupt' },
          endTurn('one'),
        ]);
        await stream([
          ...(statuses ? recorded('session.thread_status_running', 'two').slice(0, 2) : []),
          {
            type: 'span.model_request_end',
            id: 'two-model',
            model_usage: { input_tokens: 10, output_tokens: 2 },
          },
          endTurn('two'),
        ]);
      });
      expect(analytics.response()).toMatchObject({ response_status: 'success', llm_call_count: 2 });
    },
  );

  // A caller that restores its paused interaction from JSON (in this process or another) has none of
  // the adapter's own record of its tools; their results still settle them in its interaction.
  it.each(
    (['same process', 'another process'] as const).flatMap((where) =>
      (['custom', 'tool', 'confirmation', 'deny'] as const).map((kind) => ({ where, kind })),
    ),
  )('results after a JSON restore settle their tool: $where / $kind', async ({ where, kind }) => {
    const analytics = setup({ toolBreakdown: true, limits: null });
    let snapshot: PausedInteraction | undefined;
    await aiInteraction({ userId: 'u' }, async (caller) => {
      await stream(opening([kind === 'deny' ? 'confirmation' : kind]));
      snapshot = caller.pause();
    });
    if (where === 'another process') resetSessions();
    const restored = JSON.parse(JSON.stringify(snapshot)) as PausedInteraction;
    await aiInteraction({ resume: restored }, async () => {
      await stream([
        kind === 'deny'
          ? { type: 'user.tool_confirmation', id: 'deny-0', tool_use_id: 'tool-0', result: 'deny' }
          : kind === 'confirmation'
            ? reply('confirmation', 'tool-0')
            : { ...reply(kind, 'tool-0'), is_error: true },
        // A result for a tool the interaction never had changes nothing.
        { ...reply('custom', 'tool-9'), is_error: true },
        { type: 'session.status_running', id: 'running' },
        ...(kind === 'confirmation'
          ? [{ type: 'agent.tool_result', id: 'ran-0', tool_use_id: 'tool-0', is_error: true }]
          : []),
        endTurn('restored'),
      ]);
    });
    const responses = analytics.named('ai_response_received').map((e) => e.properties);
    expect(responses.map((r) => r.response_status)).toEqual(['paused', 'success']);
    expect(responses.flatMap((r) => (r.tool_breakdown as Json[] | undefined) ?? [])).toEqual([
      expect.objectContaining({ tool_name: 'tool_0', call_count: 1, error_count: 1 }),
    ]);
  });

  // System context goes with the turn it is sent with and reaches the stream before that turn's
  // prompt: it opens no turn, so the prompt keeps its text.
  const system: Json = {
    type: 'system.message',
    id: 'system',
    content: [{ type: 'text', text: 'Answer briefly.' }],
  };
  it.each([
    ['before the running statuses', true],
    ['after the running statuses', false],
  ])('a system message %s leaves the prompt its text', async (_, first) => {
    const analytics = setup({ limits: null, captureContent: true });
    const [running, thread, ...rest] = recorded('session.thread_status_running', 'one');
    await stream([
      ...(first ? [system, running!, thread!] : [running!, thread!, system]),
      ...rest,
      endTurn('one'),
    ]);
    expect(analytics.named('ai_user_prompt_created').map((e) => e.properties.prompt_text)).toEqual([
      'one prompt',
    ]);
    expect(analytics.response()).toMatchObject({ response_status: 'success', llm_call_count: 1 });
  });

  it('a system message alone opens no answer', async () => {
    const analytics = setup({ limits: null });
    await stream([system]);
    expect(analytics.events).toEqual([]);
  });

  it('a system message before a prompt after a pause leaves the paused answer to end', async () => {
    const analytics = setup({ limits: null, captureContent: true });
    await stream(opening(['custom']));
    await stream([system, ...recorded('session.thread_status_running', 'two'), endTurn('two')]);
    const responses = analytics.named('ai_response_received').map((e) => e.properties);
    expect(responses.map((r) => r.response_status)).toEqual(['paused', 'cancelled', 'success']);
    expect(new Set(responses.map((r) => r.interaction_id)).size).toBe(2);
    expect(analytics.named('ai_user_prompt_created').at(-1)!.properties.prompt_text).toBe(
      'two prompt',
    );
  });

  // While the session waits, system context trails a tool result in the same request.
  it('a system message that trails a tool result continues the paused answer', async () => {
    const analytics = setup({ limits: null });
    await stream(opening(['custom']));
    await stream([
      reply('custom', 'tool-0'),
      system,
      { type: 'session.status_running', id: 'two-running' },
      {
        type: 'span.model_request_end',
        id: 'two-model',
        model_usage: { input_tokens: 10, output_tokens: 2 },
      },
      endTurn('two'),
    ]);
    const responses = analytics.named('ai_response_received').map((e) => e.properties);
    expect(responses.map((r) => r.response_status)).toEqual(['paused', 'success']);
    expect(new Set(responses.map((r) => r.interaction_id)).size).toBe(1);
    expect(analytics.named('ai_user_prompt_created')).toHaveLength(1);
  });

  // An app can answer a call as soon as its event arrives; the idle that lists it still follows,
  // and waits on nothing that was answered.
  it.each(
    (['adapter', 'interaction'] as const).flatMap((owner) =>
      replyKinds.flatMap((kind) =>
        (['primary', 'child'] as const).flatMap((thread) =>
          (['clean', 'closed', 'failed'] as const).map((end) => ({ owner, kind, thread, end })),
        ),
      ),
    ),
  )(
    'a call answered before its idle does not pause: $owner / $kind / $thread / $end',
    async ({ owner, kind, thread, end }) => {
      const analytics = setup({ limits: null });
      const events = opening([kind]);
      if (thread === 'child') events[2]!.session_thread_id = 'child';
      const listed = events.pop()!;
      await runOwned(owner, async () => {
        await stream([...events, reply(kind, 'tool-0'), listed], end);
        const carried = inspectSessions().borrowedTurns.get(options.session.id);
        expect(carried?.state.waiting).toBeUndefined();
        expect(carried?.state.outstanding.size ?? 0).toBe(0);
      });
      expect(inspectSessions().pausedTurns.size).toBe(0);
      expect(
        analytics.named('ai_response_received').map((e) => e.properties.response_status),
      ).not.toContain('paused');
    },
  );

  it('an idle that lists an answered and an unanswered call waits on the unanswered one', () => {
    setup({ limits: null });
    const tracker = new SessionTracker(options);
    const events = opening(['custom', 'confirmation']);
    const listed = events.pop()!;
    for (const event of [...events, reply('custom', 'tool-0'), listed]) tracker.observe(event);
    expect(tracker.inspectTurn()!.state.waiting).toBe('approval');
    expect([...tracker.inspectTurn()!.state.outstanding.keys()]).toEqual(['tool-1']);
    tracker.close();
  });

  it('an idle that lists no calls still waits on the app', () => {
    setup({ limits: null });
    const tracker = new SessionTracker(options);
    for (const event of [...opening([]), idle([])]) tracker.observe(event);
    expect(tracker.inspectTurn()!.state.waiting).toBe('other');
    tracker.close();
  });

  // A subagent's call can arrive after the idle that lists it: it is the call the session waits on,
  // not evidence that it runs again, and the pause takes its reason.
  it.each(
    (['adapter', 'interaction'] as const).flatMap((owner) =>
      (['confirmation', 'custom', 'mcp'] as const).flatMap((kind) =>
        (['clean', 'closed', 'failed'] as const).map((end) => ({ owner, kind, end })),
      ),
    ),
  )(
    'a call that arrives after its idle keeps the wait: $owner / $kind / $end',
    async ({ owner, kind, end }) => {
      const analytics = setup({ limits: null });
      const call: Json =
        kind === 'custom'
          ? { type: 'agent.custom_tool_use', id: 'late', name: 'late_tool' }
          : {
              type: kind === 'mcp' ? 'agent.mcp_tool_use' : 'agent.tool_use',
              id: 'late',
              name: 'late_tool',
              evaluated_permission: 'ask',
            };
      const reason = kind === 'custom' ? 'deferred_tool' : 'approval';
      await runOwned(owner, async () => {
        await stream(
          [
            ...recorded('session.thread_status_running', 'one'),
            { type: 'session.thread_created', id: 'child-created', session_thread_id: 'child' },
            {
              type: 'session.thread_status_idle',
              id: 'child-idle',
              session_thread_id: 'child',
              stop_reason: { type: 'requires_action', event_ids: ['late'] },
            },
            idle(['late']),
            { ...call, session_thread_id: 'child' },
          ],
          end,
        );
        const carried = (
          owner === 'adapter' ? inspectSessions().pausedTurns : inspectSessions().borrowedTurns
        ).get(options.session.id);
        expect(carried!.state.waiting).toBe(reason);
        expect([...carried!.state.outstanding.keys()]).toEqual(['late']);
        await stream([
          kind === 'custom'
            ? { type: 'user.custom_tool_result', id: 'late-reply', custom_tool_use_id: 'late' }
            : {
                type: 'user.tool_confirmation',
                id: 'late-reply',
                tool_use_id: 'late',
                result: 'allow',
              },
          { type: 'session.status_running', id: 'two-running' },
          {
            type: 'span.model_request_end',
            id: 'two-model',
            model_usage: { input_tokens: 10, output_tokens: 2 },
          },
          endTurn('two'),
        ]);
      });
      const responses = analytics.named('ai_response_received').map((e) => e.properties);
      expect(new Set(responses.map((r) => r.interaction_id)).size).toBe(1);
      expect(responses.map((r) => [r.response_status, r.pause_reason])).toEqual(
        owner === 'adapter'
          ? [
              ['paused', reason],
              ['success', undefined],
            ]
          : [['success', undefined]],
      );
      expect(responses.reduce((n, r) => n + Number(r.llm_call_count ?? 0), 0)).toBe(2);
      expect(analytics.named('ai_user_prompt_created')).toHaveLength(1);
    },
  );

  it.each(
    (['adapter', 'interaction'] as const).flatMap((owner) =>
      pairs.flatMap(({ kind, kinds }) =>
        (['duplicate', 'unrelated', 'second idle', 'empty reconnect'] as const).map((extra) => ({
          owner,
          kind,
          kinds,
          extra,
        })),
      ),
    ),
  )('outstanding replies: $owner / $kind / $extra', async ({ owner, kinds, extra }) => {
    const analytics = setup({ toolBreakdown: true, limits: null });
    await runOwned(owner, async () => {
      const initial = [...opening(kinds), reply(kinds[0]!, 'tool-0')];
      if (extra === 'duplicate') initial.push(reply(kinds[0]!, 'tool-0', 'duplicate'));
      if (extra === 'unrelated') initial.push(reply(kinds[0]!, 'unknown'));
      // A later idle naming only the new call must retain the older outstanding call.
      if (extra === 'second idle') initial.push(idle(['tool-2']));
      await stream(initial);
      if (extra === 'empty reconnect') await stream([reply(kinds[0]!, 'unknown')]);
      const carried = (
        owner === 'adapter' ? inspectSessions().pausedTurns : inspectSessions().borrowedTurns
      ).get(options.session.id);
      expect(carried).toBeDefined();
      expect(carried!.state).toMatchObject({ waiting: reason(kinds[1]!) });
      if (extra === 'second idle') {
        await stream([reply(kinds[1]!, 'tool-1')]);
        const stillWaiting = (
          owner === 'adapter' ? inspectSessions().pausedTurns : inspectSessions().borrowedTurns
        ).get(options.session.id);
        expect(stillWaiting!.state).toMatchObject({ waiting: 'other' });
      }
      await stream([
        reply(kinds[1]!, extra === 'second idle' ? 'tool-2' : 'tool-1'),
        { type: 'session.status_idle', stop_reason: { type: 'end_turn' } },
      ]);
    });
    countedOnce(analytics);
  });

  it.each(
    (['adapter', 'interaction'] as const).flatMap((owner) =>
      pairs.map(({ kind, kinds }) => ({ owner, kind, kinds })),
    ),
  )('child blocking replies: $owner / $kind', async ({ owner, kinds }) => {
    const analytics = setup({ toolBreakdown: true, limits: null });
    await runOwned(owner, async () => {
      const initial = opening(kinds);
      initial[2]!.session_thread_id = 'child';
      await stream([...initial, reply(kinds[0]!, 'tool-0')]);
      const carried = (
        owner === 'adapter' ? inspectSessions().pausedTurns : inspectSessions().borrowedTurns
      ).get(options.session.id);
      expect([...carried!.state.outstanding.keys()]).toEqual(['tool-1']);
      await stream([
        reply(kinds[1]!, 'tool-1'),
        { type: 'session.status_idle', stop_reason: { type: 'end_turn' } },
      ]);
    });
    countedOnce(analytics, 1);
  });

  it.each(pairs)('all $kind replies clear waiting without running', async ({ kinds }) => {
    const analytics = setup({ limits: null });
    const tracker = new SessionTracker(options);
    for (const event of opening(kinds)) tracker.observe(event);
    tracker.observe(reply(kinds[1]!, 'tool-1'));
    expect(tracker.inspectTurn()!.state).toMatchObject({
      waiting: reason(kinds[0]!),
    });
    tracker.observe(reply(kinds[0]!, 'tool-0'));
    expect(tracker.inspectTurn()!.state).toMatchObject({
      waiting: undefined,
    });
    expect(tracker.inspectTurn()!.state.outstanding.size).toBe(0);
    tracker.close();
    expect(analytics.response().response_status).toBe('cancelled');
    expect(inspectSessions().pausedTurns.size).toBe(0);
  });

  it.each([
    'session.status_running',
    'session.status_rescheduled',
    'session.thread_status_running',
    'session.thread_status_rescheduled',
    'agent.thinking',
    'span.model_request_start',
    'event_start',
  ])('%s clears outstanding wait on reconnect', async (type) => {
    const analytics = setup({ limits: null });
    await stream([...opening(['custom', 'custom']), reply('custom', 'tool-0')]);
    expect(analytics.response().response_status).toBe('paused');
    const tracker = new SessionTracker(options);
    tracker.observe(
      type === 'event_start'
        ? { type, event: { id: 'preview', type: 'agent.message' } }
        : type.startsWith('session.thread_')
          ? { type, session_thread_id: 'sthr_main' }
          : { type },
    );
    // A running status may defer opening until the next event.
    if (!tracker.inspectTurn()) tracker.observe(reply('custom', 'unknown'));
    expect(tracker.inspectTurn()!.state).toMatchObject({
      waiting: undefined,
    });
    expect(tracker.inspectTurn()!.state.outstanding.size).toBe(0);
    tracker.close();
    expect(
      analytics.named('ai_response_received').map((e) => e.properties.response_status),
    ).toEqual(['paused', 'cancelled']);
    expect(
      new Set(analytics.named('ai_response_received').map((e) => e.properties.interaction_id)).size,
    ).toBe(1);
  });

  it.each(replyKinds)('child %s replies advance an open turn clock', (kind) => {
    const analytics = setup({ limits: null });
    const tracker = new SessionTracker(options);
    const initial = opening([kind]);
    initial[2]!.session_thread_id = 'child';
    const at = (ms: number) => new Date(Date.parse('2026-11-16T10:00:00Z') + ms).toISOString();
    for (const event of initial) tracker.observe({ ...event, processed_at: at(0) });
    tracker.observe({ ...reply('custom', 'unknown'), processed_at: at(500) });
    tracker.observe({ ...reply(kind, 'tool-0'), processed_at: at(2500) });
    expect(tracker.inspectTurn()!.lastAt).toBe(Date.parse(at(2500)));
    tracker.close();
    expect(analytics.response().latency_ms).toBeCloseTo(2500, -1);
    expect(analytics.response().tool_call_count).toBe(0);
  });

  it.each([
    'user.interrupt',
    'system.message',
    'span.model_request_end',
    'span.outcome_evaluation_start',
    'span.outcome_evaluation_end',
    'span.outcome_evaluation_ongoing',
  ])('%s preserves outstanding calls without resumption evidence', (type) => {
    setup({ limits: null });
    const tracker = new SessionTracker(options);
    for (const event of opening(['custom', 'custom'])) tracker.observe(event);
    tracker.observe({ type });
    expect([...tracker.inspectTurn()!.state.outstanding.keys()]).toEqual(['tool-0', 'tool-1']);
    expect(tracker.inspectTurn()!.state.waiting).toBe('deferred_tool');
    tracker.close();
  });

  it.each(
    replyKinds.flatMap((kind) =>
      [
        'agent.tool_use',
        'agent.thinking',
        'span.model_request_start',
        'event_start',
        'session.thread_status_running',
        'session.thread_status_rescheduled',
      ].map((evidence) => ({ kind, evidence })),
    ),
  )('child resumption: $kind / $evidence', async ({ kind, evidence }) => {
    const analytics = setup({ limits: null });
    await stream(opening(['custom', 'custom']));
    const tracker = new SessionTracker(options);
    tracker.observe(reply('custom', 'tool-0'));
    const childCall = {
      type: kind === 'custom' ? 'agent.custom_tool_use' : 'agent.tool_use',
      id: 'child-call',
      session_thread_id: 'child',
      name: 'child_tool',
      evaluated_permission: kind === 'confirmation' ? 'ask' : 'allow',
    };
    tracker.observe({ type: 'session.thread_created', session_thread_id: 'child' });
    if (evidence === 'event_start')
      tracker.observe({
        type: evidence,
        event: { type: 'agent.message', id: 'preview-child', session_thread_id: 'child' },
      });
    else
      tracker.observe({
        type: evidence,
        id: 'child-evidence',
        session_thread_id: 'child',
        name: 'evidence_tool',
      });
    expect(tracker.inspectTurn()!.state.outstanding.size).toBe(0);
    tracker.observe(childCall);
    tracker.observe(idle(['child-call']));
    tracker.observe(reply(kind, 'child-call'));
    expect(tracker.inspectTurn()!.state.waiting).toBeUndefined();
    expect(tracker.inspectTurn()!.state.outstanding.size).toBe(0);
    tracker.close();
    expect(
      analytics.named('ai_response_received').map((e) => e.properties.response_status),
    ).toEqual(['paused', 'cancelled']);
    expect(
      analytics
        .named('ai_response_received')
        .reduce((n, e) => n + Number(e.properties.tool_call_count ?? 0), 0),
    ).toBe(2);
  });

  it('bounds ordinary outstanding blocking calls at maxMapEntries', () => {
    setup({ limits: { maxMapEntries: 2 } });
    const tracker = new SessionTracker(options);
    for (const event of opening(['custom', 'custom', 'custom'])) tracker.observe(event);
    expect([...tracker.inspectTurn()!.state.outstanding.keys()]).toEqual(['tool-1', 'tool-2']);
    tracker.observe(reply('custom', 'tool-0'));
    expect(tracker.inspectTurn()!.state.outstanding.size).toBe(2);
    tracker.observe(reply('custom', 'tool-1'));
    tracker.observe(reply('custom', 'tool-2'));
    expect(tracker.inspectTurn()!.state.waiting).toBeUndefined();
    tracker.close();
  });

  it.each(['session.deleted', 'session.status_terminated', 'session.status_idle'])(
    '%s clears outstanding calls at final end',
    (type) => {
      setup({ limits: null });
      const tracker = new SessionTracker(options);
      for (const event of opening(['custom'])) tracker.observe(event);
      const turn = tracker.inspectTurn()!;
      tracker.observe({ type, stop_reason: { type: 'end_turn' } });
      expect(turn.state.waiting).toBeUndefined();
      expect(turn.state.outstanding.size).toBe(0);
    },
  );
});

describe('whole turn state', () => {
  const event = (type: string, extra: Json = {}): Json => ({ type, ...extra });
  const call = (extra: Json = {}) =>
    event('span.model_request_end', {
      model_usage: { input_tokens: 10, output_tokens: 2 },
      ...extra,
    });
  const idle = (type = 'end_turn', eventIds: string[] = []) =>
    event('session.status_idle', { stop_reason: { type, event_ids: eventIds } });

  // Each assertion has an uninterrupted control with the same events and initial options.
  async function across(
    path: 'reconnect' | 'pause',
    first: Json[],
    second: Json[],
    assert: (analytics: ReturnType<typeof setup>) => void,
    changed: ManagedAgentsTrackingOptions = {},
    controlFirst = first,
  ) {
    for (const split of [false, true]) {
      resetSessions();
      const analytics = setup({ emitLlmCalls: true, captureContent: true, toolBreakdown: true });
      registerPrice('claude-haiku-5-5', {
        provider: 'anthropic',
        inputPerMtok: 1,
        outputPerMtok: 2,
      });
      registerPrice('different-model', {
        provider: 'anthropic',
        inputPerMtok: 100,
        outputPerMtok: 200,
      });
      const options = {
        session: { id: 'whole-state' },
        model: 'claude-haiku-5-5',
        agentName: 'original',
      };
      const run = async () => {
        if (split) {
          await consume(
            { events: [...first, ...(path === 'pause' ? [idle('requires_action')] : [])] },
            options,
          );
          await consume({ events: second }, { ...options, ...changed });
        } else await consume({ events: [...controlFirst, ...second] }, options);
      };
      if (path === 'reconnect') await aiInteraction({ userId: 'u' }, run);
      else await run();
      assert(analytics);
    }
  }

  it.each([
    ['end_turn', idle(), { response_status: 'success' }],
    ['terminated', event('session.status_terminated'), { response_status: 'success' }],
    [
      'terminal error',
      event('session.error', {
        error: { type: 'mcp_authentication_failed_error', retry_status: { type: 'terminal' } },
      }),
      { response_status: 'error', error_type: 'auth_error' },
    ],
    ['refusal', idle('refusal'), { response_status: 'error', error_type: 'content_filter' }],
    [
      'budget_reached',
      idle('budget_reached'),
      { response_status: 'incomplete', error_type: 'max_budget_usd' },
    ],
    [
      'retries_exhausted',
      idle('retries_exhausted'),
      { response_status: 'error', error_type: 'api_error' },
    ],
  ] as const)('carried event: borrowed ending-only %s', async (_, ending, outcome) => {
    await across('reconnect', [event('user.message'), call()], [ending], (a) => {
      expect(a.response()).toMatchObject({ ...outcome, llm_call_count: 1 });
    });
  });

  it.each(['reconnect', 'pause'] as const)(
    'carried event: requires_action-only preserves approval across %s',
    async (path) => {
      await across(
        path,
        [
          event('user.message'),
          call(),
          event('agent.tool_use', { id: 'approval', name: 'tool', evaluated_permission: 'ask' }),
        ],
        [idle('requires_action', ['approval'])],
        (a) =>
          expect(a.named('ai_response_received').at(-1)!.properties).toMatchObject({
            response_status: 'paused',
            pause_reason: 'approval',
          }),
      );
    },
  );

  it.each(
    (['reconnect', 'pause'] as const).flatMap((path) =>
      (['agent.tool_use', 'agent.custom_tool_use'] as const).flatMap((type) =>
        [false, true].map((running) => [path, type, running] as const),
      ),
    ),
  )(
    'carried event: child blocking before primary events across %s (%s, running %s)',
    async (path, type, running) => {
      await across(
        path,
        [event('user.message'), call()],
        [
          ...(running ? [event('session.status_running')] : []),
          event(type, {
            id: 'child-blocking',
            session_thread_id: 'child',
            evaluated_permission: 'ask',
            name: 'child tool',
          }),
          event('agent.thinking'),
          idle('requires_action', ['child-blocking']),
        ],
        (a) =>
          expect(a.named('ai_response_received').at(-1)!.properties).toMatchObject({
            response_status: 'paused',
            pause_reason: type === 'agent.custom_tool_use' ? 'deferred_tool' : 'approval',
          }),
      );
    },
  );

  it.each(
    (['reconnect', 'pause'] as const).flatMap((path) =>
      (['user.message', 'session.status_running', 'session.status_rescheduled'] as const).map(
        (start) => [path, start] as const,
      ),
    ),
  )('carried event: retry before request start or output across %s (%s)', async (path, start) => {
    const error = event('session.error', {
      error: { type: 'model_rate_limited_error', retry_status: { type: 'retrying' } },
    });
    await across(
      path,
      [event(start), error],
      [call({ is_error: true }), idle()],
      (a) =>
        expect(a.named('ai_llm_response_received').at(-1)!.properties).toMatchObject({
          error_type: 'rate_limit',
        }),
      {},
      [event(start), event('span.model_request_start', { id: 'control-start' }), error],
    );
  });

  it('carried event: retry-only opening restores borrowed state', async () => {
    await across(
      'reconnect',
      [event('user.message'), event('span.model_request_start', { id: 'request' })],
      [
        event('session.error', {
          error: { type: 'model_rate_limited_error', retry_status: { type: 'retrying' } },
        }),
        call({ is_error: true, model_request_start_id: 'request' }),
        idle(),
      ],
      (a) =>
        expect(a.named('ai_llm_response_received').at(-1)!.properties.error_type).toBe(
          'rate_limit',
        ),
    );
  });

  it.each([false, true])('metadata leaves carried state unopened (borrowed %s)', (borrowed) => {
    setup();
    const interaction = borrowed ? startInteraction({ emitPrompt: false }) : undefined;
    const options = { session: { id: 'metadata' }, interaction };
    const first = new SessionTracker(options);
    first.observe(event('user.message'));
    first.observe(idle('requires_action'));
    first.close();
    const second = new SessionTracker(options);
    for (const type of ['session.updated', 'session.usage', 'session.thread_created']) {
      second.observe(event(type, { session_thread_id: 'child' }));
      expect(second.inspectTurn()).toBeUndefined();
    }
    second.close();
    const maps = inspectSessions();
    expect((borrowed ? maps.borrowedTurns : maps.pausedTurns).has('metadata')).toBe(true);
    interaction?.end();
  });

  it('an ending in another interaction cannot adopt borrowed state', () => {
    setup();
    const owner = startInteraction({ emitPrompt: false });
    const session = { id: 'different-owner' };
    const first = new SessionTracker({ session, interaction: owner });
    first.observe(event('user.message'));
    first.observe(call());
    first.close();
    const other = startInteraction({ emitPrompt: false });
    const second = new SessionTracker({ session, interaction: other });
    second.observe(idle());
    expect(second.inspectTurn()).toBeUndefined();
    expect(inspectSessions().borrowedTurns.get(session.id)?.interaction).toBe(owner);
    second.close();
    other.end();
    owner.end();
  });

  it.each(['reconnect', 'pause'] as const)(
    'request keeps starting model and agent across %s',
    async (path) => {
      await across(
        path,
        [event('user.message'), event('span.model_request_start', { id: 'request' })],
        [call({ model_request_start_id: 'request' }), idle()],
        (a) =>
          expect(a.named('ai_llm_response_received').map((e) => e.properties)).toEqual([
            expect.objectContaining({
              model: 'claude-haiku-5-5',
              agent_name: 'original',
              cost_usd: 0.000014,
            }),
          ]),
        { model: 'different-model', agentName: 'replacement' },
      );
    },
  );

  it.each(['reconnect', 'pause'] as const)('interrupt survives %s', async (path) => {
    await across(path, [event('user.message'), event('user.interrupt')], [call(), idle()], (a) =>
      expect(a.named('ai_response_received').at(-1)!.properties.response_status).toBe('cancelled'),
    );
  });

  it.each(['reconnect', 'pause'] as const)('grader keeps primary model across %s', async (path) => {
    await across(
      path,
      [
        event('user.message'),
        call(),
        event('agent.thread_context_compacted'),
        event('span.outcome_evaluation_start', { id: 'grader' }),
      ],
      [
        event('span.outcome_evaluation_end', {
          outcome_evaluation_start_id: 'grader',
          usage: { input_tokens: 100 },
        }),
        idle(),
      ],
      (a) => {
        const responses = a.named('ai_response_received').map((e) => e.properties);
        expect(responses.at(-1)!.primary_model).toBe('claude-haiku-5-5');
        expect(responses.reduce((n, p) => n + Number(p.compaction_count ?? 0), 0)).toBe(1);
        expect(responses.reduce((n, p) => n + Number(p.llm_call_count), 0)).toBe(2);
      },
    );
  });

  it.each(['reconnect', 'pause'] as const)(
    'retry error without request start survives %s',
    async (path) => {
      await across(
        path,
        [
          event('user.message'),
          event('agent.message', { content: [{ type: 'text', text: 'partial' }] }),
          event('session.error', {
            error: { type: 'model_rate_limited_error', retry_status: { type: 'retrying' } },
          }),
        ],
        [call({ is_error: true }), idle()],
        (a) =>
          expect(a.named('ai_llm_response_received').at(-1)!.properties.error_type).toBe(
            'rate_limit',
          ),
        {},
        // The uninterrupted control reads the start; the split stream joins mid-request.
        [
          event('user.message'),
          event('span.model_request_start', { id: 'uninterrupted-start' }),
          event('agent.message', { content: [{ type: 'text', text: 'partial' }] }),
          event('session.error', {
            error: { type: 'model_rate_limited_error', retry_status: { type: 'retrying' } },
          }),
        ],
      );
    },
  );

  it.each(['reconnect', 'pause'] as const)('subagent approval alone survives %s', async (path) => {
    await across(
      path,
      [
        event('user.message'),
        event('agent.tool_use', {
          id: 'child-tool',
          session_thread_id: 'child',
          evaluated_permission: 'ask',
          name: 'approval',
        }),
      ],
      [event('agent.thinking'), idle('requires_action', ['child-tool'])],
      (a) =>
        expect(a.named('ai_response_received').at(-1)!.properties.pause_reason).toBe('approval'),
    );
  });

  it('covers every real opened turn field with state or the explicit stream-local list', () => {
    expect(TURN_FIELD_COVERAGE).toBe(true);
    setup();
    const tracker = new SessionTracker({});
    tracker.observe(event('user.message'));
    // Any runtime field added outside state must be an explicit local exception.
    for (const key of Object.keys(tracker.inspectTurn()!))
      expect(['state', ...STREAM_LOCAL_TURN_KEYS]).toContain(key);
    expect(
      Object.keys(tracker.inspectTurn()!).filter(
        (key) => !(STREAM_LOCAL_TURN_KEYS as readonly string[]).includes(key),
      ),
    ).toEqual(['state']);
    tracker.close();
  });

  it('bounds carried entries and every TurnState map and evicts the oldest', () => {
    setup({ limits: { maxMapEntries: 2 } });
    const tracker = new SessionTracker({ session: { id: 'inspect' } });
    tracker.observe(event('user.message'));
    const turn = tracker.inspectTurn()!;
    for (const map of [
      turn.state.starts,
      turn.state.recorded,
      turn.state.blocking,
      turn.state.outstanding,
      turn.state.tools,
    ]) {
      // The maps' value types differ; only key order and retention matter here.
      const entries = map as Map<string, unknown>;
      for (const key of ['oldest', 'middle', 'newest']) entries.set(key, undefined);
      expect([...entries.keys()]).toEqual(['middle', 'newest']);
    }
    for (const key of ['oldest', 'middle', 'newest']) turn.state.answered.add(key);
    expect([...turn.state.answered]).toEqual(['middle', 'newest']);
    // Clear synthetic drafts before normal end/flush consumes them.
    turn.state.tools.clear();
    tracker.close();
    resetSessions();
    for (const borrowed of [false, true]) {
      const interaction = borrowed ? startInteraction({ emitPrompt: false }) : undefined;
      for (const id of ['oldest', 'middle', 'newest']) {
        const next = new SessionTracker({ session: { id }, interaction });
        next.observe(event('user.message'));
        next.observe(idle('requires_action'));
        next.close();
      }
      const maps = inspectSessions();
      expect([...(borrowed ? maps.borrowedTurns : maps.pausedTurns).keys()]).toEqual([
        'middle',
        'newest',
      ]);
      interaction?.end();
      resetSessions();
    }
  });
});

describe('preview events', () => {
  const text = (value: string) => [{ type: 'text', text: value }];
  const start = (id = 'message', type = 'agent.message'): Json => ({
    type: 'event_start',
    event: { type, id },
  });
  const delta = (value: string, id = 'message'): Json => ({
    type: 'event_delta',
    event_id: id,
    delta: { type: 'content_delta', index: 0, content: { type: 'text', text: value } },
  });
  const message = (value: string, id = 'message'): Json => ({
    type: 'agent.message',
    id,
    content: text(value),
  });
  const call: Json = {
    type: 'span.model_request_end',
    model_usage: { input_tokens: 10, output_tokens: 2 },
  };
  const idle = (type = 'end_turn'): Json => ({
    type: 'session.status_idle',
    stop_reason: { type },
  });
  const options = { userId: 'u', session: { id: 'previews' }, model: 'claude-haiku-5-5' };

  async function stream(events: Json[], each?: (event: Json) => void, stopAfter?: number) {
    let read = 0;
    for await (const event of trackSessionEvents(list(events), options)) {
      each?.(event);
      if (++read === stopAfter) break;
    }
  }

  // SDK CHANGELOG: 0.109.0 first added Managed Agents event delta streaming.
  const sdkVersion = (
    JSON.parse(
      readFileSync(
        new URL('../node_modules/@anthropic-ai/sdk/package.json', import.meta.url),
        'utf8',
      ),
    ) as { version: string }
  ).version;
  const [major, minor] = sdkVersion.split('.').map(Number);
  const supportsEventDeltas = major! > 0 || minor! >= 109;

  it.skipIf(!supportsEventDeltas)(
    'reads previews through the SDK event_deltas parser',
    async () => {
      const analytics = setup({ captureContent: true, emitLlmCalls: true });
      const events = [start(), delta('parsed'), message('parsed'), call, idle()];
      const client = new Anthropic({
        apiKey: 'test',
        fetch: async () =>
          new Response(
            events.map((e) => `event: ${String(e.type)}\ndata: ${JSON.stringify(e)}\n\n`).join(''),
            { headers: { 'content-type': 'text/event-stream' } },
          ),
      });
      const source = await client.beta.sessions.events.stream(options.session.id, {
        event_deltas: ['agent.message', 'agent.thinking'],
      });
      const read: unknown[] = [];
      for await (const event of trackSessionEvents(source, options)) read.push(event);
      expect(read).toEqual(events);
      expect(analytics.response().response_text).toBe('parsed');
      expect(analytics.named('ai_llm_response_received')[0]!.properties.output_text).toBe('parsed');
    },
  );

  it.each([
    'fresh',
    'interrupted',
    'ended',
    'errored',
    'closed',
    'paused-then-resumed',
    'caller-interaction',
    'spill',
  ])('never records preview text (%s)', async (path) => {
    const analytics = setup({
      captureContent: true,
      emitLlmCalls: true,
      ...(path === 'spill' ? { limits: { maxCallsPerInteraction: 1 } } : {}),
    });
    const previews = (suffix: string): Json[] => [
      {
        ...start(`message-${suffix}`),
        event: {
          type: 'agent.message',
          id: `message-${suffix}`,
          content: text(`preview-start-${suffix}`),
        },
      },
      delta(`preview-message-${suffix}`, `message-${suffix}`),
      {
        ...delta(`preview-unindexed-${suffix}`, `message-${suffix}`),
        delta: {
          type: 'content_delta',
          content: { type: 'text', text: `preview-unindexed-${suffix}` },
        },
      },
      start(`thinking-${suffix}`, 'agent.thinking'),
      delta(`preview-thinking-${suffix}`, `thinking-${suffix}`),
    ];
    const run = async () => {
      if (path === 'paused-then-resumed') {
        await stream([...previews('paused'), call, idle('requires_action')]);
        await stream([...previews('resumed'), call, idle()]);
        const answers = analytics.named('ai_response_received').map((e) => e.properties);
        expect(answers.map((e) => e.response_status)).toEqual(['paused', 'success']);
        expect(answers[1]!.interaction_id).toBe(answers[0]!.interaction_id);
      } else {
        const events = [
          ...previews(path),
          ...(path === 'interrupted' ? [{ type: 'user.interrupt' }] : []),
          { ...call, ...(path === 'interrupted' ? { is_error: true } : {}) },
          ...(path === 'ended' || path === 'interrupted' || path === 'spill' ? [idle()] : []),
          ...(path === 'errored'
            ? [
                {
                  type: 'session.error',
                  error: { type: 'model_request_failed_error', retry_status: { type: 'terminal' } },
                },
              ]
            : []),
        ];
        await stream(events, undefined, path === 'closed' ? events.length : undefined);
      }
    };
    if (path === 'caller-interaction') await aiInteraction({ userId: 'u' }, run);
    else await run();
    expect(analytics.named('ai_user_prompt_created')).toHaveLength(1);
    expect(analytics.named('ai_response_received').length).toBeGreaterThan(0);
    expect(analytics.named('ai_llm_response_received').length).toBeGreaterThan(0);
    expect(JSON.stringify(analytics.events)).not.toContain('preview-');
    for (const event of analytics.events) {
      expect(event.properties).not.toHaveProperty('response_text');
      expect(event.properties).not.toHaveProperty('output_text');
    }
  });

  it.each([false, true])(
    'preview-only fresh turn (capture %s), buffered control',
    async (captureContent) => {
      for (const preview of [false, true]) {
        resetSessions();
        const analytics = setup({ captureContent });
        await stream(
          preview ? [start(), delta('partial'), delta(' answer')] : [message('partial answer')],
        );
        expect(analytics.named('ai_user_prompt_created')).toHaveLength(1);
        expect(analytics.named('ai_response_received')).toHaveLength(1);
        expect(analytics.response()).toMatchObject({ response_status: 'cancelled' });
        expect(analytics.response().response_text).toBe(
          captureContent && !preview ? 'partial answer' : undefined,
        );
      }
    },
  );

  it('previews after a pause resume the answer, buffered control', async () => {
    for (const preview of [false, true]) {
      resetSessions();
      const analytics = setup({ captureContent: true });
      await stream([{ type: 'user.message' }, idle('requires_action')]);
      await stream(
        preview ? [start(), delta('resumed')] : [message('resumed')],
        undefined,
        preview ? 2 : 1,
      );
      const answers = analytics.named('ai_response_received').map((e) => e.properties);
      expect(answers.map((e) => e.response_status)).toEqual(['paused', 'cancelled']);
      expect(answers[1]!.interaction_id).toBe(answers[0]!.interaction_id);
      expect(answers[1]!.response_text).toBe(preview ? undefined : 'resumed');
      expect(analytics.named('ai_user_prompt_created')).toHaveLength(1);
    }
  });

  it('interrupt before the buffered message has no answer or call text', async () => {
    for (const preview of [false, true]) {
      resetSessions();
      const analytics = setup({ captureContent: true, emitLlmCalls: true });
      await stream([
        { type: 'user.message' },
        { type: 'span.model_request_start', id: 'request' },
        ...(preview ? [start(), delta('partial')] : [message('partial')]),
        { type: 'user.interrupt' },
        { ...call, is_error: true, model_request_start_id: 'request' },
        idle(),
      ]);
      expect(analytics.response()).toMatchObject({
        response_status: 'cancelled',
      });
      expect(analytics.response().response_text).toBe(preview ? undefined : 'partial');
      expect(
        analytics.named('ai_llm_response_received').map((e) => e.properties.output_text),
      ).toEqual([preview ? undefined : 'partial']);
    }
  });

  it('previews then buffered message record only buffered text without double counting', async () => {
    for (const preview of [false, true]) {
      resetSessions();
      const analytics = setup({ captureContent: true, emitLlmCalls: true });
      await stream([
        ...(preview ? [start(), delta('preview-only text')] : [message('complete')]),
        idle('requires_action'),
      ]);
      expect(analytics.named('ai_response_received')).toHaveLength(1);
      await stream([message('complete'), call, idle()]);
      expect(analytics.named('ai_response_received').at(-1)!.properties.response_text).toBe(
        'complete',
      );
      expect(
        analytics.named('ai_llm_response_received').map((e) => e.properties.output_text),
      ).toEqual(['complete']);
    }
  });

  it('previews and buffered message in one stream record only buffered output', () => {
    for (const preview of [false, true]) {
      resetSessions();
      const analytics = setup({ captureContent: true, emitLlmCalls: true });
      const tracker = new SessionTracker(options);
      if (preview) {
        tracker.observe(start());
        tracker.observe(delta('preview-only text'));
        expect(tracker.inspectTurn()?.state.answer).toBeUndefined();
        expect(tracker.inspectTurn()?.state.requestText).toBeUndefined();
      }
      tracker.observe(message('complete'));
      tracker.observe(call);
      tracker.observe(idle());
      tracker.close();
      expect(analytics.response().response_text).toBe('complete');
      expect(
        analytics.named('ai_llm_response_received').map((e) => e.properties.output_text),
      ).toEqual(['complete']);
    }
  });

  it.each(['end', 'error', 'close'] as const)(
    'preview-only output is absent on %s, buffered control',
    async (ending) => {
      for (const preview of [false, true]) {
        resetSessions();
        const analytics = setup({ captureContent: true });
        await stream([
          ...(preview ? [start(), delta('partial')] : [message('partial')]),
          ...(ending === 'end'
            ? [idle()]
            : ending === 'error'
              ? [
                  {
                    type: 'session.error',
                    error: {
                      type: 'mcp_authentication_failed_error',
                      retry_status: { type: 'terminal' },
                    },
                  },
                ]
              : []),
        ]);
        expect(analytics.response()).toMatchObject({
          response_status:
            ending === 'end' ? 'success' : ending === 'error' ? 'error' : 'cancelled',
        });
        expect(analytics.response().response_text).toBe(preview ? undefined : 'partial');
      }
    },
  );

  it('thinking previews open a turn without answer text, buffered control', async () => {
    for (const preview of [false, true]) {
      resetSessions();
      const analytics = setup({ captureContent: true });
      await stream(
        preview
          ? [start('thinking', 'agent.thinking')]
          : [{ type: 'agent.thinking', id: 'thinking' }],
      );
      expect(analytics.named('ai_user_prompt_created')).toHaveLength(1);
      expect(analytics.named('ai_response_received')).toHaveLength(1);
      expect(analytics.response().response_text).toBeUndefined();
    }
  });

  it('preview IDs do not mark buffered events as read, buffered control', async () => {
    for (const preview of [false, true]) {
      resetSessions();
      const analytics = setup({ captureContent: true, emitLlmCalls: true });
      await stream([
        ...(preview
          ? [
              { ...start(), id: 'message' },
              { ...delta('partial'), id: 'message' },
            ]
          : []),
        message('complete'),
        message('complete'),
        call,
        idle(),
      ]);
      expect(analytics.response().response_text).toBe('complete');
      expect(
        analytics.named('ai_llm_response_received').map((e) => e.properties.output_text),
      ).toEqual(['complete']);
    }
  });

  it('carries preview-opened state through pause without storing preview text', async () => {
    const analytics = setup({
      captureContent: true,
      emitLlmCalls: true,
      limits: { maxMapEntries: 2 },
    });
    await stream([start(), delta('partial'), idle('requires_action')]);
    const carried = inspectSessions().pausedTurns.get(options.session.id)!.state;
    expect(carried.answer).toBeUndefined();
    expect(carried.requestText).toBeUndefined();
    expect(carried).not.toHaveProperty('provisional');
    await stream([message('complete'), call, idle()]);
    expect(analytics.named('ai_response_received').at(-1)!.properties.response_text).toBe(
      'complete',
    );
    expect(
      analytics.named('ai_llm_response_received').map((e) => e.properties.output_text),
    ).toEqual(['complete']);
    const tracker = new SessionTracker({});
    for (const id of ['oldest', 'middle', 'newest']) {
      tracker.observe(start(id));
      tracker.observe(delta('x'.repeat(40_000), id));
    }
    expect(tracker.inspectTurn()!.state).not.toHaveProperty('provisional');
    expect(tracker.inspectTurn()!.state.answer).toBeUndefined();
    expect(tracker.inspectTurn()!.state.requestText).toBeUndefined();
    tracker.close();
  });

  it('only buffered text uses capture and redaction rules', async () => {
    for (const preview of [false, true]) {
      resetSessions();
      const analytics = setup({ captureContent: true, emitLlmCalls: true, redact: () => 'masked' });
      await stream([
        ...(preview ? [start(), delta('private')] : [message('private')]),
        call,
        idle(),
      ]);
      expect(analytics.response().response_text).toBe(preview ? undefined : 'masked');
      expect(analytics.named('ai_llm_response_received')[0]!.properties.output_text).toBe(
        preview ? undefined : 'masked',
      );
      expect(JSON.stringify(analytics.events)).not.toContain('private');
    }
  });
});
