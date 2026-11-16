import {
  BedrockRuntime,
  BedrockRuntimeClient,
  ConverseCommand,
  ConverseStreamCommand,
  ListAsyncInvokesCommand,
  ThrottlingException,
  ValidationException,
} from '@aws-sdk/client-bedrock-runtime';
import { describe, expect, it, vi } from 'vitest';
import { aiInteraction } from '../src/index.ts';
import { wrapBedrock } from '../src/bedrock/index.ts';
import { Interaction } from '../src/core/interaction.ts';
import { setup } from './helpers.ts';

type Reply = unknown;
type ReplyFn = (command: unknown, options?: unknown) => unknown;

/** A v3 client stand-in: `send` answers with the queued replies, in order. */
class FakeBedrock {
  readonly calls: unknown[] = [];
  readonly replies: Reply[];
  constructor(...replies: Reply[]) {
    this.replies = replies;
  }
  send(command: unknown, ...args: unknown[]): unknown {
    this.calls.push(command);
    const reply = this.replies.shift();
    const callback = args.at(-1);
    if (typeof callback === 'function') {
      queueMicrotask(() => (callback as (err: unknown, data?: unknown) => void)(null, reply));
      return undefined;
    }
    if (reply instanceof Error) return Promise.reject(reply);
    if (typeof reply === 'function') return Promise.resolve((reply as ReplyFn)(command, args[0]));
    return Promise.resolve(reply);
  }
  ping(): string {
    return 'pong';
  }
}

const modelId = 'us.anthropic.claude-sonnet-4-5-20250929-v1:0';
const messages = [{ role: 'user' as const, content: [{ text: 'hello' }] }];
const PRICES = {
  'claude-sonnet-4-5': {
    inputPerMtok: 3,
    outputPerMtok: 15,
    cachedInputPerMtok: 0.3,
    cacheWritePerMtok: 3.75,
  },
};
const usage = {
  inputTokens: 30,
  outputTokens: 8,
  cacheReadInputTokens: 10,
  cacheWriteInputTokens: 5,
};

async function* chunks(values: unknown[], error?: Error): AsyncGenerator {
  yield* values;
  if (error) throw error;
}

const answer = (stopReason: string, text = 'done') => ({
  output: { message: { role: 'assistant', content: [{ text }] } },
  usage: { inputTokens: 4, outputTokens: 2 },
  stopReason,
});

const streamOf = (events: unknown[], error?: Error) => ({
  stream: chunks(events, error),
  $metadata: { requestId: 'req-stream' },
});

const ending = [
  { contentBlockDelta: { contentBlockIndex: 0, delta: { text: 'done' } } },
  { messageStop: { stopReason: 'end_turn' } },
  { metadata: { usage: { inputTokens: 3, outputTokens: 2 } } },
];

async function drain(stream: AsyncIterable<unknown>): Promise<void> {
  for await (const _ of stream);
}

async function streamed(bedrock: { send(c: unknown, ...a: unknown[]): unknown }, options?: object) {
  const result = (await bedrock.send(
    new ConverseStreamCommand({ modelId, messages }),
    options,
  )) as { stream: AsyncIterable<unknown> };
  return result.stream;
}

