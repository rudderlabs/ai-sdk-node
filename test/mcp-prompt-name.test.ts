import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { afterEach, expect, it } from 'vitest';
import { wrapMcpServer } from '../src/mcp/index.ts';
import { resetMcpMemory } from '../src/mcp/memory.ts';
import { setup } from './helpers.ts';

const closers: Array<() => Promise<void>> = [];
afterEach(async () => {
  await Promise.all(closers.splice(0).map((close) => close()));
  resetMcpMemory();
});

// prompt_name is the exact registered name, as in the Python and Go SDKs: never trimmed or capped.
it('sends the exact registered prompt name', async () => {
  const name = ' audit\u0085' + 'p'.repeat(300);
  const analytics = setup();
  const server = new McpServer({ name: 'prompt-name-mcp', version: '1.0.0' });
  server.registerPrompt(name, {}, () => ({ messages: [] }));
  wrapMcpServer(server);
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await server.connect(serverTransport);
  const client = new Client({ name: 'c', version: '1' });
  await client.connect(clientTransport);
  closers.push(() => client.close());
  await client.getPrompt({ name });
  expect(analytics.one('mcp_prompt_used').properties.prompt_name).toBe(name);
});
