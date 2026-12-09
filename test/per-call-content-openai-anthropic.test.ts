import { startMockLlmServer, type MockLlmServer } from '@internal/testkit';
import Anthropic from '@anthropic-ai/sdk';
import OpenAI from 'openai';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { aiInteraction } from '../src/index.ts';
import { wrapAnthropic } from '../src/anthropic/index.ts';
import { wrapOpenAI } from '../src/openai/index.ts';
import { setup } from './helpers.ts';

let llm: MockLlmServer;
beforeAll(async () => {
  llm = await startMockLlmServer();
});
afterAll(() => llm.close());

const openai = () =>
  wrapOpenAI(new OpenAI({ apiKey: 'test', baseURL: llm.openaiBaseUrl, maxRetries: 0 }));
const anthropic = () =>
  wrapAnthropic(new Anthropic({ apiKey: 'test', baseURL: llm.anthropicBaseUrl, maxRetries: 0 }));
const CONTENT = ['input_messages', 'input_truncated', 'output_text', 'output_tool_calls'];
const text = (role: string, content: string) => ({ role, parts: [{ type: 'text', content }] });

const chatReply = (id: string, message: Record<string, unknown>) => ({
  json: {
    id,
    model: 'gpt-4o-mini',
    choices: [{ index: 0, finish_reason: 'stop', message: { role: 'assistant', ...message } }],
    usage: { prompt_tokens: 12, completion_tokens: 4 },
  },
});
const chunk = (delta: unknown, extra: Record<string, unknown> = {}) => ({
  data: {
    id: 'chat-s',
    model: 'gpt-4o-mini',
    choices: [{ index: 0, delta, finish_reason: null }],
    ...extra,
  },
});

