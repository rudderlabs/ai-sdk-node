// productEvents: per-call content (SDK-6798) built from model-call span attributes.
import { describe, expect, it } from 'vitest';
import { startInteraction } from '../../src/index.ts';
import { createSpanProcessor } from '../../src/tracing/setup.ts';
import { setup } from '../helpers.ts';
import { fixtureToSpan } from './helpers.ts';

const T0 = 1_760_000_000_000_000_000n;
let seq = 0;

/** Ends one model-call span with `attributes` through a productEvents processor. */
function endSpan(
  attributes: Record<string, unknown>,
  ids: { interaction_id: string },
  analytics: ReturnType<typeof setup>,
  status: 'ok' | 'error' = 'ok',
): void {
  const base = BigInt(Date.now()) * 1_000_000n - T0;
  const processor = createSpanProcessor({ analytics, processor: 'simple', productEvents: true });
  seq += 1;
  processor.onEnd(
    fixtureToSpan({
      traceId: '4bf92f3577b34da6a3ce929d0e0e4736',
      spanId: seq.toString(16).padStart(16, '0'),
      name: 'chat gpt-5',
      kind: 'client',
      startTimeUnixNano: String(T0 + base),
      endTimeUnixNano: String(T0 + base + 500_000_000n),
      attributes: {
        'rudderstack.interaction_id': ids.interaction_id,
        'gen_ai.operation.name': 'chat',
        'gen_ai.provider.name': 'openai',
        'gen_ai.request.model': 'gpt-5',
        'gen_ai.usage.input_tokens': 10,
        'gen_ai.usage.output_tokens': 5,
        ...attributes,
      },
      status: { code: status },
    }),
  );
}

function run(
  config: { captureContent?: boolean; emitLlmCalls?: boolean },
  spans: Record<string, unknown>[],
  status: 'ok' | 'error' = 'ok',
) {
  const analytics = setup(config);
  const interaction = startInteraction({ userId: 'u' });
  for (const attributes of spans)
    endSpan(attributes, { interaction_id: interaction.id }, analytics, status);
  interaction.end();
  return analytics.named('ai_llm_response_received').map((e) => e.properties);
}

const ON = { captureContent: true, emitLlmCalls: true };
const text = (role: string, content: string) => ({ role, parts: [{ type: 'text', content }] });
const CONTENT_FIELDS = ['input_messages', 'input_truncated', 'output_text', 'output_tool_calls'];

const genAiAttributes = {
  'gen_ai.system_instructions': JSON.stringify([{ type: 'text', content: 'Be brief.' }]),
  'gen_ai.input.messages': JSON.stringify([
    text('user', 'Where is order 1?'),
    {
      role: 'assistant',
      parts: [{ type: 'tool_call', id: 't1', name: 'lookup', arguments: { id: '1' } }],
    },
    {
      role: 'tool',
      parts: [{ type: 'tool_call_response', id: 't1', response: { status: 'shipped' } }],
    },
  ]),
  'gen_ai.output.messages': JSON.stringify([
    {
      role: 'assistant',
      parts: [
        { type: 'text', content: 'It shipped.' },
        { type: 'tool_call', id: 't2', name: 'track', arguments: '{"id":"1"}' },
      ],
      finish_reason: 'stop',
    },
  ]),
};

