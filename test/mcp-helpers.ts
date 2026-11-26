/* eslint-disable @typescript-eslint/no-explicit-any, @typescript-eslint/no-deprecated -- raw MCP messages and both supported server APIs */
import { Client as V1Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport as V1Transport } from '@modelcontextprotocol/sdk/inMemory.js';
import { Server as V1Server } from '@modelcontextprotocol/sdk/server/index.js';
import { McpServer as V1McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { CallToolRequestSchema, ListToolsRequestSchema } from '@modelcontextprotocol/sdk/types.js';
import { Client as V2Client } from '@modelcontextprotocol/client';
import {
  InMemoryTransport as V2Transport,
  McpServer as V2McpServer,
  Server as V2Server,
} from '@modelcontextprotocol/server';
import { serveStdio } from '@modelcontextprotocol/server/stdio';
import { z } from 'zod';
import { wrapMcpServer, type WrapMcpServerOptions } from '../src/mcp/index.ts';
import { setup, type FakeAnalytics } from './helpers.ts';

export function metadataConnection(
  INFO: { name: string; version: string },
  NATIVE_TOOL: {
    name: string;
    title: string;
    description: string;
    annotations: {
      title: string;
      readOnlyHint: boolean;
      destructiveHint: boolean;
      idempotentHint: boolean;
      openWorldHint: boolean;
    };
    inputSchema: { type: 'object'; properties: Record<string, never> };
  },
  NATIVE_RESULT: { content: Array<{ type: 'text'; text: string }> },
  closers: Array<() => Promise<unknown>>,
) {
  function v1Server(high: boolean, native: boolean) {
    if (high) {
      const server = new V1McpServer(INFO);
      server.registerTool(
        native ? NATIVE_TOOL.name : 'lookup',
        { ...NATIVE_TOOL, inputSchema: {} },
        () => NATIVE_RESULT,
      );
      return server;
    }
    const server = new V1Server(INFO, { capabilities: { tools: {} } });
    server.setRequestHandler(ListToolsRequestSchema, () => ({
      tools: native ? [NATIVE_TOOL] : [],
    }));
    server.setRequestHandler(CallToolRequestSchema, () => NATIVE_RESULT);
    return server;
  }
  function v2Server(high: boolean, native: boolean) {
    if (high) {
      const server = new V2McpServer(INFO);
      server.registerTool(
        native ? NATIVE_TOOL.name : 'lookup',
        { ...NATIVE_TOOL, inputSchema: z.object({}) },
        () => NATIVE_RESULT,
      );
      return server;
    }
    const server = new V2Server(INFO, { capabilities: { tools: {} } });
    server.setRequestHandler('tools/list', () => ({ tools: native ? [NATIVE_TOOL] : [] }));
    server.setRequestHandler('tools/call', () => NATIVE_RESULT);
    return server;
  }
  async function connect(sdk: number, high: boolean, native: boolean, revision: string) {
    if (sdk === 1) {
      const server = v1Server(high, native);
      const [clientTransport, serverTransport] = V1Transport.createLinkedPair();
      const send = clientTransport.send.bind(clientTransport);
      clientTransport.send = (message, options) => {
        if ('method' in message && message.method === 'initialize')
          message = { ...message, params: { ...message.params, protocolVersion: revision } };
        return send(message, options);
      };
      const client = new V1Client(INFO);
      closers.push(() => client.close());
      await server.connect(serverTransport);
      await client.connect(clientTransport);
      return { server, client };
    }
    const server = v2Server(high, native);
    const [clientTransport, serverTransport] = V2Transport.createLinkedPair();
    const client = new V2Client(
      INFO,
      revision === '2026-07-28'
        ? { versionNegotiation: { mode: { pin: revision } } }
        : { supportedProtocolVersions: [revision] },
    );
    closers.push(() => client.close());
    if (revision === '2026-07-28') {
      const handle = serveStdio(() => server, { transport: serverTransport });
      closers.push(() => handle.close());
    } else await server.connect(serverTransport);
    await client.connect(clientTransport);
    return { server, client };
  }
  return connect;
}

export const serializerToolCall = (
  t: { onmessage: (message: any) => void },
  tick: () => Promise<unknown>,
) => {
  return async (id: number) => {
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
};

export const scopedToolCall = (scope: string) => {
  return (id: number) => ({
    jsonrpc: '2.0',
    id,
    method: 'tools/call',
    params: {
      name: 'lookup',
      arguments: {},
      ...(scope === 'interaction'
        ? { _meta: { 'com.rudderstack/interaction_id': '3f2c8a9e-5b1d-4c7a-9e2f-6a8b0c1d2e3f' } }
        : {}),
    },
  });
};

export function rpcClient(
  client: { send: (message: any) => Promise<unknown> },
  replies: Map<number, (message: any) => void>,
) {
  let nextId = 0;
  async function rpc(method: string, params: Record<string, unknown>) {
    const id = ++nextId;
    const reply = new Promise<any>((resolve) => replies.set(id, resolve));
    await client.send({ jsonrpc: '2.0', id, method, params } as any);
    const message = await reply;
    await new Promise((resolve) => setImmediate(resolve));
    return message;
  }
  return rpc;
}

export const wrapTestMcpServer = function (
  server: object,
  options: WrapMcpServerOptions = {},
): FakeAnalytics {
  const analytics = setup();
  wrapMcpServer(server as any, options);
  return analytics;
};

export const httpUserAgentExtra = (sdk: 'v1' | 'v2', userAgent: string) =>
  sdk === 'v1'
    ? { requestInfo: { headers: { 'user-agent': userAgent } } }
    : { request: new Request('http://localhost/mcp', { headers: { 'user-agent': userAgent } }) };
