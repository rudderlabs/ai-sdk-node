// The real @google/genai client against the mock server's scripted replies.
import {
  ApiError,
  FunctionCallingConfigMode,
  GoogleGenAI,
  type CallableTool,
  type PartListUnion,
  type GenerateContentResponse,
  type Part,
} from '@google/genai';
import { startMockLlmServer, type MockLlmServer, type ScriptedReply } from '@internal/testkit';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { aiInteraction, registerPrice } from '../src/index.ts';
import { wrapGoogleGenAI } from '../src/google-genai/index.ts';
import { Interaction } from '../src/core/interaction.ts';
import { setup } from './helpers.ts';

let llm: MockLlmServer;
beforeAll(async () => {
  llm = await startMockLlmServer();
});
beforeEach(() => llm.reset());
afterEach(() => {
  vi.restoreAllMocks();
});
afterAll(() => llm.close());

const MODEL = 'gemini-2.5-flash';
const client = (vertexai = false) =>
  new GoogleGenAI({ vertexai, apiKey: 'test-key', httpOptions: { baseUrl: llm.googleBaseUrl } });

type Usage = NonNullable<GenerateContentResponse['usageMetadata']>;
let responses = 0;
// A null finishReason is a chunk before the stream's last one.
const reply = (parts: Part[], usageMetadata: Usage, finishReason: string | null = 'STOP') => ({
  candidates: [
    { content: { role: 'model', parts }, index: 0, ...(finishReason ? { finishReason } : {}) },
  ],
  usageMetadata,
  modelVersion: MODEL,
  responseId: `resp-${String(++responses)}`,
});
const json = (body: unknown): ScriptedReply => ({ json: body });
const sse = (...chunks: unknown[]): ScriptedReply => ({ sse: chunks.map((data) => ({ data })) });
const weather = (id?: string): Part => ({
  functionCall: { ...(id ? { id } : {}), name: 'get_weather', args: { city: 'Paris' } },
});

/** A tool the SDK runs itself (automatic function calling). */
const weatherTool: CallableTool = {
  tool: () =>
    Promise.resolve({
      functionDeclarations: [{ name: 'get_weather', description: 'Weather for a city' }],
    }),
  callTool: (calls) =>
    Promise.resolve(
      calls.map((c) => ({
        functionResponse: {
          ...(c.id ? { id: c.id } : {}),
          name: c.name ?? '',
          response: { output: { tempC: 20 } },
        },
      })),
    ),
};

