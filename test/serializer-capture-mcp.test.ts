import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { Server as Server1 } from '@modelcontextprotocol/sdk/server/index.js';
import { Server as Server2 } from '@modelcontextprotocol/server';
import { CallToolRequestSchema, ListToolsRequestSchema } from '@modelcontextprotocol/sdk/types.js';
import { expect, it, vi } from 'vitest';
import { wrapMcpServer } from '../src/mcp/index.ts';
import { resetMcpMemory } from '../src/mcp/memory.ts';
import { setup } from './helpers.ts';

/* eslint-disable @typescript-eslint/no-explicit-any, @typescript-eslint/no-deprecated -- raw transports for both MCP SDK lines */
const tick = () => new Promise<void>((resolve) => setImmediate(resolve));

it.each(
  [false, true].flatMap((v2) =>
    ['closed-before-response', 'close-races-handler', 'reject', 'throw'].map((outcome) => ({
      v2,
      outcome,
    })),
  ),
)(
  'unwritten MCP results are not captured and later writes settle ($v2 $outcome)',
  async ({ v2, outcome }) => {
    const analytics = setup({ captureContent: true });
    const Server: any = v2 ? Server2 : Server1;
    const server = new Server(
      { name: 'write-observer', version: '1' },
      { capabilities: { tools: {} } },
    );
    let complete!: (result: unknown) => void;
    server.setRequestHandler(
      v2 ? 'tools/call' : CallToolRequestSchema,
      () =>
        new Promise((resolve) => {
          complete = resolve;
        }),
    );
    server.setRequestHandler(v2 ? 'tools/list' : ListToolsRequestSchema, () => ({
      tools: [{ name: 'lookup', inputSchema: { type: 'object' } }],
    }));
    wrapMcpServer(server, {
      analytics,
      eventRules: {
        tools: {
          lookup: { event: 'lookup_completed', properties: (_args, result) => ({ value: result }) },
        },
      },
    });
    let captures = 0;
    const result = {
      content: [],
      structuredContent: {
        value: {
          toJSON() {
            captures++;
            return 'visible';
          },
        },
      },
    };
    const transport: any = {
      start: async () => {},
      close: async () => {},
      send: (message: any) => {
        if (message.id !== 1) return Promise.resolve();
        if (outcome === 'throw') throw new Error('write failed');
        if (outcome === 'reject') return Promise.reject(new Error('write failed'));
        // A closed transport may silently resolve without writing.
        return Promise.resolve();
      },
    };
    try {
      await server.connect(transport);
      transport.onmessage({
        jsonrpc: '2.0',
        id: 1,
        method: 'tools/call',
        params: { name: 'lookup', arguments: {} },
      });
      await tick();
      if (outcome === 'closed-before-response') {
        transport.onclose();
        await tick();
      }
      if (outcome === 'close-races-handler') transport.onclose();
      if (outcome.startsWith('close')) await transport.send({ jsonrpc: '2.0', id: 1, result });
      else complete(result);
      await tick();
      await tick();
      expect(captures).toBe(0);
      expect(analytics.one('mcp_tool_called').properties).not.toHaveProperty('result_size_bytes');
      // A failed write must release the held event chain for this request context.
      transport.onmessage({
        jsonrpc: '2.0',
        id: 2,
        method: 'tools/call',
        params: { name: 'lookup', arguments: {} },
      });
      await tick();
      await transport.send({ jsonrpc: '2.0', id: 2, result: { content: [] } });
      await tick();
      await tick();
      expect(analytics.named('mcp_tool_called')).toHaveLength(2);
    } finally {
      await server.close();
      resetMcpMemory();
    }
  },
);

