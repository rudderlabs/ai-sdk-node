/* eslint-disable @typescript-eslint/no-explicit-any, @typescript-eslint/no-deprecated -- shared descriptors and both native MCP SDK lines */
import { expect, vi, type MockInstance } from 'vitest';
import { PassThrough } from 'node:stream';
import { Server as Server1 } from '@modelcontextprotocol/sdk/server/index.js';
import { StdioServerTransport as Stdio1 } from '@modelcontextprotocol/sdk/server/stdio.js';
import { CallToolRequestSchema, ListToolsRequestSchema } from '@modelcontextprotocol/sdk/types.js';
import { Server as Server2 } from '@modelcontextprotocol/server';
import { StdioServerTransport as Stdio2 } from '@modelcontextprotocol/server/stdio';
import { configure, type Interaction } from '../src/index.ts';
import { withCallDetails } from '../src/core/interaction.ts';
import { beginWrapperSpan } from '../src/core/span.ts';
import { wrapOpenAI } from '../src/openai/index.ts';
import { wrapMcpServer } from '../src/mcp/index.ts';
import { resetMcpMemory } from '../src/mcp/memory.ts';
import { materialize, spanAttributes, type SerializerCase } from './serializer-capture-driver.ts';
import type { FakeAnalytics } from './helpers.ts';

const tick = () => new Promise<void>((resolve) => setImmediate(resolve));

export function schemaOmissionFixture(
  c: SerializerCase,
  i: Interaction,
  a: FakeAnalytics,
  counts: Record<string, number>,
): any {
  const field = {
    input_messages: 'inputMessages',
    output_text: 'outputText',
    output_tool_calls: 'outputToolCalls',
  }[c.setup.field as string];
  if (!field) throw Error(`Unknown schema field: ${c.setup.field}`);
  configure({
    eventRules: {
      tools: {
        lookup: { event: 'looked_up', properties: (_args, result) => ({ nested: result }) },
      },
    },
  });
  const nested = materialize(c.setup.nested_value, counts, 'nested_value');
  const sibling =
    field === 'outputToolCalls'
      ? {
          inputMessages: [
            {
              role: 'tool' as const,
              parts: [{ type: 'tool_call_response' as const, response: nested }],
            },
          ],
        }
      : { outputToolCalls: [{ name: 'lookup', arguments: nested }] };
  withCallDetails(
    { wrapperSpan: beginWrapperSpan(i, Date.now(), { provider: 'openai', model: 'm' }) },
    () =>
      i.recordCall({
        provider: 'openai',
        model: 'm',
        ...sibling,
        [field]: materialize(c.setup.value, counts),
      }),
  );
  i.recordToolCall(1, [{ id: 'nested', name: 'lookup' }]);
  i.recordToolResult('nested', {
    result: nested,
    error: false,
  });
  i.end();
  return {
    decoded: {
      nested_null:
        field === 'outputToolCalls'
          ? (a.one('ai_llm_response_received').properties.input_messages as any)[0].parts[0]
              .response
          : (a.one('ai_llm_response_received').properties.output_tool_calls as any)[0].arguments,
    },
    invalid_event_count: a.invalid().length,
  };
}

export async function requestHandoffFixture(
  c: SerializerCase,
  i: Interaction,
  a: FakeAnalytics,
  value: any,
): Promise<any> {
  const s = c.setup;
  let providerInput: unknown;
  let resolveResponse!: () => void;
  const gate = new Promise<void>((resolve) => {
    resolveResponse = resolve;
  });
  const response = {
    id: 'handoff',
    model: 'm',
    choices: [{ message: { role: 'assistant', content: 'answer' }, finish_reason: 'stop' }],
    usage: { prompt_tokens: 2, completion_tokens: 1 },
  };
  const client = wrapOpenAI({
    chat: {
      completions: {
        create: (params: any) => {
          providerInput = params.messages[0].content.text;
          const output = s.stream
            ? (async function* () {
                await gate;
                yield {
                  id: 'handoff',
                  model: 'm',
                  choices: [{ delta: { content: 'answer' }, finish_reason: 'stop' }],
                  usage: response.usage,
                };
              })()
            : response;
          // A synchronous provider can mutate the app's input before returning as well.
          if (s.mode === 'sync') {
            value.text = s.mutation;
            resolveResponse();
            return output;
          }
          return gate.then(() => output);
        },
      },
    },
  });
  await i.run(async () => {
    const pending = client.chat.completions.create({
      model: 'm',
      messages: [{ role: 'user', content: value }],
      stream: s.stream,
    });
    if (s.mode === 'async') {
      value.text = s.mutation;
      resolveResponse();
    }
    const result = await pending;
    if (s.stream)
      for await (const _chunk of result as any) {
        /* drain the real wrapped stream */
      }
  });
  i.end();
  const attrs = spanAttributes(a);
  const input = (a.one('ai_llm_response_received').properties.input_messages as any)[0].parts[0]
    .content;
  return {
    provider_input: providerInput,
    decoded: {
      call_input: input,
      ...(c.config.emit_spans
        ? {
            wrapper_input: attrs?.['gen_ai.input.messages']?.[0]?.parts[0]?.content,
            otlp_input: attrs?.['gen_ai.input.messages']?.[0]?.parts[0]?.content,
          }
        : {}),
    },
  };
}

