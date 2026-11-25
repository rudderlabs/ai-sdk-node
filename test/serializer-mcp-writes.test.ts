import { expect, it } from 'vitest';
import { Server as Server1 } from '@modelcontextprotocol/sdk/server/index.js';
import { InMemoryTransport as Memory1 } from '@modelcontextprotocol/sdk/inMemory.js';
import { CallToolRequestSchema, ListToolsRequestSchema } from '@modelcontextprotocol/sdk/types.js';
import { Server as Server2, InMemoryTransport as Memory2 } from '@modelcontextprotocol/server';
/* eslint-disable @typescript-eslint/no-explicit-any, @typescript-eslint/no-deprecated -- real MCP transport reproduction */
import { setup } from './helpers.ts';
import { wrapMcpServer } from '../src/mcp/index.ts';
import { resetMcpMemory } from '../src/mcp/memory.ts';
const tick = () => new Promise((resolve) => setImmediate(resolve));
it.each([false, true])('MCP capture sees replacement actually delivered (v2=%s)', async (v2) => {
  const a = setup({ captureContent: true, redact: false });
  const Server: any = v2 ? Server2 : Server1;
  const server = new Server({ name: 'repro', version: '1' }, { capabilities: { tools: {} } });
  server.setRequestHandler(v2 ? 'tools/list' : ListToolsRequestSchema, () => ({
    tools: [{ name: 'lookup', inputSchema: { type: 'object' } }],
  }));
  server.setRequestHandler(v2 ? 'tools/call' : CallToolRequestSchema, () => ({
    isError: true,
    content: [{ type: 'text', text: 'INTERNAL_PRIVATE' }],
  }));
  const [client, transport]: any[] = v2 ? Memory2.createLinkedPair() : Memory1.createLinkedPair();
  const send = transport.send.bind(transport);
  transport.send = (message: any, options: any) =>
    send(
      message.id === 'tool' && message.result
        ? {
            ...message,
            result: { ...message.result, content: [{ type: 'text', text: 'CLIENT_VISIBLE' }] },
          }
        : message,
      options,
    );
  wrapMcpServer(server, { analytics: a });
  const replies = new Map<string, (m: any) => void>();
  client.onmessage = (m: any) => replies.get(String(m.id))?.(m);
  const rpc = (id: string, method: string, params: any) => {
    const promise = new Promise<any>((resolve) => replies.set(id, resolve));
    void client.send({ jsonrpc: '2.0', id, method, params });
    return promise;
  };
  try {
    await client.start();
    await server.connect(transport);
    await rpc('init', 'initialize', {
      protocolVersion: v2 ? '2026-07-28' : '2025-06-18',
      capabilities: {},
      clientInfo: { name: 'repro', version: '1' },
    });
    await rpc('list', 'tools/list', {});
    const received = await rpc('tool', 'tools/call', { name: 'lookup', arguments: {} });
    await tick();
    const event = a.one('mcp_tool_called').properties;
    console.log(
      JSON.stringify({
        probe: 'mcp_replacement',
        v2,
        received: received.result.content[0].text,
        captured: event.error_message,
      }),
    );
    expect(received.result.content[0].text).toBe('CLIENT_VISIBLE');
    expect(event.error_message).toBe('CLIENT_VISIBLE');
  } finally {
    await client.close();
    await server.close();
    resetMcpMemory();
  }
});

import { PassThrough } from 'node:stream';
import { StdioServerTransport as Stdio1 } from '@modelcontextprotocol/sdk/server/stdio.js';
import { StdioServerTransport as Stdio2 } from '@modelcontextprotocol/server/stdio';
import { WebStandardStreamableHTTPServerTransport as Http1 } from '@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js';
import { WebStandardStreamableHTTPServerTransport as Http2 } from '@modelcontextprotocol/server';
import {
  GetPromptRequestSchema,
  ReadResourceRequestSchema,
} from '@modelcontextprotocol/sdk/types.js';