it.each(['resolve', 'reject', 'throw', 'serializer-throw'] as const)(
  'does not invoke a held MCP response serializer before the transport write (%s)',
  async (outcome) => {
    const analytics = setup({ captureContent: true });
    let captures = 0;
    class ToolResult {
      [key: string]: unknown;
      id = 7;
      secret = 'HIDDEN_CANARY';
      getId() {
        return this.id;
      }
      toJSON = vi.fn(() => {
        if (outcome === 'serializer-throw') throw new Error('HIDDEN_CANARY');
        return { text: `capture-${++captures}` };
      });
    }
    const value = new ToolResult();
    const when = vi.fn(
      (_args: unknown, result: unknown) =>
        (result as { value: unknown }).value instanceof ToolResult,
    );
    const properties = vi.fn((_args: unknown, result: unknown) => ({
      id:
        (result as { value: unknown }).value instanceof ToolResult
          ? (result as { value: ToolResult }).value.getId()
          : -1,
    }));
    const server = new McpServer({ name: 'serializer-mcp', version: '1' });
    server.registerTool('lookup', {}, () => ({
      content: [],
      structuredContent: { value },
    }));
    const [client, transport] = InMemoryTransport.createLinkedPair();
    let release!: () => void;
    let fail!: (error: Error) => void;
    const gate = new Promise<void>((resolve, reject) => {
      release = resolve;
      fail = reject;
    });
    const write = transport.send.bind(transport);
    const inspected = new Promise<void>((resolve) => {
      transport.send = (message, options) => {
        if ('id' in message && message.id === 'tool' && 'result' in message) {
          resolve();
          expect(value.toJSON).not.toHaveBeenCalled();
          if (outcome === 'throw') throw new Error('write failed');
          return gate.then(() => write(message, options));
        }
        return write(message, options);
      };
    });
    wrapMcpServer(server, {
      analytics,
      eventRules: { tools: { lookup: { event: 'lookup_completed', when, properties } } },
    });
    const replies = new Map<string, (message: unknown) => void>();
    client.onmessage = (message) => {
      if ('id' in message) replies.get(String(message.id))?.(message);
    };
    const rpc = (id: string, method: string, params: Record<string, unknown>) => {
      const reply = new Promise<unknown>((resolve) => replies.set(id, resolve));
      void client.send({ jsonrpc: '2.0', id, method, params });
      return reply;
    };
    try {
      await client.start();
      await server.connect(transport);
      await rpc('init', 'initialize', {
        protocolVersion: '2025-06-18',
        capabilities: {},
        clientInfo: { name: 'client', version: '1' },
      });
      await rpc('list', 'tools/list', {});
      const result = rpc('tool', 'tools/call', { name: 'lookup', arguments: {} });
      await inspected;
      expect(value.toJSON).not.toHaveBeenCalled();
      expect(analytics.named('mcp_tool_called')).toHaveLength(outcome === 'throw' ? 1 : 0);
      if (outcome === 'resolve' || outcome === 'serializer-throw') {
        release();
        await result;
        await new Promise<void>((resolve) => setImmediate(resolve));
        expect(value.toJSON).toHaveBeenCalledTimes(1);
        expect(when).toHaveBeenCalledWith({}, { value });
        expect(properties).toHaveBeenCalledWith({}, { value });
        expect(analytics.one('lookup_completed').properties.id).toBe(7);
        expect(JSON.stringify(analytics.events)).not.toContain('HIDDEN_CANARY');
        expect(analytics.one('mcp_tool_called').properties.result_size_bytes).toBe(
          Buffer.byteLength(
            JSON.stringify({
              content: [],
              structuredContent: {
                value: outcome === 'serializer-throw' ? null : { text: 'capture-1' },
              },
            }),
          ),
        );
      } else {
        if (outcome === 'reject') fail(new Error('write failed'));
        await new Promise<void>((resolve) => setImmediate(resolve));
        expect(value.toJSON).not.toHaveBeenCalled();
        expect(analytics.named('mcp_tool_called')).toHaveLength(1);
        expect(analytics.one('mcp_tool_called').properties).not.toHaveProperty('result_size_bytes');
      }
    } finally {
      await client.close();
      await server.close();
      resetMcpMemory();
    }
  },
);
