/* eslint-disable @typescript-eslint/no-explicit-any -- provider wire shapes */
import { ConverseStreamCommand } from '@aws-sdk/client-bedrock-runtime';
import { expect, it } from 'vitest';
import { startInteraction, type ConfigureOptions } from '../src/index.ts';
import { wrapOpenAI } from '../src/openai/index.ts';
import { wrapAnthropic } from '../src/anthropic/index.ts';
import { wrapBedrock } from '../src/bedrock/index.ts';
import { wrapGoogleGenAI } from '../src/google-genai/index.ts';
import { setup } from './helpers.ts';
import { spanAttributes } from './serializer-capture-driver.ts';

const CANARY = 'HIDDEN_CANARY';
const transports = [
  'chat',
  'chat custom',
  'responses',
  'responses custom',
  'responses mcp',
  'anthropic',
  'anthropic mcp',
  'anthropic server',
  'bedrock',
  'google',
  'google partial',
  'google AFC',
] as const;
type Transport = (typeof transports)[number];
const outcomes = ['success', 'cancelled', 'error', 'timeout', 'cutoff', 'empty'] as const;
type Outcome = (typeof outcomes)[number];
const serializers = ['public', 'omitted', 'invalid', 'throwing'] as const;
const gates: Array<{ gate: string; config: ConfigureOptions; calls: boolean; spans: boolean }> = [
  { gate: 'calls', config: { captureContent: true, emitSpans: false }, calls: true, spans: false },
  {
    gate: 'calls and spans',
    config: { captureContent: true, emitSpans: true },
    calls: true,
    spans: true,
  },
  {
    gate: 'spans',
    config: {
      captureContent: { default: false, spans: { messages: true, toolCalls: true } },
      emitSpans: true,
    },
    calls: false,
    spans: true,
  },
  { gate: 'off', config: { captureContent: false, emitSpans: true }, calls: false, spans: false },
];

async function openStream(
  transport: Transport,
  outcome: Outcome,
  shaped: (original: any, publicView: any) => any,
): Promise<AsyncIterable<any> & { chunkCount: number }> {
  let chunks: any[];
  let terminal: any[];
  if (transport.startsWith('chat')) {
    const custom = transport === 'chat custom';
    const field = custom ? 'custom' : 'function';
    const args = custom ? 'input' : 'arguments';
    const tool = (id: string) => ({
      index: 0,
      id,
      type: custom ? 'custom' : 'function',
      [field]: { name: 'lookup', [args]: '{' },
    });
    const chunk = (call: any) => ({
      id: 'r',
      model: 'm',
      choices: [{ index: 0, delta: { tool_calls: [call] } }],
    });
    chunks = [
      chunk(shaped(tool(CANARY), tool('public'))),
      chunk({ index: 0, [field]: { name: 'lookup', [args]: '}' } }),
    ];
    terminal = [{ choices: [{ index: 0, delta: {}, finish_reason: 'tool_calls' }] }];
  } else if (transport.startsWith('responses')) {
    const type =
      transport === 'responses custom'
        ? 'custom_tool_call'
        : transport === 'responses mcp'
          ? 'mcp_call'
          : 'function_call';
    const tool = (id: string) => ({
      id: 'item',
      call_id: id,
      type,
      name: 'lookup',
      arguments: '{}',
      input: '{}',
    });
    const item = shaped(tool(CANARY), tool('public'));
    chunks = [{ type: 'response.output_item.added', item }];
    terminal = [
      {
        type: 'response.completed',
        response: { id: 'r', model: 'm', status: 'completed', output: [item] },
      },
    ];
  } else if (transport.startsWith('anthropic')) {
    const type =
      transport === 'anthropic mcp'
        ? 'mcp_tool_use'
        : transport === 'anthropic server'
          ? 'server_tool_use'
          : 'tool_use';
    const tool = (id: string) => ({ type, id, name: 'lookup', input: {} });
    chunks = [
      {
        type: 'message_start',
        message: { id: 'r', model: 'm', usage: { input_tokens: 1, output_tokens: 0 } },
      },
      {
        type: 'content_block_start',
        index: 0,
        content_block: shaped(tool(CANARY), tool('public')),
      },
      {
        type: 'content_block_delta',
        index: 0,
        delta: { type: 'input_json_delta', partial_json: '{}' },
      },
    ];
    terminal = [{ type: 'message_stop' }];
  } else if (transport === 'bedrock') {
    const tool = (id: string) => ({ toolUse: { toolUseId: id, name: 'lookup' } });
    chunks = [
      { contentBlockStart: { contentBlockIndex: 0, start: shaped(tool(CANARY), tool('public')) } },
      { contentBlockDelta: { contentBlockIndex: 0, delta: { toolUse: { input: '{' } } } },
      { contentBlockDelta: { contentBlockIndex: 0, delta: { toolUse: { input: '}' } } } },
    ];
    terminal = [{ messageStop: { stopReason: 'tool_use' } }];
  } else {
    const partial = transport === 'google partial';
    const tool = (id: string) => ({
      functionCall: {
        id,
        name: 'lookup',
        ...(partial
          ? { partialArgs: [{ jsonPath: '$.query', stringValue: 'a' }], willContinue: true }
          : { args: {} }),
      },
    });
    const part = shaped(tool(CANARY), tool('public'));
    const chunk = (parts: any[]) => ({ candidates: [{ content: { role: 'model', parts } }] });
    if (transport === 'google AFC') {
      chunks = [
        {
          ...chunk([{ text: 'done' }]),
          automaticFunctionCallingHistory: [
            { role: 'user', parts: [{ text: 'q' }] },
            { role: 'model', parts: [part] },
            {
              role: 'user',
              parts: [{ functionResponse: { name: 'lookup', response: { ok: true } } }],
            },
          ],
        },
      ];
    } else {
      chunks = [chunk([part])];
      if (partial)
        chunks.push(
          chunk([
            {
              functionCall: {
                partialArgs: [{ jsonPath: '$.query', stringValue: 'b' }],
                willContinue: false,
              },
            },
          ]),
        );
    }
    terminal = [{ candidates: [{ finishReason: 'STOP' }] }];
  }
  const error = Object.assign(new Error('request failed'), {
    name: outcome === 'timeout' ? 'TimeoutError' : 'APIError',
  });
  const stream = {
    chunkCount: chunks.length,
    async *[Symbol.asyncIterator]() {
      if (outcome === 'empty') return;
      yield* chunks;
      if (outcome === 'error' || outcome === 'timeout') throw error;
      if (outcome === 'success' || outcome === 'cancelled') yield* terminal;
    },
  };
  if (transport.startsWith('chat'))
    return wrapOpenAI({
      chat: { completions: { create: async (_params: any) => stream } },
    }).chat.completions.create({ model: 'm', messages: [], stream: true });
  if (transport.startsWith('responses'))
    return wrapOpenAI({ responses: { create: async (_params: any) => stream } }).responses.create({
      model: 'm',
      input: [],
      stream: true,
    });
  if (transport.startsWith('anthropic'))
    return wrapAnthropic({ messages: { create: async (_params: any) => stream } }).messages.create({
      model: 'm',
      messages: [],
      stream: true,
    });
  if (transport === 'bedrock')
    return (
      await wrapBedrock({ send: async (_command: any) => ({ stream }) }).send(
        new ConverseStreamCommand({ modelId: 'm', messages: [] }),
      )
    ).stream;
  return wrapGoogleGenAI({
    models: { generateContentStream: async (_params: any) => stream },
  }).models.generateContentStream({ model: 'm', contents: [] });
}