describe('wrapBedrock: Converse', () => {
  it('returns the raw stream, untracked, when wrapping it fails', async () => {
    setup();
    const spy = vi.spyOn(Interaction.prototype, 'beforeEnd').mockImplementation(() => {
      throw new Error('tracking bug');
    });
    try {
      const seen: unknown[] = [];
      await aiInteraction({ userId: 'u' }, async () => {
        for await (const event of await streamed(wrapBedrock(new FakeBedrock(streamOf(ending)))))
          seen.push(event);
      });
      expect(seen).toEqual(ending);
    } finally {
      spy.mockRestore();
    }
  });

  it('passes the stream through untracked when opening it fails', async () => {
    setup();
    vi.spyOn(Interaction.prototype, 'streamOpened').mockImplementation(() => {
      throw new Error('tracking bug');
    });
    try {
      const seen: unknown[] = [];
      await aiInteraction({ userId: 'u' }, async () => {
        for await (const event of await streamed(wrapBedrock(new FakeBedrock(streamOf(ending)))))
          seen.push(event);
      });
      expect(seen).toEqual(ending);
    } finally {
      vi.restoreAllMocks();
    }
  });

  it('returns a frozen output and rethrows provider errors unchanged when tracking fails', async () => {
    setup();
    const frozen = Object.freeze({ stream: chunks(ending) });
    const result = (await wrapBedrock(new FakeBedrock(frozen)).send(
      new ConverseStreamCommand({ modelId, messages }),
    )) as { stream: AsyncIterable<unknown> };
    expect(result).toBe(frozen);
    const seen: unknown[] = [];
    for await (const event of result.stream) seen.push(event);
    expect(seen).toEqual(ending);
    vi.spyOn(Interaction.prototype, 'recordCall').mockImplementation(() => {
      throw new Error('tracking bug');
    });
    try {
      const mine = new Error('throttled');
      await expect(
        wrapBedrock(new FakeBedrock(mine)).send(new ConverseCommand({ modelId, messages })),
      ).rejects.toBe(mine);
    } finally {
      vi.restoreAllMocks();
    }
  });

  it('normalises usage (inputTokens excludes cache), prices it and records tools', async () => {
    const analytics = setup({ prices: PRICES, toolBreakdown: true, emitLlmCalls: true });
    const raw = new FakeBedrock({
      output: {
        message: {
          content: [
            { text: 'Checking.' },
            { toolUse: { toolUseId: 'tool-1', name: 'lookup', input: { id: 42 } } },
          ],
        },
      },
      usage,
      stopReason: 'tool_use',
      $metadata: { requestId: 'request-1' },
    });
    const bedrock = wrapBedrock(raw);
    await aiInteraction({ userId: 'u' }, () =>
      bedrock.send(new ConverseCommand({ modelId, messages })),
    );
    // (30*3 + 10*0.3 + 5*3.75 + 8*15) / 1e6
    const cost = 0.00023175;
    expect(analytics.response()).toMatchObject({
      primary_provider: 'aws.bedrock',
      primary_model: 'claude-sonnet-4-5',
      total_input_tokens: 45,
      total_cached_input_tokens: 10,
      total_output_tokens: 8,
      total_cost_usd: cost,
      tool_call_count: 1,
      finish_reason: 'tool_calls',
      tool_breakdown: [{ tool_name: 'lookup', call_count: 1 }],
    });
    expect(analytics.one('ai_llm_response_received').properties).toMatchObject({
      response_id: 'request-1',
      model: 'claude-sonnet-4-5',
      input_tokens: 45,
      cached_input_tokens: 10,
      cost_usd: cost,
    });
    expect(analytics.integrations()).toEqual(['bedrock', 'bedrock', 'bedrock']);
    expect(bedrock.unwrapped).toBe(raw);
    expect(bedrock.ping()).toBe('pong');
  });

  it.each([
    ['end_turn', 'stop'],
    ['stop_sequence', 'stop'],
    ['tool_use', 'tool_calls'],
    ['max_tokens', 'length'],
    ['guardrail_intervened', 'content_filter'],
    ['content_filtered', 'content_filter'],
    ['model_context_window_exceeded', 'model_context_window_exceeded'],
  ])('maps stopReason %s to finish_reason %s', async (stopReason, finish) => {
    const analytics = setup();
    await aiInteraction({ userId: 'u' }, () =>
      wrapBedrock(new FakeBedrock(answer(stopReason))).send(
        new ConverseCommand({ modelId, messages }),
      ),
    );
    expect(analytics.response().finish_reason).toBe(finish);
  });

  it('reports an answer cut off at max_tokens as incomplete with error_type length', async () => {
    const analytics = setup();
    await aiInteraction({ userId: 'u' }, () =>
      wrapBedrock(new FakeBedrock(answer('max_tokens'))).send(
        new ConverseCommand({ modelId, messages }),
      ),
    );
    expect(analytics.response()).toMatchObject({
      response_status: 'incomplete',
      error_type: 'length',
      finish_reason: 'length',
    });
  });

  it.each([false, true])(
    'records tool results: json block, text block (JSON or not), error status',
    async (failed) => {
      const analytics = setup({ toolBreakdown: true });
      const toolUse = (id: string, name: string) => ({
        toolUse: { toolUseId: id, name, input: {} },
      });
      const raw = new FakeBedrock(
        {
          output: {
            message: {
              content: [
                toolUse('t1', 'json_tool'),
                toolUse('t2', 'text_tool'),
                toolUse('t3', 'bad'),
                toolUse('t4', 'json_string_tool'),
              ],
            },
          },
          usage,
          stopReason: 'tool_use',
        },
        answer('end_turn'),
      );
      const bedrock = wrapBedrock(raw);
      const results = [
        {
          toolResult: {
            toolUseId: 't1',
            status: 'success',
            content: [{ json: failed ? { successful: false } : { ok: 1 } }],
          },
        },
        {
          toolResult: {
            toolUseId: 't2',
            content: [{ text: failed ? '{"successful":false}' : 'plain text' }],
          },
        },
        { toolResult: { toolUseId: 't3', status: 'error', content: [{ text: '{"e":1}' }] } },
        // A json block is already decoded: a JSON string value is never parsed again.
        {
          toolResult: {
            toolUseId: 't4',
            status: 'success',
            content: [{ json: '{"successful":false}' }],
          },
        },
        { toolResult: { content: [{ text: 'no id: ignored' }] } },
      ];
      await aiInteraction({ userId: 'u' }, async () => {
        await bedrock.send(new ConverseCommand({ modelId, messages }));
        await bedrock.send(
          new ConverseCommand({
            modelId,
            messages: [...messages, { role: 'user', content: results }] as never,
          }),
        );
      });
      expect(analytics.response().tool_breakdown).toEqual([
        { tool_name: 'bad', call_count: 1, error_count: 1, error_types: { api_error: 1 } },
        { tool_name: 'json_string_tool', call_count: 1, error_count: 0 },
        {
          tool_name: 'json_tool',
          call_count: 1,
          error_count: failed ? 1 : 0,
          ...(failed ? { error_types: { api_error: 1 } } : {}),
        },
        {
          tool_name: 'text_tool',
          call_count: 1,
          error_count: failed ? 1 : 0,
          ...(failed ? { error_types: { api_error: 1 } } : {}),
        },
      ]);
    },
  );

  it('passes the parsed json / text result to declared tool events', async () => {
    const seen: unknown[] = [];
    const analytics = setup({
      eventRules: {
        tools: {
          a: { event: 'a_done', properties: (_args, result) => (seen.push(result), {}) },
          b: { event: 'b_done', properties: (_args, result) => (seen.push(result), {}) },
          c: { event: 'c_done', properties: (_args, result) => (seen.push(result), {}) },
        },
      },
    });
    const call = (id: string, name: string) => ({ toolUse: { toolUseId: id, name, input: {} } });
    const bedrock = wrapBedrock(
      new FakeBedrock(
        {
          output: { message: { content: [call('a1', 'a'), call('b1', 'b'), call('c1', 'c')] } },
          usage,
          stopReason: 'tool_use',
        },
        answer('end_turn'),
      ),
    );
    const content = [
      { toolResult: { toolUseId: 'a1', content: [{ json: { temperature_c: 18 } }] } },
      { toolResult: { toolUseId: 'b1', content: [{ text: '{"n":2}' }] } },
      { toolResult: { toolUseId: 'c1', content: [{ text: 'hi' }, { text: 'there' }] } },
    ];
    await aiInteraction({ userId: 'u' }, async () => {
      await bedrock.send(new ConverseCommand({ modelId, messages }));
      await bedrock.send(
        new ConverseCommand({ modelId, messages: [...messages, { role: 'user', content }] }),
      );
    });
    expect(seen).toEqual([{ temperature_c: 18 }, { n: 2 }, [{ text: 'hi' }, { text: 'there' }]]);
    expect(analytics.names()).toContain('c_done');
  });

  it.each([
    [
      new ThrottlingException({ message: 'slow', $metadata: { httpStatusCode: 429 } }),
      'rate_limit',
    ],
    [
      new ValidationException({ message: 'bad', $metadata: { httpStatusCode: 400 } }),
      'invalid_request',
    ],
  ])('records %s as a failed call and rethrows it', async (error, errorType) => {
    const analytics = setup({ emitLlmCalls: true });
    await expect(
      wrapBedrock(new FakeBedrock(error)).send(new ConverseCommand({ modelId, messages })),
    ).rejects.toBe(error);
    expect(analytics.response()).toMatchObject({ response_status: 'error', error_type: errorType });
    expect(analytics.one('ai_llm_response_received').properties).toMatchObject({
      model: 'claude-sonnet-4-5',
      error_type: errorType,
    });
  });

  it('passes callback-style send through untracked', async () => {
    const analytics = setup();
    const raw = new FakeBedrock(answer('end_turn'));
    const data = await new Promise((resolve) => {
      const result = wrapBedrock(raw).send(
        new ConverseCommand({ modelId, messages }),
        (_err: unknown, value?: unknown) => resolve(value),
      );
      expect(result).toBeUndefined();
    });
    expect(data).toMatchObject({ stopReason: 'end_turn' });
    expect(analytics.events).toEqual([]);
  });

  it('does not end an explicit interaction on a callback-style send', async () => {
    const analytics = setup();
    const bedrock = wrapBedrock(new FakeBedrock(answer('end_turn'), answer('max_tokens')));
    await aiInteraction({ userId: 'u' }, async () => {
      await new Promise((resolve) =>
        bedrock.send(new ConverseCommand({ modelId, messages }), {}, resolve),
      );
      await bedrock.send(new ConverseCommand({ modelId, messages }));
    });
    expect(analytics.response()).toMatchObject({ llm_call_count: 1, finish_reason: 'length' });
  });

  it('passes other commands through', async () => {
    const analytics = setup();
    const other = new ListAsyncInvokesCommand({});
    const raw = new FakeBedrock({ asyncInvokeSummaries: [] });
    await expect(wrapBedrock(raw).send(other)).resolves.toEqual({ asyncInvokeSummaries: [] });
    expect(raw.calls).toEqual([other]);
    expect(analytics.events).toEqual([]);
  });

  it('tracks the aggregated BedrockRuntime converse() and converseStream()', async () => {
    const analytics = setup();
    const raw = new BedrockRuntime({ region: 'us-east-1' });
    const fake = new FakeBedrock(answer('end_turn'), streamOf(ending));
    raw.send = fake.send.bind(fake) as never;
    const bedrock = wrapBedrock(raw);
    await aiInteraction({ userId: 'u' }, async () => {
      await bedrock.converse({ modelId, messages });
      const result = await bedrock.converseStream({ modelId, messages });
      await drain(result.stream!);
    });
    expect(fake.calls.map((c) => c?.constructor)).toEqual([ConverseCommand, ConverseStreamCommand]);
    expect(analytics.response()).toMatchObject({
      llm_call_count: 2,
      total_input_tokens: 7,
      total_output_tokens: 4,
    });
  });

  it('exposes converse() only when the client has it', () => {
    setup();
    const plain = wrapBedrock(new BedrockRuntimeClient({ region: 'us-east-1' }));
    expect((plain as unknown as Record<string, unknown>).converse).toBeUndefined();
    expect(typeof wrapBedrock(new BedrockRuntime({ region: 'us-east-1' })).converse).toBe(
      'function',
    );
  });
});

