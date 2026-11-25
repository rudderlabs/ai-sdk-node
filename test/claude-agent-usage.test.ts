import { messageStream } from './stream-helpers.ts';
// SDK-6111 (Claude Agent SDK adapter): turn extras across deployed-ID rows, provider hints, dated rows.
import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import type { SDKMessage, SDKResultMessage } from '@anthropic-ai/claude-agent-sdk';
import { describe, expect, it } from 'vitest';
import { aiInteraction, startInteraction, type PausedInteraction } from '../src/index.ts';
import { recordClaudeResult, trackMessages } from '../src/claude-agent-sdk/index.ts';
import { setup } from './helpers.ts';

const OLDER = 'claude-sonnet-4-5-20250929';
const NEWER = 'claude-sonnet-4-5-20251001';
const CANONICAL = 'claude-sonnet-4-5';

const assistant = (
  session: string,
  id: string,
  model: string,
  input: number,
  output: number,
  write = 0,
): SDKMessage =>
  ({
    type: 'assistant',
    session_id: session,
    uuid: randomUUID(),
    parent_tool_use_id: null,
    message: {
      id,
      role: 'assistant',
      model,
      content: [{ type: 'text', text: 'Hello' }],
      usage: {
        input_tokens: input,
        output_tokens: output,
        cache_read_input_tokens: 0,
        cache_creation_input_tokens: write,
      },
    },
  }) as never;

const row = (input: number, output: number, write: number, provider: string, cost: number) => ({
  inputTokens: input,
  outputTokens: output,
  cacheReadInputTokens: 0,
  cacheCreationInputTokens: write,
  costUSD: cost,
  provider,
  webSearchRequests: 0,
  contextWindow: 200000,
  maxOutputTokens: 32000,
});

const result = (
  session: string,
  usage: Record<string, unknown>,
  modelUsage: Record<string, unknown>,
  total: number,
): SDKResultMessage =>
  ({
    type: 'result',
    subtype: 'success',
    session_id: session,
    uuid: randomUUID(),
    is_error: false,
    num_turns: 2,
    duration_ms: 100,
    duration_api_ms: 90,
    total_cost_usd: total,
    stop_reason: 'end_turn',
    result: 'Hello',
    permission_denials: [],
    usage,
    modelUsage,
  }) as never;

/** One fresh turn, two main-loop deployed IDs of one family, each with its own modelUsage row. */
const c1Frames = (session: string, reverse = false): SDKMessage[] => {
  const calls = [
    assistant(session, 'call-0', OLDER, 10, 2, 3),
    assistant(session, 'call-1', NEWER, 20, 4, 7),
  ];
  return [
    ...(reverse ? calls.reverse() : calls),
    result(
      session,
      {
        input_tokens: 30,
        output_tokens: 6,
        cache_read_input_tokens: 0,
        cache_creation_input_tokens: 10,
        cache_creation: { ephemeral_1h_input_tokens: 8 },
        server_tool_use: { web_search_requests: 2, web_fetch_requests: 1 },
        service_tier: 'standard',
      },
      {
        [OLDER]: row(10, 2, 3, 'firstParty', 0.0001),
        [NEWER]: row(20, 4, 7, 'firstParty', 0.0002),
      },
      0.0003,
    ),
  ];
};

/** A resumed turn (no baseline): two dated IDs of one family whose rows carry different providers. */
const c2Frames = (session: string, first: string, second: string): SDKMessage[] => [
  assistant(session, 'call-0', OLDER, 100, 20),
  assistant(session, 'call-1', NEWER, 100, 20),
  result(
    session,
    {
      input_tokens: 200,
      output_tokens: 40,
      cache_read_input_tokens: 0,
      cache_creation_input_tokens: 0,
    },
    { [OLDER]: row(1000, 200, 0, first, 0.0024), [NEWER]: row(1000, 200, 0, second, 0.012) },
    0.0144,
  ),
];

const run = (frames: SDKMessage[], resumed: boolean) =>
  aiInteraction({ userId: 'u' }, async () => {
    const messages = (messageStream<SDKMessage>).bind(undefined, frames);
    for await (const _ of trackMessages(messages(), { resumed }));
  });

const turnExtras = (analytics: ReturnType<typeof setup>) => {
  const events = analytics.named('ai_llm_response_received').map((e) => e.properties);
  const breakdown = analytics.response().usage_breakdown as Array<Record<string, unknown>>;
  const n = (v: unknown) => (typeof v === 'number' ? v : 0);
  return {
    events: events.length,
    event1hTotal: events.reduce((a, e) => a + n(e.cache_write_1h_tokens), 0),
    event1hWithinWrites: events.every((e) => n(e.cache_write_1h_tokens) <= n(e.cache_write_tokens)),
    eventTiers: events.map((e) => String(e.service_tier)).sort(),
    eventServerTools: events.reduce((a, e) => a + n(e.server_tool_call_count), 0),
    // one row: a non-primary call without the tier would split the breakdown
    breakdown: breakdown.map((r) => [r.model, r.cache_write_1h_tokens, r.server_tool_call_count]),
  };
};

