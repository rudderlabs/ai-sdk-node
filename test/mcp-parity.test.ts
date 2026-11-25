import {
  InMemoryTransport as V2InMemoryTransport,
  Server as V2Server,
  McpServer as V2McpServer,
} from '@modelcontextprotocol/server';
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
import { wrapMcpServer, type WrapMcpServerOptions } from '../src/mcp/index.ts';
import { resetMcpMemory } from '../src/mcp/memory.ts';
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

async function wire(sdk: Sdk, server: any, options: WrapMcpServerOptions = {}) {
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
  await server.connect(transport);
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

  it('strips low-level native request_context until tools/list goes through the wrapper', async () => {
    const server = lowLevelServer(sdk, 'native-context');
    const native = {
      name: 'native',
      inputSchema: { type: 'object', properties: { request_context: { type: 'object' } } },
    };
    const listing = vi.fn(async () => {
      await tick();
      return { tools: [native] };
    });
    const called = vi.fn((_r: any) => ({ content: [] }));
    server.setRequestHandler(sdk === 'v1' ? ListToolsRequestSchema : 'tools/list', listing);
    server.setRequestHandler(sdk === 'v1' ? CallToolRequestSchema : 'tools/call', called);
    const { analytics, rpc } = await wire(sdk, server, {
      requestContext: { intents: ['debug_delivery'] },
      captureContent: true,
    });
    const args = {
      request_context: {
        intent: 'debug_delivery',
        user_sentiment: 'negative',
        call_reason: 'native payload',
        extra: { untouched: true },
      },
    };
    await rpc('tools/call', { name: 'native', arguments: args }, 1);
    expect(called.mock.calls[0]?.[0].params.arguments).toEqual({});
    expect(analytics.one('mcp_tool_called').properties).toMatchObject({
      argument_keys: [],
      intent: 'debug_delivery',
      user_sentiment: 'negative',
      call_reason: 'native payload',
    });

    const { result } = await rpc('tools/list', {}, 2);
    expect(result.tools).toEqual([native]);
    await rpc('tools/call', { name: 'native', arguments: args }, 3);
    expect(called.mock.calls[1]?.[0].params.arguments).toEqual(args);
    const props = analytics.named('mcp_tool_called')[1]!.properties;
    expect(props.argument_keys).toEqual(['request_context']);
    for (const key of ['intent', 'user_sentiment', 'call_reason'])
      expect(props).not.toHaveProperty(key);
  });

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

const SESSION_META = { 'com.rudderstack/interaction_id': '3f2c8a9e-5b1d-4c7a-9e2f-6a8b0c1d2e3f' };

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
    await call(`3f2c8a9e-5b1d-4c7a-9e2f-6a8b0c1d2e31`);
    await call(`3f2c8a9e-5b1d-4c7a-9e2f-6a8b0c1d2e32`, answer);
    expect(analytics.named('mcp_elicitation_completed').at(-1)?.properties).not.toHaveProperty(
      'request_id',
    );
    await call(`3f2c8a9e-5b1d-4c7a-9e2f-6a8b0c1d2e31`, answer);
    expect(analytics.named('mcp_elicitation_completed').at(-1)?.properties.request_id).toBe(
      'sha256:82f3e9c695dc6b8d',
    );
    await call(`3f2c8a9e-5b1d-4c7a-9e2f-6a8b0c1d2e33`);
    vi.setSystemTime(Date.now() + 3_600_001);
    await call(`3f2c8a9e-5b1d-4c7a-9e2f-6a8b0c1d2e33`, answer);
    expect(analytics.named('mcp_elicitation_completed').at(-1)?.properties).not.toHaveProperty(
      'request_id',
    );
    await tick();
  });
});