describe('GenAI semconv attributes', () => {
  it('sends system instructions first, messages, output text and tool calls', () => {
    const [p] = run(ON, [genAiAttributes]);
    expect(p).toMatchObject({
      call_index: 1,
      input_messages: [
        text('system', 'Be brief.'),
        text('user', 'Where is order 1?'),
        {
          role: 'assistant',
          parts: [{ type: 'tool_call', id: 't1', name: 'lookup', arguments: { id: '1' } }],
        },
        {
          role: 'tool',
          parts: [{ type: 'tool_call_response', id: 't1', response: { status: 'shipped' } }],
        },
      ],
      output_text: 'It shipped.',
      output_tool_calls: [{ name: 'track', arguments: { id: '1' } }],
    });
  });

  it('does not repeat a system message already leading the input', () => {
    const [p] = run(ON, [
      {
        ...genAiAttributes,
        'gen_ai.input.messages': JSON.stringify([text('system', 'Be brief.'), text('user', 'hi')]),
      },
    ]);
    expect(p?.input_messages).toEqual([text('system', 'Be brief.'), text('user', 'hi')]);
  });

  it('reads the older { role, content } shape, developer role and OpenAI tool calls', () => {
    const [p] = run(ON, [
      {
        'gen_ai.input.messages': JSON.stringify([
          { role: 'developer', content: 'Rules.' },
          { role: 'user', content: [{ type: 'text', text: 'hi' }] },
          {
            role: 'assistant',
            content: '',
            tool_calls: [{ id: 'c1', function: { name: 'f', arguments: '{"a":1}' } }],
          },
          { role: 'tool', tool_call_id: 'c1', content: 'done' },
        ]),
        'gen_ai.output.messages': JSON.stringify([{ role: 'assistant', content: 'ok' }]),
      },
    ]);
    expect(p?.input_messages).toEqual([
      text('system', 'Rules.'),
      text('user', 'hi'),
      {
        role: 'assistant',
        parts: [{ type: 'tool_call', id: 'c1', name: 'f', arguments: { a: 1 } }],
      },
      { role: 'tool', parts: [{ type: 'tool_call_response', id: 'c1', response: 'done' }] },
    ]);
    expect(p?.output_tool_calls).toBeUndefined();
  });

  it('accepts structured (array) attribute values and a plain system_instructions string', () => {
    const [p] = run(ON, [
      {
        'gen_ai.system_instructions': 'Plain rules.',
        'gen_ai.input.messages': [JSON.stringify(text('user', 'hi'))],
      },
    ]);
    expect(p?.input_messages).toEqual([text('system', 'Plain rules.'), text('user', 'hi')]);
  });

  it('maps media parts without bytes and unknown parts by type only', () => {
    const [p] = run(ON, [
      {
        'gen_ai.input.messages': JSON.stringify([
          {
            role: 'user',
            parts: [
              {
                type: 'uri',
                modality: 'image',
                uri: 'https://x.test/a.png',
                mime_type: 'image/png',
              },
              { type: 'blob', modality: 'image', mime_type: 'image/png', content: 'BASE64BYTES' },
              { type: 'server_tool_call', payload: 'secret' },
            ],
          },
        ]),
      },
    ]);
    expect(p?.input_messages).toEqual([
      {
        role: 'user',
        parts: [
          { type: 'uri', modality: 'image', uri: 'https://x.test/a.png', mime_type: 'image/png' },
          { type: 'blob', modality: 'image', mime_type: 'image/png' },
          { type: 'server_tool_call' },
        ],
      },
    ]);
  });

  it('survives malformed JSON without dropping the call', () => {
    const [p] = run(ON, [{ 'gen_ai.input.messages': '{not json', 'gen_ai.output.messages': '[' }]);
    expect(p).toMatchObject({ call_index: 1 });
    expect(p).not.toHaveProperty('input_messages');
  });
});

describe('legacy gen_ai.prompt.N / gen_ai.completion.N', () => {
  it('maps roles, content, tool calls and tool results', () => {
    const [p] = run(ON, [
      {
        'gen_ai.prompt.0.role': 'system',
        'gen_ai.prompt.0.content': 'Be brief.',
        'gen_ai.prompt.1.role': 'user',
        'gen_ai.prompt.1.content': 'Where is order 1?',
        'gen_ai.prompt.2.role': 'assistant',
        'gen_ai.prompt.2.tool_calls.0.id': 't1',
        'gen_ai.prompt.2.tool_calls.0.name': 'lookup',
        'gen_ai.prompt.2.tool_calls.0.arguments': '{"id":"1"}',
        'gen_ai.prompt.3.role': 'tool',
        'gen_ai.prompt.3.tool_call_id': 't1',
        'gen_ai.prompt.3.content': 'shipped',
        'gen_ai.completion.0.role': 'assistant',
        'gen_ai.completion.0.content': 'It shipped.',
        'gen_ai.completion.0.tool_calls.0.name': 'track',
        'gen_ai.completion.0.tool_calls.0.arguments': '{"id":"1"}',
      },
    ]);
    expect(p).toMatchObject({
      input_messages: [
        text('system', 'Be brief.'),
        text('user', 'Where is order 1?'),
        {
          role: 'assistant',
          parts: [{ type: 'tool_call', id: 't1', name: 'lookup', arguments: { id: '1' } }],
        },
        { role: 'tool', parts: [{ type: 'tool_call_response', id: 't1', response: 'shipped' }] },
      ],
      output_text: 'It shipped.',
      output_tool_calls: [{ name: 'track', arguments: { id: '1' } }],
    });
  });
});

