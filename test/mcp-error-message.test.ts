import { readFileSync } from 'node:fs';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import {
  CallToolRequestSchema,
  ErrorCode,
  GetPromptRequestSchema,
  ListToolsRequestSchema,
  McpError,
  ReadResourceRequestSchema,
} from '@modelcontextprotocol/sdk/types.js';
import { afterEach, describe, expect, it } from 'vitest';
import type { configure } from '../src/index.ts';
import { wrapMcpServer, type WrapMcpServerOptions } from '../src/mcp/index.ts';
import { resetMcpMemory } from '../src/mcp/memory.ts';
import { errorMessage } from '../src/mcp/util.ts';
import { setup } from './helpers.ts';

/* eslint-disable @typescript-eslint/no-explicit-any -- raw JSON-RPC requests and results */
/* eslint-disable @typescript-eslint/no-deprecated -- the low-level Server returns JSON-RPC errors as sent */

interface Case {
  name: string;
  result?: Record<string, unknown>;
  error?: Record<string, unknown>;
  expected: string | null;
}
const fixture = JSON.parse(
  readFileSync(new URL('../spec/fixtures/mcp-error-message-v0.1.json', import.meta.url), 'utf8'),
) as { cases: Case[] };

describe('errorMessage (spec/fixtures/mcp-error-message-v0.1.json)', () => {
  it.each(fixture.cases)('$name', ({ result, error, expected }) => {
    setup();
    expect(errorMessage({ result, error })).toBe(expected ?? undefined);
  });
});

const closers: Array<() => Promise<void>> = [];
afterEach(async () => {
  await Promise.all(closers.splice(0).map((close) => close()));
  resetMcpMemory();
});

const TOOL_ERROR = {
  isError: true,
  content: [{ type: 'text', text: 'Warehouse timed out for jane@example.com' }],
};

async function server(
  options: WrapMcpServerOptions,
  tool: () => unknown = () => TOOL_ERROR,
  config: Parameters<typeof configure>[0] = {},
) {
  const analytics = setup(config);
  const low = new Server(
    { name: 'errors-mcp', version: '1.0.0' },
    { capabilities: { tools: {}, resources: {}, prompts: {} } },
  );
  low.setRequestHandler(CallToolRequestSchema, tool as any);
  low.setRequestHandler(ListToolsRequestSchema, () => ({
    tools: [{ name: 'lookup', inputSchema: { type: 'object' } }],
  }));
  low.setRequestHandler(ReadResourceRequestSchema, () => {
    throw new McpError(ErrorCode.InvalidParams, 'Resource db://jane@example.com not found');
  });
  low.setRequestHandler(GetPromptRequestSchema, () => {
    throw new McpError(ErrorCode.InternalError, 'Prompt store unavailable');
  });
  wrapMcpServer(low, options);
  const [client, transport] = InMemoryTransport.createLinkedPair();
  const replies = new Map<number, (message: any) => void>();
  client.onmessage = (message: any) => replies.get(message.id)?.(message);
  await client.start();
  await low.connect(transport);
  closers.push(
    () => client.close(),
    () => low.close(),
  );
  let nextId = 0;
  async function rpc(method: string, params: Record<string, unknown>) {
    const id = ++nextId;
    const reply = new Promise<any>((resolve) => replies.set(id, resolve));
    await client.send({ jsonrpc: '2.0', id, method, params } as any);
    const message = await reply;
    await new Promise((resolve) => setImmediate(resolve));
    return message;
  }
  return { analytics, rpc };
}

describe('error_message on failed MCP requests', () => {
  it('sends the masked text of an isError tool result with content capture', async () => {
    const { analytics, rpc } = await server({ captureContent: true });
    await rpc('tools/call', { name: 'lookup', arguments: {} });
    expect(analytics.one('mcp_tool_called').properties).toMatchObject({
      tool_status: 'error',
      error_message: 'Warehouse timed out for [email]',
    });
  });

  it('follows configure({ captureContent })', async () => {
    const { analytics, rpc } = await server({}, undefined, { captureContent: true });
    await rpc('tools/call', { name: 'lookup', arguments: {} });
    expect(analytics.one('mcp_tool_called').properties.error_message).toBe(
      'Warehouse timed out for [email]',
    );
  });

  it('is off by default', async () => {
    const { analytics, rpc } = await server({});
    await rpc('tools/call', { name: 'lookup', arguments: {} });
    expect(analytics.one('mcp_tool_called').properties).not.toHaveProperty('error_message');
  });

  it('is never sent on a successful call', async () => {
    const { analytics, rpc } = await server({ captureContent: true }, () => ({
      content: [{ type: 'text', text: 'all good' }],
    }));
    await rpc('tools/call', { name: 'lookup', arguments: {} });
    expect(analytics.one('mcp_tool_called').properties).not.toHaveProperty('error_message');
  });

  it('uses the JSON-RPC error message of a failed tool call', async () => {
    const { analytics, rpc } = await server({ captureContent: true }, () => {
      throw new McpError(ErrorCode.InvalidParams, 'workspace_id is required');
    });
    const reply = await rpc('tools/call', { name: 'lookup', arguments: {} });
    expect(reply.error).toBeDefined();
    expect(analytics.one('mcp_tool_called').properties).toMatchObject({
      tool_status: 'error',
      error_message: 'MCP error -32602: workspace_id is required',
    });
  });

  it('is sent on failed resource reads and prompt gets', async () => {
    const { analytics, rpc } = await server({ captureContent: true });
    await rpc('resources/read', { uri: 'db://x' });
    await rpc('prompts/get', { name: 'summary' });
    expect(analytics.one('mcp_resource_read').properties.error_message).toBe(
      'MCP error -32602: Resource db://[email] not found',
    );
    expect(analytics.one('mcp_prompt_used').properties.error_message).toBe(
      'MCP error -32603: Prompt store unavailable',
    );
  });

  it('applies the redact hook', async () => {
    const { analytics, rpc } = await server({ captureContent: true }, undefined, {
      redact: (text: string) => text.replace('Warehouse', '[system]'),
    });
    await rpc('tools/call', { name: 'lookup', arguments: {} });
    expect(analytics.one('mcp_tool_called').properties.error_message).toBe(
      '[system] timed out for [email]',
    );
  });

  it.each([
    [
      'the redact hook throws',
      () => {
        throw new Error('boom');
      },
    ],
    ['masking is off and the text is sensitive', false],
  ] as const)('is withheld when %s', async (_, redact) => {
    const { analytics, rpc } = await server({ captureContent: true }, undefined, {
      redact,
    });
    await rpc('tools/call', { name: 'lookup', arguments: {} });
    expect(analytics.one('mcp_tool_called').properties).not.toHaveProperty('error_message');
  });

  it('is not sent when the classifier reports a cancellation', async () => {
    const { analytics, rpc } = await server({
      captureContent: true,
      classifyToolError: () => 'cancelled',
    });
    await rpc('tools/call', { name: 'lookup', arguments: {} });
    expect(analytics.one('mcp_tool_called').properties).toMatchObject({ error_type: 'cancelled' });
    expect(analytics.one('mcp_tool_called').properties).not.toHaveProperty('error_message');
  });

  it('cannot be set by a declared tool event with capture off', async () => {
    const { analytics, rpc } = await server({
      eventRules: {
        tools: { lookup: { event: 'lookup_failed', properties: () => ({ error_message: 'raw' }) } },
      },
    });
    await rpc('tools/call', { name: 'lookup', arguments: {} });
    expect(analytics.one('lookup_failed').properties).not.toHaveProperty('error_message');
  });
});