describe('OpenAI Chat Completions', () => {
  it('sends the conversation, the answer text and the requested tools, with call_index', async () => {
    const analytics = setup({ emitLlmCalls: true, captureContent: true });
    llm.script(
      'openai.chat',
      chatReply('c1', {
        content: null,
        tool_calls: [
          { id: 'call_1', type: 'function', function: { name: 'lookup', arguments: '{"id":"7"}' } },
        ],
      }),
      chatReply('c2', { content: 'It shipped.' }),
    );
    const params = {
      model: 'gpt-4o-mini',
      messages: [
        { role: 'developer' as const, content: 'Be brief.' },
        { role: 'user' as const, content: 'Where is order 7?' },
      ],
    };
    const before = JSON.stringify(params);
    await aiInteraction({ userId: 'u' }, async () => {
      const client = openai();
      await client.chat.completions.create(params);
      await client.chat.completions.create({
        model: 'gpt-4o-mini',
        messages: [
          ...params.messages,
          {
            role: 'assistant' as const,
            content: null,
            tool_calls: [
              {
                id: 'call_1',
                type: 'function' as const,
                function: { name: 'lookup', arguments: '{"id":"7"}' },
              },
            ],
          },
          { role: 'tool' as const, tool_call_id: 'call_1', content: '{"status":"shipped"}' },
          {
            role: 'user' as const,
            content: [
              { type: 'text' as const, text: 'Thanks' },
              { type: 'image_url' as const, image_url: { url: 'https://example.com/a.png' } },
              { type: 'image_url' as const, image_url: { url: 'data:image/png;base64,AAAA' } },
            ],
          },
        ],
      });
    });
    expect(JSON.stringify(params)).toBe(before);
    const [first, second] = analytics.named('ai_llm_response_received').map((e) => e.properties);
    expect(first).toMatchObject({
      call_index: 1,
      input_messages: [text('system', 'Be brief.'), text('user', 'Where is order 7?')],
      output_tool_calls: [{ id: 'call_1', name: 'lookup', arguments: { id: '7' } }],
    });
    expect(first).not.toHaveProperty('output_text');
    expect(second).toMatchObject({ call_index: 2, output_text: 'It shipped.' });
    expect(second?.input_messages).toEqual([
      text('system', 'Be brief.'),
      text('user', 'Where is order 7?'),
      {
        role: 'assistant',
        parts: [{ type: 'tool_call', id: 'call_1', name: 'lookup', arguments: { id: '7' } }],
      },
      {
        role: 'tool',
        parts: [{ type: 'tool_call_response', id: 'call_1', response: '{"status":"shipped"}' }],
      },
      {
        role: 'user',
        parts: [
          { type: 'text', content: 'Thanks' },
          { type: 'uri', modality: 'image', uri: 'https://example.com/a.png' },
          { type: 'blob', modality: 'image', mime_type: 'image/png' },
        ],
      },
    ]);
    expect(JSON.stringify(analytics.events)).not.toContain('AAAA');
  });

  it('sends only call_index with content capture off', async () => {
    const analytics = setup({ emitLlmCalls: true });
    llm.script('openai.chat', chatReply('c3', { content: 'Hello' }));
    await openai().chat.completions.create({
      model: 'gpt-4o-mini',
      messages: [{ role: 'user', content: 'Hi there' }],
    });
    const p = analytics.one('ai_llm_response_received').properties;
    expect(p.call_index).toBe(1);
    for (const key of CONTENT) expect(p).not.toHaveProperty(key);
    expect(JSON.stringify(analytics.events)).not.toMatch(/Hi there|Hello/);
  });

  it('masks the prompt and the answer', async () => {
    const analytics = setup({ emitLlmCalls: true, captureContent: true });
    llm.script('openai.chat', chatReply('c4', { content: 'Mailed ann@example.com' }));
    await openai().chat.completions.create({
      model: 'gpt-4o-mini',
      messages: [{ role: 'user', content: 'Mail ann@example.com' }],
    });
    const p = analytics.one('ai_llm_response_received').properties;
    expect(p.input_messages).toEqual([text('user', 'Mail [email]')]);
    expect(p.output_text).toBe('Mailed [email]');
  });

  it('collects a streamed answer and tool call', async () => {
    const analytics = setup({ emitLlmCalls: true, captureContent: true });
    llm.script('openai.chat', {
      sse: [
        chunk({ role: 'assistant', content: 'Let me ' }),
        chunk({ content: 'check.' }),
        chunk({
          tool_calls: [
            { index: 0, id: 'call_9', function: { name: 'lookup', arguments: '{"id"' } },
          ],
        }),
        chunk({ tool_calls: [{ index: 0, function: { arguments: ':"9"}' } }] }),
        {
          data: {
            id: 'chat-s',
            model: 'gpt-4o-mini',
            choices: [],
            usage: { prompt_tokens: 9, completion_tokens: 3 },
          },
        },
        { data: '[DONE]' },
      ],
    });
    const stream = await openai().chat.completions.create({
      model: 'gpt-4o-mini',
      messages: [{ role: 'user', content: 'Order 9?' }],
      stream: true,
    });
    for await (const _ of stream);
    expect(analytics.one('ai_llm_response_received').properties).toMatchObject({
      call_index: 1,
      input_messages: [text('user', 'Order 9?')],
      output_text: 'Let me check.',
      output_tool_calls: [{ id: 'call_9', name: 'lookup', arguments: { id: '9' } }],
    });
  });

  it('sends what arrived from a cut-off stream and the input of a failed call', async () => {
    const analytics = setup({ emitLlmCalls: true, captureContent: true });
    llm.script('openai.chat', {
      sse: [chunk({ role: 'assistant', content: 'Partial ans' })],
      hang_after: true,
    });
    llm.script('openai.chat', { status: 400, json: { error: { message: 'bad' } } });
    await aiInteraction({ userId: 'u' }, async () => {
      const controller = new AbortController();
      const stream = await openai().chat.completions.create(
        { model: 'gpt-4o-mini', messages: [{ role: 'user', content: 'Q1' }], stream: true },
        { signal: controller.signal },
      );
      for await (const _ of stream) controller.abort();
      await openai()
        .chat.completions.create({
          model: 'gpt-4o-mini',
          messages: [{ role: 'user', content: 'Q2' }],
        })
        .catch(() => undefined);
    });
    const [cut, failed] = analytics.named('ai_llm_response_received').map((e) => e.properties);
    expect(cut).toMatchObject({
      call_index: 1,
      error_type: 'cancelled',
      input_messages: [text('user', 'Q1')],
      output_text: 'Partial ans',
    });
    expect(failed).toMatchObject({ call_index: 2, input_messages: [text('user', 'Q2')] });
    expect(failed).not.toHaveProperty('output_text');
  });
});

