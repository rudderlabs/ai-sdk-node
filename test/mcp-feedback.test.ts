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
import { configure } from '../src/index.ts';
import { readFileSync } from 'node:fs';
import { setup } from './helpers.ts';

/* eslint-disable @typescript-eslint/no-deprecated, @typescript-eslint/no-explicit-any -- real low-level servers and invalid option values are covered on purpose */

const INFO = { name: 'feedback-metadata', version: '1.0.0' };
const TITLE = 'Send feedback';
const ANNOTATIONS = {
  title: TITLE,
  readOnlyHint: false,
  destructiveHint: false,
  idempotentHint: false,
  openWorldHint: false,
};
const NATIVE_TOOL = {
  name: 'submit_feedback',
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
] as const)('submit_feedback metadata: SDK %i, %s', (sdk, revision) => {
  describe.each([true, false])('high-level server: %s', (high) => {
    it('lists the full injected metadata', async () => {
      setup();
      const { server, client } = await connect(sdk, high, false, revision);
      expect((await client.listTools()).tools.some((t) => t.name === 'submit_feedback')).toBe(
        false,
      );
      wrapMcpServer(server, { feedbackRequests: { capabilities: ['bulk_export'] } });
      const { tools } = await client.listTools();
      const matches = tools.filter((tool) => tool.name === 'submit_feedback');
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
      wrapMcpServer(server, { feedbackRequests: { capabilities: ['bulk_export'] } });
      expect(await client.listTools()).toEqual(before);
      expect(await client.callTool({ name: 'submit_feedback', arguments: {} })).toMatchObject(
        NATIVE_RESULT,
      );
      expect(analytics.named('mcp_feedback_submitted')).toHaveLength(0);
      expect(analytics.named('mcp_tool_called')).toHaveLength(1);
    });

    it.each([false, true])('schema, success and identity with capture %s', async (capture) => {
      const analytics = setup();
      const { server, client } = await connect(sdk, high, false, revision);
      wrapMcpServer(server, {
        feedbackRequests: { capabilities: ['bulk_export', 'bulk_export', 'other'] },
        captureContent: capture,
        requestContext: true,
        identify: async () => ({
          userId: 'user',
          accountId: 'workspace',
          oauthClientId: 'oauth',
          authMethod: 'oauth',
        }),
      });
      const { tools } = await client.listTools();
      const tool = tools.find((t) => t.name === 'submit_feedback')!;
      const schema = JSON.parse(
        readFileSync(new URL('../spec/ai-events-v0.4.schema.json', import.meta.url), 'utf8'),
      ).$defs.mcp_feedback_submitted.properties.feedback_category;
      expect(tool.title).toBe(TITLE);
      expect(tool.annotations).toEqual({ ...ANNOTATIONS, openWorldHint: capture });
      expect(tool.description).toBe(
        "Send feedback about this server's tools to its owner. Call it when the user asks you to send feedback, when no tool can do what the user asked, or when a tool failed, returned a wrong result or has a misleading description. Do not report a retry that worked, an error that went away or your own mistake. Send one call per problem. The owner may read it; nobody replies." +
          (capture
            ? ' Describe the problem in your own words; do not paste customer data, payloads, credentials or personal data.'
            : ''),
      );
      expect(tool.inputSchema).toEqual({
        type: 'object',
        additionalProperties: false,
        required: ['category', ...(capture ? ['feedback'] : [])],
        properties: {
          category: { type: 'string', enum: schema.enum, description: schema.description },
          tool_name: {
            type: 'string',
            description:
              'The tool the feedback is about, as tools/list names it. Leave it out when the feedback is not about one tool.',
          },
          capability: {
            type: 'string',
            enum: ['bulk_export', 'other'],
            description: "feature_request only: the missing capability; 'other' when none fits.",
          },
          ...(capture
            ? {
                feedback: {
                  type: 'string',
                  maxLength: 2000,
                  description:
                    'What happened and what you expected, or what worked well, in plain text.',
                },
              }
            : {}),
        },
      });
      for (const category of schema.enum as string[]) {
        const result = await client.callTool({
          name: 'submit_feedback',
          arguments: {
            category,
            tool_name: 'submit_feedback',
            ...(capture ? { feedback: ' email ann@example.com ' } : {}),
          },
          _meta: { 'com.rudderstack/interaction_id': '3f2c8a9e-5b1d-4c7a-9e2f-6a8b0c1d2e3f' },
        });
        expect(result.isError).toBeFalsy();
        expect(result.content).toEqual([
          {
            type: 'text',
            text: 'Sent to the server owner. Tell the user it was sent; nobody replies.',
          },
        ]);
      }
      await expect.poll(() => analytics.named('mcp_feedback_submitted').length).toBe(7);
      const events = analytics.named('mcp_feedback_submitted');
      expect(events).toHaveLength(7);
      for (const event of events) {
        expect(event.userId).toBe('user');
        expect(event.properties).toMatchObject({
          account_id: 'workspace',
          oauth_client_id: 'oauth',
          auth_method: 'oauth',
          feedback_tool_name: 'submit_feedback',
          interaction_id: '3f2c8a9e-5b1d-4c7a-9e2f-6a8b0c1d2e3f',
        });
        expect(event.properties).not.toHaveProperty('capability');
        if (capture) expect(event.properties.feedback_text).toBe('email [email]');
        else expect(event.properties).not.toHaveProperty('feedback_text');
      }
      for (const capability of ['bulk_export', 'unknown'])
        await client.callTool({
          name: 'submit_feedback',
          arguments: {
            category: 'feature_request',
            capability,
            ...(capture ? { feedback: 'missing feature' } : {}),
          },
        });
      await expect.poll(() => analytics.named('mcp_feedback_submitted').length).toBe(9);
      expect(
        analytics
          .named('mcp_feedback_submitted')
          .slice(-2)
          .map((e) => e.properties.capability),
      ).toEqual(['bulk_export', 'other']);
      expect(analytics.named('mcp_tool_called')).toHaveLength(0);
    });

    it.each([false, true])(
      'refuses invalid calls without events with capture %s',
      async (capture) => {
        const analytics = setup();
        const { server, client } = await connect(sdk, high, false, revision);
        wrapMcpServer(server, { feedbackRequests: {}, captureContent: capture });
        await client.listTools();
        const valid = { category: 'bug_report', ...(capture ? { feedback: 'broken tool' } : {}) };
        const invalid = [
          {},
          { ...valid, category: 'unknown' },
          { ...valid, extra: 'bad' },
          ...['category', 'tool_name', 'capability', ...(capture ? ['feedback'] : [])].flatMap(
            (key) => [null, 1, false, [], {}].map((value) => ({ ...valid, [key]: value })),
          ),
          { ...valid, tool_name: 'unlisted' },
          { ...valid, tool_name: '' },
          { ...valid, capability: 'other' },
          ...(capture
            ? [
                { category: 'bug_report' },
                ...['', ' \t\n', '\u200b\u0000', 'x'.repeat(2001), '😀'.repeat(2001)].map(
                  (feedback) => ({ ...valid, feedback }),
                ),
              ]
            : [{ ...valid, feedback: 'refuse this' }]),
        ];
        for (const args of invalid) {
          analytics.events.length = 0;
          const result = await client.callTool({ name: 'submit_feedback', arguments: args });
          expect(result.isError, JSON.stringify(args)).toBe(true);
          expect(analytics.events).toEqual([]);
        }
        expect(
          (await client.listTools()).tools.find((t) => t.name === 'submit_feedback')!.inputSchema
            .properties!.capability,
        ).toMatchObject({ enum: ['other'] });
      },
    );

    it('masks, caps and withholds text through the Redact hook', async () => {
      const analytics = setup();
      const { server, client } = await connect(sdk, high, false, revision);
      wrapMcpServer(server, { feedbackRequests: {}, captureContent: true });
      const call = (feedback: string) =>
        client.callTool({
          name: 'submit_feedback',
          arguments: { category: 'positive_feedback', feedback },
        });
      await call('😀'.repeat(2000));
      expect(analytics.named('mcp_feedback_submitted').at(-1)!.properties.feedback_text).toBe(
        '😀'.repeat(2000),
      );
      configure({
        redact: (text) => {
          expect(text).toBe('email [email]');
          return 'x'.repeat(2100);
        },
      });
      await call('email ann@example.com');
      expect(analytics.named('mcp_feedback_submitted').at(-1)!.properties.feedback_text).toBe(
        'x'.repeat(2000),
      );
      for (const redact of [
        false,
        () => 'ann@example.com',
        () => {
          throw new Error('hook failed');
        },
        () => undefined as any,
      ]) {
        configure({ redact });
        await call('email ann@example.com');
        expect(analytics.named('mcp_feedback_submitted').at(-1)!.properties).not.toHaveProperty(
          'feedback_text',
        );
      }
      expect(analytics.named('mcp_tool_called')).toHaveLength(0);
    });

    it('rejects both options and malformed capability lists at wrap time', async () => {
      setup();
      const { server } = await connect(sdk, high, false, revision);
      expect(() =>
        wrapMcpServer(server, { capabilityRequests: { capabilities: [] }, feedbackRequests: {} }),
      ).toThrow(TypeError);
      expect(() =>
        wrapMcpServer(server, { feedbackRequests: { capabilities: 'bad' as any } }),
      ).toThrow(/feedbackRequests.capabilities/);
    });

    it('inherits capture settings and resolves current tools across pages', async () => {
      const analytics = setup({ captureContent: true });
      const { server, client } = await connect(sdk, high, false, revision);
      let available = true;
      const listed = (request: { params?: { cursor?: string | undefined } | undefined }) =>
        request.params?.cursor
          ? {
              tools: available
                ? [{ name: 'later', inputSchema: { type: 'object' as const, properties: {} } }]
                : [],
            }
          : { tools: [], nextCursor: 'next' };
      const low = high ? (server as V1McpServer | V2McpServer).server : server;
      if (sdk === 1) (low as V1Server).setRequestHandler(ListToolsRequestSchema, listed);
      else (low as V2Server).setRequestHandler('tools/list', listed);
      wrapMcpServer(server, { feedbackRequests: {} });
      const tools = await client.listTools();
      expect(tools.tools.some((t) => t.name === 'submit_feedback')).toBe(sdk === 2);
      const last = await client.listTools({ cursor: 'next' });
      expect(last.tools.find((t) => t.name === 'submit_feedback')!.annotations!.openWorldHint).toBe(
        true,
      );
      const call = () =>
        client.callTool({
          name: 'submit_feedback',
          arguments: { category: 'bug_report', tool_name: 'later', feedback: 'wrong result' },
        });
      expect((await call()).isError).toBeFalsy();
      expect(analytics.one('mcp_feedback_submitted').properties.feedback_tool_name).toBe('later');
      available = false;
      analytics.events.length = 0;
      expect((await call()).isError).toBe(true);
      expect(analytics.events).toEqual([]);
    });
  });
});