describe('wrapBedrock: ConverseStream', () => {
  const toolStream = [
    { messageStart: { role: 'assistant' } },
    { contentBlockDelta: { contentBlockIndex: 0, delta: { text: 'Checking.' } } },
    { contentBlockStop: { contentBlockIndex: 0 } },
    {
      contentBlockStart: {
        contentBlockIndex: 1,
        start: { toolUse: { toolUseId: 'tool-2', name: 'weather' } },
      },
    },
    { contentBlockDelta: { contentBlockIndex: 1, delta: { toolUse: { input: '{"city":' } } } },
    { contentBlockDelta: { contentBlockIndex: 1, delta: { toolUse: { input: '"Paris"}' } } } },
    { contentBlockStop: { contentBlockIndex: 1 } },
    { messageStop: { stopReason: 'tool_use' } },
    { metadata: { usage } },
  ];

  it('records usage from metadata, tools by content block index, response_id and TTFT', async () => {
    const args: unknown[] = [];
    const analytics = setup({
      prices: PRICES,
      emitLlmCalls: true,
      eventRules: {
        tools: { weather: { event: 'weather_checked', properties: (a) => (args.push(a), {}) } },
      },
    });
    await aiInteraction({ userId: 'u' }, async () => {
      await drain(await streamed(wrapBedrock(new FakeBedrock(streamOf(toolStream)))));
    });
    expect(analytics.response()).toMatchObject({
      response_status: 'success',
      total_input_tokens: 45,
      total_cached_input_tokens: 10,
      total_output_tokens: 8,
      total_cost_usd: 0.00023175,
      tool_call_count: 1,
      finish_reason: 'tool_calls',
      time_to_first_token_ms: expect.any(Number),
    });
    expect(analytics.one('ai_llm_response_received').properties.response_id).toBe('req-stream');
    expect(args).toEqual([{ city: 'Paris' }]);
  });

  it('keeps unparseable streamed tool input as text', async () => {
    const args: unknown[] = [];
    setup({
      eventRules: { tools: { weather: { event: 'w', properties: (a) => (args.push(a), {}) } } },
    });
    const events = toolStream.filter(
      (e) => !('contentBlockDelta' in e && e.contentBlockDelta.delta.toolUse),
    );
    events.splice(4, 0, {
      contentBlockDelta: { contentBlockIndex: 1, delta: { toolUse: { input: '{"city"' } } },
    });
    await aiInteraction({ userId: 'u' }, async () => {
      await drain(await streamed(wrapBedrock(new FakeBedrock(streamOf(events)))));
    });
    expect(args).toEqual(['{"city"']);
  });

  it('records a stream that ends without messageStop as api_error, keeping its tools', async () => {
    const analytics = setup({ toolBreakdown: true });
    await drain(
      await streamed(wrapBedrock(new FakeBedrock(streamOf(toolStream.slice(0, 6))))),
    ).catch(() => {});
    expect(analytics.response()).toMatchObject({
      response_status: 'error',
      error_type: 'api_error',
      tool_call_count: 1,
    });
  });

  it.each([
    [new ThrottlingException({ message: 'slow', $metadata: {} }), 'rate_limit'],
    [new ValidationException({ message: 'bad', $metadata: {} }), 'invalid_request'],
  ])('records %s thrown mid-stream and ends the ephemeral interaction', async (error, type) => {
    const analytics = setup({ toolBreakdown: true });
    const stream = await streamed(
      wrapBedrock(new FakeBedrock(streamOf(toolStream.slice(0, 5), error))),
    );
    await expect(drain(stream)).rejects.toBe(error);
    expect(analytics.response()).toMatchObject({
      response_status: 'error',
      error_type: type,
      tool_call_count: 1,
      tool_breakdown: [{ tool_name: 'weather', call_count: 1 }],
    });
  });

  it('keeps the usage reported before a stream fails, on the call and the answer', async () => {
    const analytics = setup({ prices: PRICES, emitLlmCalls: true });
    const error = new ThrottlingException({ message: 'slow', $metadata: { httpStatusCode: 429 } });
    await aiInteraction({ userId: 'u' }, async () => {
      await drain(await streamed(wrapBedrock(new FakeBedrock(streamOf(toolStream, error))))).catch(
        () => {},
      );
    });
    const call = analytics.one('ai_llm_response_received').properties;
    expect(call).toMatchObject({
      error_type: 'rate_limit',
      input_tokens: 45,
      output_tokens: 8,
      cached_input_tokens: 10,
      cache_write_tokens: 5,
    });
    expect(analytics.response()).toMatchObject({
      response_status: 'error',
      error_type: 'rate_limit',
      llm_call_count: 1,
      total_input_tokens: 45,
      total_output_tokens: 8,
    });
  });

  it('does not end an explicit interaction on a stream error: a retry joins the same answer', async () => {
    const analytics = setup({ emitLlmCalls: true });
    const error = new ThrottlingException({ message: 'slow', $metadata: {} });
    const bedrock = wrapBedrock(
      new FakeBedrock(streamOf(toolStream.slice(0, 5), error), answer('end_turn')),
    );
    await aiInteraction({ userId: 'u' }, async () => {
      await drain(await streamed(bedrock)).catch(() => {});
      await bedrock.send(new ConverseCommand({ modelId, messages }));
    });
    expect(analytics.response()).toMatchObject({
      response_status: 'success',
      llm_call_count: 2,
      finish_reason: 'stop',
    });
    expect(analytics.named('ai_llm_response_received').map((e) => e.properties.error_type)).toEqual(
      ['rate_limit', undefined],
    );
  });

  it('records break as cancelled, tokens kept, unpriced', async () => {
    const analytics = setup({ prices: PRICES });
    await aiInteraction({ userId: 'u' }, async () => {
      for await (const _ of await streamed(wrapBedrock(new FakeBedrock(streamOf(ending))))) break;
    });
    expect(analytics.response()).toMatchObject({
      response_status: 'cancelled',
      error_type: 'cancelled',
    });
    expect(analytics.response()).not.toHaveProperty('total_cost_usd');
  });

  it('records an AbortSignal abort mid-stream as cancelled', async () => {
    const analytics = setup({ prices: PRICES });
    const controller = new AbortController();
    // As the SDK's HTTP handler does: the body stream fails with an AbortError once aborted.
    const reply = (_command: unknown, options?: { abortSignal?: AbortSignal }) => ({
      stream: (async function* () {
        yield ending[0];
        await new Promise((resolve) => options?.abortSignal?.addEventListener('abort', resolve));
        throw Object.assign(new Error('Request aborted'), { name: 'AbortError' });
      })(),
    });
    const stream = await streamed(wrapBedrock(new FakeBedrock(reply)), {
      abortSignal: controller.signal,
    });
    const done = drain(stream).catch((e: unknown) => e);
    setTimeout(() => controller.abort(), 5);
    expect(await done).toMatchObject({ name: 'AbortError' });
    expect(analytics.response()).toMatchObject({
      response_status: 'cancelled',
      error_type: 'cancelled',
    });
    expect(analytics.response()).not.toHaveProperty('total_cost_usd');
  });

  it('keeps an answer open while its handler returns the ConverseStream output', async () => {
    const analytics = setup();
    const result = await aiInteraction({ userId: 'u' }, () =>
      wrapBedrock(new FakeBedrock(streamOf(ending))).send(
        new ConverseStreamCommand({ modelId, messages }),
      ),
    );
    expect(analytics.named('ai_response_received')).toHaveLength(0);
    await drain((result as { stream: AsyncIterable<unknown> }).stream);
    expect(analytics.response()).toMatchObject({
      response_status: 'success',
      total_input_tokens: 3,
      finish_reason: 'stop',
    });
  });
});

it('applies nested Bedrock wrapper metadata before per-call delivery', async () => {
  const analytics = setup({ emitLlmCalls: true });
  const wrapped = wrapBedrock(
    wrapBedrock(new FakeBedrock({ ...answer('end_turn'), $metadata: { requestId: 'nested' } })),
    {
      callPurpose: 'answer',
      byok: true,
    },
  );
  await aiInteraction({ userId: 'u' }, () =>
    wrapped.send(new ConverseCommand({ modelId, messages })),
  );
  expect(analytics.one('ai_llm_response_received').properties).toMatchObject({
    call_purpose: 'answer',
    byok: true,
  });
});