export async function round1McpFixture(c: SerializerCase, a: FakeAnalytics): Promise<any> {
  const s = c.setup;
  const timing = s.scenario === 'mcp_handler_duration';
  const v2 = s.adapter === 'node_mcp_v2';
  const Server: any = v2 ? Server2 : Server1;
  const server = new Server({ name: 'fixture', version: '1' }, { capabilities: { tools: {} } });
  const original =
    s.outcome === 'error'
      ? { isError: true, content: [{ type: 'text', text: s.original }] }
      : { content: [], structuredContent: { value: s.original } };
  server.setRequestHandler(v2 ? 'tools/call' : CallToolRequestSchema, () =>
    timing ? new Promise(() => {}) : original,
  );
  server.setRequestHandler(v2 ? 'tools/list' : ListToolsRequestSchema, () => ({
    tools: [{ name: 'lookup', inputSchema: { type: 'object' } }],
  }));
  const input = new PassThrough(),
    output = new PassThrough();
  let wire = '';
  output.on('data', (chunk) => {
    wire += String(chunk);
  });
  const t: any = new (v2 ? Stdio2 : Stdio1)(input, output);
  const send = t.send.bind(t);
  let release!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  t.send = (message: any) => {
    if (message.id !== 1) return send(message);
    if (timing) return gate.then(() => send(message));
    return send({
      ...message,
      result:
        s.outcome === 'error'
          ? { isError: true, content: [{ type: 'text', text: s.replacement }] }
          : { content: [], structuredContent: { value: s.replacement } },
    });
  };
  wrapMcpServer(server, {
    analytics: a,
    eventRules: {
      tools: { lookup: { event: 'looked_up', properties: (_args, result) => ({ value: result }) } },
    },
  });
  let clock: MockInstance<() => number> | undefined;
  const call = async (id: number) => {
    t.onmessage({
      jsonrpc: '2.0',
      id,
      method: 'tools/call',
      params: {
        name: 'lookup',
        arguments: {},
        _meta: { 'com.rudderstack/interaction_id': '3f2c8a9e-5b1d-4c7a-9e2f-6a8b0c1d2e3f' },
      },
    });
    await tick();
  };
  try {
    await server.connect(t);
    if (!timing) {
      await call(1);
      const messages = wire
        .trim()
        .split('\n')
        .map((line) => JSON.parse(line));
      const delivered = messages.find((m) => m.id === 1).result;
      const event = a.one('mcp_tool_called').properties;
      const captured = a.one('looked_up').properties.value as any;
      return {
        decoded: {
          delivered:
            s.outcome === 'error' ? delivered.content[0].text : delivered.structuredContent.value,
          captured: s.outcome === 'error' ? event.error_message : captured.value,
        },
      };
    }
    const times = s.clock as {
      start_ms: number;
      handler_ms: number;
      write_ms: number;
      serializer_ms: number;
      following_wait_ms: number;
    };
    const ended = times.start_ms + times.handler_ms;
    clock = vi.spyOn(Date, 'now').mockReturnValue(times.start_ms);
    await call(1);
    clock.mockReturnValue(ended);
    const pending = t.send({
      jsonrpc: '2.0',
      id: 1,
      result: {
        content: [],
        isError: s.outcome === 'error',
        structuredContent: {
          value: {
            toJSON() {
              clock!.mockReturnValue(ended + times.write_ms + times.serializer_ms);
              return 'visible';
            },
          },
        },
      },
    });
    clock.mockReturnValue(ended + times.write_ms);
    release();
    await pending;
    await tick();
    clock.mockReturnValue(ended + times.write_ms + times.serializer_ms + times.following_wait_ms);
    await call(2);
    clock.mockReturnValue(
      ended + times.write_ms + times.serializer_ms + times.following_wait_ms + times.handler_ms,
    );
    await t.send({ jsonrpc: '2.0', id: 2, result: { content: [] } });
    await tick();
    const events = a.named('mcp_tool_called');
    expect(events[1]!.properties.duration_ms).toBe(times.handler_ms);
    return {
      duration_ms: events[0]!.properties.duration_ms,
      timestamp_ms: events[0]!.timestamp?.getTime(),
      declared_timestamp_ms: a.named('looked_up')[0]!.timestamp?.getTime(),
      ms_since_previous_call: events[1]!.properties.ms_since_previous_call,
    };
  } finally {
    clock?.mockRestore();
    release();
    await server.close();
    input.destroy();
    output.destroy();
    resetMcpMemory();
  }
}