const conserved = {
  events: 2,
  event1hTotal: 8,
  event1hWithinWrites: true,
  eventTiers: ['standard', 'standard'],
  eventServerTools: 3,
  breakdown: [['claude-sonnet-4-5', 8, 3]],
};

describe('SDK-6111 Claude Agent SDK adapter', () => {
  it.each([false, true])(
    'C1 turn extras are allocated across separate deployed-ID rows (reverse: %s)',
    async (reverse) => {
      const analytics = setup({ emitLlmCalls: true });
      await run(c1Frames(`sdk-6111-c1-${randomUUID()}`, reverse), false);
      expect(turnExtras(analytics)).toEqual(conserved);
    },
  );

  it('C1 standalone result: turn extras across separate deployed-ID rows', () => {
    const analytics = setup({ emitLlmCalls: true });
    const frames = c1Frames(`sdk-6111-c1s-${randomUUID()}`);
    recordClaudeResult(frames.at(-1) as SDKResultMessage, { userId: 'u' });
    expect(turnExtras(analytics)).toEqual(conserved);
  });

  it.each([
    ['bedrock', 'firstParty'],
    ['firstParty', 'bedrock'],
  ])('C2 resumed provider hints are keyed by deployed ID (%s, %s)', async (first, second) => {
    const analytics = setup({ emitLlmCalls: true });
    await run(c2Frames(`sdk-6111-c2-${randomUUID()}`, first, second), true);
    const expected: Record<string, string> = { bedrock: 'aws.bedrock', firstParty: 'anthropic' };
    const providers = analytics
      .named('ai_llm_response_received')
      .map((e) => e.properties.provider as string)
      .sort();
    expect(providers).toEqual([expected[first], expected[second]].sort());
    const breakdown = analytics.response().usage_breakdown as Array<Record<string, unknown>>;
    expect(breakdown.map((r) => [r.provider, r.call_count]).sort()).toEqual(
      [
        [expected[first], 1],
        [expected[second], 1],
      ].sort(),
    );
  });

  it('dated rows: a standalone result credits each dated row as its own deployed ID', () => {
    const credited: Array<[string, number]> = [];
    setup({
      emitLlmCalls: true,
      credits: (call) => {
        credited.push([call.model!, call.callCount ?? 0]);
        return undefined;
      },
    });
    const frames = c1Frames(`sdk-6111-dated-${randomUUID()}`);
    recordClaudeResult(frames.at(-1) as SDKResultMessage, { userId: 'u' });
    // num_turns for the most expensive row, 1 for the others
    expect(credited.sort()).toEqual([
      [OLDER, 1],
      [NEWER, 2],
    ]);
  });
});

it('keeps the primary provider of a standalone result whose other row has call counts', () => {
  const analytics = setup({ emitLlmCalls: true });
  const modelUsage = {
    [OLDER]: row(10, 2, 0, 'firstParty', 0.002),
    [NEWER]: row(20, 4, 0, 'bedrock', 0.001),
  };
  const final = result(
    `sdk-6111-primary-${randomUUID()}`,
    { input_tokens: 30, output_tokens: 6 },
    modelUsage,
    0.003,
  );
  recordClaudeResult(final, { userId: 'u', callsByModel: { [NEWER]: 2 } });
  expect(analytics.response().primary_provider).toBe('anthropic');
});

const sharedCase = (name: string): SDKMessage[] =>
  (
    JSON.parse(
      readFileSync(
        new URL('../spec/fixtures/audit-normalisation-v0.1.json', import.meta.url),
        'utf8',
      ),
    ) as { calls: Array<{ name: string; input: { messages: SDKMessage[] } }> }
  ).calls.find((test) => test.name === name)!.input.messages;

