// The real @google/genai client against the mock server's scripted replies.
import {
  ApiError,
  FunctionCallingConfigMode,
  GoogleGenAI,
  type CallableTool,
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

  it.each([
    ['a request error', () => new ApiError({ message: 'boom', status: 500 }), 2],
    ['a network error', () => new TypeError('fetch failed'), 2],
    ['a tool error', () => new Error('tool failed'), 1],
  ] as const)(
    'counts the failed follow-up request of automatic function calling only for %s',
    async (_name, error, calls) => {
      const analytics = setup();
      const first = reply([weather('c1')], { promptTokenCount: 10, candidatesTokenCount: 3 });
      const failing = {
        models: {
          generateContentStream: (_params: unknown) =>
            Promise.resolve(
              (async function* () {
                yield first;
                throw error();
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
        }).rejects.toThrow();
      });
      expect(analytics.response()).toMatchObject({
        response_status: 'error',
        llm_call_count: calls,
        usage_breakdown: [expect.objectContaining({ call_count: calls, error_count: 1 })],
      });
    },
  );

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
