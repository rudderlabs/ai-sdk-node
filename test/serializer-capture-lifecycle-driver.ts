/* eslint-disable @typescript-eslint/no-explicit-any -- provider fixture wire shapes */
import { expect } from 'vitest';
import { configure, type Interaction } from '../src/index.ts';
import { wrapOpenAI } from '../src/openai/index.ts';
import { wrapGoogleGenAI } from '../src/google-genai/index.ts';
import { wrapAnthropic } from '../src/anthropic/index.ts';
import { wrapBedrock } from '../src/bedrock/index.ts';
import { ConverseStreamCommand } from '@aws-sdk/client-bedrock-runtime';
import type { SerializerCase } from './serializer-capture-driver.ts';

export async function lateProviderFixture(c: SerializerCase, i: Interaction): Promise<void> {
  const s = c.setup;
  let release!: (response: any) => void;
  const response =
    s.provider === 'google'
      ? {
          responseId: s.response_id,
          modelVersion: 'm',
          candidates: [{ content: { parts: [{ text: s.answer }] }, finishReason: 'STOP' }],
          usageMetadata: {
            promptTokenCount: s.input_tokens,
            candidatesTokenCount: s.output_tokens,
          },
        }
      : {
          id: s.response_id,
          model: 'm',
          choices: [{ message: { role: 'assistant', content: s.answer }, finish_reason: 'stop' }],
          usage: { prompt_tokens: s.input_tokens, completion_tokens: s.output_tokens },
        };
  const gate = new Promise<any>((resolve) => {
    release = resolve;
  });
  let requested!: () => void;
  const atRequest = new Promise<void>((resolve) => {
    requested = resolve;
  });
  const provider = (params: any) => {
    if (s.provider === 'google') expect(params.config.temperature).toBe(s.google_temperature);
    else expect(params.tool_choice.function.name).toBe(s.tool_name);
    requested();
    return gate;
  };
  class ToolChoice {
    type = 'function';
    function = { name: s.tool_name };
  }
  class Config {
    temperature = s.google_temperature;
  }
  const result = i.run(() =>
    s.provider === 'google'
      ? wrapGoogleGenAI({ models: { generateContent: provider } }).models.generateContent({
          model: 'm',
          contents: [],
          config: new Config(),
        })
      : wrapOpenAI({ chat: { completions: { create: provider } } }).chat.completions.create({
          model: 'm',
          messages: [],
          tool_choice:
            s.control === 'typed_tool_choice'
              ? new ToolChoice()
              : { type: 'function', function: { name: s.tool_name } },
        }),
  );
  await atRequest;
  i.end();
  release(response);
  expect(await result).toBe(response);
}

export async function cancelledFixture(c: SerializerCase, i: Interaction): Promise<void> {
  const s = c.setup;
  let credits = 0;
  configure({
    credits: () => {
      credits++;
      return s.credits_if_success;
    },
  });
  const partial =
    s.provider === 'openai_chat'
      ? {
          id: 'one',
          model: 'm',
          choices: [{ delta: { content: s.partial_text }, finish_reason: null }],
        }
      : s.provider === 'openai_responses'
        ? { type: 'response.output_text.delta', delta: s.partial_text }
        : s.provider === 'anthropic'
          ? {
              type: 'content_block_delta',
              index: 0,
              delta: { type: 'text_delta', text: s.partial_text },
            }
          : s.provider === 'google'
            ? {
                responseId: 'one',
                modelVersion: 'm',
                candidates: [{ content: { parts: [{ text: s.partial_text }] } }],
              }
            : { contentBlockDelta: { contentBlockIndex: 0, delta: { text: s.partial_text } } };
  async function* stream() {
    yield partial;
    yield partial;
  }
  await i.run(async () => {
    let result: any;
    if (s.provider === 'openai_chat')
      result = await wrapOpenAI({
        chat: { completions: { create: async (_params: unknown) => stream() } },
      }).chat.completions.create({ model: 'm', messages: [], stream: true });
    else if (s.provider === 'openai_responses')
      result = await wrapOpenAI({
        responses: { create: async (_params: unknown) => stream() },
      }).responses.create({ model: 'm', input: [], stream: true });
    else if (s.provider === 'anthropic')
      result = await wrapAnthropic({
        messages: { create: async (_params: unknown) => stream() },
      }).messages.create({ model: 'm', messages: [], stream: true });
    else if (s.provider === 'google')
      result = await wrapGoogleGenAI({
        models: { generateContentStream: async (_params: unknown) => stream() },
      }).models.generateContentStream({ model: 'm', contents: [] });
    else
      result = (
        await wrapBedrock({ send: async (_params: unknown) => ({ stream: stream() }) }).send(
          new ConverseStreamCommand({ modelId: 'm', messages: [] }),
        )
      ).stream;
    for await (const _chunk of result) break;
  });
  i.end();
  expect(credits).toBe(0);
}

export async function controlsFixture(i: Interaction): Promise<void> {
  let calls = 0;
  let paused = false;
  const serializer = () => {
    calls++;
    paused ||= i.pause() !== undefined;
    return {};
  };
  const choice = { type: 'function', function: { name: 'answer' }, toJSON: serializer };
  const config = { temperature: 0.1, toJSON: serializer };
  await i.run(async () => {
    await wrapOpenAI({
      chat: {
        completions: {
          create: async (params: any) => {
            expect(params.tool_choice).toBe(choice);
            expect(calls).toBe(0);
            return { id: 'one', choices: [], usage: { prompt_tokens: 1, completion_tokens: 1 } };
          },
        },
      },
    }).chat.completions.create({ model: 'm', messages: [], tool_choice: choice });
    await wrapGoogleGenAI({
      models: {
        generateContent: async (params: any) => {
          expect(params.config).toBe(config);
          expect(calls).toBe(0);
          return {
            responseId: 'two',
            candidates: [],
            usageMetadata: { promptTokenCount: 1, candidatesTokenCount: 1 },
          };
        },
      },
    }).models.generateContent({ model: 'm', contents: [], config });
  });
  expect(calls).toBe(0);
  expect(paused).toBe(false);
}
