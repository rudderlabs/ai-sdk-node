/* eslint-disable @typescript-eslint/no-explicit-any, @typescript-eslint/no-deprecated -- boxed values and MCP wire shapes */
import { expect, it } from 'vitest';
import { captureValue } from '../src/core/capture-value.ts';
import { startInteraction } from '../src/index.ts';
import { Server as Server1 } from '@modelcontextprotocol/sdk/server/index.js';
import { Server as Server2 } from '@modelcontextprotocol/server';
import { CallToolRequestSchema, ListToolsRequestSchema } from '@modelcontextprotocol/sdk/types.js';
import { wrapMcpServer } from '../src/mcp/index.ts';
import { resetMcpMemory } from '../src/mcp/memory.ts';
import { setup } from './helpers.ts';
const tick = () => new Promise<void>((resolve) => setImmediate(resolve));
it.each([
  ['number', new Number(1)],
  ['string', new String('x')],
])('boxed result size matches JSON: %s', (kind, result) => {
  const a = setup({
    captureContent: false,
    eventRules: { tools: { lookup: { event: 'looked_up', properties: () => ({}) } } },
  });
  const i = startInteraction({ userId: 'u' });
  i.recordToolCall(1, [{ id: 't', name: 'lookup' }]);
  i.recordToolResult('t', { result, error: false });
  i.end();
  const bytes = a.one('looked_up').properties.result_size_bytes;
  console.log(
    JSON.stringify({
      probe: 'boxed_size',
      kind,
      bytes,
      expected: Buffer.byteLength(JSON.stringify(result)),
    }),
  );
  expect(bytes).toBe(Buffer.byteLength(JSON.stringify(result)));
});

it.each([
  new Number(1),
  new String('x'),
  new Boolean(false),
  { n: new Number(1), s: new String('x'), b: new Boolean(true) },
  [new Number(1), new String('x'), new Boolean(false)],
])('boxed sizing follows JSON: %j', (value) => {
  expect(captureValue(value, (_v, _r, size) => size(value))).toBe(
    Buffer.byteLength(JSON.stringify(value)),
  );
});

it.each(
  [false, true].flatMap((v2) =>
    [
      new Number(1),
      new String('x'),
      new Boolean(false),
      { n: new Number(1), s: new String('x'), b: new Boolean(true) },
    ].map((value) => ({ v2, value })),
  ),
)('MCP boxed sizing $v2 $value', async ({ v2, value }) => {
  const a = setup({ captureContent: false });
  const Server: any = v2 ? Server2 : Server1;
  const server = new Server({ name: 'sizing', version: '1' }, { capabilities: { tools: {} } });
  const result = { content: [], structuredContent: { value } };
  server.setRequestHandler(v2 ? 'tools/call' : CallToolRequestSchema, () => result);
  server.setRequestHandler(v2 ? 'tools/list' : ListToolsRequestSchema, () => ({
    tools: [{ name: 'lookup', inputSchema: { type: 'object' } }],
  }));
  wrapMcpServer(server, { analytics: a });
  const t: any = { start: async () => {}, close: async () => {}, send: async () => {} };
  try {
    await server.connect(t);
    t.onmessage({
      jsonrpc: '2.0',
      id: 1,
      method: 'tools/call',
      params: { name: 'lookup', arguments: {} },
    });
    await tick();
    expect(a.one('mcp_tool_called').properties.result_size_bytes).toBe(
      Buffer.byteLength(JSON.stringify(result)),
    );
  } finally {
    await server.close();
    resetMcpMemory();
  }
});