describe('OpenAI Responses', () => {
  it('sends instructions, input items, the answer and requested tools', async () => {
    const analytics = setup({ emitLlmCalls: true, captureContent: true });
    llm.script('openai.responses', {
      json: {
        id: 'r1',
        model: 'gpt-4o-mini',
        status: 'completed',
        output: [
          {
            type: 'function_call',
            id: 'fc_1',
            call_id: 'call_2',
            name: 'lookup',
            arguments: '{"id":"2"}',
          },
          {
            type: 'message',
            role: 'assistant',
            content: [{ type: 'output_text', text: 'Looking.' }],
          },
        ],
        usage: { input_tokens: 8, output_tokens: 3 },
      },
    });
    await openai().responses.create({
      model: 'gpt-4o-mini',
      instructions: 'Be brief.',
      input: [
        { role: 'user', content: [{ type: 'input_text', text: 'Order 2?' }] },
        { type: 'function_call', call_id: 'call_1', name: 'lookup', arguments: '{"id":"1"}' },
        { type: 'function_call_output', call_id: 'call_1', output: 'shipped' },
      ],
    });
    expect(analytics.one('ai_llm_response_received').properties).toMatchObject({
      call_index: 1,
      input_messages: [
        text('system', 'Be brief.'),
        text('user', 'Order 2?'),
        {
          role: 'assistant',
          parts: [{ type: 'tool_call', id: 'call_1', name: 'lookup', arguments: { id: '1' } }],
        },
        {
          role: 'tool',
          parts: [{ type: 'tool_call_response', id: 'call_1', response: 'shipped' }],
        },
      ],
      output_text: 'Looking.',
      output_tool_calls: [{ id: 'call_2', name: 'lookup', arguments: { id: '2' } }],
    });
  });

  it('accepts a string input and sends nothing with capture off', async () => {
    const analytics = setup({ emitLlmCalls: true });
    llm.script('openai.responses', {
      json: {
        id: 'r2',
        model: 'gpt-4o-mini',
        status: 'completed',
        output: [
          { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'ok' }] },
        ],
        usage: { input_tokens: 1, output_tokens: 1 },
      },
    });
    await openai().responses.create({ model: 'gpt-4o-mini', input: 'hello' });
    const p = analytics.one('ai_llm_response_received').properties;
    expect(p.call_index).toBe(1);
    for (const key of CONTENT) expect(p).not.toHaveProperty(key);
  });
});

