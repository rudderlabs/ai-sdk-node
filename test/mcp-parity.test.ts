import {
  InMemoryTransport as V2InMemoryTransport,
  Server as V2Server,
  McpServer as V2McpServer,
  inputRequired,
} from '@modelcontextprotocol/server';
import { serveStdio } from '@modelcontextprotocol/server/stdio';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import {
  CallToolRequestSchema,
  GetPromptRequestSchema,
  ListPromptsRequestSchema,
  ListToolsRequestSchema,
} from '@modelcontextprotocol/sdk/types.js';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { z } from 'zod';
import { configure } from '../src/index.ts';
import { wrapMcpServer, type WrapMcpServerOptions } from '../src/mcp/index.ts';
import { resetMcpMemory, serverMemory } from '../src/mcp/memory.ts';
import { cleanProtocolVersion, eventRequestId, idKey } from '../src/mcp/util.ts';
import { setup, FakeAnalytics } from './helpers.ts';

/* eslint-disable @typescript-eslint/no-explicit-any -- raw JSON-RPC and untyped low-level handlers */
/* eslint-disable @typescript-eslint/no-deprecated -- the low-level Server is covered on purpose */

const captured: FakeAnalytics[] = [];
const closers: Array<() => Promise<void>> = [];
afterEach(async () => {
  vi.useRealTimers();
  await Promise.all(closers.splice(0).map((close) => close()));
  resetMcpMemory();
  configure({ limits: null });
  for (const analytics of captured.splice(0)) expect(analytics.invalid()).toEqual([]);
});

const tick = () => new Promise<void>((resolve) => setImmediate(resolve));
const TOOLS: any[] = [
  { name: 'first', inputSchema: { type: 'object', properties: { a: {}, z: {} } } },
  { name: 'second', inputSchema: { type: 'object', properties: { a: {} } } },
];

type Sdk = 'v1' | 'v2';

/** A low-level server whose tools and prompts are only known through its own list handlers. */
function lowLevelServer(sdk: Sdk, name: string): any {
  const tools = (cursor?: string): any =>
    cursor === 'p2' ? { tools: [TOOLS[1]] } : { tools: [TOOLS[0]], nextCursor: 'p2' };
  const prompts = { prompts: [{ name: 'greet' }] };
  const call = async (toolName: string) => {
    if (toolName === 'slow') await new Promise((resolve) => setTimeout(resolve, 20));
    return { content: [] };
  };
  if (sdk === 'v1') {
    const server = new Server({ name, version: '1' }, { capabilities: { tools: {}, prompts: {} } });
    server.setRequestHandler(ListToolsRequestSchema, (r) => tools(r.params?.cursor));
    server.setRequestHandler(CallToolRequestSchema, (r) => call(r.params.name));
    server.setRequestHandler(ListPromptsRequestSchema, () => prompts);
    server.setRequestHandler(GetPromptRequestSchema, () => ({ messages: [] }));
    return server;
  }
  const server = new V2Server({ name, version: '1' }, { capabilities: { tools: {}, prompts: {} } });
  server.setRequestHandler('tools/list', (r: any) => tools(r.params?.cursor));
  server.setRequestHandler('tools/call', (r: any) => call(r.params.name));
  server.setRequestHandler('prompts/list', () => prompts);
  server.setRequestHandler('prompts/get', () => ({ messages: [] }));
  return server;
}

async function wire(sdk: Sdk, server: any, options: WrapMcpServerOptions = {}, modern = false) {
  setup();
  const analytics = new FakeAnalytics();
  captured.push(analytics);
  wrapMcpServer(server, { ...options, analytics });
  const [client, transport] = (
    sdk === 'v1' ? InMemoryTransport : V2InMemoryTransport
  ).createLinkedPair() as [any, any];
  const replies = new Map<unknown, (message: any) => void>();
  client.onmessage = (message: any) => replies.get(message.id)?.(message);
  await client.start();
  if (modern && sdk === 'v2') closers.push(serveStdio(() => server, { transport }).close);
  else await server.connect(transport);
  closers.push(
    () => client.close(),
    () => server.close(),
  );
  const rpc = (method: string, params: unknown, id: unknown, user?: string) => {
    const reply = new Promise<any>((resolve) => replies.set(id, resolve));
    void client.send(
      { jsonrpc: '2.0', id, method, params },
      user ? { authInfo: { token: 't', clientId: 'app', scopes: [], extra: { user } } } : undefined,
    );
    // The event of a name looked up through the server's own handler follows the response.
    return reply.then(async (message) => {
      await tick();
      return message;
    });
  };
  return { analytics, rpc, client, transport };
}