describe('OpenInference llm.input_messages / llm.output_messages', () => {
  const attributes = {
    'openinference.span.kind': 'LLM',
    'llm.input_messages.0.message.role': 'system',
    'llm.input_messages.0.message.content': 'Be brief.',
    'llm.input_messages.1.message.role': 'user',
    'llm.input_messages.1.message.contents.0.message_content.type': 'text',
    'llm.input_messages.1.message.contents.0.message_content.text': 'Look at this',
    'llm.input_messages.1.message.contents.1.message_content.type': 'image',
    'llm.input_messages.1.message.contents.1.message_content.image.image.url':
      'https://x.test/a.png',
    'llm.input_messages.2.message.role': 'assistant',
    'llm.input_messages.2.message.tool_calls.0.tool_call.id': 't1',
    'llm.input_messages.2.message.tool_calls.0.tool_call.function.name': 'lookup',
    'llm.input_messages.2.message.tool_calls.0.tool_call.function.arguments': '{"id":"1"}',
    'llm.input_messages.3.message.role': 'tool',
    'llm.input_messages.3.message.tool_call_id': 't1',
    'llm.input_messages.3.message.content': '{"status":"shipped"}',
    'llm.output_messages.0.message.role': 'assistant',
    'llm.output_messages.0.message.content': 'It shipped.',
    'llm.output_messages.0.message.tool_calls.0.tool_call.function.name': 'track',
    'llm.output_messages.0.message.tool_calls.0.tool_call.function.arguments': '{"id":"1"}',
  };

  it('maps content, contents, tool calls, tool_call_id and output', () => {
    const [p] = run(ON, [{ ...attributes, 'gen_ai.operation.name': undefined }]);
    expect(p).toMatchObject({
      input_messages: [
        text('system', 'Be brief.'),
        {
          role: 'user',
          parts: [
            { type: 'text', content: 'Look at this' },
            { type: 'uri', modality: 'image', uri: 'https://x.test/a.png' },
          ],
        },
        {
          role: 'assistant',
          parts: [{ type: 'tool_call', id: 't1', name: 'lookup', arguments: { id: '1' } }],
        },
        {
          role: 'tool',
          // kept as the provider gave it: a string stays a string
          parts: [{ type: 'tool_call_response', id: 't1', response: '{"status":"shipped"}' }],
        },
      ],
      output_text: 'It shipped.',
      output_tool_calls: [{ name: 'track', arguments: { id: '1' } }],
    });
  });
});

describe('gating', () => {
  it('capture off with emitLlmCalls on: call_index only', () => {
    const [p] = run({ emitLlmCalls: true }, [genAiAttributes]);
    expect(p).toMatchObject({ call_index: 1 });
    for (const key of CONTENT_FIELDS) expect(p).not.toHaveProperty(key);
  });

  it('emitLlmCalls off: no call event and no content anywhere', () => {
    const analytics = setup({ captureContent: true });
    const interaction = startInteraction({ userId: 'u' });
    endSpan(genAiAttributes, { interaction_id: interaction.id }, analytics);
    interaction.end();
    expect(analytics.named('ai_llm_response_received')).toHaveLength(0);
    expect(JSON.stringify(analytics.named('ai_response_received'))).not.toContain('Where is order');
  });

  it('numbers calls of one interaction 1, 2, 3', () => {
    const ps = run(ON, [genAiAttributes, genAiAttributes, genAiAttributes]);
    expect(ps.map((p) => p.call_index)).toEqual([1, 2, 3]);
  });

  it('sends the input of an errored span and whatever output it has', () => {
    const [p] = run(
      ON,
      [{ 'gen_ai.input.messages': JSON.stringify([text('user', 'hi')]), 'error.type': '500' }],
      'error',
    );
    expect(p).toMatchObject({
      input_messages: [text('user', 'hi')],
      error_type: expect.any(String),
    });
    expect(p).not.toHaveProperty('output_text');
  });

  it('masks content exactly once', () => {
    const [p] = run(ON, [
      {
        'gen_ai.input.messages': JSON.stringify([text('user', 'mail me at jane@example.com')]),
        'gen_ai.output.messages': JSON.stringify([text('assistant', 'sent to jane@example.com')]),
      },
    ]);
    const body = JSON.stringify(p);
    expect(body).not.toContain('jane@example.com');
    expect(body.match(/\[email\]/g)).toHaveLength(2);
  });

  it('does not change the span attributes', () => {
    const analytics = setup(ON);
    const interaction = startInteraction({ userId: 'u' });
    const attributes = { ...genAiAttributes };
    const before = JSON.stringify(attributes);
    endSpan(attributes, { interaction_id: interaction.id }, analytics);
    expect(JSON.stringify(attributes)).toBe(before);
    interaction.end();
  });
});
