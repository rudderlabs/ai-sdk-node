import { ConverseCommand, ConverseStreamCommand } from '@aws-sdk/client-bedrock-runtime';
import { expect, it, vi } from 'vitest';
import { aiInteraction } from '../src/index.ts';
import { wrapOpenAI } from '../src/openai/index.ts';
import { wrapAnthropic } from '../src/anthropic/index.ts';
import { wrapBedrock } from '../src/bedrock/index.ts';
import { wrapGoogleGenAI } from '../src/google-genai/index.ts';
import { state } from '../src/core/state.ts';
import { setup } from './helpers.ts';

const providers = [
  'openai.chat',
  'openai.responses',
  'anthropic',
  'bedrock',
  'google.models',
  'google.chat',
] as const;

it.each(
  providers.flatMap((provider) =>
    [true, false].flatMap((responseId) =>
      [true, false].flatMap((interaction) =>
        ['success', 'stream', 'throw', 'reject'].map((outcome) => ({
          provider,
          responseId,
          interaction,
          outcome,
        })),
      ),
    ),
  ),
)(
  '$provider wrapped twice emits one joined span and call; response ID=$responseId, interaction=$interaction, outcome=$outcome',
  async ({ provider, responseId, interaction, outcome }) => {
    const a = setup({ emitSpans: true, emitLlmCalls: true });
    const streaming = outcome === 'stream';
    const succeeds = outcome === 'success' || streaming;
    let invocationSpanId: string | undefined;
    const error = Object.assign(new Error('provider failed'), { name: 'APIError' });
    const create = vi.fn((_params: unknown) => {
      invocationSpanId = state.spanStore.getStore()?.spanId;
      if (outcome === 'throw') throw error;
      if (outcome === 'reject') return Promise.reject(error);
      const response = {
        ...(responseId ? { id: 'r1', responseId: 'r1', $metadata: { requestId: 'r1' } } : {}),
        model: 'm',
        modelVersion: 'm',
        choices: [{ finish_reason: 'stop', message: { content: 'answer' } }],
        content: [{ type: 'text', text: 'answer' }],
        stop_reason: 'end_turn',
        output:
          provider === 'openai.responses'
            ? [
                {
                  type: 'message',
                  role: 'assistant',
                  content: [{ type: 'output_text', text: 'answer' }],
                },
              ]
            : { message: { content: [{ text: 'answer' }] } },
        status: 'completed',
        stopReason: 'end_turn',
        candidates: [{ finishReason: 'STOP', content: { parts: [{ text: 'answer' }] } }],
        usage: {
          prompt_tokens: 2,
          completion_tokens: 1,
          input_tokens: 2,
          output_tokens: 1,
          inputTokens: 2,
          outputTokens: 1,
        },
        usageMetadata: { promptTokenCount: 2, candidatesTokenCount: 1 },
      };
      if (!streaming) return Promise.resolve(response);
      const stream = (async function* () {
        if (provider === 'openai.chat')
          yield { ...response, choices: [{ finish_reason: 'stop', delta: { content: 'answer' } }] };
        else if (provider === 'openai.responses') yield { type: 'response.completed', response };
        else if (provider === 'anthropic') {
          yield { type: 'message_start', message: response };
          yield {
            type: 'message_delta',
            delta: { stop_reason: 'end_turn' },
            usage: { output_tokens: 1 },
          };
          yield { type: 'message_stop' };
        } else if (provider === 'bedrock') {
          yield { contentBlockDelta: { contentBlockIndex: 0, delta: { text: 'answer' } } };
          yield { messageStop: { stopReason: 'end_turn' } };
          yield { metadata: { usage: { inputTokens: 2, outputTokens: 1 } } };
        } else yield response;
      })();
      return Promise.resolve(provider === 'bedrock' ? { ...response, stream } : stream);
    });
    const params = {
      model: 'm',
      messages: [],
      input: 'hello',
      contents: 'hello',
      message: 'hello',
      max_tokens: 1,
      stream: streaming,
    };
    let call: () => unknown;
    if (provider === 'openai.chat') {
      const client = wrapOpenAI(wrapOpenAI({ chat: { completions: { create } } }));
      call = () => client.chat.completions.create(params);
    } else if (provider === 'openai.responses') {
      const client = wrapOpenAI(wrapOpenAI({ responses: { create } }));
      call = () => client.responses.create(params);
    } else if (provider === 'anthropic') {
      const client = wrapAnthropic(wrapAnthropic({ messages: { create } }));
      call = () => client.messages.create(params);
    } else if (provider === 'bedrock') {
      const client = wrapBedrock(wrapBedrock({ send: create }));
      call = () =>
        client.send(
          new (streaming ? ConverseStreamCommand : ConverseCommand)({ modelId: 'm', messages: [] }),
        );
    } else if (provider === 'google.models') {
      const client = wrapGoogleGenAI(
        wrapGoogleGenAI({ models: { generateContent: create, generateContentStream: create } }),
      );
      call = () =>
        streaming
          ? client.models.generateContentStream(params)
          : client.models.generateContent(params);
    } else {
      const client = wrapGoogleGenAI(
        wrapGoogleGenAI({
          chats: {
            create: (_params: unknown) => ({ sendMessage: create, sendMessageStream: create }),
          },
        }),
      );
      const chat = client.chats.create({ model: 'm' });
      call = () => (streaming ? chat.sendMessageStream(params) : chat.sendMessage(params));
    }
    const invoke = async () => {
      const consume = async () => {
        const result = await call();
        if (streaming) {
          const stream = provider === 'bedrock' ? (result as { stream: unknown }).stream : result;
          for await (const _ of stream as AsyncIterable<unknown>);
        }
      };
      if (interaction) await aiInteraction({ userId: 'u' }, consume);
      else await consume();
    };
    if (succeeds) await invoke();
    else await expect(invoke()).rejects.toBe(error);
    expect(create).toHaveBeenCalledTimes(1);
    const span = a.one('ai_otel_span');
    expect(span.properties.parent_span_id).toBeNull();
    expect(span.properties.status_code).toBe(succeeds ? 'ok' : 'error');
    expect(span.properties.span_id).toBe(invocationSpanId);
    expect(a.one('ai_llm_response_received').properties.span_id).toBe(span.properties.span_id);
    expect(a.response().llm_call_count).toBe(1);
  },
);