describe('request id event values (R3)', () => {
  it.each([
    [7, '7'],
    [-0, '0'],
    [9007199254740991, '9007199254740991'],
    [-9007199254740991, '-9007199254740991'],
    [9007199254740992, 'unknown'],
    [1e21, 'unknown'],
    [1.5, 'unknown'],
    [null, 'unknown'],
    ['', 'unknown'],
    [true, 'unknown'],
    [{ a: 1 }, 'unknown'],
    ['req-1', 'sha256:9456bdfa12ea7695'],
    ['SELECT email FROM customers', 'sha256:409abf7beb528a87'],
  ])('maps %j', (id, expected) => {
    expect(eventRequestId(id)).toBe(expected);
  });

  it('is absent without an id and keeps 7 and "7" apart as keys', () => {
    expect(eventRequestId(undefined)).toBeUndefined();
    expect(idKey(7)).not.toBe(idKey('7'));
  });

  it.each(['2025-06-18', '2026-07-28'])('keeps protocol version %s', (v) => {
    expect(cleanProtocolVersion(v)).toBe(v);
  });
  it.each(['evil', '2025-06-18\n', '2025-6-18', ' 2025-06-18'])(
    'rejects protocol version %j',
    (v) => {
      expect(cleanProtocolVersion(v)).toBe('unknown');
    },
  );
});

