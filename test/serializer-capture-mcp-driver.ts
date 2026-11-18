/* eslint-disable @typescript-eslint/no-explicit-any -- v1/v2 JSON-RPC fixture adapters */
/* eslint-disable @typescript-eslint/no-deprecated -- conformance includes the low-level v1 server */
import { expect } from 'vitest';
import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { CallToolRequestSchema, ListToolsRequestSchema } from '@modelcontextprotocol/sdk/types.js';
import { Server as V2Server, InMemoryTransport as V2Memory } from '@modelcontextprotocol/server';
import { wrapMcpServer } from '../src/mcp/index.ts';
import { resetMcpMemory } from '../src/mcp/memory.ts';
import type { Interaction } from '../src/index.ts';
import type { FakeAnalytics } from './helpers.ts';
import type { SerializerCase } from './serializer-capture-driver.ts';

export async function mcpFixture(
  c: SerializerCase,
  value: any,
  counts: Record<string, number>,
  a: FakeAnalytics,
  i: Interaction,
): Promise<any> {
  const s = c.setup;
  const v2 = s.adapter === 'node_mcp_v2';
  const server: any = v2
    ? new V2Server({ name: 'fixture', version: '1' }, { capabilities: { tools: {} } })
    : new Server({ name: 'fixture', version: '1' }, { capabilities: { tools: {} } });
  let result: any = { content: [], structuredContent: { value } };
  if (
    (typeof s.status === 'string' && s.status.startsWith('error')) ||
    s.scenario === 'mcp_classification'
  )
    result.isError = true;
  if (s.status === 'error_content')
    result = { isError: true, content: [{ type: 'text', text: 'visible', _meta: { value } }] };
  if (s.scenario === 'mcp_callback_inputs' && s.consumer === 'classifyToolError')
    result.isError = true;
  if (s.scenario === 'mcp_classification') {
    result.isError = s.is_error ?? true;
    if (s.signal === 'meta_status') result._meta = { 'com.rudderstack/http_status': s.status };
    if (s.signal === 'structured_status')
      result.structuredContent = {
        status: s.status,
        toJSON() {
          return {};
        },
      };
  }
  server.setRequestHandler(v2 ? 'tools/call' : CallToolRequestSchema, () => result);
  server.setRequestHandler(v2 ? 'tools/list' : ListToolsRequestSchema, () => ({
    tools: [{ name: 'lookup', inputSchema: { type: 'object' } }],
  }));
  const [client, transport]: any[] = v2
    ? V2Memory.createLinkedPair()
    : InMemoryTransport.createLinkedPair();
  let resolveWrite!: () => void;
  let rejectWrite!: (err: Error) => void;
  const gate = new Promise<void>((resolve, reject) => {
    resolveWrite = resolve;
    rejectWrite = reject;
  });
  let inspected!: () => void;
  const atWrite = new Promise<void>((resolve) => {
    inspected = resolve;
  });
  const originalSend = transport.send.bind(transport);
  let beforeWrite = -1;
  transport.send = (message: any, options: any) => {
    if (message.id === 'tool' && 'result' in message) {
      beforeWrite = counts.value ?? 0;
      inspected();
      return gate.then(() => originalSend(message, options));
    }
    return originalSend(message, options);
  };
  let callbackSame = false;
  let callbackId: any;
  let classifierSame = false;
  wrapMcpServer(server, {
    analytics: a,
    captureContent: c.config.capture_content,
    eventRules: {
      tools: {
        lookup: {
          event: s.scenario === 'mcp_callback_inputs' ? 'Lookup' : 'looked_up',
          when: (_args, observed) => {
            callbackSame = observed?.value === value;
            callbackId = observed?.value?.id;
            return true;
          },
          properties: (_args, observed) => {
            callbackSame = observed?.value === value;
            callbackId = observed?.value?.id;
            return { value: s.rule_returns_same_value ? value : observed?.value, id: callbackId };
          },
        },
      },
    },
    classifyToolError:
      s.consumer === 'classifyToolError'
        ? (_name, observed) => {
            classifierSame = (observed as any).structuredContent?.value === value;
            callbackId = (observed as any).structuredContent?.value?.id;
            return 'api_error';
          }
        : undefined,
  });
  const replies = new Map<string, (value: any) => void>();
  client.onmessage = (message: any) => replies.get(String(message.id))?.(message);
  const rpc = (id: string, method: string, params: any): Promise<any> => {
    const reply = new Promise<any>((resolve) => replies.set(id, resolve));
    void client.send({ jsonrpc: '2.0', id, method, params }).catch(() => undefined);
    return reply;
  };
  try {
    await client.start();
    await server.connect(transport);
    await rpc('init', 'initialize', {
      protocolVersion: v2 ? '2026-07-28' : '2025-06-18',
      capabilities: {},
      clientInfo: { name: 'fixture', version: '1' },
    });
    await rpc('list', 'tools/list', {});
    const reply = i.run(() => rpc('tool', 'tools/call', { name: 'lookup', arguments: {} }));
    await Promise.race([
      atWrite,
      new Promise<void>((_resolve, reject) =>
        setTimeout(() => reject(Error('no tool response')), 1000),
      ),
    ]);
    expect(beforeWrite).toBe(0);
    if (s.write === 'failure') rejectWrite(Error('write failed'));
    else {
      resolveWrite();
      await reply;
    }
    await new Promise((resolve) => setImmediate(resolve));
    const custom = a
      .named(s.scenario === 'mcp_callback_inputs' ? 'Lookup' : 'looked_up')
      .at(-1)?.properties;
    const p = a.named('mcp_tool_called').at(-1)?.properties;
    return {
      decoded: {
        captured_value: custom?.value,
        mcp_result: custom?.value,
        rule_result: custom?.value,
      },
      serializer_calls: { before_write: beforeWrite, after_write: counts.value ?? 0 },
      callbacks: {
        same_instance: s.consumer === 'classifyToolError' ? classifierSame : callbackSame,
        id: callbackId,
        rule_property_id: custom?.id,
      },
      error_type: p?.error_type,
      tool_status: p?.tool_status,
    };
  } finally {
    resolveWrite();
    await client.close();
    await server.close();
    resetMcpMemory();
  }
}