describe('a subagent result naming another dated ID of the main family', () => {
  it.each([
    ['claude subagent result on an older dated id', NEWER, OLDER, false],
    ['claude subagent result on a newer dated id', OLDER, NEWER, false],
    ['claude subagent result on another dated id under one alias row', NEWER, OLDER, false],
    ['claude resumed subagent result on an older dated id', NEWER, OLDER, true],
  ])('%s: each ID keeps its own calls, tokens and agent', async (name, main, sub, resumed) => {
    const credited: Array<[string, number, string | undefined]> = [];
    const analytics = setup({
      emitLlmCalls: true,
      credits: (call) => {
        credited.push([call.model!, call.callCount, call.agentName]);
        return undefined;
      },
    });
    await run(sharedCase(name), resumed);
    expect(credited).toEqual([
      [sub, 1, 'researcher'],
      [main, 2, undefined],
    ]);
    const breakdown = analytics.response().usage_breakdown as Array<Record<string, unknown>>;
    expect(
      breakdown.map((r) => [r.agent_name, r.call_count, r.input_tokens, r.output_tokens]),
    ).toEqual([
      ['researcher', 1, 50, 5],
      [undefined, 2, 220, 30],
    ]);
    expect(analytics.response().finish_reason).toBe('end_turn');
  });
});

describe('only assistant messages name API model IDs', () => {
  it("an alias subagent result takes the streamed ID, not an earlier subagent result's", async () => {
    const frames = structuredClone(
      sharedCase('claude subagent result on a newer dated id'),
    ) as unknown as Array<{
      message: { content: Array<{ id?: string; tool_use_id?: string; input: object }> };
      tool_use_result: { usage: object };
      modelUsage?: object;
    }>;
    const launch = frames[0]!.message.content[0]!;
    const answer = structuredClone(frames[1]!);
    frames[0]!.message.content.push({
      ...launch,
      id: 'toolu_writer',
      input: { ...launch.input, subagent_type: 'writer' },
    });
    answer.message.content[0]!.tool_use_id = 'toolu_writer';
    Object.assign(answer.tool_use_result, { agentType: 'writer', resolvedModel: CANONICAL });
    Object.assign(answer.tool_use_result.usage, { input_tokens: 40, output_tokens: 4 });
    frames.splice(2, 0, answer);
    frames.at(-1)!.modelUsage = { [CANONICAL]: row(310, 39, 0, 'firstParty', 0.005) };
    const credited: Array<[string, number, string | undefined]> = [];
    const analytics = setup({
      emitLlmCalls: true,
      credits: (call) => {
        credited.push([call.model!, call.callCount, call.agentName]);
        return undefined;
      },
    });
    await run(frames as unknown as SDKMessage[], false);
    expect(credited.sort()).toEqual(
      [
        [NEWER, 1, 'researcher'],
        [OLDER, 1, 'writer'],
        [OLDER, 2, undefined],
      ].sort(),
    );
    expect(analytics.response()).toMatchObject({
      llm_call_count: 4,
      total_input_tokens: 310,
      total_output_tokens: 39,
    });
  });

  it.each<[Record<string, number>, Record<string, number>, Array<[string, number]>]>([
    // Counts are per modelUsage key: another ID's count neither renames a row nor counts for it.
    [
      { [CANONICAL]: 0.0002, 'claude-haiku-4-5': 0.0001 },
      { [NEWER]: 3 },
      [
        ['claude-haiku-4-5', 1],
        [CANONICAL, 1],
      ],
    ],
    [
      { [OLDER]: 0.0001, [NEWER]: 0.0002 },
      { [CANONICAL]: 3 },
      [
        [OLDER, 1],
        [NEWER, 1],
      ],
    ],
    [{ [CANONICAL]: 0.0002 }, { [CANONICAL]: 3 }, [[CANONICAL, 3]]],
  ])(
    'standalone call counts are per usage key and never rename a row (%j, %j)',
    (rows, callsByModel, expected) => {
      const credited: Array<[string, number]> = [];
      const analytics = setup({
        emitLlmCalls: true,
        credits: (call) => {
          credited.push([call.model!, call.callCount]);
          return undefined;
        },
      });
      const modelUsage = Object.fromEntries(
        Object.entries(rows).map(([alias, cost]) => [alias, row(10, 2, 0, 'firstParty', cost)]),
      );
      const final = result(
        `sdk-6111-f10-${randomUUID()}`,
        { input_tokens: 30, output_tokens: 6 },
        modelUsage,
        Object.values(rows).reduce((a, b) => a + b, 0),
      );
      recordClaudeResult(final, { userId: 'u', callsByModel });
      expect(credited.sort()).toEqual(expected.sort());
      expect(analytics.response().llm_call_count).toBe(expected.reduce((a, [, n]) => a + n, 0));
    },
  );
});

const turnEdges = (
  JSON.parse(
    readFileSync(
      new URL('../spec/fixtures/audit-normalisation-v0.1.json', import.meta.url),
      'utf8',
    ),
  ) as {
    claude_turn_edges: Array<{
      name: string;
      input: { messages: SDKMessage[]; reverse_range: [number, number] };
      expected: {
        credit_calls: Array<[string, string | null, number]>;
        reverse_credit_calls?: Array<[string, string | null, number]>;
        response: Record<string, unknown>;
      };
    }>;
  }
).claude_turn_edges;