describe.each(['v1', 'v2'] as const)('MCP parity rules (%s)', (sdk) => {
  it.each([false, true])(
    'preserves high-level native context registered after wrapping: %s',
    async (late) => {
      const server: any = new (sdk === 'v1' ? McpServer : V2McpServer)({
        name: 'native-high',
        version: '1',
      });
      server.registerTool('seed', { inputSchema: z.object({}) }, async () => ({ content: [] }));
      const called = vi.fn(async (_args: any) => ({ content: [] }));
      const register = () =>
        server.registerTool(
          'native',
          {
            inputSchema: z.object({ request_context: z.object({ intent: z.string() }) }),
          },
          called,
        );
      if (!late) register();
      const { analytics, rpc } = await wire(sdk, server, {
        requestContext: { intents: ['debug_delivery'] },
      });
      if (late) register();
      const args = { request_context: { intent: 'debug_delivery' } };
      await rpc('tools/call', { name: 'native', arguments: args }, 1);
      expect(called.mock.calls[0]?.[0]).toEqual(args);
      expect(analytics.one('mcp_tool_called').properties).not.toHaveProperty('intent');
    },
  );

  it.each(['before listing', 'after listing', 'added after wrapping', 'updated after listing'])(
    'preserves a low-level native request_context %s',
    async (when) => {
      const server = lowLevelServer(sdk, 'native-context');
      const native = {
        name: 'native',
        inputSchema: { type: 'object', properties: { request_context: { type: 'object' } } },
      };
      let tools: any[] = when === 'added after wrapping' ? [] : [native];
      if (when === 'updated after listing')
        tools = [{ name: 'native', inputSchema: { type: 'object', properties: {} } }];
      const listing = vi.fn(async (r: any) => {
        await tick();
        return r.params?.cursor === 'p2' ? { tools } : { tools: [TOOLS[0]], nextCursor: 'p2' };
      });
      const called = vi.fn((_r: any) => ({ content: [] }));
      server.setRequestHandler(sdk === 'v1' ? ListToolsRequestSchema : 'tools/list', listing);
      server.setRequestHandler(sdk === 'v1' ? CallToolRequestSchema : 'tools/call', called);
      const { analytics, rpc } = await wire(sdk, server, {
        requestContext: { intents: ['debug_delivery'] },
        captureContent: true,
      });
      if (when === 'after listing' || when === 'updated after listing') {
        await rpc('tools/list', {}, 1);
        await rpc('tools/list', { cursor: 'p2' }, 2);
      }
      tools = [native];
      const args = {
        request_context: {
          intent: 'debug_delivery',
          user_sentiment: 'negative',
          call_reason: 'native payload',
          extra: { untouched: true },
        },
      };
      await rpc('tools/call', { name: 'native', arguments: args }, 3);
      expect(called.mock.calls[0]?.[0].params.arguments).toEqual(args);
      await expect.poll(() => analytics.named('mcp_tool_called').length).toBe(1);
      const props = analytics.one('mcp_tool_called').properties;
      expect(props.tool_name).toBe('native');
      expect(props.argument_keys).toEqual(['request_context']);
      for (const key of ['intent', 'user_sentiment', 'call_reason'])
        expect(props).not.toHaveProperty(key);
    },
  );

  it.each([
    [' debug_delivery ', 'debug_delivery'],
    ['\u0085debug_delivery\u0085', 'debug_delivery'],
    ['\u3000debug_delivery\u2029', 'debug_delivery'],
    ['\ufeffdebug_delivery', 'other'],
    ['\u001cdebug_delivery', 'other'],
    ['\u0085', undefined],
    ['\u3000 \t', undefined],
    ['\ufeff', 'other'],
    [' unlisted ', 'other'],
    [' \t\n ', undefined],
    ['', undefined],
  ])('normalizes reported request_context intent %j', async (intent, expected) => {
    const { analytics, rpc } = await wire(sdk, lowLevelServer(sdk, 'intent-context'), {
      requestContext: { intents: ['debug_delivery'] },
    });
    await rpc('tools/call', { name: 'first', arguments: { request_context: { intent } } }, 1);
    const props = analytics.one('mcp_tool_called').properties;
    expect(props.intent).toBe(expected);
    if (expected === undefined) expect(props).not.toHaveProperty('intent');
  });

  it('trims configured intents before matching and advertising', async () => {
    const { analytics, rpc } = await wire(sdk, lowLevelServer(sdk, 'configured-intents'), {
      requestContext: { intents: [' debug_delivery ', '\u0085debug_delivery\u3000', ' \t '] },
    });
    await rpc(
      'tools/call',
      { name: 'first', arguments: { request_context: { intent: 'debug_delivery' } } },
      1,
    );
    expect(analytics.one('mcp_tool_called').properties.intent).toBe('debug_delivery');
    const { result } = await rpc('tools/list', {}, 2);
    expect(result.tools[0].inputSchema.properties.request_context.properties.intent.enum).toEqual([
      'debug_delivery',
      'other',
    ]);
  });

  it.each(['capabilityRequests', 'feedbackRequests'] as const)(
    'trims configured capabilities before advertising %s',
    async (option) => {
      const { rpc } = await wire(sdk, lowLevelServer(sdk, 'configured-capabilities'), {
        [option]: { capabilities: [' bulk_export ', '\u0085bulk_export\u3000', ' \t '] },
      });
      const { result } = await rpc('tools/list', { cursor: 'p2' }, 1);
      const tool = result.tools.find(
        (tool: any) =>
          tool.name ===
          (option === 'capabilityRequests' ? 'request_capability' : 'submit_feedback'),
      );
      expect(tool.inputSchema.properties.capability.enum).toEqual(['bulk_export', 'other']);
    },
  );

  describe.each(['capabilityRequests', 'feedbackRequests'] as const)('%s matching', (option) => {
    it.each([
      [
        '\u0009\u000a\u000b\u000c\u000d\u0020\u0085\u00a0\u1680\u2000\u2001\u2002\u2003\u2004\u2005\u2006\u2007\u2008\u2009\u200a\u2028\u2029\u202f\u205f\u3000',
        'bulk_export',
        'bulk_export',
      ],
      ['\u001c', '\u001cbulk_export\u001c', '\u001cbulk_export\u001c'],
      ['\ufeff', '\ufeffbulk_export\ufeff', '\ufeffbulk_export\ufeff'],
      ['\u001c', 'bulk_export', 'other'],
      ['\ufeff', 'bulk_export', 'other'],
    ])(
      'matches submitted capabilities using Unicode White_Space %j',
      async (padding, configured, expected) => {
        const feedback = option === 'feedbackRequests';
        const { analytics, rpc } = await wire(sdk, lowLevelServer(sdk, `submitted-${option}`), {
          [option]: { capabilities: [configured] },
          captureContent: false,
        });
        const name = feedback ? 'submit_feedback' : 'request_capability';
        const { result: listing } = await rpc('tools/list', { cursor: 'p2' }, 1);
        expect(
          listing.tools.find((tool: any) => tool.name === name).inputSchema.properties.capability
            .enum,
        ).toEqual([configured, 'other']);
        const { result } = await rpc(
          'tools/call',
          {
            name,
            arguments: {
              capability: `${padding}bulk_export${padding}`,
              ...(feedback ? { category: 'feature_request' } : {}),
            },
          },
          2,
        );
        expect(result.isError).not.toBe(true);
        expect(
          analytics.one(feedback ? 'mcp_feedback_submitted' : 'mcp_capability_requested').properties
            .capability,
        ).toBe(expected);
      },
    );
  });

  it.each([
    [false, false],
    [false, true],
    [true, false],
    [true, true],
  ])(
    'counts a cancelled held tools/call without unresolved request_context with async identify=%s, prior native context=%s',
    async (asyncIdentify, priorNativeContext) => {
      const server = lowLevelServer(sdk, 'cancel-context-lookup');
      let release!: (result: any) => void;
      let releaseIdentity: (() => void) | undefined;
      let signal!: AbortSignal;
      const identify = vi.fn(() =>
        asyncIdentify ? tick().then(() => ({ userId: 'alice' })) : { userId: 'alice' },
      );
      const tool = priorNativeContext
        ? {
            ...TOOLS[0],
            inputSchema: {
              type: 'object',
              properties: { a: {}, request_context: { type: 'object' } },
            },
          }
        : TOOLS[0];
      const listing = vi.fn((_r: any, _extra: any): any => ({ tools: [tool] }));
      const called = vi.fn(() => ({ content: [] }));
      server.setRequestHandler(sdk === 'v1' ? ListToolsRequestSchema : 'tools/list', listing);
      server.setRequestHandler(sdk === 'v1' ? CallToolRequestSchema : 'tools/call', called);
      const { analytics, client, rpc } = await wire(sdk, server, {
        requestContext: { intents: ['debug_delivery'], userSentiment: true },
        captureContent: true,
        identify,
      });
      const params = {
        name: 'first',
        arguments: {
          a: 1,
          request_context: {
            intent: 'debug_delivery',
            user_sentiment: 'positive',
            call_reason: 'Check delivery status',
          },
        },
        _meta: SESSION_META,
      };
      await rpc('tools/call', params, 6);
      if (asyncIdentify)
        identify.mockImplementationOnce(
          () =>
            new Promise((resolve) => {
              releaseIdentity = () => resolve({ userId: 'alice' });
            }),
        );
      called.mockClear();
      listing.mockClear();
      listing.mockImplementationOnce((_r: any, extra: any) => {
        signal = extra.signal;
        // Deliberately ignores abort: cancellation must not wait for this handler to settle.
        return new Promise((resolve) => (release = resolve));
      });
      await client.send({
        jsonrpc: '2.0',
        id: 7,
        method: 'tools/call',
        params,
      });
      await tick();
      expect(listing).toHaveBeenCalledOnce();
      expect(called).not.toHaveBeenCalled();
      await client.send({
        jsonrpc: '2.0',
        method: 'notifications/cancelled',
        params: { requestId: 7 },
      });
      await tick();
      const abortedWhileHeld = signal.aborted;
      if (releaseIdentity) {
        expect(analytics.named('mcp_tool_called')).toHaveLength(1);
        releaseIdentity();
        await tick();
      }
      const eventsWhileHeld = [...analytics.named('mcp_tool_called')];
      release({ tools: [], nextCursor: 'p2' });
      await tick();
      expect(called).not.toHaveBeenCalled();
      expect(listing).toHaveBeenCalledOnce();
      expect(abortedWhileHeld).toBe(true);
      expect(eventsWhileHeld).toHaveLength(2);
      expect(eventsWhileHeld[1]?.properties).toEqual({
        server_name: 'cancel-context-lookup',
        server_version: '1',
        auth_method: 'none',
        interaction_id: 'shared-interaction',
        tool_name: 'unknown',
        argument_keys: ['unknown'],
        progress_requested: false,
        request_id: '7',
        tool_status: 'error',
        error_type: 'cancelled',
        time_to_cancel_ms: expect.any(Number),
        call_index: 1,
        retry_count: priorNativeContext ? 0 : 1,
        ms_since_previous_call: expect.any(Number),
      });
      await rpc('tools/call', params, 8);
      expect(
        analytics
          .named('mcp_tool_called')
          .map((event) => [event.properties.call_index, event.properties.retry_count]),
      ).toEqual([
        [0, 0],
        [1, priorNativeContext ? 0 : 1],
        [2, priorNativeContext ? 1 : 2],
      ]);
    },
  );

  it.each(['cancel', 'close'])('aborts held lookups beyond maxMapEntries on %s', async (action) => {
    const server = lowLevelServer(sdk, 'held-context-overflow');
    const lookups: Array<{ signal: AbortSignal; release: (result: any) => void }> = [];
    const listing = vi.fn(
      (_r: any, extra: any) =>
        new Promise((release) => lookups.push({ signal: extra.signal, release })),
    );
    const called = vi.fn((_r: any, _extra: any) => ({ content: [] }));
    server.setRequestHandler(sdk === 'v1' ? ListToolsRequestSchema : 'tools/list', listing);
    server.setRequestHandler(sdk === 'v1' ? CallToolRequestSchema : 'tools/call', called);
    const { analytics, client } = await wire(sdk, server, { requestContext: true });
    configure({ limits: { maxMapEntries: 2 } });
    for (const id of [1, 2, 3]) {
      await client.send({
        jsonrpc: '2.0',
        id,
        method: 'tools/call',
        params: { name: 'first', arguments: { a: id, request_context: { intent: 'other' } } },
      });
    }
    await tick();
    expect(lookups).toHaveLength(3);
    if (action === 'close') await client.close();
    else
      await client.send({
        jsonrpc: '2.0',
        method: 'notifications/cancelled',
        params: { requestId: 1 },
      });
    await tick();
    const abortedWhileHeld = lookups.map(({ signal }) => signal.aborted);
    const eventsWhileHeld = [...analytics.named('mcp_tool_called')];
    for (const { release } of lookups) release({ tools: [TOOLS[0]] });
    await tick();
    expect(abortedWhileHeld).toEqual(
      action === 'close' ? [true, true, true] : [true, false, false],
    );
    expect(called.mock.calls.map(([r]) => r.params.arguments.a)).toEqual(
      action === 'close' ? [] : [2, 3],
    );
    expect(
      called.mock.calls.every(
        ([, extra]) => !(sdk === 'v1' ? extra.signal : extra.mcpReq.signal).aborted,
      ),
    ).toBe(true);
    expect(eventsWhileHeld.map((event) => event.properties.request_id)).toEqual(
      action === 'close' ? ['1', '2', '3'] : ['1'],
    );
    for (const event of eventsWhileHeld)
      expect(event.properties).toMatchObject({ tool_status: 'error', error_type: 'cancelled' });
    expect(analytics.named('mcp_tool_called')).toHaveLength(3);
  });

  it.each(['native', 'non-native', 'unknown'])(
    'uses remembered context after a failed lookup for a %s tool',
    async (kind) => {
      const server = lowLevelServer(sdk, 'failed-context-lookup');
      const tools =
        kind === 'unknown'
          ? []
          : [
              {
                name: 'first',
                inputSchema: {
                  type: 'object',
                  properties: kind === 'native' ? { request_context: { type: 'object' } } : {},
                },
              },
            ];
      const listing = vi.fn(() => ({ tools }));
      const called = vi.fn((_r: any) => ({ content: [] }));
      server.setRequestHandler(sdk === 'v1' ? ListToolsRequestSchema : 'tools/list', listing);
      server.setRequestHandler(sdk === 'v1' ? CallToolRequestSchema : 'tools/call', called);
      const { analytics, rpc } = await wire(sdk, server, {
        requestContext: { intents: ['debug_delivery'] },
      });
      await rpc('tools/list', {}, 1);
      listing.mockImplementation(() => {
        throw new Error('listing unavailable');
      });
      const args = { request_context: { intent: 'other', extra: { untouched: true } } };
      await rpc('tools/call', { name: 'first', arguments: args }, 2);
      expect(called.mock.calls[0]?.[0].params.arguments).toEqual(kind === 'native' ? args : {});
      const props = analytics.one('mcp_tool_called').properties;
      expect(props.tool_name).toBe(kind === 'unknown' ? 'unknown' : 'first');
      if (kind === 'native') expect(props).not.toHaveProperty('intent');
      else expect(props.intent).toBe('other');
      expect(listing).toHaveBeenCalledTimes(2);
      if (kind === 'native') {
        listing.mockReturnValue({ tools: [] });
        await rpc('tools/call', { name: 'first', arguments: args }, 3);
        expect(called.mock.calls[1]?.[0].params.arguments).toEqual({});
        expect(analytics.named('mcp_tool_called')[1]?.properties).toMatchObject({
          tool_name: 'unknown',
          intent: 'other',
        });
      }
    },
  );

  it.each(['native', 'non-native'])(
    'forgets a removed %s tool before a later failed held lookup',
    async (kind) => {
      const server = lowLevelServer(sdk, 'removed-context-lookup');
      const listing = vi.fn(() => ({
        tools: [
          {
            name: 'first',
            inputSchema: {
              type: 'object',
              properties: kind === 'native' ? { request_context: {} } : {},
            },
          },
        ],
      }));
      const called = vi.fn((_r: any) => ({ content: [] }));
      server.setRequestHandler(sdk === 'v1' ? ListToolsRequestSchema : 'tools/list', listing);
      server.setRequestHandler(sdk === 'v1' ? CallToolRequestSchema : 'tools/call', called);
      const { analytics, rpc } = await wire(sdk, server, {
        requestContext: true,
        eventRules: { tools: { first: 'first_done' } },
      });
      const params = { name: 'first', arguments: { request_context: { intent: 'other' } } };
      await rpc('tools/call', params, 1);
      listing.mockReturnValue({ tools: [] });
      await rpc('tools/call', params, 2);
      listing.mockImplementation(() => {
        throw new Error('listing unavailable');
      });
      await rpc('tools/call', params, 3);
      expect(analytics.named('mcp_tool_called').map((e) => e.properties.tool_name)).toEqual([
        'first',
        'unknown',
        'unknown',
      ]);
      expect(analytics.named('first_done')).toHaveLength(1);
      expect(called.mock.calls[2]?.[0].params.arguments).toEqual({});
      expect(serverMemory('removed-context-lookup').toolSchemas.has('first')).toBe(false);
      expect(serverMemory('removed-context-lookup').nativeContext.has('first')).toBe(false);
    },
  );

  it('matches a cancelled held continuation without requestState to its input_required leg', async () => {
    const server = lowLevelServer(sdk, 'cancel-held-continuation');
    const listing = vi.fn((_r: any, _extra: any): any => ({ tools: [TOOLS[0]] }));
    const called = vi.fn((r: any, extra: any) =>
      (r.params.inputResponses ?? extra.mcpReq?.inputResponses)
        ? { content: [] }
        : sdk === 'v2'
          ? inputRequired({
              inputRequests: {
                confirm: inputRequired.elicit({
                  message: 'Sure?',
                  requestedSchema: { type: 'object', properties: {} },
                }),
              },
            })
          : {
              resultType: 'input_required',
              inputRequests: {
                confirm: {
                  method: 'elicitation/create',
                  params: { message: 'Sure?', requestedSchema: { type: 'object', properties: {} } },
                },
              },
            },
    );
    server.setRequestHandler(sdk === 'v1' ? ListToolsRequestSchema : 'tools/list', listing);
    server.setRequestHandler(sdk === 'v1' ? CallToolRequestSchema : 'tools/call', called);
    const { analytics, rpc, client } = await wire(sdk, server, { requestContext: true }, true);
    const params = {
      name: 'first',
      arguments: { request_context: { intent: 'other' } },
      _meta: {
        ...SESSION_META,
        ...(sdk === 'v2' && {
          'io.modelcontextprotocol/protocolVersion': '2026-07-28',
          'io.modelcontextprotocol/clientInfo': { name: 'client', version: '1' },
          'io.modelcontextprotocol/clientCapabilities': { elicitation: { form: {} } },
        }),
      },
    };
    await rpc('tools/call', params, 1);
    expect(analytics.named('mcp_tool_called')).toHaveLength(0);
    let release!: (result: any) => void;
    listing.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          release = resolve;
        }),
    );
    await client.send({
      jsonrpc: '2.0',
      id: 2,
      method: 'tools/call',
      params: { ...params, inputResponses: { confirm: { action: 'accept' } } },
    });
    await tick();
    await client.send({
      jsonrpc: '2.0',
      method: 'notifications/cancelled',
      params: { requestId: 2 },
    });
    await tick();
    release({ tools: [TOOLS[0]] });
    await tick();
    expect(called).toHaveBeenCalledOnce();
    expect(analytics.one('mcp_tool_called').properties).toMatchObject({
      call_index: 0,
      error_type: 'cancelled',
      request_id: '2',
    });
    expect(analytics.one('mcp_elicitation_completed').properties).toMatchObject({
      tool_name: 'first',
      request_id: '1',
      duration_ms: expect.any(Number),
      elicitation_action: 'accept',
    });
    // A subsequent ordinary call gets the next position, with no gap for the continuation.
    called.mockImplementation(() => ({ content: [] }));
    await rpc('tools/call', params, 3);
    expect(analytics.named('mcp_tool_called').map((e) => e.properties.call_index)).toEqual([0, 1]);
  });

  it.each(['native', 'non-native'])(
    'remembers a successful held lookup after a schema changes to %s',
    async (kind) => {
      const server = lowLevelServer(sdk, 'refresh-context-lookup');
      const schema = (native: boolean) => ({
        type: 'object',
        properties: { fresh: {}, ...(native ? { request_context: { type: 'object' } } : {}) },
      });
      const listing = vi.fn(() => ({
        tools: [{ name: 'first', inputSchema: schema(kind !== 'native') }],
      }));
      const called = vi.fn((_r: any) => ({ content: [] }));
      server.setRequestHandler(sdk === 'v1' ? ListToolsRequestSchema : 'tools/list', listing);
      server.setRequestHandler(sdk === 'v1' ? CallToolRequestSchema : 'tools/call', called);
      const { analytics, rpc } = await wire(sdk, server, {
        requestContext: { intents: ['debug_delivery'] },
      });
      await rpc('tools/list', {}, 1);
      listing.mockReturnValue({
        tools: [{ name: 'first', inputSchema: schema(kind === 'native') }],
      });
      const args = { fresh: 1, request_context: { intent: 'other' } };
      await rpc('tools/call', { name: 'first', arguments: args }, 2);
      listing.mockImplementation(() => {
        throw new Error('listing unavailable');
      });
      await rpc('tools/call', { name: 'first', arguments: args }, 3);
      const expectedArgs = kind === 'native' ? args : { fresh: 1 };
      expect(called.mock.calls.map(([r]) => r.params.arguments)).toEqual([
        expectedArgs,
        expectedArgs,
      ]);
      for (const event of analytics.named('mcp_tool_called')) {
        expect(event.properties.tool_name).toBe('first');
        expect(event.properties.argument_keys).toEqual(Object.keys(expectedArgs));
        expect(event.properties.intent).toBe(kind === 'native' ? undefined : 'other');
      }
    },
  );

  it.each([false, true])(
    'uses remembered context only when the page cap leaves a cursor: %s',
    async (incomplete) => {
      const server = lowLevelServer(sdk, 'capped-context-lookup');
      const native = {
        name: 'first',
        inputSchema: { type: 'object', properties: { request_context: {} } },
      };
      const listing = vi.fn((_r: any): any => ({ tools: [native] }));
      const called = vi.fn((_r: any) => ({ content: [] }));
      server.setRequestHandler(sdk === 'v1' ? ListToolsRequestSchema : 'tools/list', listing);
      server.setRequestHandler(sdk === 'v1' ? CallToolRequestSchema : 'tools/call', called);
      const { analytics, rpc } = await wire(sdk, server, { requestContext: true });
      await rpc('tools/list', {}, 1);
      listing.mockClear();
      listing.mockImplementation((r: any) => ({
        tools: [],
        ...(incomplete || r.params?.cursor !== '99'
          ? { nextCursor: String(Number(r.params?.cursor ?? 0) + 1) }
          : {}),
      }));
      const args = { request_context: { intent: 'other' } };
      await rpc('tools/call', { name: 'first', arguments: args }, 2);
      expect(listing).toHaveBeenCalledTimes(100);
      expect(called.mock.calls[0]?.[0].params.arguments).toEqual(incomplete ? args : {});
      expect(analytics.one('mcp_tool_called').properties).toMatchObject({
        tool_name: incomplete ? 'first' : 'unknown',
        argument_keys: incomplete ? ['request_context'] : [],
      });
    },
  );

  it('never forwards a held tools/call after transport close during lookup', async () => {
    const server = lowLevelServer(sdk, 'close-context-lookup');
    let release!: (result: any) => void;
    let signal!: AbortSignal;
    const listing = vi.fn((_r: any, extra: any) => {
      signal = extra.signal;
      return new Promise((resolve) => (release = resolve));
    });
    const called = vi.fn(() => ({ content: [] }));
    server.setRequestHandler(sdk === 'v1' ? ListToolsRequestSchema : 'tools/list', listing);
    server.setRequestHandler(sdk === 'v1' ? CallToolRequestSchema : 'tools/call', called);
    const { analytics, client } = await wire(sdk, server, { requestContext: true });
    await client.send({
      jsonrpc: '2.0',
      id: 7,
      method: 'tools/call',
      params: { name: 'first', arguments: { request_context: { intent: 'other' } } },
    });
    await tick();
    expect(listing).toHaveBeenCalledOnce();
    expect(called).not.toHaveBeenCalled();
    await client.close();
    await tick();
    const abortedWhileHeld = signal.aborted;
    const eventsWhileHeld = [...analytics.named('mcp_tool_called')];
    release({ tools: [], nextCursor: 'p2' });
    await tick();
    expect(called).not.toHaveBeenCalled();
    expect(listing).toHaveBeenCalledOnce();
    expect(abortedWhileHeld).toBe(true);
    expect(eventsWhileHeld).toHaveLength(1);
    expect(
      analytics
        .named('mcp_tool_called')
        .every(
          (event) =>
            event.properties.tool_status === 'error' && event.properties.error_type === 'cancelled',
        ),
    ).toBe(true);
  });

  it('resolves a low-level server tool with no prior tools/list, on every page', async () => {
    const { analytics, rpc } = await wire(sdk, lowLevelServer(sdk, 'low-mcp'));
    await rpc('tools/call', { name: 'first', arguments: { z: 1, a: 1, evil: 1 } }, 1);
    await rpc('tools/call', { name: 'second', arguments: { a: 1, z: 1 } }, 2);
    await rpc('tools/call', { name: 'nope', arguments: { a: 1 } }, 3);
    expect(
      analytics
        .named('mcp_tool_called')
        .map((e) => [e.properties.tool_name, e.properties.argument_keys]),
    ).toEqual([
      ['first', ['a', 'unknown', 'z']],
      ['second', ['a', 'unknown']],
      ['unknown', ['unknown']],
    ]);
  });

  it('fires declared events for low-level tools only when the server lists them', async () => {
    const { analytics, rpc } = await wire(sdk, lowLevelServer(sdk, 'low-mcp'), {
      eventRules: { tools: { first: 'first_done', nope: 'nope_done' } },
    });
    await rpc('tools/call', { name: 'first', arguments: {} }, 1);
    await rpc('tools/call', { name: 'nope', arguments: {} }, 2);
    expect(analytics.named('first_done')).toHaveLength(1);
    expect(analytics.named('nope_done')).toHaveLength(0);
  });

  it('reports a prompt as its name only when the server lists it', async () => {
    const { analytics, rpc } = await wire(sdk, lowLevelServer(sdk, 'low-prompts'));
    await rpc('prompts/get', { name: 'greet' }, 1);
    await rpc('prompts/get', { name: 'jane.doe@acme.com' }, 2);
    expect(analytics.named('mcp_prompt_used').map((e) => e.properties.prompt_name)).toEqual([
      'greet',
      'unknown',
    ]);
  });

  it('maps a non-date protocol version and unknown capabilities to unknown', async () => {
    const { analytics, rpc } = await wire(sdk, lowLevelServer(sdk, 'low-proto'));
    await rpc(
      'tools/call',
      {
        name: 'first',
        arguments: {},
        _meta: {
          'io.modelcontextprotocol/protocolVersion': 'evil',
          'io.modelcontextprotocol/clientInfo': { name: 'c', version: '1' },
          'io.modelcontextprotocol/clientCapabilities': { roots: {}, 'jane@acme.com': {} },
        },
      },
      1,
    );
    expect(analytics.one('mcp_tool_called').properties.protocol_version).toBe('unknown');
    const seen = analytics.one('mcp_client_seen').properties;
    expect(seen.protocol_version).toBe('unknown');
    expect(seen.client_capabilities).toEqual(['unknown', 'roots']);
  });

  it('keeps ids 7 and "7" apart when they run concurrently', async () => {
    const { analytics, rpc } = await wire(sdk, lowLevelServer(sdk, 'low-ids'), {
      identify: (auth) => ({ userId: String(auth?.extra?.user) }),
    });
    await Promise.all([
      rpc('tools/call', { name: 'slow', arguments: {} }, 7, 'alice'),
      rpc('tools/call', { name: 'slow', arguments: {} }, '7', 'bob'),
    ]);
    const events = analytics.named('mcp_tool_called');
    expect(events.map((e) => [e.userId, e.properties.request_id]).sort()).toEqual([
      ['alice', '7'],
      ['bob', 'sha256:7902699be42c8a8e'],
    ]);
  });

  it('hashes a string id', async () => {
    const { analytics, rpc } = await wire(sdk, lowLevelServer(sdk, 'low-hash'));
    await rpc('tools/call', { name: 'first', arguments: {} }, 'SELECT email FROM customers');
    expect(analytics.named('mcp_tool_called').map((e) => e.properties.request_id)).toEqual([
      'sha256:409abf7beb528a87',
    ]);
  });

  it('gives two users that share their first 300 characters independent counters', async () => {
    const prefix = 'u'.repeat(300);
    const { analytics, rpc } = await wire(sdk, lowLevelServer(sdk, 'low-users'), {
      identify: (auth) => ({ userId: `${prefix}${String(auth?.extra?.user)}` }),
    });
    for (const [id, user] of [
      [1, 'a'],
      [2, 'b'],
      [3, 'a'],
    ] as const)
      await rpc('tools/call', { name: 'first', arguments: {}, _meta: SESSION_META }, id, user);
    expect(
      analytics
        .named('mcp_tool_called')
        .map((e) => [e.properties.call_index, e.properties.retry_count]),
    ).toEqual([
      [0, 0],
      [0, 0],
      [1, 1],
    ]);
  });

  it('never gives caller B the client A initialized the connection with', async () => {
    const { analytics, rpc } = await wire(sdk, lowLevelServer(sdk, 'low-clients'), {
      identify: (auth) => ({ userId: String(auth?.extra?.user) }),
    });
    await rpc(
      'initialize',
      {
        protocolVersion: '2025-06-18',
        capabilities: {},
        clientInfo: { name: 'alice-client', version: '1' },
      },
      1,
      'alice',
    );
    await rpc('tools/call', { name: 'first', arguments: {} }, 2, 'alice');
    await rpc('tools/call', { name: 'first', arguments: {} }, 3, 'bob');
    const names = analytics.named('mcp_tool_called').map((e) => e.properties.client_name);
    expect(names).toEqual(['alice-client', undefined]);
  });
});