describe('Anthropic Messages', () => {
  const message = (id: string, content: unknown[], stop = 'end_turn') => ({
    id,
    type: 'message',
    role: 'assistant',
    model: 'claude-haiku-4-5',
    content,
    stop_reason: stop,
    stop_sequence: null,
    usage: { input_tokens: 10, output_tokens: 4 },
  });

  it('sends system, history with tool results, the answer and requested tools', async () => {
    const analytics = setup({ emitLlmCalls: true, captureContent: true });
    llm.script(
      'anthropic.messages',
      {
        json: message(
          'm1',
          [
            { type: 'text', text: 'Checking.' },
            { type: 'tool_use', id: 'tu_2', name: 'lookup', input: { id: '2' } },
          ],
          'tool_use',
        ),
      },
      { json: message('m2', [{ type: 'text', text: 'Done.' }]) },
    );
    await aiInteraction({ userId: 'u' }, async () => {
      const client = anthropic();
      await client.messages.create({
        model: 'claude-haiku-4-5',
        max_tokens: 20,
        system: [{ type: 'text', text: 'Be brief.' }],
        messages: [{ role: 'user', content: 'Order 2?' }],
      });
      await client.messages.create({
        model: 'claude-haiku-4-5',
        max_tokens: 20,
        system: 'Be brief.',
        messages: [
          { role: 'user', content: 'Order 2?' },
          {
            role: 'assistant',
            content: [{ type: 'tool_use', id: 'tu_1', name: 'lookup', input: { id: '1' } }],
          },
          {
            role: 'user',
            content: [
              { type: 'tool_result', tool_use_id: 'tu_1', content: 'shipped' },
              { type: 'text', text: 'and?' },
              {
                type: 'image',
                source: { type: 'base64', media_type: 'image/png', data: 'AAAA' },
              },
            ],
          },
        ],
      });
    });
    const [first, second] = analytics.named('ai_llm_response_received').map((e) => e.properties);
    expect(first).toMatchObject({
      call_index: 1,
      input_messages: [text('system', 'Be brief.'), text('user', 'Order 2?')],
      output_text: 'Checking.',
      output_tool_calls: [{ id: 'tu_2', name: 'lookup', arguments: { id: '2' } }],
    });
    expect(second).toMatchObject({ call_index: 2, output_text: 'Done.' });
    expect(second?.input_messages).toEqual([
      text('system', 'Be brief.'),
      text('user', 'Order 2?'),
      {
        role: 'assistant',
        parts: [{ type: 'tool_call', id: 'tu_1', name: 'lookup', arguments: { id: '1' } }],
      },
      { role: 'tool', parts: [{ type: 'tool_call_response', id: 'tu_1', response: 'shipped' }] },
      {
        role: 'user',
        parts: [
          { type: 'text', content: 'and?' },
          { type: 'blob', modality: 'image', mime_type: 'image/png' },
        ],
      },
    ]);
    expect(JSON.stringify(analytics.events)).not.toContain('AAAA');
  });

  it('sends only call_index with content capture off', async () => {
    const analytics = setup({ emitLlmCalls: true });
    llm.script('anthropic.messages', { json: message('m3', [{ type: 'text', text: 'Hello' }]) });
    await anthropic().messages.create({
      model: 'claude-haiku-4-5',
      max_tokens: 20,
      messages: [{ role: 'user', content: 'Hi there' }],
    });
    const p = analytics.one('ai_llm_response_received').properties;
    expect(p.call_index).toBe(1);
    for (const key of CONTENT) expect(p).not.toHaveProperty(key);
  });

  it('collects a streamed answer and tool call, and what arrived from a cut-off stream', async () => {
    const analytics = setup({ emitLlmCalls: true, captureContent: true });
    const start = (id: string) => ({
      event: 'message_start',
      data: { type: 'message_start', message: { ...message(id, [], 'x'), stop_reason: null } },
    });
    const textStart = {
      event: 'content_block_start',
      data: { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } },
    };
    const delta = (index: number, d: unknown) => ({
      event: 'content_block_delta',
      data: { type: 'content_block_delta', index, delta: d },
    });
    llm.script(
      'anthropic.messages',
      {
        sse: [
          start('ms1'),
          textStart,
          delta(0, { type: 'text_delta', text: 'Let me ' }),
          delta(0, { type: 'text_delta', text: 'check.' }),
          {
            event: 'content_block_start',
            data: {
              type: 'content_block_start',
              index: 1,
              content_block: { type: 'tool_use', id: 'tu_9', name: 'lookup', input: {} },
            },
          },
          delta(1, { type: 'input_json_delta', partial_json: '{"id":' }),
          delta(1, { type: 'input_json_delta', partial_json: '"9"}' }),
          {
            event: 'message_delta',
            data: {
              type: 'message_delta',
              delta: { stop_reason: 'tool_use' },
              usage: { output_tokens: 6 },
            },
          },
          { event: 'message_stop', data: { type: 'message_stop' } },
        ],
      },
      {
        sse: [start('ms2'), textStart, delta(0, { type: 'text_delta', text: 'Half an ans' })],
      },
    );
    await aiInteraction({ userId: 'u' }, async () => {
      for (const question of ['Order 9?', 'Order 10?']) {
        const stream = await anthropic().messages.create({
          model: 'claude-haiku-4-5',
          max_tokens: 20,
          messages: [{ role: 'user', content: question }],
          stream: true,
        });
        for await (const event of stream)
          if (question === 'Order 10?' && event.type === 'content_block_delta') break;
      }
    });
    const [done, cut] = analytics.named('ai_llm_response_received').map((e) => e.properties);
    expect(done).toMatchObject({
      call_index: 1,
      input_messages: [text('user', 'Order 9?')],
      output_text: 'Let me check.',
      output_tool_calls: [{ id: 'tu_9', name: 'lookup', arguments: { id: '9' } }],
    });
    expect(cut).toMatchObject({
      call_index: 2,
      input_messages: [text('user', 'Order 10?')],
      output_text: 'Half an ans',
    });
  });
});