describe('wrapGoogleGenAI', () => {
  it('reads thinking, cached and tool-use prompt tokens, parallel calls from STOP parts, and prices once', async () => {
    const analytics = setup();
    registerPrice(MODEL, {
      inputPerMtok: 0.3,
      outputPerMtok: 2.5,
      cachedInputPerMtok: 0.03,
      provider: 'google',
    });
    llm.script(
      'google.generate',
      json(
        reply(
          [
            { text: 'Planning the lookups', thought: true },
            { text: 'Checking.' },
            weather('a'),
            weather('b'),
          ],
          {
            promptTokenCount: 40,
            cachedContentTokenCount: 10,
            toolUsePromptTokenCount: 5,
            candidatesTokenCount: 8,
            thoughtsTokenCount: 12,
            totalTokenCount: 65,
          },
        ),
      ),
    );
    await aiInteraction({ userId: 'u' }, () =>
      wrapGoogleGenAI(client()).models.generateContent({ model: MODEL, contents: 'Weather?' }),
    );
    // Priced from the `google` alias of `gcp.gemini`.
    expect(analytics.response()).toMatchObject({
      primary_provider: 'gcp.gemini',
      total_input_tokens: 45,
      total_output_tokens: 20,
      total_reasoning_tokens: 12,
      total_cached_input_tokens: 10,
      total_tokens: 65,
      tool_call_count: 2,
      finish_reason: 'tool_calls',
    });
    expect(analytics.response().total_cost_usd).toBeCloseTo(
      (35 * 0.3 + 10 * 0.03 + 20 * 2.5) / 1e6,
      15,
    );
  });

  it('omits reasoning tokens when Gemini reports no thoughts', async () => {
    const analytics = setup();
    llm.script(
      'google.generate',
      json(reply([{ text: 'Hi' }], { promptTokenCount: 3, candidatesTokenCount: 1 })),
    );
    await wrapGoogleGenAI(client()).models.generateContent({ model: MODEL, contents: 'Hi' });
    expect(analytics.response()).not.toHaveProperty('total_reasoning_tokens');
    expect(analytics.response().usage_breakdown).toEqual([
      expect.not.objectContaining({ reasoning_tokens: expect.anything() }),
    ]);
  });

  it('sends requested_model when Gemini serves another model for an alias', async () => {
    const analytics = setup();
    llm.script(
      'google.generate',
      json({
        ...reply([{ text: 'Hi' }], { promptTokenCount: 3, candidatesTokenCount: 1 }),
        modelVersion: 'gemini-3.6-flash',
      }),
    );
    await wrapGoogleGenAI(client()).models.generateContent({
      model: 'gemini-3.5-flash',
      contents: 'Hi',
    });
    expect(analytics.response().usage_breakdown).toEqual([
      expect.objectContaining({ model: 'gemini-3.6-flash', requested_model: 'gemini-3.5-flash' }),
    ]);
  });

  it.each([false, true])(
    'sends requested_model on a streamed call served by another model (vertexai: %s)',
    async (vertexai) => {
      const analytics = setup({ emitLlmCalls: true });
      llm.script(
        'google.stream',
        sse({
          ...reply([{ text: 'Hi' }], { promptTokenCount: 3, candidatesTokenCount: 1 }),
          modelVersion: 'gemini-3.6-flash',
        }),
      );
      const stream = await wrapGoogleGenAI(client(vertexai)).models.generateContentStream({
        model: 'gemini-3.5-flash',
        contents: 'Hi',
      });
      for await (const _ of stream);
      expect(analytics.one('ai_llm_response_received').properties).toMatchObject({
        model: 'gemini-3.6-flash',
        requested_model: 'gemini-3.5-flash',
      });
      expect(analytics.response().usage_breakdown).toEqual([
        expect.objectContaining({ model: 'gemini-3.6-flash', requested_model: 'gemini-3.5-flash' }),
      ]);
    },
  );

  it('takes the last running usage total of a stream, never the sum', async () => {
    const analytics = setup();
    llm.script(
      'google.stream',
      sse(
        reply(
          [{ text: 'It is ' }],
          { promptTokenCount: 10, candidatesTokenCount: 2, thoughtsTokenCount: 4 },
          null,
        ),
        reply([{ text: 'sunny.' }], {
          promptTokenCount: 10,
          candidatesTokenCount: 5,
          thoughtsTokenCount: 4,
        }),
      ),
    );
    await aiInteraction({ userId: 'u' }, async () => {
      const stream = await wrapGoogleGenAI(client()).models.generateContentStream({
        model: MODEL,
        contents: 'Hi',
      });
      for await (const _ of stream);
    });
    expect(analytics.response()).toMatchObject({
      llm_call_count: 1,
      total_input_tokens: 10,
      total_output_tokens: 9,
      total_reasoning_tokens: 4,
      finish_reason: 'stop',
      time_to_first_token_ms: expect.any(Number),
    });
  });

  it('labels a Vertex AI chat gcp.vertex_ai and prices it from a gcp.vertex_ai price', async () => {
    const analytics = setup();
    registerPrice(MODEL, { inputPerMtok: 9, outputPerMtok: 9, provider: 'gcp.gemini' });
    registerPrice(MODEL, { inputPerMtok: 1, outputPerMtok: 2, provider: 'gcp.vertex_ai' });
    llm.script(
      'google.generate',
      json(reply([{ text: 'Hi' }], { promptTokenCount: 4, candidatesTokenCount: 1 })),
    );
    const chat = wrapGoogleGenAI(client(true)).chats.create({ model: MODEL });
    await chat.sendMessage({ message: 'hello' });
    expect(analytics.response()).toMatchObject({
      primary_provider: 'gcp.vertex_ai',
      total_cost_usd: 6 / 1e6,
    });
    expect(llm.requests[0]!.path).toBe(
      `/v1beta1/publishers/google/models/${MODEL}:generateContent`,
    );
  });

  it('counts automatic function calling as one call per request, tools from its history, usage unpriced', async () => {
    const analytics = setup({ eventRules: { tools: { get_weather: 'weather_checked' } } });
    registerPrice(MODEL, { inputPerMtok: 1, outputPerMtok: 2, provider: 'google' });
    llm.script(
      'google.generate',
      json(reply([weather('w1')], { promptTokenCount: 10, candidatesTokenCount: 3 })),
      json(reply([{ text: 'Sunny.' }], { promptTokenCount: 20, candidatesTokenCount: 2 })),
    );
    await aiInteraction({ userId: 'u' }, () =>
      wrapGoogleGenAI(client()).models.generateContent({
        model: MODEL,
        contents: 'Weather in Paris?',
        config: { tools: [weatherTool] },
      }),
    );
    expect(llm.requests).toHaveLength(2);
    const response = analytics.response();
    // Only the final request's usage comes back: partial, so it stays unpriced.
    expect(response).toMatchObject({
      llm_call_count: 2,
      tool_call_count: 1,
      total_input_tokens: 20,
      total_output_tokens: 2,
    });
    expect(response).not.toHaveProperty('total_cost_usd');
    expect(analytics.named('weather_checked')).toHaveLength(1);
  });

  it('sums the requests of a streamed automatic function calling run exactly', async () => {
    const analytics = setup();
    registerPrice(MODEL, { inputPerMtok: 1, outputPerMtok: 2, provider: 'google' });
    llm.script(
      'google.stream',
      sse(
        reply([weather('w1')], {
          promptTokenCount: 10,
          candidatesTokenCount: 3,
          thoughtsTokenCount: 2,
        }),
      ),
      sse(
        reply([{ text: 'Sun' }], { promptTokenCount: 20, candidatesTokenCount: 1 }, null),
        reply([{ text: 'ny.' }], { promptTokenCount: 20, candidatesTokenCount: 2 }),
        // a usage-only chunk after the finish still belongs to that request
        { usageMetadata: { promptTokenCount: 20, candidatesTokenCount: 2 }, modelVersion: MODEL },
      ),
    );
    const chunks: GenerateContentResponse[] = [];
    await aiInteraction({ userId: 'u' }, async () => {
      const stream = await wrapGoogleGenAI(client()).models.generateContentStream({
        model: MODEL,
        contents: 'Weather in Paris?',
        config: { tools: [weatherTool] },
      });
      for await (const chunk of stream) chunks.push(chunk);
    });
    expect(llm.requests).toHaveLength(2);
    const response = analytics.response();
    expect(response).toMatchObject({ llm_call_count: 2, tool_call_count: 1 });
    if (chunks.some((c) => c.functionCalls?.length))
      expect(response).toMatchObject({
        total_input_tokens: 30,
        total_output_tokens: 7,
        total_reasoning_tokens: 2,
        total_cost_usd: (30 + 7 * 2) / 1e6,
      });
    else {
      // Older SDKs don't stream the function-calling request: its usage is unknown, so unpriced.
      expect(response).toMatchObject({ total_input_tokens: 20, total_output_tokens: 2 });
      expect(response).not.toHaveProperty('total_cost_usd');
    }
  });

  it("does not count a chat's earlier tool turns again", async () => {
    const analytics = setup();
    llm.script(
      'google.generate',
      json(reply([weather('w1')], { promptTokenCount: 10, candidatesTokenCount: 3 })),
      json(reply([{ text: 'Sunny.' }], { promptTokenCount: 20, candidatesTokenCount: 2 })),
      json(
        reply([{ text: 'You are welcome.' }], { promptTokenCount: 30, candidatesTokenCount: 4 }),
      ),
    );
    const chat = wrapGoogleGenAI(client()).chats.create({
      model: MODEL,
      config: { tools: [weatherTool] },
    });
    await chat.sendMessage({ message: 'Weather in Paris?' });
    await chat.sendMessage({ message: 'Thanks' });
    const [first, second] = analytics.named('ai_response_received').map((e) => e.properties);
    expect(first).toMatchObject({ llm_call_count: 2, tool_call_count: 1 });
    expect(second).toMatchObject({ llm_call_count: 1, tool_call_count: 0, total_input_tokens: 30 });
  });

  it('sums the requests of a chat stream with automatic function calling', async () => {
    const analytics = setup();
    llm.script(
      'google.stream',
      sse(reply([weather('w1')], { promptTokenCount: 10, candidatesTokenCount: 3 })),
      sse(reply([{ text: 'Sunny.' }], { promptTokenCount: 20, candidatesTokenCount: 2 })),
    );
    const chat = wrapGoogleGenAI(client()).chats.create({
      model: MODEL,
      config: { tools: [weatherTool] },
    });
    const chunks: GenerateContentResponse[] = [];
    for await (const chunk of await chat.sendMessageStream({ message: 'Weather in Paris?' }))
      chunks.push(chunk);
    // Older SDKs don't stream the function-calling request: then only the last one's usage is known.
    const streamed = chunks.some((c) => c.functionCalls?.length);
    expect(analytics.response()).toMatchObject({
      llm_call_count: 2,
      tool_call_count: 1,
      total_input_tokens: streamed ? 30 : 20,
      total_output_tokens: streamed ? 5 : 2,
    });
  });

  it.each([
    { error: 'down' },
    { successful: false },
    { output: { successful: false } },
    { error: 'down', successful: false },
  ])('reads function response failure %j', async (output) => {
    const analytics = setup({ toolBreakdown: true });
    llm.script(
      'google.generate',
      json(reply([weather('w1')], { promptTokenCount: 10, candidatesTokenCount: 3 })),
      json(reply([{ text: 'Sorry.' }], { promptTokenCount: 20, candidatesTokenCount: 2 })),
    );
    const google = wrapGoogleGenAI(client());
    await aiInteraction({ userId: 'u' }, async () => {
      const chat = google.chats.create({ model: MODEL });
      await chat.sendMessage({ message: 'Weather in Paris?' });
      await chat.sendMessage({
        message: [{ functionResponse: { id: 'w1', name: 'get_weather', response: output } }],
      });
    });
    expect(analytics.response()).toMatchObject({
      llm_call_count: 2,
      tool_breakdown: [
        { tool_name: 'get_weather', call_count: 1, error_count: 1, error_types: { api_error: 1 } },
      ],
    });
  });

  it('assembles streamed partial arguments (Vertex AI) into one call', async () => {
    const analytics = setup({ toolBreakdown: true });
    llm.script(
      'google.stream',
      sse(
        reply(
          [
            {
              functionCall: {
                name: 'get_weather',
                willContinue: true,
                partialArgs: [{ jsonPath: '$.city', stringValue: 'Par', willContinue: true }],
              },
            },
          ],
          { promptTokenCount: 4, candidatesTokenCount: 1 },
          null,
        ),
        reply([{ functionCall: { partialArgs: [{ jsonPath: '$.city', stringValue: 'is' }] } }], {
          promptTokenCount: 4,
          candidatesTokenCount: 2,
        }),
      ),
    );
    await aiInteraction({ userId: 'u' }, async () => {
      const stream = await wrapGoogleGenAI(client(true)).models.generateContentStream({
        model: MODEL,
        contents: 'Hi',
      });
      for await (const _ of stream);
    });
    expect(analytics.response()).toMatchObject({
      tool_call_count: 1,
      tool_breakdown: [{ tool_name: 'get_weather', call_count: 1 }],
    });
  });

  it('never writes through __proto__, constructor or prototype in streamed partial arguments', async () => {
    const args: unknown[] = [];
    setup({
      eventRules: {
        tools: { get_weather: { event: 'weather_checked', properties: (a) => (args.push(a), {}) } },
      },
    });
    llm.script(
      'google.stream',
      sse(
        reply(
          [
            {
              functionCall: {
                name: 'get_weather',
                partialArgs: [
                  { jsonPath: '$.__proto__.polluted', stringValue: 'yes' },
                  { jsonPath: '$.constructor.prototype.polluted', stringValue: 'yes' },
                  { jsonPath: '$.city', stringValue: 'Paris' },
                ],
              },
            },
          ],
          { promptTokenCount: 4, candidatesTokenCount: 2 },
        ),
      ),
    );
    await aiInteraction({ userId: 'u' }, async () => {
      const stream = await wrapGoogleGenAI(client(true)).models.generateContentStream({
        model: MODEL,
        contents: 'Hi',
      });
      for await (const _ of stream);
    });
    expect(({} as Record<string, unknown>).polluted).toBeUndefined();
    expect(args).toEqual([{ city: 'Paris' }]);
  });

  it('returns the result untracked when the SDK fails to resolve the interaction', async () => {
    setup();
    vi.spyOn(Interaction.prototype, 'callStarted').mockImplementation(() => {
      throw new Error('tracking bug');
    });
    llm.script('google.generate', json(reply([{ text: 'Hi' }], { promptTokenCount: 1 })));
    const result = await aiInteraction({ userId: 'u' }, () =>
      wrapGoogleGenAI(client()).models.generateContent({ model: MODEL, contents: 'Hi' }),
    );
    expect(result.text).toBe('Hi');
  });

  it('returns the raw stream when wrapping it fails', async () => {
    setup();
    vi.spyOn(Interaction.prototype, 'streamOpened').mockImplementation(() => {
      throw new Error('tracking bug');
    });
    llm.script('google.stream', sse(reply([{ text: 'Hi' }], { promptTokenCount: 1 })));
    const texts: unknown[] = [];
    await aiInteraction({ userId: 'u' }, async () => {
      const stream = await wrapGoogleGenAI(client()).models.generateContentStream({
        model: MODEL,
        contents: 'Hi',
      });
      for await (const chunk of stream) texts.push(chunk.text);
    });
    expect(texts).toEqual(['Hi']);
  });

  it('rethrows the provider error unchanged even when recording it fails', async () => {
    setup();
    vi.spyOn(Interaction.prototype, 'recordCall').mockImplementation(() => {
      throw new Error('tracking bug');
    });
    llm.script('google.generate', {
      status: 429,
      json: { error: { code: 429, message: 'quota', status: 'RESOURCE_EXHAUSTED' } },
    });
    const error = await wrapGoogleGenAI(client())
      .models.generateContent({ model: MODEL, contents: 'Hi' })
      .catch((e: unknown) => e);
    expect(error).toBeInstanceOf(ApiError);
  });

  it('records a provider error and rethrows the SDK error unchanged', async () => {
    const analytics = setup();
    llm.script('google.generate', {
      status: 429,
      json: { error: { code: 429, message: 'quota', status: 'RESOURCE_EXHAUSTED' } },
    });
    const error = await wrapGoogleGenAI(client())
      .models.generateContent({ model: MODEL, contents: 'Hi' })
      .catch((e: unknown) => e);
    expect(error).toBeInstanceOf(ApiError);
    expect(analytics.response()).toMatchObject({
      response_status: 'error',
      error_type: 'rate_limit',
    });
  });

  it('keeps the usage a stream reported before it failed, on the call and the answer', async () => {
    const analytics = setup({ emitLlmCalls: true });
    const chunk = reply(
      [{ text: 'Sunny' }],
      {
        promptTokenCount: 12,
        candidatesTokenCount: 4,
        thoughtsTokenCount: 2,
        cachedContentTokenCount: 6,
      },
      null,
    );
    // The SDK's own stream, failing the way it does on a mid-stream error.
    const failing = {
      models: {
        generateContentStream: (_params: unknown) =>
          Promise.resolve(
            (async function* () {
              yield chunk;
              throw new ApiError({ message: 'quota', status: 429 });
            })(),
          ),
      },
    };
    await aiInteraction({ userId: 'u' }, async () => {
      const stream = await wrapGoogleGenAI(failing).models.generateContentStream({
        model: MODEL,
        contents: 'Hi',
      });
      await expect(async () => {
        for await (const _ of stream);
      }).rejects.toBeInstanceOf(ApiError);
    });
    expect(analytics.one('ai_llm_response_received').properties).toMatchObject({
      error_type: 'rate_limit',
      input_tokens: 12,
      output_tokens: 6,
      reasoning_tokens: 2,
      cached_input_tokens: 6,
    });
    expect(analytics.response()).toMatchObject({
      response_status: 'error',
      error_type: 'rate_limit',
      llm_call_count: 1,
      total_input_tokens: 12,
      total_output_tokens: 6,
    });
  });

  it('counts every request of an automatic function calling stream that fails, one failed', async () => {
    const analytics = setup();
    const first = reply([weather('c1')], { promptTokenCount: 10, candidatesTokenCount: 3 });
    const second = reply(
      [{ text: 'Sun' }],
      { promptTokenCount: 20, candidatesTokenCount: 2 },
      null,
    );
    const failing = {
      models: {
        generateContentStream: (_params: unknown) =>
          Promise.resolve(
            (async function* () {
              yield first;
              yield second;
              throw new ApiError({ message: 'boom', status: 500 });
            })(),
          ),
      },
    };
    await aiInteraction({ userId: 'u' }, async () => {
      const stream = await wrapGoogleGenAI(failing).models.generateContentStream({
        model: MODEL,
        contents: 'Hi',
      });
      await expect(async () => {
        for await (const _ of stream);
      }).rejects.toBeInstanceOf(ApiError);
    });
    expect(analytics.response()).toMatchObject({
      response_status: 'error',
      llm_call_count: 2,
      total_input_tokens: 30,
      total_output_tokens: 5,
      usage_breakdown: [expect.objectContaining({ call_count: 2, error_count: 1 })],
    });
  });

  const RATE_LIMITED: ScriptedReply = {
    status: 429,
    json: { error: { code: 429, message: 'slow down', status: 'RESOURCE_EXHAUSTED' } },
  };
  const FAILURES = {
    abort: { abort: true }, // no answer
    timeout: { hang: true }, // no answer before the client's timeout
    abort_body: { sse: [], abort_after: true }, // an answer that drops before its first chunk
    empty: { sse: [] }, // a successful HTTP response without a body
    '429': RATE_LIMITED,
  } as const satisfies Record<string, ScriptedReply>;
  const METHODS = ['generateContent', 'generateContentStream', 'sendMessage', 'sendMessageStream'];
  const usage = { promptTokenCount: 10, candidatesTokenCount: 3 };

  /** Calls `method` with automatic function calling and reads the whole answer. */
  const callWithTools = async (
    google: ReturnType<typeof wrapGoogleGenAI<GoogleGenAI>>,
    method: string,
  ) => {
    const config = { tools: [weatherTool] };
    const result: unknown = method.startsWith('send')
      ? await google.chats
          .create({ model: MODEL, config })
          [method as 'sendMessage']({ message: 'Hi' })
      : await google.models[method as 'generateContent']({ model: MODEL, contents: 'Hi', config });
    if (method.endsWith('Stream')) for await (const _ of result as AsyncIterable<unknown>);
  };

  const invoke = async (
    google: GoogleGenAI,
    method: string,
    config: Parameters<GoogleGenAI['models']['generateContent']>[0]['config'],
    contents: Parameters<GoogleGenAI['models']['generateContent']>[0]['contents'] = 'Hi',
  ) => {
    const configured = config ? { config } : {};
    const result = method.startsWith('send')
      ? await google.chats
          .create({ model: MODEL, ...configured })
          [method as 'sendMessage']({ message: contents as PartListUnion })
      : await google.models[method as 'generateContent']({ model: MODEL, contents, ...configured });
    if (method.endsWith('Stream'))
      for await (const _ of result as unknown as AsyncIterable<unknown>);
    return result;
  };

  it.each(METHODS)('forwards schema migration and config reuse through %s', async (method) => {
    setup();
    const stream = method.endsWith('Stream');
    const bodies: unknown[][] = [];
    const configs: unknown[] = [];
    for (const google of [client(), wrapGoogleGenAI(client())]) {
      llm.reset();
      const config = {
        tools: [weatherTool],
        responseSchema: { $schema: 'https://json-schema.org/draft/2020-12/schema', type: 'object' },
      };
      for (let i = 0; i < 2; i++) {
        const answer = reply([{ text: 'Done.' }], usage);
        llm.script(
          stream ? 'google.stream' : 'google.generate',
          stream ? sse(answer) : json(answer),
        );
        await invoke(google, method, config);
      }
      bodies.push(llm.requests.map((r) => r.body));
      configs.push(config);
    }
    expect(bodies[1]).toEqual(bodies[0]);
    expect(configs[1]).toEqual(configs[0]);
    expect(configs[1]).not.toHaveProperty('responseSchema');
  });

  it.each(['generateContent', 'sendMessage'])(
    'counts only sent %s requests when a tool aborts the follow-up',
    async (method) => {
      const analytics = setup();
      const counts: number[] = [];
      for (const google of [client(), wrapGoogleGenAI(client())]) {
        llm.reset();
        const controller = new AbortController();
        const tool: CallableTool = {
          ...weatherTool,
          callTool: async (calls) => {
            controller.abort();
            return weatherTool.callTool(calls);
          },
        };
        llm.script('google.generate', json(reply([weather('w1')], usage)), RATE_LIMITED);
        await aiInteraction({ userId: 'u' }, async () => {
          await expect(
            invoke(google, method, { tools: [tool], abortSignal: controller.signal }),
          ).rejects.toThrow();
        });
        counts.push(llm.requests.length);
      }
      expect(counts[1]).toBe(counts[0]);
      expect(analytics.named('ai_response_received').at(-1)!.properties).toMatchObject({
        llm_call_count: counts[0],
        usage_breakdown: [expect.objectContaining({ call_count: counts[0], error_count: 1 })],
      });
    },
  );

  it.each(
    METHODS.flatMap((method) =>
      (['params', 'config', 'tool'] as const).map((frozen) => [method, frozen] as const),
    ),
  )('accepts frozen %s inputs (%s) like the unwrapped client', async (method, frozen) => {
    const analytics = setup();
    const stream = method.endsWith('Stream');
    const answer = reply([{ text: 'Sunny.' }], usage);
    const tool = { ...weatherTool };
    const config = { tools: [tool] };
    const params = { model: MODEL, contents: 'Hi', message: 'Hi', config };
    Object.freeze(frozen === 'params' ? params : frozen === 'config' ? config : tool);
    const results: unknown[] = [];
    for (const google of [client(), wrapGoogleGenAI(client())]) {
      llm.script(stream ? 'google.stream' : 'google.generate', stream ? sse(answer) : json(answer));
      const result = method.startsWith('send')
        ? await google.chats.create({ model: MODEL, config })[method as 'sendMessage'](params)
        : await google.models[method as 'generateContent'](params);
      if (stream) {
        const chunks = [];
        for await (const chunk of result as unknown as AsyncIterable<GenerateContentResponse>)
          chunks.push(chunk.text);
        results.push(chunks);
      } else results.push(result.text);
    }
    expect(results).toEqual(stream ? [['Sunny.'], ['Sunny.']] : ['Sunny.', 'Sunny.']);
    expect(llm.requests).toHaveLength(2);
    expect(llm.requests[1]!.body).toEqual(llm.requests[0]!.body);
    expect(analytics.response().llm_call_count).toBe(1);
  });

  it.each(
    METHODS.flatMap((method) =>
      (['config', 'tool'] as const).map((frozen) => [method, frozen] as const),
    ),
  )(
    'runs %s callable tools with frozen %s and preserves their receiver',
    async (method, frozen) => {
      const analytics = setup();
      const stream = method.endsWith('Stream');
      const tool: CallableTool = {
        tool() {
          expect(this).toBe(tool);
          return weatherTool.tool();
        },
        callTool(calls) {
          expect(this).toBe(tool);
          return weatherTool.callTool(calls);
        },
      };
      const config = { tools: [tool] };
      Object.freeze(frozen === 'config' ? config : tool);
      llm.script(
        stream ? 'google.stream' : 'google.generate',
        ...[reply([weather('w1')], usage), reply([{ text: 'Sunny.' }], usage)].map((body) =>
          stream ? sse(body) : json(body),
        ),
      );
      const google = wrapGoogleGenAI(client());
      const params = { model: MODEL, contents: 'Hi' as string | Part[], config };
      const result = method.startsWith('send')
        ? await google.chats
            .create({ model: MODEL, config })
            [method as 'sendMessage']({ message: 'Hi' })
        : await google.models[method as 'generateContent'](params);
      if (stream) for await (const _ of result as unknown as AsyncIterable<unknown>);
      else expect(result.text).toBe('Sunny.');
      expect(llm.requests).toHaveLength(2);
      expect(JSON.stringify(llm.requests[1]!.body)).toContain('functionResponse');
      if (method === 'generateContentStream')
        expect(JSON.stringify(params.contents)).toContain('functionResponse');
      expect(analytics.response()).toMatchObject({ llm_call_count: 2, tool_call_count: 1 });
    },
  );

  it.each(
    METHODS.flatMap((method) =>
      (['answers', '429', 'abort', 'timeout', 'abort_body', 'empty'] as const).flatMap((follow) =>
        [false, true].flatMap((error) =>
          (['with ID', 'without ID', 'forced, no IDs'] as const).map(
            (ids) => [method, follow, error, ids] as const,
          ),
        ),
      ),
    ),
  )(
    'records %s tool outcomes when the follow-up %s (error: %s, %s)',
    async (method, follow, error, ids) => {
      const properties = vi.fn(() => ({}));
      const analytics = setup({
        toolBreakdown: true,
        eventRules: { tools: { get_weather: { event: 'weather_checked', properties } } },
      });
      const stream = method.endsWith('Stream');
      const forced = ids === 'forced, no IDs';
      const first = reply([weather(forced ? undefined : 'w1')], usage);
      const answer = reply([{ text: 'Sunny.' }], usage);
      llm.script(
        stream ? 'google.stream' : 'google.generate',
        stream ? sse(first) : json(first),
        follow === 'answers' ? (stream ? sse(answer) : json(answer)) : FAILURES[follow],
      );
      // MCP tools answer without the call's ID.
      const tool: CallableTool = {
        ...weatherTool,
        callTool: async (calls) =>
          calls.map((c) => ({
            functionResponse: {
              ...(ids === 'with ID' ? { id: c.id } : {}),
              name: c.name ?? '',
              response: error ? { error: 'unavailable' } : { output: { tempC: 20 } },
            },
          })),
      };
      const original =
        follow === 'timeout'
          ? new GoogleGenAI({
              apiKey: 'test-key',
              httpOptions: { baseUrl: llm.googleBaseUrl, timeout: 200 },
            })
          : client();
      const config = {
        tools: [tool],
        ...(forced
          ? {
              toolConfig: {
                functionCallingConfig: {
                  mode: FunctionCallingConfigMode.ANY,
                  allowedFunctionNames: ['get_weather'],
                },
              },
            }
          : {}),
      };
      await aiInteraction({ userId: 'u' }, async () => {
        const call = invoke(wrapGoogleGenAI(original), method, config);
        if (follow === 'answers' || (stream && follow === 'empty')) await call;
        else await expect(call).rejects.toThrow();
      });
      expect(llm.requests).toHaveLength(2);
      expect(analytics.one('weather_checked').properties).toMatchObject({
        ...(forced ? {} : { tool_call_id: 'w1' }),
        tool_status: error ? 'error' : 'success',
      });
      expect(properties).toHaveBeenCalledExactlyOnceWith(
        { city: 'Paris' },
        error ? 'unavailable' : { tempC: 20 },
      );
      expect(analytics.response()).toMatchObject({
        llm_call_count: 2,
        tool_call_count: 1,
        tool_breakdown: [expect.objectContaining({ call_count: 1, error_count: error ? 1 : 0 })],
      });
    },
  );

  it.each(
    METHODS.flatMap((method) =>
      [true, false].flatMap((ids) =>
        ['reject', 'throw', '429', 'abort', 'timeout', 'empty'].map(
          (end) => [method, ids, end] as const,
        ),
      ),
    ),
  )(
    'records each %s batch call once and attributes only owned failures (IDs: %s, %s)',
    async (method, ids, end) => {
      const analytics = setup({
        toolBreakdown: true,
        eventRules: {
          tools: { get_weather: { event: 'weather_checked' }, time: { event: 'time_checked' } },
        },
      });
      const stream = method.endsWith('Stream');
      const first = reply(
        [
          weather(ids ? 'w1' : undefined),
          { functionCall: { ...(ids ? { id: 't1' } : {}), name: 'time', args: {} } },
        ],
        usage,
      );
      const route = stream ? 'google.stream' : 'google.generate';
      llm.script(route, stream ? sse(first) : json(first));
      if (end !== 'reject' && end !== 'throw')
        llm.script(route, FAILURES[end as keyof typeof FAILURES]);
      const tool: CallableTool = {
        ...weatherTool,
        callTool: (calls) => weatherTool.callTool(calls.filter((c) => c.name === 'get_weather')),
      };
      const time: CallableTool = {
        tool: async () => ({ functionDeclarations: [{ name: 'time' }] }),
        callTool: (calls) => {
          if (end === 'throw') throw new Error('time failed');
          if (end === 'reject') return Promise.reject(new Error('time failed'));
          return Promise.resolve(
            calls
              .filter((c) => c.name === 'time')
              .map((c) => ({
                functionResponse: {
                  ...(c.id ? { id: c.id } : {}),
                  name: 'time',
                  response: { output: 'noon' },
                },
              })),
          );
        },
      };
      const original =
        end === 'timeout'
          ? new GoogleGenAI({
              apiKey: 'test-key',
              httpOptions: { baseUrl: llm.googleBaseUrl, timeout: 200 },
            })
          : client();
      await aiInteraction({ userId: 'u' }, async () => {
        const call = invoke(wrapGoogleGenAI(original), method, { tools: [tool, time] });
        if (stream && end === 'empty') await call;
        else await expect(call).rejects.toThrow();
      });
      expect(analytics.response()).toMatchObject({
        tool_call_count: 2,
        tool_breakdown: expect.arrayContaining([
          expect.objectContaining({
            tool_name: 'get_weather',
            call_count: 1,
            ...(ids ? { error_count: 0 } : {}),
          }),
          expect.objectContaining({
            tool_name: 'time',
            call_count: 1,
            ...(ids ? { error_count: end === 'reject' || end === 'throw' ? 1 : 0 } : {}),
          }),
        ]),
      });
      expect(analytics.named('weather_checked')).toHaveLength(1);
      expect(analytics.named('time_checked')).toHaveLength(1);
      if (ids) {
        expect(analytics.one('weather_checked').properties).toMatchObject({
          tool_call_id: 'w1',
          tool_status: 'success',
        });
        expect(analytics.one('time_checked').properties).toMatchObject({
          tool_call_id: 't1',
          tool_status: end === 'reject' || end === 'throw' ? 'error' : 'success',
        });
      }
    },
  );

  it.each(
    METHODS.flatMap((method) =>
      [false, true].flatMap((reverse) =>
        ['answers', '429', 'abort', 'timeout', 'empty'].map(
          (end) => [method, reverse, end] as const,
        ),
      ),
    ),
  )(
    'reserves explicitly answered calls before %s ID-less matching (reverse: %s, %s)',
    async (method, reverse, end) => {
      const analytics = setup({
        toolBreakdown: true,
        eventRules: { tools: { get_weather: { event: 'weather_checked' } } },
      });
      const record = vi.spyOn(Interaction.prototype, 'recordToolResult');
      const stream = method.endsWith('Stream');
      const first = reply([weather('w1'), weather('w2')], usage);
      const answer = reply([{ text: 'Done' }], usage);
      llm.script(
        stream ? 'google.stream' : 'google.generate',
        stream ? sse(first) : json(first),
        end === 'answers'
          ? stream
            ? sse(answer)
            : json(answer)
          : FAILURES[end as keyof typeof FAILURES],
      );
      const pending: Parameters<CallableTool['callTool']>[0] = [];
      const tool: CallableTool = {
        ...weatherTool,
        callTool: async (calls) => {
          pending.push(...calls);
          if (pending.length < 2) return [];
          const parts: Part[] = [
            { functionResponse: { id: 'w1', name: 'get_weather', response: { output: 'sunny' } } },
            { functionResponse: { name: 'get_weather', response: { error: 'unavailable' } } },
          ];
          return reverse ? parts.reverse() : parts;
        },
      };
      const original =
        end === 'timeout'
          ? new GoogleGenAI({
              apiKey: 'test-key',
              httpOptions: { baseUrl: llm.googleBaseUrl, timeout: 200 },
            })
          : client();
      await aiInteraction({ userId: 'u' }, async () => {
        const call = invoke(wrapGoogleGenAI(original), method, { tools: [tool] });
        if (end === 'answers' || (stream && end === 'empty')) await call;
        else await expect(call).rejects.toThrow();
      });
      expect(record.mock.calls.map(([id]) => id)).toEqual(reverse ? ['w2', 'w1'] : ['w1', 'w2']);
      expect(analytics.named('weather_checked').map((e) => e.properties)).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ tool_call_id: 'w1', tool_status: 'success' }),
          expect.objectContaining({ tool_call_id: 'w2', tool_status: 'error' }),
        ]),
      );
      expect(analytics.response()).toMatchObject({
        tool_call_count: 2,
        tool_breakdown: [expect.objectContaining({ call_count: 2, error_count: 1 })],
      });
    },
  );

  it.each(
    // Streams stop calling tools once a round's tools return no response.
    ['generateContent', 'sendMessage'].flatMap((method) =>
      (['answers', '429'] as const).map((end) => [method, end] as const),
    ),
  )(
    'pairs an ID-less %s response only with the calls its callTool got (follow-up %s)',
    async (method, end) => {
      const analytics = setup({
        toolBreakdown: true,
        eventRules: { tools: { get_weather: { event: 'weather_checked' } } },
      });
      llm.script(
        'google.generate',
        json(reply([weather('w1')], usage)),
        json(reply([weather('w2')], usage)),
        end === 'answers' ? json(reply([{ text: 'Done.' }], usage)) : RATE_LIMITED,
      );
      // w1 gets no response; w2's failure comes back without its ID.
      const tool: CallableTool = {
        ...weatherTool,
        callTool: async (calls) =>
          calls[0]?.id === 'w1'
            ? []
            : [{ functionResponse: { name: 'get_weather', response: { error: 'unavailable' } } }],
      };
      await aiInteraction({ userId: 'u' }, async () => {
        const call = invoke(wrapGoogleGenAI(client()), method, { tools: [tool] });
        if (end === 'answers') await call;
        else await expect(call).rejects.toThrow();
      });
      expect(llm.requests).toHaveLength(3);
      const events = analytics.named('weather_checked').map((e) => e.properties);
      expect(events).toContainEqual(
        expect.objectContaining({ tool_call_id: 'w2', tool_status: 'error' }),
      );
      expect(events).not.toContainEqual(
        expect.objectContaining({ tool_call_id: 'w1', tool_status: 'error' }),
      );
    },
  );

  it.each(
    METHODS.flatMap((method) => (['answers', '429'] as const).map((end) => [method, end] as const)),
  )(
    'records the parts Google sent when a %s tool reuses its result array (follow-up %s)',
    async (method, end) => {
      const analytics = setup({
        toolBreakdown: true,
        eventRules: { tools: { get_weather: { event: 'weather_checked' } } },
      });
      const stream = method.endsWith('Stream');
      const send = (body: unknown) => (stream ? sse(body) : json(body));
      llm.script(
        stream ? 'google.stream' : 'google.generate',
        send(reply([weather('w1')], usage)),
        send(reply([weather('w2')], usage)),
        end === 'answers' ? send(reply([{ text: 'Done.' }], usage)) : RATE_LIMITED,
      );
      const shared: Part[] = [];
      const tool: CallableTool = {
        ...weatherTool,
        callTool: async (calls) => {
          shared.length = 0;
          for (const c of calls)
            shared.push({
              functionResponse: {
                id: c.id ?? '',
                name: 'get_weather',
                response: c.id === 'w1' ? { output: 'sunny' } : { error: 'unavailable' },
              },
            });
          return shared;
        },
      };
      await aiInteraction({ userId: 'u' }, async () => {
        const call = invoke(wrapGoogleGenAI(client()), method, { tools: [tool] });
        if (end === 'answers') await call;
        else await expect(call).rejects.toThrow();
      });
      expect(llm.requests).toHaveLength(3);
      expect(JSON.stringify(llm.requests[2]?.body)).toContain('sunny');
      expect(analytics.named('weather_checked').map((e) => e.properties)).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ tool_call_id: 'w1', tool_status: 'success' }),
          expect.objectContaining({ tool_call_id: 'w2', tool_status: 'error' }),
        ]),
      );
    },
  );

  it.each(METHODS)(
    'fails a %s call on a tool result that throws on its first read, as unwrapped',
    async (method) => {
      setup();
      const stream = method.endsWith('Stream');
      const outcomes: unknown[] = [];
      for (const google of [client(), wrapGoogleGenAI(client())]) {
        llm.reset();
        const tool: CallableTool = {
          ...weatherTool,
          callTool: async (calls) => {
            let reads = 0;
            const parts: Part[] = [];
            Object.defineProperty(parts, 0, {
              enumerable: true,
              get: () => {
                if (reads++ === 0) throw new Error('unreadable');
                return { functionResponse: { id: calls[0]?.id ?? '', name: 'get_weather' } };
              },
            });
            return parts;
          },
        };
        llm.script(
          stream ? 'google.stream' : 'google.generate',
          ...[reply([weather('w1')], usage), reply([{ text: 'Done.' }], usage)].map((body) =>
            stream ? sse(body) : json(body),
          ),
        );
        const error = await aiInteraction({ userId: 'u' }, () =>
          invoke(google, method, { tools: [tool] }).then(
            () => undefined,
            (e: unknown) => (e as Error).message,
          ),
        );
        outcomes.push([error, llm.requests.length]);
      }
      expect(outcomes).toEqual([
        ['unreadable', 1],
        ['unreadable', 1],
      ]);
    },
  );

  it.each(METHODS)("sends a %s tool's results as the unwrapped client does", async (method) => {
    setup();
    const stream = method.endsWith('Stream');
    const bodies: unknown[] = [];
    for (const google of [client(), wrapGoogleGenAI(client())]) {
      llm.reset();
      const tool: CallableTool = {
        ...weatherTool,
        callTool: async (calls) => {
          // An element that reads differently each time: Google's read is the one sent.
          let reads = 0;
          const parts: Part[] = [];
          Object.defineProperty(parts, 0, {
            enumerable: true,
            get: () => ({
              functionResponse: {
                id: calls[0]?.id,
                name: 'get_weather',
                response: { reads: ++reads },
              },
            }),
          });
          return parts;
        },
      };
      llm.script(
        stream ? 'google.stream' : 'google.generate',
        ...[reply([weather('w1')], usage), reply([{ text: 'Done.' }], usage)].map((body) =>
          stream ? sse(body) : json(body),
        ),
      );
      await aiInteraction({ userId: 'u' }, () => invoke(google, method, { tools: [tool] }));
      bodies.push(llm.requests[1]?.body);
    }
    expect(bodies[1]).toEqual(bodies[0]);
  });

  it.each(['generateContent', 'sendMessage'])(
    'preserves every new %s AFC outcome without recounting input history',
    async (method) => {
      const properties = vi.fn(() => ({}));
      const analytics = setup({
        toolBreakdown: true,
        eventRules: { tools: { get_weather: { event: 'weather_checked', properties } } },
      });
      const history = [
        { role: 'model', parts: [weather('old')] },
        {
          role: 'user',
          parts: [
            {
              functionResponse: {
                id: 'old',
                name: 'get_weather',
                response: { error: 'old failure' },
              },
            },
          ],
        },
      ];
      const tool: CallableTool = {
        ...weatherTool,
        callTool: async (calls) =>
          calls.map((c) => ({
            functionResponse: {
              ...(c.id ? { id: c.id } : {}),
              name: c.name ?? '',
              response: c.id === 'w1' ? { output: 'sunny' } : { error: 'unavailable' },
            },
          })),
      };
      llm.script(
        'google.generate',
        json(reply([weather('w1')], usage)),
        json(reply([weather('w2')], usage)),
        RATE_LIMITED,
      );
      const google = wrapGoogleGenAI(client());
      const config = { tools: [tool] };
      await aiInteraction({ userId: 'u' }, async () => {
        await expect(
          method === 'sendMessage'
            ? google.chats.create({ model: MODEL, config, history }).sendMessage({ message: 'Hi' })
            : google.models.generateContent({ model: MODEL, contents: history, config }),
        ).rejects.toThrow();
      });
      expect(llm.requests).toHaveLength(3);
      expect(analytics.named('weather_checked').map((event) => event.properties)).toMatchObject([
        { tool_call_id: 'w1', tool_status: 'success' },
        { tool_call_id: 'w2', tool_status: 'error' },
      ]);
      expect(properties.mock.calls).toEqual([
        [{ city: 'Paris' }, 'sunny'],
        [{ city: 'Paris' }, 'unavailable'],
      ]);
      expect(analytics.response()).toMatchObject({
        llm_call_count: 3,
        tool_call_count: 2,
        tool_breakdown: [expect.objectContaining({ call_count: 2, error_count: 1 })],
      });
    },
  );

  it.each(
    METHODS.flatMap((method) => [
      ...(['abort', 'timeout', 'abort_body', '429'] as const).flatMap((drop) =>
        [2, 3].map((sent) => [method, drop, sent] as const),
      ),
      [method, 'abort_body', 1] as const, // the response that called the tool is cut off
    ]),
  )('counts every request a failed %s sent (%s on request %i)', async (method, drop, sent) => {
    const analytics = setup();
    const stream = method.endsWith('Stream');
    const rounds = Array.from({ length: sent - 1 }, (_, i) =>
      stream
        ? sse(reply([weather(`w${String(i + 1)}`)], usage))
        : json(reply([weather(`w${String(i + 1)}`)], usage)),
    );
    llm.script(stream ? 'google.stream' : 'google.generate', ...rounds, FAILURES[drop]);
    await aiInteraction({ userId: 'u' }, async () => {
      const original =
        drop === 'timeout'
          ? new GoogleGenAI({
              apiKey: 'test-key',
              httpOptions: { baseUrl: llm.googleBaseUrl, timeout: 200 },
            })
          : client();
      await expect(callWithTools(wrapGoogleGenAI(original), method)).rejects.toThrow();
    });
    expect(llm.requests).toHaveLength(sent);
    const results = JSON.stringify(llm.requests[sent - 1]?.body).match(/functionResponse/g) ?? [];
    expect(results).toHaveLength(sent - 1);
    expect(analytics.response()).toMatchObject({
      llm_call_count: sent,
      tool_call_count: sent - 1,
      usage_breakdown: [expect.objectContaining({ call_count: sent })],
    });
    // @google/genai times out by aborting, and an aborted stream counts every call as cancelled.
    const cancelled = drop === 'timeout' && method.endsWith('Stream');
    expect(analytics.response().usage_breakdown).toMatchObject([
      { error_count: cancelled ? sent : 1 },
    ]);
  });

  it.each(['generateContent', 'generateContentStream'])(
    'counts the requests a %s sent before its tool failed, one failed',
    async (method) => {
      const analytics = setup({ toolBreakdown: true });
      const stream = method.endsWith('Stream');
      const first = reply([weather('w1')], usage);
      llm.script(stream ? 'google.stream' : 'google.generate', stream ? sse(first) : json(first));
      const failingTool: CallableTool = {
        ...weatherTool,
        callTool: () => Promise.reject(new Error('tool failed')),
      };
      const google = wrapGoogleGenAI(client());
      await aiInteraction({ userId: 'u' }, async () => {
        const call = async () => {
          const config = { tools: [failingTool] };
          const result: unknown = await google.models[method as 'generateContent']({
            model: MODEL,
            contents: 'Hi',
            config,
          });
          if (stream) for await (const _ of result as AsyncIterable<unknown>);
        };
        await expect(call()).rejects.toThrow('tool failed');
      });
      expect(llm.requests).toHaveLength(1);
      expect(analytics.response()).toMatchObject({
        llm_call_count: 1,
        usage_breakdown: [expect.objectContaining({ call_count: 1, error_count: 1 })],
        tool_call_count: 1,
        tool_breakdown: [expect.objectContaining({ call_count: 1, error_count: 1 })],
      });
    },
  );

  it.each(
    ['generateContent', 'generateContentStream'].flatMap((method) =>
      ['countTokens', 'same model', 'same model, longer prompt', 'another model'].flatMap((other) =>
        (['429', 'abort_body'] as const).map((failure) => [method, other, failure] as const),
      ),
    ),
  )(
    "doesn't count a request %s's tool made (%s) when its follow-up fails (%s)",
    async (method, other, failure) => {
      const analytics = setup();
      const stream = method.endsWith('Stream');
      const route = stream ? 'google.stream' : 'google.generate';
      const first = reply([weather('w1')], usage);
      llm.script(route, stream ? sse(first) : json(first));
      if (other !== 'countTokens')
        llm.script('google.generate', json(reply([{ text: 'Sunny' }], usage)));
      llm.script(route, FAILURES[failure]);
      const original = client();
      // The tool forwards the call's own prompt through the unwrapped client.
      const prompt =
        other === 'same model, longer prompt'
          ? [
              { role: 'user', parts: [{ text: 'Hi' }] },
              { role: 'user', parts: [{ text: 'Hi' }] },
            ]
          : 'Hi';
      const model = other === 'another model' ? 'gemini-2.5-pro' : MODEL;
      const tool: CallableTool = {
        ...weatherTool,
        callTool: async (calls) => {
          await (
            other === 'countTokens'
              ? original.models.countTokens({ model, contents: prompt })
              : original.models.generateContent({ model, contents: prompt })
          ).catch(() => undefined);
          return weatherTool.callTool(calls);
        },
      };
      const google = wrapGoogleGenAI(original);
      await aiInteraction({ userId: 'u' }, async () => {
        const call = async () => {
          const config = { tools: [tool] };
          const result: unknown = await google.models[method as 'generateContent']({
            model: MODEL,
            contents: 'Hi',
            config,
          });
          if (stream) for await (const _ of result as AsyncIterable<unknown>);
        };
        await expect(call()).rejects.toThrow();
      });
      const kind = stream ? 'streamGenerateContent' : 'generateContent';
      expect(llm.requests.map((r) => r.path.split('/').pop())).toEqual([
        `${MODEL}:${kind}`,
        other === 'countTokens' ? `${MODEL}:countTokens` : `${model}:generateContent`,
        `${MODEL}:${kind}`,
      ]);
      expect(analytics.response()).toMatchObject({
        llm_call_count: 2,
        tool_call_count: 1,
        usage_breakdown: [expect.objectContaining({ model: MODEL, call_count: 2, error_count: 1 })],
      });
      expect(analytics.response().usage_breakdown).toHaveLength(1);
    },
  );

  it.each(['generateContent', 'sendMessage'])(
    "doesn't count a request %s's tool makes while declaring itself",
    async (method) => {
      const analytics = setup();
      llm.script(
        'google.generate',
        json(reply([{ text: 'Ready.' }], usage)),
        json(reply([weather('w1')], usage)),
        RATE_LIMITED,
      );
      const original = client();
      let asked = false;
      const tool: CallableTool = {
        ...weatherTool,
        tool: async () => {
          // The first declaration asks the model through the unwrapped client.
          if (!asked) {
            asked = true;
            await original.models.generateContent({ model: MODEL, contents: 'Ready?' });
          }
          return weatherTool.tool();
        },
      };
      await aiInteraction({ userId: 'u' }, async () => {
        await expect(
          invoke(wrapGoogleGenAI(original), method, { tools: [tool] }),
        ).rejects.toThrow();
      });
      expect(llm.requests).toHaveLength(3);
      expect(analytics.response()).toMatchObject({
        llm_call_count: 2,
        usage_breakdown: [expect.objectContaining({ call_count: 2, error_count: 1 })],
      });
    },
  );

  it("counts a wrapped call a tool makes by that call's own requests", async () => {
    const analytics = setup();
    const asksTime: Part = { functionCall: { id: 't1', name: 'time', args: { city: 'Paris' } } };
    // The outer call's first round, the tool's call (a round, then a 429), the outer call's last round.
    llm.script(
      'google.generate',
      json(reply([weather('w1')], usage)),
      json(reply([asksTime], usage)),
      RATE_LIMITED,
      json(reply([{ text: 'Sunny' }], usage)),
    );
    const google = wrapGoogleGenAI(client());
    const timeTool: CallableTool = {
      tool: () =>
        Promise.resolve({
          functionDeclarations: [{ name: 'time', description: 'Time in a city' }],
        }),
      callTool: (calls) =>
        Promise.resolve(
          calls.map((c) => ({
            functionResponse: { id: c.id ?? '', name: 'time', response: { output: 'noon' } },
          })),
        ),
    };
    const tool: CallableTool = {
      ...weatherTool,
      callTool: async (calls) => {
        await google.models
          .generateContent({ model: MODEL, contents: 'Hi', config: { tools: [timeTool] } })
          .catch(() => undefined);
        return weatherTool.callTool(calls);
      },
    };
    await aiInteraction({ userId: 'u' }, () =>
      google.models.generateContent({ model: MODEL, contents: 'Hi', config: { tools: [tool] } }),
    );
    expect(llm.requests).toHaveLength(4);
    expect(analytics.response()).toMatchObject({
      usage_breakdown: [expect.objectContaining({ model: MODEL, call_count: 4, error_count: 1 })],
    });
  });

  it('passes embedContent through untracked', async () => {
    const analytics = setup();
    await wrapGoogleGenAI(client())
      .models.embedContent({ model: 'gemini-embedding-001', contents: 'Hi' })
      .catch(() => undefined);
    // @google/genai 3 defaults the Gemini API to v1 (2.x: v1beta).
    expect(llm.requests.map((r) => r.path)).toEqual([
      expect.stringMatching(/^\/v1(beta)?\/models\/gemini-embedding-001:batchEmbedContents$/),
    ]);
    expect(analytics.events).toEqual([]);
  });

  it('exposes the original client', () => {
    setup();
    const original = client();
    expect(wrapGoogleGenAI(original).unwrapped).toBe(original);
  });
});