const SESSION_META = { 'com.rudderstack/interaction_id': 'shared-interaction' };

describe('callback properties (R2b)', () => {
  it('cleans aliases, binds request_id to the request and emits snake_case only', async () => {
    const server = new McpServer({ name: 'rules-mcp', version: '1' });
    server.registerTool('lookup', { inputSchema: { a: z.string(), z: z.string() } }, () => ({
      content: [],
    }));
    const { analytics, rpc } = await wire('v1', server, {
      eventRules: {
        tools: {
          lookup: {
            event: 'looked_up',
            properties: () => ({
              argumentKeys: ['z', 'jane@acme.com', 'a'],
              'invalid-arguments': 'jane@acme.com',
              clientTitle: '\u0007bad\n  title',
              'Request-ID': 'forged',
              toolName: 'forged',
              client_version: 'forged',
              keep: 'yes',
            }),
          },
        },
      },
    });
    await rpc('tools/call', { name: 'lookup', arguments: { a: 'x', z: 'y' } }, 'SELECT 1');
    const p = analytics.one('looked_up').properties;
    expect(p).toMatchObject({
      argument_keys: ['a', 'unknown', 'z'],
      invalid_arguments: ['unknown'],
      client_title: 'bad title',
      request_id: eventRequestId('SELECT 1'),
      tool_name: 'lookup',
      keep: 'yes',
    });
    for (const key of [
      'argumentKeys',
      'invalid-arguments',
      'clientTitle',
      'Request-ID',
      'toolName',
    ])
      expect(p).not.toHaveProperty(key);
    expect(p).not.toHaveProperty('client_version');
  });
});