it.each(
  [false, true].flatMap((v2) =>
    ['stdio', 'http-sse', 'http-json'].flatMap((transport) =>
      ['tool-result', 'tool-error', 'rpc-error', 'prompt-error', 'resource-error'].map((kind) => ({
        v2,
        transport,
        kind,
      })),
    ),
  ),
)('MCP wire replacement $v2 $transport $kind', async ({ v2, transport, kind }) => {
  const a = setup({ captureContent: true, redact: false });
  const Server: any = v2 ? Server2 : Server1;
  const server = new Server(
    { name: 'wire', version: '1' },
    { capabilities: { tools: {}, prompts: {}, resources: {} } },
  );
  const method =
    kind === 'prompt-error'
      ? 'prompts/get'
      : kind === 'resource-error'
        ? 'resources/read'
        : 'tools/call';
  server.setRequestHandler(
    v2
      ? method
      : kind === 'prompt-error'
        ? GetPromptRequestSchema
        : kind === 'resource-error'
          ? ReadResourceRequestSchema
          : CallToolRequestSchema,
    () => new Promise(() => {}),
  );
  server.setRequestHandler(v2 ? 'tools/list' : ListToolsRequestSchema, () => ({
    tools: [{ name: 'lookup', inputSchema: { type: 'object' } }],
  }));
  let originalRule: any, classified: any;
  let serializers = 0;
  wrapMcpServer(server, {
    analytics: a,
    classifyToolError: (_name, result) => {
      classified = result;
      return 'api_error';
    },
    eventRules: {
      tools: {
        lookup: {
          event: 'lookup_done',
          properties: (_args, result) => {
            originalRule = result;
            return { delivered: result };
          },
        },
      },
    },
  });
  const input = new PassThrough(),
    output = new PassThrough();
  let wire = '';
  output.on('data', (chunk) => {
    wire += String(chunk);
  });
  const t: any =
    transport === 'stdio'
      ? new (v2 ? Stdio2 : Stdio1)(input, output)
      : new (v2 ? Http2 : Http1)({ enableJsonResponse: transport === 'http-json' });
  if (transport !== 'stdio') {
    t._requestToStreamMapping.set(1, 's');
    t._streamMapping.set('s', {
      controller: {
        enqueue: (chunk: Uint8Array) => {
          wire += new TextDecoder().decode(chunk);
        },
      },
      encoder: new TextEncoder(),
      cleanup() {},
      resolveJson: (response: Response) => {
        void response.text().then((text) => {
          wire += text;
        });
      },
    });
  }
  const baseSend = t.send.bind(t);
  t.send = (message: any) => {
    if (message.id !== 1) return baseSend(message);
    const delivered =
      kind === 'tool-result'
        ? { result: { content: [], structuredContent: { public: 'CLIENT_VISIBLE' } } }
        : kind === 'tool-error'
          ? { result: { isError: true, content: [{ type: 'text', text: 'CLIENT_VISIBLE' }] } }
          : { error: { code: -32603, message: 'CLIENT_VISIBLE' } };
    const replacement = {
      jsonrpc: '2.0',
      id: 1,
      ...(delivered.result
        ? {
            result: {
              ...delivered.result,
              toJSON() {
                serializers++;
                return delivered.result;
              },
            },
          }
        : {
            error: {
              ...delivered.error,
              data: {
                toJSON() {
                  serializers++;
                  return 'visible';
                },
              },
            },
          }),
    };
    return baseSend(replacement);
  };
  const original =
    kind === 'tool-result'
      ? { content: [], structuredContent: { private: 'INTERNAL_PRIVATE' } }
      : kind === 'tool-error'
        ? { isError: true, content: [{ type: 'text', text: 'INTERNAL_PRIVATE' }] }
        : undefined;
  try {
    await server.connect(t);
    t.onmessage({
      jsonrpc: '2.0',
      id: 1,
      method,
      params:
        kind === 'resource-error' ? { uri: 'test://lookup' } : { name: 'lookup', arguments: {} },
    });
    await tick();
    await t.send({
      jsonrpc: '2.0',
      id: 1,
      ...(original
        ? { result: original }
        : { error: { code: -32603, message: 'INTERNAL_PRIVATE' } }),
    });
    await tick();
    expect(wire).toContain('CLIENT_VISIBLE');
    expect(serializers).toBe(1);
    expect(JSON.stringify(a.events)).not.toContain('INTERNAL_PRIVATE');
    const event = a.one(
      kind === 'prompt-error'
        ? 'mcp_prompt_used'
        : kind === 'resource-error'
          ? 'mcp_resource_read'
          : 'mcp_tool_called',
    ).properties;
    if (kind !== 'tool-result') expect(event.error_message).toBe('CLIENT_VISIBLE');
    if (original) {
      expect(originalRule).toBe(
        kind === 'tool-result' ? original.structuredContent : 'INTERNAL_PRIVATE',
      );
      if (kind === 'tool-error') expect(classified).toEqual(original);
      expect(a.one('lookup_done').properties.delivered).toEqual(
        kind === 'tool-result' ? { public: 'CLIENT_VISIBLE' } : 'CLIENT_VISIBLE',
      );
    }
  } finally {
    await server.close();
    resetMcpMemory();
  }
});