it('applies nested Google wrapper metadata before per-call delivery', async () => {
  const analytics = setup({ emitLlmCalls: true });
  const wrapped = wrapGoogleGenAI(wrapGoogleGenAI(client()), { callPurpose: 'answer', byok: true });
  await aiInteraction({ userId: 'u' }, () =>
    wrapped.models.generateContent({ model: MODEL, contents: 'hello' }),
  );
  expect(analytics.one('ai_llm_response_received').properties).toMatchObject({
    call_purpose: 'answer',
    byok: true,
  });
});

it.each(['models', 'chat'] as const)(
  'N17/D34 real Gemini %s AFC cancellation during tool execution finishes once',
  async (resource) => {
    const analytics = setup({ emitSpans: true, emitLlmCalls: true });
    let release!: () => void;
    const toolStarted = vi.fn();
    const tool: CallableTool = {
      tool: weatherTool.tool,
      callTool: async (calls) => {
        toolStarted();
        await new Promise<void>((resolve) => {
          release = resolve;
        });
        return weatherTool.callTool(calls);
      },
    };
    llm.script(
      'google.stream',
      sse(reply([weather('w1')], { promptTokenCount: 1, candidatesTokenCount: 2 })),
      sse(reply([{ text: 'answer' }], { promptTokenCount: 3, candidatesTokenCount: 4 })),
    );
    const controller = new AbortController();
    const wrapped = wrapGoogleGenAI(client());
    const stream =
      resource === 'models'
        ? await wrapped.models.generateContentStream({
            model: MODEL,
            contents: 'weather',
            config: { tools: [tool], abortSignal: controller.signal },
          })
        : await wrapped.chats
            .create({ model: MODEL, config: { tools: [tool], abortSignal: controller.signal } })
            .sendMessageStream({ message: 'weather' });
    const reading = (async () => {
      for await (const _ of stream);
    })().catch(() => undefined);
    await vi.waitFor(() => expect(toolStarted).toHaveBeenCalledOnce());
    try {
      controller.abort();
      expect(analytics.one('ai_otel_span').properties.status_code).toBe('error');
      expect(analytics.one('ai_llm_response_received').properties.error_type).toBe('cancelled');
    } finally {
      release();
      await reading;
    }
    expect(analytics.named('ai_otel_span')).toHaveLength(1);
    expect(analytics.named('ai_llm_response_received')).toHaveLength(1);
  },
);

