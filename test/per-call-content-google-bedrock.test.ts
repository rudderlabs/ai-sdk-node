// Per-call content (SDK-6798) of `ai_llm_response_received` for the Google Gen AI and Bedrock wrappers.
import {
  ApiError,
  GoogleGenAI,
  type CallableTool,
  type GenerateContentResponse,
  type Part,
} from '@google/genai';
import {
  ConverseCommand,
  ConverseStreamCommand,
  type Message,
  type SystemContentBlock,
} from '@aws-sdk/client-bedrock-runtime';
import { startMockLlmServer, type MockLlmServer, type ScriptedReply } from '@internal/testkit';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { aiInteraction } from '../src/index.ts';
import { wrapBedrock } from '../src/bedrock/index.ts';
import { wrapGoogleGenAI } from '../src/google-genai/index.ts';
import { setup, type FakeAnalytics } from './helpers.ts';

const CONTENT_FIELDS = ['input_messages', 'input_truncated', 'output_text', 'output_tool_calls'];
const llmCalls = (a: FakeAnalytics) => a.named('ai_llm_response_received').map((e) => e.properties);

describe('Google Gen AI per-call content', () => {
  let llm: MockLlmServer;
  beforeAll(async () => {
    llm = await startMockLlmServer();
  });
  beforeEach(() => llm.reset());
  afterAll(() => llm.close());

  const MODEL = 'gemini-2.5-flash';
  const client = (vertexai = false) =>
    new GoogleGenAI({ vertexai, apiKey: 'test-key', httpOptions: { baseUrl: llm.googleBaseUrl } });
  type Usage = NonNullable<GenerateContentResponse['usageMetadata']>;
  const usage: Usage = { promptTokenCount: 10, candidatesTokenCount: 3 };
  let responses = 0;
  const reply = (parts: Part[], finishReason: string | null = 'STOP') => ({
    candidates: [
      { content: { role: 'model', parts }, index: 0, ...(finishReason ? { finishReason } : {}) },
    ],
    usageMetadata: usage,
    modelVersion: MODEL,
    responseId: `resp-${String(++responses)}`,
  });
  const json = (body: unknown): ScriptedReply => ({ json: body });
  const sse = (...chunks: unknown[]): ScriptedReply => ({ sse: chunks.map((data) => ({ data })) });
  const weather = (id: string): Part => ({
    functionCall: { id, name: 'get_weather', args: { city: 'Paris' } },
  });
  const weatherTool: CallableTool = {
    tool: () =>
      Promise.resolve({ functionDeclarations: [{ name: 'get_weather', description: 'Weather' }] }),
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

  const contents = [
    { role: 'user', parts: [{ text: 'Weather in Paris? Mail jane@example.com' }] },
    { role: 'model', parts: [{ text: 'Checking' }, weather('w1')] },
    {
      role: 'user',
      parts: [
        {
          functionResponse: { id: 'w1', name: 'get_weather', response: { output: { tempC: 20 } } },
        },
      ],
    },
    {
      role: 'user',
      parts: [
        { text: 'Thanks, and this image?' },
        { inlineData: { mimeType: 'image/png', data: 'AAAA' } },
        { fileData: { mimeType: 'application/pdf', fileUri: 'gs://b/a.pdf' } },
      ],
    },
  ];

  it('sends system prompt, history, tool result and the answer, masked, without mutating the request', async () => {
    const analytics = setup({ captureContent: true, emitLlmCalls: true });
    llm.script('google.generate', json(reply([{ text: 'Sunny' }, weather('w2')])));
    const params = {
      model: MODEL,
      contents,
      config: { systemInstruction: 'Be brief.' },
    };
    const before = structuredClone(params);
    await aiInteraction({ userId: 'u' }, async () => {
      await wrapGoogleGenAI(client()).models.generateContent(params);
    });
    expect(params).toEqual(before);
    const [call] = llmCalls(analytics);
    expect(call).toMatchObject({
      call_index: 1,
      output_text: 'Sunny',
      output_tool_calls: [{ name: 'get_weather', arguments: { city: 'Paris' } }],
    });
    expect(call?.input_messages).toEqual([
      { role: 'system', parts: [{ type: 'text', content: 'Be brief.' }] },
      { role: 'user', parts: [{ type: 'text', content: 'Weather in Paris? Mail [email]' }] },
      {
        role: 'assistant',
        parts: [
          { type: 'text', content: 'Checking' },
          { type: 'tool_call', id: 'w1', name: 'get_weather', arguments: { city: 'Paris' } },
        ],
      },
      {
        role: 'tool',
        parts: [{ type: 'tool_call_response', id: 'w1', response: { output: { tempC: 20 } } }],
      },
      {
        role: 'user',
        parts: [
          { type: 'text', content: 'Thanks, and this image?' },
          { type: 'blob', modality: 'image', mime_type: 'image/png' },
          { type: 'uri', modality: 'file', uri: 'gs://b/a.pdf', mime_type: 'application/pdf' },
        ],
      },
    ]);
    expect(JSON.stringify(call)).not.toContain('AAAA');
  });

  it('maps a string prompt, a part list and unmapped parts', async () => {
    const analytics = setup({ captureContent: true, emitLlmCalls: true });
    llm.script('google.generate', json(reply([{ text: 'a' }])), json(reply([{ text: 'b' }])));
    const google = wrapGoogleGenAI(client());
    await aiInteraction({ userId: 'u' }, async () => {
      await google.models.generateContent({ model: MODEL, contents: 'Hello' });
      await google.models.generateContent({
        model: MODEL,
        contents: ['one', { executableCode: { code: 'x', language: 'PYTHON' } }] as never,
      });
    });
    const calls = llmCalls(analytics);
    expect(calls.map((c) => c.call_index)).toEqual([1, 2]);
    expect(calls[0]?.input_messages).toEqual([
      { role: 'user', parts: [{ type: 'text', content: 'Hello' }] },
    ]);
    expect(calls[1]?.input_messages).toEqual([
      { role: 'user', parts: [{ type: 'text', content: 'one' }, { type: 'executableCode' }] },
    ]);
  });

  it.each([false, true])('captures a streamed call (vertexai express: %s)', async (vertexai) => {
    const analytics = setup({ captureContent: true, emitLlmCalls: true });
    llm.script(
      'google.stream',
      sse(reply([{ text: 'It is ' }], null), reply([{ text: 'sunny' }, weather('w3')])),
    );
    await aiInteraction({ userId: 'u' }, async () => {
      const stream = await wrapGoogleGenAI(client(vertexai)).models.generateContentStream({
        model: MODEL,
        contents: 'Weather?',
        config: { systemInstruction: { parts: [{ text: 'Sys' }] } },
      });
      for await (const _ of stream);
    });
    expect(llmCalls(analytics)[0]).toMatchObject({
      call_index: 1,
      output_text: 'It is sunny',
      output_tool_calls: [{ name: 'get_weather', arguments: { city: 'Paris' } }],
      input_messages: [
        { role: 'system', parts: [{ type: 'text', content: 'Sys' }] },
        { role: 'user', parts: [{ type: 'text', content: 'Weather?' }] },
      ],
    });
  });

  it('keeps input and what arrived on an errored stream', async () => {
    const analytics = setup({ captureContent: true, emitLlmCalls: true });
    const failing = {
      models: {
        generateContentStream: (_params: unknown) =>
          Promise.resolve(
            (async function* () {
              yield reply([{ text: 'Sun' }], null);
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
    expect(llmCalls(analytics)[0]).toMatchObject({
      error_type: 'rate_limit',
      output_text: 'Sun',
      input_messages: [{ role: 'user', parts: [{ type: 'text', content: 'Hi' }] }],
    });
  });

  it('keeps input on a failed request', async () => {
    const analytics = setup({ captureContent: true, emitLlmCalls: true });
    const failing = {
      models: {
        generateContent: (_params: unknown) =>
          Promise.reject(new ApiError({ message: 'bad', status: 400 })),
      },
    };
    await aiInteraction({ userId: 'u' }, async () => {
      await expect(
        wrapGoogleGenAI(failing).models.generateContent({ model: MODEL, contents: 'Hi' }),
      ).rejects.toBeInstanceOf(ApiError);
    });
    const [call] = llmCalls(analytics);
    expect(call?.input_messages).toEqual([
      { role: 'user', parts: [{ type: 'text', content: 'Hi' }] },
    ]);
    expect(call).not.toHaveProperty('output_text');
  });

  it('takes the first request as input and the calls it saw as output with automatic function calling', async () => {
    const analytics = setup({ captureContent: true, emitLlmCalls: true });
    llm.script('google.generate', json(reply([weather('w1')])), json(reply([{ text: 'Sunny.' }])));
    await aiInteraction({ userId: 'u' }, async () => {
      await wrapGoogleGenAI(client()).models.generateContent({
        model: MODEL,
        contents: 'Weather in Paris?',
        config: { tools: [weatherTool] },
      });
    });
    const calls = llmCalls(analytics);
    expect(calls).toHaveLength(1);
    expect(calls[0]).toMatchObject({
      output_text: 'Sunny.',
      output_tool_calls: [{ name: 'get_weather', arguments: { city: 'Paris' } }],
      input_messages: [{ role: 'user', parts: [{ type: 'text', content: 'Weather in Paris?' }] }],
    });
  });

  it('streams automatic function calling as one call with the first request as input', async () => {
    const analytics = setup({ captureContent: true, emitLlmCalls: true });
    llm.script('google.stream', sse(reply([weather('w1')])), sse(reply([{ text: 'Sunny.' }])));
    await aiInteraction({ userId: 'u' }, async () => {
      const stream = await wrapGoogleGenAI(client()).models.generateContentStream({
        model: MODEL,
        contents: 'Weather in Paris?',
        config: { tools: [weatherTool] },
      });
      for await (const _ of stream);
    });
    const calls = llmCalls(analytics);
    expect(calls).toHaveLength(1);
    expect(calls[0]).toMatchObject({
      output_text: 'Sunny.',
      input_messages: [{ role: 'user', parts: [{ type: 'text', content: 'Weather in Paris?' }] }],
    });
  });

  it('includes a chat history and its system instruction', async () => {
    const analytics = setup({ captureContent: true, emitLlmCalls: true });
    llm.script('google.generate', json(reply([{ text: 'one' }])), json(reply([{ text: 'two' }])));
    const chat = wrapGoogleGenAI(client()).chats.create({
      model: MODEL,
      config: { systemInstruction: 'Chat sys' },
    });
    await aiInteraction({ userId: 'u' }, async () => {
      await chat.sendMessage({ message: 'first' });
      await chat.sendMessage({ message: 'second' });
    });
    const calls = llmCalls(analytics);
    expect(calls.map((c) => c.call_index)).toEqual([1, 2]);
    expect(calls[1]?.input_messages).toEqual([
      { role: 'system', parts: [{ type: 'text', content: 'Chat sys' }] },
      { role: 'user', parts: [{ type: 'text', content: 'first' }] },
      { role: 'assistant', parts: [{ type: 'text', content: 'one' }] },
      { role: 'user', parts: [{ type: 'text', content: 'second' }] },
    ]);
  });

  it('sends only call_index without captureContent, and nothing without emitLlmCalls', async () => {
    llm.script('google.generate', json(reply([{ text: 'a' }])), json(reply([{ text: 'b' }])));
    const off = setup({ captureContent: false, emitLlmCalls: true });
    await aiInteraction({ userId: 'u' }, async () => {
      await wrapGoogleGenAI(client()).models.generateContent({ model: MODEL, contents: 'Hi' });
    });
    const [call] = llmCalls(off);
    expect(call?.call_index).toBe(1);
    for (const field of CONTENT_FIELDS) expect(call).not.toHaveProperty(field);
    const none = setup({ captureContent: true, emitLlmCalls: false });
    await aiInteraction({ userId: 'u' }, async () => {
      await wrapGoogleGenAI(client()).models.generateContent({ model: MODEL, contents: 'Hi' });
    });
    expect(none.named('ai_llm_response_received')).toEqual([]);
  });
});

describe('Bedrock per-call content', () => {
  class FakeBedrock {
    constructor(private readonly replies: unknown[]) {}
    send(_command: unknown): unknown {
      return Promise.resolve(this.replies.shift());
    }
  }
  async function* events(values: unknown[], error?: Error): AsyncGenerator {
    yield* values;
    if (error) throw error;
  }
  const modelId = 'us.anthropic.claude-sonnet-4-5-20250929-v1:0';
  const answer = (content: unknown[], stopReason = 'end_turn') => ({
    output: { message: { role: 'assistant', content } },
    usage: { inputTokens: 4, outputTokens: 2 },
    stopReason,
  });
  const system: SystemContentBlock[] = [
    { text: 'You are brief.' },
    { cachePoint: { type: 'default' } },
  ];
  const history: Message[] = [
    { role: 'user', content: [{ text: 'Order for jane@example.com?' }] },
    {
      role: 'assistant',
      content: [
        { reasoningContent: { reasoningText: { text: 'Look it up', signature: 'sig' } } },
        { text: 'Checking' },
        { toolUse: { toolUseId: 't1', name: 'lookup', input: { order: 7 } } },
      ],
    },
    {
      role: 'user',
      content: [
        { toolResult: { toolUseId: 't1', content: [{ json: { status: 'shipped' } }] } },
        { text: 'And this picture and file?' },
        { image: { format: 'png', source: { bytes: new Uint8Array([1, 2, 3]) } } },
        {
          document: {
            format: 'pdf',
            name: 'a',
            source: { s3Location: { uri: 's3://bucket/a.pdf' } },
          },
        },
        { guardContent: { text: { text: 'x' } } },
      ],
    },
  ];

  it('captures system blocks, every block kind, tool results, output text and tool calls', async () => {
    const analytics = setup({ captureContent: true, emitLlmCalls: true });
    const input = { modelId, system, messages: history };
    const before = structuredClone(input);
    const bedrock = wrapBedrock(
      new FakeBedrock([
        answer([
          { text: 'Shipped' },
          { toolUse: { toolUseId: 't2', name: 'notify', input: { ok: 1 } } },
        ]),
        answer([{ text: 'Again' }]),
      ]),
    );
    await aiInteraction({ userId: 'u' }, async () => {
      await bedrock.send(new ConverseCommand(input));
      await bedrock.send(
        new ConverseCommand({ modelId, messages: [{ role: 'user', content: [{ text: 'Hi' }] }] }),
      );
    });
    expect(input).toEqual(before);
    const calls = llmCalls(analytics);
    expect(calls.map((c) => c.call_index)).toEqual([1, 2]);
    expect(calls[0]).toMatchObject({
      output_text: 'Shipped',
      output_tool_calls: [{ name: 'notify', arguments: { ok: 1 } }],
    });
    expect(calls[0]?.input_messages).toEqual([
      {
        role: 'system',
        parts: [{ type: 'text', content: 'You are brief.' }, { type: 'cachePoint' }],
      },
      { role: 'user', parts: [{ type: 'text', content: 'Order for [email]?' }] },
      {
        role: 'assistant',
        parts: [
          { type: 'reasoning', content: 'Look it up' },
          { type: 'text', content: 'Checking' },
          { type: 'tool_call', id: 't1', name: 'lookup', arguments: { order: 7 } },
        ],
      },
      {
        role: 'tool',
        parts: [
          { type: 'tool_call_response', id: 't1', response: [{ json: { status: 'shipped' } }] },
        ],
      },
      {
        role: 'user',
        parts: [
          { type: 'text', content: 'And this picture and file?' },
          { type: 'blob', modality: 'image', mime_type: 'image/png' },
          { type: 'uri', modality: 'file', uri: 's3://bucket/a.pdf' },
          { type: 'guardContent' },
        ],
      },
    ]);
    expect(calls[1]?.input_messages).toEqual([
      { role: 'user', parts: [{ type: 'text', content: 'Hi' }] },
    ]);
  });

  it('captures a stream and keeps what arrived on a cut-off one', async () => {
    const analytics = setup({ captureContent: true, emitLlmCalls: true });
    const toolStart = {
      contentBlockStart: {
        contentBlockIndex: 1,
        start: { toolUse: { toolUseId: 't9', name: 'lookup' } },
      },
    };
    const full = [
      { contentBlockDelta: { contentBlockIndex: 0, delta: { text: 'Hel' } } },
      { contentBlockDelta: { contentBlockIndex: 0, delta: { text: 'lo' } } },
      toolStart,
      { contentBlockDelta: { contentBlockIndex: 1, delta: { toolUse: { input: '{"order":' } } } },
      { contentBlockDelta: { contentBlockIndex: 1, delta: { toolUse: { input: '7}' } } } },
      { messageStop: { stopReason: 'tool_use' } },
      { metadata: { usage: { inputTokens: 3, outputTokens: 2 } } },
    ];
    const bedrock = wrapBedrock(
      new FakeBedrock([
        { stream: events(full), $metadata: { requestId: 'r1' } },
        { stream: events(full.slice(0, 2)), $metadata: { requestId: 'r2' } },
      ]),
    );
    const messages = [{ role: 'user' as const, content: [{ text: 'Hi' }] }];
    await aiInteraction({ userId: 'u' }, async () => {
      for (let i = 0; i < 2; i++) {
        const result = (await bedrock.send(
          new ConverseStreamCommand({ modelId, system, messages }),
        )) as {
          stream: AsyncIterable<unknown>;
        };
        for await (const _ of result.stream);
      }
    });
    const [first, cut] = llmCalls(analytics);
    expect(first).toMatchObject({
      call_index: 1,
      output_text: 'Hello',
      output_tool_calls: [{ name: 'lookup', arguments: { order: 7 } }],
      input_messages: [
        {
          role: 'system',
          parts: [{ type: 'text', content: 'You are brief.' }, { type: 'cachePoint' }],
        },
        { role: 'user', parts: [{ type: 'text', content: 'Hi' }] },
      ],
    });
    expect(cut).toMatchObject({ call_index: 2, output_text: 'Hello' });
    expect(cut?.input_messages).toHaveLength(2);
  });

  it('keeps input on a failed request', async () => {
    const analytics = setup({ captureContent: true, emitLlmCalls: true });
    const bedrock = wrapBedrock({ send: (_command: unknown) => Promise.reject(new Error('boom')) });
    await aiInteraction({ userId: 'u' }, async () => {
      await expect(
        bedrock.send(new ConverseCommand({ modelId, messages: history.slice(0, 1) })),
      ).rejects.toThrow('boom');
    });
    const [call] = llmCalls(analytics);
    expect(call?.input_messages).toEqual([
      { role: 'user', parts: [{ type: 'text', content: 'Order for [email]?' }] },
    ]);
  });

  it('sends only call_index without captureContent, and nothing without emitLlmCalls', async () => {
    const reply = () => new FakeBedrock([answer([{ text: 'a' }])]);
    const off = setup({ captureContent: false, emitLlmCalls: true });
    await aiInteraction({ userId: 'u' }, async () => {
      await wrapBedrock(reply()).send(new ConverseCommand({ modelId, messages: history }));
    });
    const [call] = llmCalls(off);
    expect(call?.call_index).toBe(1);
    for (const field of CONTENT_FIELDS) expect(call).not.toHaveProperty(field);
    const none = setup({ captureContent: true, emitLlmCalls: false });
    await aiInteraction({ userId: 'u' }, async () => {
      await wrapBedrock(reply()).send(new ConverseCommand({ modelId, messages: history }));
    });
    expect(none.named('ai_llm_response_received')).toEqual([]);
  });
});