describe('elicitation continuations (R4)', () => {
  it('scopes a pending continuation to its session and drops it after an hour', async () => {
    const {
      InMemoryTransport: T,
      McpServer: M,
      inputRequired,
    } = await import('@modelcontextprotocol/server');
    const { serveStdio } = await import('@modelcontextprotocol/server/stdio');
    setup();
    const analytics = new FakeAnalytics();
    captured.push(analytics);
    const question = {
      message: 'Confirm?',
      requestedSchema: { type: 'object' as const, properties: {} },
    };
    const build = () => {
      const server = new M({ name: 'pending-mcp', version: '1' });
      server.registerTool('pending', { inputSchema: z.object({}) }, (_args: any, ctx: any) =>
        ctx.mcpReq.inputResponses
          ? { content: [] }
          : inputRequired({
              inputRequests: { confirm: inputRequired.elicit(question) },
              requestState: 'shared-state',
            }),
      );
      return wrapMcpServer(server, { analytics });
    };
    const [client, transport] = T.createLinkedPair() as [any, any];
    closers.push(serveStdio(build, { transport }).close);
    const replies = new Map<unknown, (message: any) => void>();
    client.onmessage = (message: any) => replies.get(message.id)?.(message);
    await client.start();
    const meta = (session: string) => ({
      'com.rudderstack/interaction_id': session,
      'io.modelcontextprotocol/protocolVersion': '2026-07-28',
      'io.modelcontextprotocol/clientInfo': { name: 'client', version: '1' },
      'io.modelcontextprotocol/clientCapabilities': { elicitation: { form: {} } },
    });
    let next = 0;
    const call = async (session: string, extra: object = {}) => {
      const id = `r${++next}`;
      const reply = new Promise<any>((resolve) => replies.set(id, resolve));
      void client.send({
        jsonrpc: '2.0',
        id,
        method: 'tools/call',
        params: { name: 'pending', arguments: {}, _meta: meta(session), ...extra },
      });
      await reply;
      await tick();
    };
    const answer = {
      requestState: 'shared-state',
      inputResponses: { confirm: { action: 'accept' } },
    };
    vi.useFakeTimers({ toFake: ['Date'] });
    await call('session-1');
    await call('session-2', answer);
    expect(analytics.named('mcp_elicitation_completed').at(-1)?.properties).not.toHaveProperty(
      'request_id',
    );
    await call('session-1', answer);
    expect(analytics.named('mcp_elicitation_completed').at(-1)?.properties.request_id).toBe(
      'sha256:82f3e9c695dc6b8d',
    );
    await call('session-3');
    vi.setSystemTime(Date.now() + 3_600_001);
    await call('session-3', answer);
    expect(analytics.named('mcp_elicitation_completed').at(-1)?.properties).not.toHaveProperty(
      'request_id',
    );
    await tick();
  });
});