it.each([false, true])(
  'keeps an id-less forced Gemini call with a named result (stream: %s)',
  async (stream) => {
    const analytics = setup({
      toolBreakdown: true,
      eventRules: { tools: { Schema: 'schema_done' } },
    });
    const call = reply([{ functionCall: { name: 'Schema', args: { answer: 'yes' } } }], {
      promptTokenCount: 10,
      candidatesTokenCount: 5,
    });
    const answer = reply([{ text: 'Done.' }], { promptTokenCount: 10, candidatesTokenCount: 5 });
    llm.script(
      stream ? 'google.stream' : 'google.generate',
      stream ? sse(call) : json(call),
      stream ? sse(answer) : json(answer),
    );
    await aiInteraction({ userId: 'u' }, async () => {
      const chat = wrapGoogleGenAI(client()).chats.create({
        model: MODEL,
        config: {
          tools: [{ functionDeclarations: [{ name: 'Schema' }] }],
          toolConfig: {
            functionCallingConfig: {
              mode: FunctionCallingConfigMode.ANY,
              allowedFunctionNames: ['Schema'],
            },
          },
        },
      });
      const send = async (message: string | Part[]) => {
        if (stream) for await (const _ of await chat.sendMessageStream({ message }));
        else await chat.sendMessage({ message });
      };
      await send('Answer?');
      await send([
        { functionResponse: { name: 'Schema', response: { output: { answer: 'yes' } } } },
      ]);
    });
    expect(analytics.response().tool_call_count).toBe(1);
    expect(analytics.response().tool_breakdown).toMatchObject([{ call_count: 1 }]);
    expect(analytics.named('schema_done')).toHaveLength(1);
  },
);

