import { describe, expect, it } from 'vitest';
import { assertEventsConform, schemaErrors, type TrackedEvent } from '../testkit/src/schema.ts';

const sample: TrackedEvent = {
  event: 'ai_llm_response_received',
  userId: 'user-1',
  context: {
    wrapperLibrary: {
      name: '@rudderstack/ai',
      version: '0.11.0',
      integration: 'openai',
      specVersion: '0.4.0',
    },
  },
  properties: {
    interaction_id: 'interaction-1',
    conversation_id: 'conversation-1',
    model: 'gpt-4o-mini',
    input_tokens: 100,
    output_tokens: 20,
    call_index: 2,
    span_id: '0123456789abcdef',
    input_messages: [
      { role: 'system', parts: [{ type: 'text', content: 'You are a support assistant.' }] },
      { role: 'user', parts: [{ type: 'text', content: 'Find my order.' }] },
      {
        role: 'assistant',
        parts: [{ type: 'tool_call', id: 'tool-1', name: 'lookup', arguments: { order: '***' } }],
      },
      {
        role: 'tool',
        parts: [{ type: 'tool_call_response', id: 'tool-1', response: { status: 'shipped' } }],
      },
      {
        role: 'user',
        parts: [{ type: 'image', content: { url: 'https://example.com/order.png' } }],
      },
    ],
    input_truncated: true,
    output_text: 'Your order shipped.',
    output_tool_calls: [{ name: 'get_tracking', arguments: { order: '***' } }],
  },
};

function withProperties(properties: Record<string, unknown>): TrackedEvent {
  return { ...sample, properties: { ...sample.properties, ...properties } };
}

describe('SDK-6797 per-call content schema', () => {
  it('accepts all optional fields and GenAI text, tool and multimodal message parts', () => {
    expect(() => assertEventsConform([sample])).not.toThrow();
  });

  it('keeps existing per-call payloads valid and allows call_index without content', () => {
    const optionalFields = [
      'call_index',
      'span_id',
      'input_messages',
      'input_truncated',
      'output_text',
      'output_tool_calls',
    ];
    const properties = Object.fromEntries(
      Object.entries(sample.properties ?? {}).filter(([key]) => !optionalFields.includes(key)),
    );
    assertEventsConform([{ ...sample, properties }]);
    assertEventsConform([{ ...sample, properties: { ...properties, call_index: 1 } }]);
  });

  it.each([null, true, 42, 'value', ['value'], { nested: [null, false, 1] }])(
    'accepts any JSON tool arguments: %j',
    (argumentsValue) => {
      assertEventsConform([
        withProperties({ output_tool_calls: [{ name: 'lookup', arguments: argumentsValue }] }),
      ]);
    },
  );

  it('allows tool calls without arguments', () => {
    assertEventsConform([withProperties({ output_tool_calls: [{ name: 'lookup' }] })]);
  });

  it.each([
    ['call_index', 0],
    ['call_index', 1.5],
    ['call_index', '1'],
    ['span_id', 123],
    ['input_messages', 'messages'],
    ['input_messages', [{ parts: [] }]],
    ['input_messages', [{ role: 123, parts: [] }]],
    ['input_messages', [{ role: 'user', parts: 'text' }]],
    ['input_messages', [{ role: 'user', parts: [{ content: 'missing type' }] }]],
    ['input_messages', [{ role: 'user', parts: [{ type: 123 }] }]],
    ['input_truncated', 'true'],
    ['output_text', {}],
    ['output_tool_calls', {}],
    ['output_tool_calls', [{ arguments: {} }]],
    ['output_tool_calls', [{ name: 123 }]],
  ])('rejects invalid %s: %j', (property, value) => {
    const errors = schemaErrors(withProperties({ [property]: value }));
    expect(errors.length).toBeGreaterThan(0);
    expect(errors.join('\n')).toContain(property);
  });
});