it.each(
  turnEdges.flatMap((entry) =>
    ['in-process', 'json'].flatMap((mode) =>
      [false, true].map((reverse) => ({ ...entry, mode, reverse })),
    ),
  ),
)('G-d $name ($mode, reverse=$reverse)', async ({ input, expected, mode, reverse }) => {
  const credited: Array<[string, string | null, number]> = [];
  const analytics = setup({
    emitLlmCalls: true,
    credits: (call) => {
      credited.push([call.model!, call.agentName ?? null, call.inputTokens]);
      return 1;
    },
  });
  let i = startInteraction({ userId: 'u' });
  const snapshot = i.pause();
  if (mode === 'json')
    i = startInteraction({ resume: JSON.parse(JSON.stringify(snapshot)) as PausedInteraction });
  else i.resume();
  const frames = structuredClone(input.messages);
  const session = randomUUID();
  for (const frame of frames) Object.assign(frame, { session_id: session });
  if (reverse) {
    const [start, end] = input.reverse_range;
    frames.splice(start, end - start, ...frames.slice(start, end).reverse());
  }
  await i.run(async () => {
    const messages = (messageStream<SDKMessage>).bind(undefined, frames);
    for await (const _ of trackMessages(messages(), {
      usageBaseline: { modelUsage: {}, total_cost_usd: 0 },
    }));
  });
  i.end();
  expect(credited).toEqual(
    reverse ? (expected.reverse_credit_calls ?? expected.credit_calls) : expected.credit_calls,
  );
  expect(analytics.named('ai_response_received').at(-1)!.properties).toMatchObject(
    expected.response,
  );
  expect(
    analytics.named('ai_llm_response_received').map((event) => event.properties.input_tokens),
  ).toEqual(credited.map((call) => call[2]));
});

it.each([false, true])(
  'R7 consumer-injected exceptions stay app errors (outer=%s)',
  async (outer) => {
    for (const name of ['Error', 'TypeError', 'TimeoutError'])
      for (const afterResult of [false, true]) {
        const a = setup({ emitLlmCalls: true });
        const session = randomUUID();
        const error = new Error('application failed');
        error.name = name;
        const consume = async () => {
          async function* messages() {
            if (afterResult) {
              yield assistant(session, 'first', OLDER, 10, 2);
              yield result(
                session,
                { input_tokens: 10, output_tokens: 2 },
                { [OLDER]: row(10, 2, 0, 'firstParty', 0.01) },
                0.01,
              );
            }
            yield assistant(session, 'next', OLDER, 20, 4);
          }
          const tracked = trackMessages(messages(), { userId: 'u' });
          await tracked.next();
          if (afterResult) {
            await tracked.next();
            await tracked.next();
          }
          await expect(tracked.throw(error)).rejects.toBe(error);
        };
        if (outer) await aiInteraction({ userId: 'u' }, consume);
        else await consume();
        expect(a.named('ai_response_received').at(-1)!.properties).toMatchObject({
          response_status: 'error',
          error_type: 'app_error',
        });
      }
  },
);
it('R7 provider iteration errors keep provider classification', async () => {
  const a = setup();
  const error = new Error('provider failed');
  async function* messages() {
    yield assistant(randomUUID(), 'first', OLDER, 10, 2);
    throw error;
  }
  const tracked = trackMessages(messages(), { userId: 'u' });
  await tracked.next();
  await expect(tracked.next()).rejects.toBe(error);
  expect(a.named('ai_response_received').at(-1)!.properties).toMatchObject({
    response_status: 'error',
    error_type: 'api_error',
  });
});

it.each([false, true])('injected cancellation stays cancelled (outer=%s)', async (outer) => {
  for (const name of ['AbortError', 'CancelledError', 'APIUserAbortError']) {
    const a = setup({ emitLlmCalls: true });
    const error = new Error('cancelled');
    error.name = name;
    const consume = async () => {
      async function* messages() {
        yield assistant(randomUUID(), 'first', OLDER, 10, 2);
      }
      const stream = trackMessages(messages(), { userId: 'u' });
      await stream.next();
      await expect(stream.throw(error)).rejects.toBe(error);
    };
    if (outer) await aiInteraction({ userId: 'u' }, consume);
    else await consume();
    expect(a.named('ai_response_received').at(-1)!.properties).toMatchObject({
      response_status: 'cancelled',
      error_type: 'cancelled',
    });
  }
});