it.each([false, true])(
  'uses the actual Gemini chat override config (stream: %s)',
  async (stream) => {
    const analytics = setup({ eventRules: { tools: { Schema: 'schema_done' } } });
    const response = reply([{ functionCall: { id: 'schema', name: 'Schema', args: {} } }], {
      promptTokenCount: 10,
      candidatesTokenCount: 5,
    });
    llm.script(
      stream ? 'google.stream' : 'google.generate',
      stream ? sse(response) : json(response),
    );
    const tools = [{ functionDeclarations: [{ name: 'Schema' }] }];
    await aiInteraction({ userId: 'u' }, async () => {
      const chat = wrapGoogleGenAI(client()).chats.create({
        model: MODEL,
        config: {
          tools,
          toolConfig: {
            functionCallingConfig: {
              mode: FunctionCallingConfigMode.ANY,
              allowedFunctionNames: ['Schema'],
            },
          },
        },
      });
      const params = { message: 'Answer?', config: { tools, temperature: 0.2 } };
      if (stream) for await (const _ of await chat.sendMessageStream(params));
      else await chat.sendMessage(params);
    });
    expect(llm.requests[0]!.body).toMatchObject({ tools, generationConfig: { temperature: 0.2 } });
    expect(llm.requests[0]!.body).not.toHaveProperty('toolConfig');
    expect(analytics.response().tool_call_count).toBe(1);
    expect(analytics.named('schema_done')).toHaveLength(1);
  },
);
