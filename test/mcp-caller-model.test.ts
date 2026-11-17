import { readFileSync } from 'node:fs';
import {
  InMemoryTransport as V2InMemoryTransport,
  McpServer as V2McpServer,
} from '@modelcontextprotocol/server';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { afterEach, describe, expect, it } from 'vitest';
import { wrapMcpServer, type WrapMcpServerOptions } from '../src/mcp/index.ts';
import { resetMcpMemory } from '../src/mcp/memory.ts';
import {
  CALLER_MODEL,
  CALLER_MODEL_META,
  CALLER_MODEL_PATTERN,
  CALLER_MODEL_UNKNOWN_PREFIXES,
  CALLER_MODEL_UNKNOWN_EXTENSIONS,
  callerModel,
  MAX_LABEL_LENGTH,
} from '../src/mcp/util.ts';
import { setup } from './helpers.ts';

/* eslint-disable @typescript-eslint/no-explicit-any -- raw JSON-RPC over both SDK lines' transports */

interface Case {
  name: string;
  meta: unknown;
  expected: { caller_model: string; caller_model_source: string } | null;
}
const fixture = JSON.parse(
  readFileSync(new URL('../spec/fixtures/mcp-caller-model-v0.1.json', import.meta.url), 'utf8'),
) as {
  meta_keys: string[];
  model_pattern: string;
  unknown_prefixes: string[];
  unknown_extensions: string[];
  max_length: number;
  cases: Case[];
};

describe('callerModel (spec/fixtures/mcp-caller-model-v0.1.json)', () => {
  it('uses the shared keys, pattern and bound', () => {
    expect(CALLER_MODEL_META).toEqual(fixture.meta_keys);
    expect(CALLER_MODEL_PATTERN).toBe(fixture.model_pattern);
    expect(CALLER_MODEL.source).toBe(new RegExp(fixture.model_pattern).source);
    expect(CALLER_MODEL.flags).toBe('');
    expect(CALLER_MODEL_UNKNOWN_PREFIXES).toEqual(fixture.unknown_prefixes);
    expect(CALLER_MODEL_UNKNOWN_EXTENSIONS).toEqual(fixture.unknown_extensions);
    expect(MAX_LABEL_LENGTH).toBe(fixture.max_length);
  });

  it.each(fixture.cases)('$name', ({ meta, expected }) => {
    expect(callerModel(meta)).toEqual(expected ?? {});
  });
});

const closers: Array<() => Promise<void>> = [];
afterEach(async () => {
  await Promise.all(closers.splice(0).map((close) => close()));
  resetMcpMemory();
});

async function toolCall(
  sdk: 'v1' | 'v2',
  meta?: Record<string, unknown>,
  options: Partial<WrapMcpServerOptions> = {},
) {
  const analytics = setup();
  const info = { name: 'model-mcp', version: '1.0.0' };
  const result = () => ({ content: [] });
  const high = sdk === 'v1' ? new McpServer(info) : new V2McpServer(info);
  if (high instanceof McpServer) high.registerTool('lookup', {}, result);
  else high.registerTool('lookup', {}, result);
  wrapMcpServer(high as any, {
    identify: () => ({ userId: 'user-a' }),
    eventRules: { tools: { lookup: 'order_looked_up' } },
    ...options,
  });
  const [client, transport] = (
    sdk === 'v1' ? InMemoryTransport : V2InMemoryTransport
  ).createLinkedPair();
  const replies = new Map<number, (message: any) => void>();
  client.onmessage = (message: any) => replies.get(message.id)?.(message);
  await client.start();
  await high.connect(transport);
  closers.push(
    () => client.close(),
    () => high.close(),
  );
  const reply = new Promise<any>((resolve) => replies.set(1, resolve));
  await client.send({
    jsonrpc: '2.0',
    id: 1,
    method: 'tools/call',
    params: { name: 'lookup', arguments: {}, ...(meta && { _meta: meta }) },
  } as any);
  expect((await reply).result).toEqual({ content: [] });
  await new Promise((resolve) => setImmediate(resolve));
  return analytics;
}

describe.each(['v1', 'v2'] as const)('caller_model on mcp_tool_called (%s)', (sdk) => {
  it('sends the Codex model and nothing else from its turn metadata', async () => {
    const analytics = await toolCall(sdk, {
      'x-codex-turn-metadata': {
        model: 'gpt-5.2-codex',
        workspaces: { '/Users/jane.doe/src/app': { has_changes: true } },
      },
      'io.modelcontextprotocol/aiInvocation': { userIntent: 'refund my order' },
    });
    expect(analytics.one('mcp_tool_called').properties).toMatchObject({
      caller_model: 'gpt-5.2-codex',
      caller_model_source: 'client_metadata',
    });
    const sent = JSON.stringify(analytics.events);
    expect(sent).not.toContain('jane.doe');
    expect(sent).not.toContain('refund my order');
  });

  it('stays off the declared tool event', async () => {
    const analytics = await toolCall(sdk, {
      'io.modelcontextprotocol/aiInvocation': { model: 'claude-opus-4-5' },
    });
    expect(analytics.one('mcp_tool_called').properties.caller_model).toBe('claude-opus-4-5');
    expect(analytics.one('order_looked_up').properties).not.toHaveProperty('caller_model');
  });

  it('sends neither property without a model', async () => {
    const analytics = await toolCall(sdk);
    const props = analytics.one('mcp_tool_called').properties;
    expect(props).not.toHaveProperty('caller_model');
    expect(props).not.toHaveProperty('caller_model_source');
  });
});

describe.each(['v1', 'v2'] as const)('caller_model reads (%s)', (sdk) => {
  it('treats a throwing model getter as no model and still sends the event', async () => {
    const throwing = {
      get model(): string {
        throw new Error('boom');
      },
    };
    const analytics = await toolCall(sdk, {
      'io.modelcontextprotocol/aiInvocation': throwing,
      'x-codex-turn-metadata': { model: 'gpt-5.2-codex' },
    });
    expect(analytics.one('mcp_tool_called').properties.caller_model).toBe('gpt-5.2-codex');
    expect(analytics.one('order_looked_up').properties.tool_name).toBe('lookup');
  });

  const mutating = (meta: Record<string, any>) => () => {
    meta['x-codex-turn-metadata'].model = 'callback-mutated';
  };
  it.each([
    ['identify', (m: () => void) => ({ identify: () => (m(), { userId: 'u' }) })],
    ['async identify', (m: () => void) => ({ identify: async () => (m(), { userId: 'u' }) })],
    ['resolveClient', (m: () => void) => ({ resolveClient: () => (m(), undefined) })],
    ['clientInfoFallback', (m: () => void) => ({ clientInfoFallback: () => (m(), undefined) })],
  ] as const)('reads the model before %s can change _meta', async (_name, options) => {
    const meta = { 'x-codex-turn-metadata': { model: 'gpt-5.2-codex' } };
    const analytics = await toolCall(sdk, meta, options(mutating(meta)));
    expect(analytics.one('mcp_tool_called').properties.caller_model).toBe('gpt-5.2-codex');
  });
});
