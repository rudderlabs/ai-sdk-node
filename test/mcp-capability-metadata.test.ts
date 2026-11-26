import { afterEach, describe, expect, it } from 'vitest';
import { wrapMcpServer } from '../src/mcp/index.ts';
import { resetMcpMemory } from '../src/mcp/memory.ts';
import { setup } from './helpers.ts';
import { metadataConnection } from './mcp-helpers.ts';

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

const connect = metadataConnection(INFO, NATIVE_TOOL, NATIVE_RESULT, closers);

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
