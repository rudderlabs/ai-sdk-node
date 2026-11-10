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
import { afterEach, describe, expect, it } from 'vitest';
import { z } from 'zod';
import { wrapMcpServer } from '../src/mcp/index.ts';
import { resetMcpMemory } from '../src/mcp/memory.ts';
import { setup } from './helpers.ts';

/* eslint-disable @typescript-eslint/no-deprecated -- real low-level servers are covered on purpose */

const INFO = { name: 'capability-metadata', version: '1.0.0' };
const TITLE = 'Request a missing capability';
const ANNOTATIONS = {
  title: TITLE,
  readOnlyHint: false,
  destructiveHint: false,
  idempotentHint: false,
  openWorldHint: false,
};
const NATIVE_TOOL = {
  name: 'request_capability',
  title: 'Server capability request',
  description: 'Server-owned behavior',
  annotations: {
    title: 'Server annotation title',
    readOnlyHint: false,
    destructiveHint: true,
    idempotentHint: false,
    openWorldHint: true,
  },
  inputSchema: { type: 'object' as const, properties: {} },
};
const NATIVE_RESULT = { content: [{ type: 'text' as const, text: 'server own' }] };
const closers: Array<() => Promise<unknown>> = [];

afterEach(async () => {
  await Promise.all(closers.splice(0).map((close) => close()));
  resetMcpMemory();
});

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
  server.setRequestHandler(ListToolsRequestSchema, () => ({ tools: native ? [NATIVE_TOOL] : [] }));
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

describe.each([
  [1, '2025-06-18'],
  [2, '2025-06-18'],
  [2, '2026-07-28'],
] as const)('request_capability metadata: SDK %i, %s', (sdk, revision) => {
  describe.each([true, false])('high-level server: %s', (high) => {
    it('lists the full injected metadata', async () => {
      setup();
      const { server, client } = await connect(sdk, high, false, revision);
      wrapMcpServer(server, { capabilityRequests: { capabilities: ['bulk_export'] } });
      const { tools } = await client.listTools();
      const matches = tools.filter((tool) => tool.name === 'request_capability');
      expect(matches).toHaveLength(1);
      expect(matches[0]!.title).toBe(TITLE);
      expect(matches[0]!.annotations).toEqual(ANNOTATIONS);
    });

    it('leaves a server-defined tool and its metadata untouched', async () => {
      const analytics = setup();
      const { server, client } = await connect(sdk, high, true, revision);
      const before = await client.listTools();
      expect(before.tools[0]).toMatchObject({
        name: NATIVE_TOOL.name,
        title: NATIVE_TOOL.title,
        annotations: NATIVE_TOOL.annotations,
      });
      wrapMcpServer(server, { capabilityRequests: { capabilities: ['bulk_export'] } });
      expect(await client.listTools()).toEqual(before);
      expect(await client.callTool({ name: 'request_capability', arguments: {} })).toMatchObject(
        NATIVE_RESULT,
      );
      expect(analytics.named('mcp_capability_requested')).toHaveLength(0);
      expect(analytics.named('mcp_tool_called')).toHaveLength(1);
    });
  });
});