const cases = transports.flatMap((transport) =>
  outcomes.flatMap((outcome) =>
    (outcome === 'empty' ? (['public'] as const) : serializers).flatMap((serializer) =>
      gates.map((gate) => ({ transport, outcome, serializer, ...gate })),
    ),
  ),
);
it.each(cases)(
  '$transport/$outcome/$serializer: serialized tool ID with $gate capture',
  async ({ transport, outcome, serializer, config, calls, spans }) => {
    const a = setup({ emitLlmCalls: true, redact: false, ...config });
    let serialized = 0;
    const originals: any[] = [];
    const shaped = (original: any, view: any) => {
      originals.push(original);
      return Object.assign(original, {
        toJSON() {
          serialized++;
          if (serializer === 'throwing') throw new Error('serializer failed');
          const call = view.functionCall ?? view.toolUse ?? view;
          const key = 'call_id' in call ? 'call_id' : 'toolUseId' in call ? 'toolUseId' : 'id';
          if (serializer === 'omitted') {
            if (key === 'call_id') {
              delete call.call_id;
              delete call.id;
            } else if (key === 'toolUseId') delete call.toolUseId;
            else delete call.id;
          }
          if (serializer === 'invalid') call[key] = 42;
          return view;
        },
      });
    };
    const i = startInteraction({ userId: 'u' });
    let caught: any;
    await i.run(async () => {
      const stream = await openStream(transport, outcome, shaped);
      let consumed = 0;
      try {
        for await (const _chunk of stream) {
          // Break before the terminal chunk, after the captured arguments have arrived.
          if (outcome === 'cancelled' && ++consumed === stream.chunkCount) break;
        }
      } catch (error) {
        caught = error;
      }
    });
    i.end();
    expect(caught?.name).toBe(
      outcome === 'timeout' ? 'TimeoutError' : outcome === 'error' ? 'APIError' : undefined,
    );
    expect(serialized).toBe(outcome === 'empty' || !(calls || spans) ? 0 : 1);
    expect(JSON.stringify(a.events)).not.toContain(CANARY);
    const content = a.one('ai_llm_response_received').properties;
    const expected =
      outcome === 'empty' || (serializer === 'throwing' && !transport.startsWith('chat'))
        ? undefined
        : [
            {
              ...(serializer === 'public' ? { id: 'public' } : {}),
              name: 'lookup',
              arguments:
                serializer === 'throwing'
                  ? '}'
                  : transport === 'google partial'
                    ? { query: 'ab' }
                    : {},
            },
          ];
    expect(content.output_tool_calls).toEqual(calls ? expected : undefined);
    if (config.emitSpans) {
      const output = spanAttributes(a)?.['gen_ai.output.messages'];
      const toolParts = output?.flatMap((m: any) =>
        m.parts.filter((p: any) => p.type === 'tool_call'),
      );
      expect(toolParts?.length ? toolParts : undefined).toEqual(
        spans ? expected?.map((call) => ({ type: 'tool_call', ...call })) : undefined,
      );
    }
    // Capture must not replace the IDs used by the provider and tool accounting.
    for (const original of originals) {
      const call = original.functionCall ?? original.toolUse ?? original;
      expect(call.call_id ?? call.toolUseId ?? call.id).toBe(CANARY);
    }
  },
);
