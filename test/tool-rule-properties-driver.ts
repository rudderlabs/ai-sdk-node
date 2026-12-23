/* eslint-disable @typescript-eslint/no-explicit-any, @typescript-eslint/no-deprecated -- shared fixture descriptors and both MCP SDK lines */
import { readFileSync } from 'node:fs';
import { PassThrough } from 'node:stream';
import { expect } from 'vitest';
import { Server as Server1 } from '@modelcontextprotocol/sdk/server/index.js';
import { SSEServerTransport } from '@modelcontextprotocol/sdk/server/sse.js';
import { StdioServerTransport as Stdio1 } from '@modelcontextprotocol/sdk/server/stdio.js';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import { WebStandardStreamableHTTPServerTransport as Http1 } from '@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js';
import { InMemoryTransport as Memory1 } from '@modelcontextprotocol/sdk/inMemory.js';
import { CallToolRequestSchema, ListToolsRequestSchema } from '@modelcontextprotocol/sdk/types.js';
import {
  Server as Server2,
  InMemoryTransport as Memory2,
  WebStandardStreamableHTTPServerTransport as Http2,
} from '@modelcontextprotocol/server';
import { serveStdio, StdioServerTransport as Stdio2 } from '@modelcontextprotocol/server/stdio';
import { aiInteraction } from '../src/index.ts';
import { wrapMcpServer } from '../src/mcp/index.ts';
import { resetMcpMemory } from '../src/mcp/memory.ts';
import { setup, type FakeAnalytics } from './helpers.ts';

export const CANARY = 'PRIVATE_CANARY';

export interface ToolRuleCase {
  id: string;
  group: string;
  title: string;
  applies_to: string[];
  config: { capture_content?: boolean };
  setup: any;
  expect: { properties: Record<string, unknown> };
}

export const toolRuleFixture: { version: string; cases: ToolRuleCase[] } = JSON.parse(
  readFileSync(new URL('../spec/fixtures/tool-rule-properties-v0.1.json', import.meta.url), 'utf8'),
);

const KNOWN_CASE_IDS = new Set([
  'A1-delete-nested-key',
  'A2-two-properties-share-a-report',
  'A3-result-is-the-arguments-object',
  'A5-rule-built-object',
  'A7-refilled-list',
  'A8-changed-scalar-and-replaced-child',
  'A9-masked-nested-value',
  'B1-marker-deleted-map',
  'B1-marker-deleted-list-item',
  'B2-marker-added-data-replaced',
  'B4-list-item-removed',
  'S1-fits-after-deletions',
  'M1-deleted-key-through-handler',
  'M1-deleted-key-through-result',
  'M2-middleware-replaced-object',
  'M4-masked-field-through-handler',
  'M4-masked-field-through-result',
  'M5-dropped-list-item',
  'M6-replaced-list-item',
  'M7-under-dropped-item',
  'M7-under-item-replaced-by-string',
  'M7-under-removed-key',
  'M8-first-item-removed',
  'M9-bytes-first-list',
  'M10-rule-masks-handler-field',
  'M10-rule-masks-result-field',
  'M11-rule-change-keeps-middleware-mask',
  'M12-unchanged-handler-list',
  'M20-middleware-added-key',
  'M21-reordered-list-keeps-rule-deletion',
  'M22-masked-scalar-copied-out',
]);

export function assertToolRuleCaseKnown(c: ToolRuleCase): void {
  if (!KNOWN_CASE_IDS.has(c.id)) throw Error(`Unknown applicable case id: ${c.id}`);
}

/** A fresh value for a fixture descriptor. */
function materialize(desc: any): any {
  if (Array.isArray(desc)) return desc.map(materialize);
  if (desc === null || typeof desc !== 'object') return desc;
  if ('$bytes' in desc) return Buffer.from(desc.$bytes, 'base64');
  if ('$string' in desc) return String(desc.$string.repeat).repeat(desc.$string.count);
  return Object.fromEntries(Object.entries(desc).map(([key, value]) => [key, materialize(value)]));
}

type Roots = Record<'arguments' | 'result' | 'handler', any>;

function ref(path: string, roots: Roots): any {
  const [root, ...segments] = path.split('.');
  if (!Object.hasOwn(roots, root!)) throw Error(`Unknown reference root: ${path}`);
  return segments.reduce((value, segment) => value[segment], roots[root as keyof Roots]);
}

/** The rule's `properties` callback: applies the edits to its live inputs, then returns. */
function ruleProperties(s: any, roots: Roots): Record<string, unknown> {
  for (const edit of s.edits) {
    const target = ref(edit.ref, roots);
    if (edit.op === 'delete') Reflect.deleteProperty(target, edit.key);
    else if (edit.op === 'set') target[edit.key] = materialize(edit.value);
    else if (edit.op === 'remove_index') target.splice(edit.index, 1);
    else if (edit.op === 'replace_items')
      materialize(edit.value).forEach((item: unknown, index: number) => (target[index] = item));
    else throw Error(`Unknown edit: ${edit.op}`);
  }
  return Object.fromEntries(
    Object.entries<any>(s.returns).map(([key, value]) => {
      if (value !== null && typeof value === 'object' && '$ref' in value)
        return [key, ref(value.$ref, roots)];
      if (value !== null && typeof value === 'object' && '$copy' in value) {
        const copy = { ...ref(value.$copy, roots) };
        for (const without of value.without) Reflect.deleteProperty(copy, without);
        return [key, copy];
      }
      return [key, materialize(value)];
    }),
  );
}

export type Transport =
  | 'stdio'
  | 'stdio-channel'
  | 'http-sse'
  | 'http-json'
  | 'http-batch'
  | 'http-store'
  | 'node-http-sse'
  | 'node-http-json'
  | 'legacy-sse'
  | 'memory'
  | 'custom';

export const observedTransports = (v2: boolean): Transport[] => [
  'stdio',
  'http-sse',
  'http-json',
  'http-batch',
  'http-store',
  'memory',
  ...(v2
    ? (['stdio-channel'] as const)
    : (['legacy-sse', 'node-http-sse', 'node-http-json'] as const)),
];

export interface McpCall {
  v2: boolean;
  transport: Transport;
  capture: boolean;
  spans?: boolean;
  /** The tool handler's whole result. */
  handler: () => any;
  rawResponse?: boolean;
  /** App send middleware: the result the client receives in place of the handler's. */
  deliver?: (result: any) => any;
  /** Runs in the middleware after `deliver`, while the write waits. */
  whileWriteWaits?: () => unknown;
  onMemoryReceive?: (result: unknown) => void;
  when?: (args: any, result: any) => boolean;
  properties?: (args: any, result: any) => any;
  /**
   * Holds the rule until the write has settled (an identity that resolves late). Otherwise the rule
   * runs before the write, as it does once the tool's name is known.
   */
  ruleAfterWrite?: boolean;
  memoryWithoutReceiver?: boolean;
}

/** A server-side transport plus the JSON-RPC messages its client received. */
function connection(
  kind: Transport,
  v2: boolean,
  memoryWithoutReceiver = false,
  onMemoryReceive?: (result: unknown) => void,
): { transport: any; received: () => any[] } {
  const messages: any[] = [];
  let wire = '';
  const parsed = (): any[] =>
    wire.split('\n').flatMap((line) => {
      const json = line.startsWith('data: ') ? line.slice(6) : line;
      return json.startsWith('{') || json.startsWith('[') ? [JSON.parse(json)].flat() : [];
    });
  if (kind === 'custom')
    return {
      // No write the SDK can observe.
      transport: {
        _stdout: {},
        start: async () => {},
        close: async () => {},
        send: async (message: any) => void messages.push(message),
      },
      received: () => messages,
    };
  if (kind === 'memory') {
    const [client, server]: any[] = v2 ? Memory2.createLinkedPair() : Memory1.createLinkedPair();
    if (!memoryWithoutReceiver)
      client.onmessage = (message: any) => {
        messages.push(message);
        if (message.id === 1) onMemoryReceive?.(message.result);
      };
    return { transport: server, received: () => messages };
  }
  if (kind === 'stdio' || kind === 'stdio-channel' || kind === 'legacy-sse') {
    const output = new PassThrough();
    output.on('data', (chunk) => (wire += String(chunk)));
    if (kind === 'legacy-sse')
      return {
        transport: new SSEServerTransport(
          '/messages',
          Object.assign(output, { writeHead() {} }) as any,
        ),
        received: parsed,
      };
    return { transport: new (v2 ? Stdio2 : Stdio1)(new PassThrough(), output), received: parsed };
  }
  const HttpTransport = kind.startsWith('node-')
    ? StreamableHTTPServerTransport
    : v2
      ? Http2
      : Http1;
  const transport: any = new HttpTransport({
    enableJsonResponse: kind.endsWith('-json') || kind === 'http-batch',
    ...(kind === 'http-store' && {
      eventStore: { replayEventsAfter: async () => 's', storeEvent: async () => 'event' },
    }),
  });
  const wireTransport = transport._webStandardTransport ?? transport;
  wireTransport._requestToStreamMapping.set(1, 's');
  if (kind === 'http-batch') wireTransport._requestToStreamMapping.set(2, 's');
  wireTransport._streamMapping.set('s', {
    controller: {
      enqueue: (chunk: Uint8Array) => (wire += new TextDecoder().decode(chunk)),
    },
    encoder: new TextEncoder(),
    cleanup() {},
    resolveJson: (response: Response) => void response.text().then((text) => (wire += text)),
  });
  return { transport, received: parsed };
}

/** One `lookup` tool call through a wrapped low-level server, with the `looked_up` rule installed. */
export async function mcpToolCall(call: McpCall): Promise<{
  a: FakeAnalytics;
  /** The `tools/call` result the client received. */
  received: any;
  /** The rule event's properties; undefined when it was not sent. */
  properties: Record<string, unknown> | undefined;
}> {
  const captureContent =
    call.spans === undefined ? call.capture : { default: call.capture, spans: call.spans };
  const a = setup({ captureContent });
  const Server: any = call.v2 ? Server2 : Server1;
  const server = new Server({ name: 'fixture', version: '1' }, { capabilities: { tools: {} } });
  server.setRequestHandler(call.v2 ? 'tools/list' : ListToolsRequestSchema, () => ({
    tools: [{ name: 'lookup', inputSchema: { type: 'object' } }],
  }));
  server.setRequestHandler(call.v2 ? 'tools/call' : CallToolRequestSchema, async () => {
    // A low-level server's name lookup settles first, so the rule runs as the response is sent.
    await new Promise((resolve) => setImmediate(resolve));
    if (call.rawResponse) {
      await server.transport.send({ jsonrpc: '2.0', id: 1, result: call.handler() });
      return new Promise(() => {});
    }
    return call.handler();
  });
  let identified!: () => void;
  const identity = new Promise<void>((resolve) => (identified = resolve));
  wrapMcpServer(server, {
    analytics: a,
    captureContent,
    ...(call.ruleAfterWrite && { identify: () => identity.then(() => ({ userId: 'u' })) }),
    eventRules: {
      tools: { lookup: { event: 'looked_up', when: call.when, properties: call.properties } },
    },
  });
  const { transport, received } = connection(
    call.transport,
    call.v2,
    call.memoryWithoutReceiver,
    call.onMemoryReceive,
  );
  // App send middleware, installed before connect so the SDK's hook sits above it.
  const send = transport.send.bind(transport);
  transport.send = async (message: any, options: any) => {
    if (message.id !== 1 || !message.result) return send(message, options);
    const delivered = call.deliver ? { ...message, result: call.deliver(message.result) } : message;
    await call.whileWriteWaits?.();
    try {
      if (call.transport === 'http-batch') {
        const sent = send(delivered, options);
        await send({ jsonrpc: '2.0', id: 2, result: {} });
        return await sent;
      }
      return await send(delivered, options);
    } finally {
      setTimeout(identified, 5);
    }
  };
  let stdio: ReturnType<typeof serveStdio> | undefined;
  try {
    if (call.transport === 'stdio-channel') {
      stdio = serveStdio(() => server, { transport });
      await new Promise((resolve) => setImmediate(resolve));
      transport.onmessage({
        jsonrpc: '2.0',
        id: 0,
        method: 'initialize',
        params: {
          protocolVersion: '2025-11-25',
          capabilities: {},
          clientInfo: { name: 'fixture', version: '1' },
        },
      });
      await new Promise((resolve) => setImmediate(resolve));
    } else await server.connect(transport);
    transport.onmessage({
      jsonrpc: '2.0',
      id: 1,
      method: 'tools/call',
      params: { name: 'lookup', arguments: {} },
    });
    for (let n = 0; n < 400 && a.named('mcp_tool_called').length === 0; n++)
      await new Promise((resolve) => setTimeout(resolve, 5));
    const events = a.named('looked_up');
    expect(events.length).toBeLessThanOrEqual(1);
    return {
      a,
      received: received().find((message) => message.id === 1)?.result,
      properties: events[0]?.properties,
    };
  } finally {
    await stdio?.close();
    await server.close();
    resetMcpMemory();
  }
}

/** One `lookup` call through the direct tool report API, ended with its interaction. */
export async function directToolReport(report: {
  capture: boolean;
  spans?: boolean;
  args: unknown;
  result?: unknown;
  errorType?: string;
  /** Reports the result on its own, after the call. */
  separateResult?: boolean;
  beforeResult?: () => void;
  when?: (args: any, result: any) => boolean;
  properties?: (args: any, result: any) => any;
}): Promise<{ a: FakeAnalytics; properties: Record<string, unknown> | undefined }> {
  const a = setup({
    captureContent:
      report.spans === undefined
        ? report.capture
        : { default: report.capture, spans: report.spans },
    eventRules: {
      tools: { lookup: { event: 'looked_up', when: report.when, properties: report.properties } },
    },
  });
  const outcome = report.errorType
    ? { result: report.result, error: true, errorType: report.errorType }
    : report.result === undefined
      ? {}
      : { result: report.result, error: false };
  await aiInteraction({ userId: 'u' }, (interaction) => {
    interaction.recordToolCall(1, [
      { id: 't', name: 'lookup', args: report.args, ...(!report.separateResult && outcome) },
    ]);
    if (report.separateResult) {
      report.beforeResult?.();
      interaction.recordToolResult('t', outcome);
    }
  });
  const events = a.named('looked_up');
  expect(events.length).toBeLessThanOrEqual(1);
  return { a, properties: events[0]?.properties };
}

/** What a case's run must meet: the exact rule properties, and no canary anywhere. */
function check(
  c: ToolRuleCase,
  a: FakeAnalytics,
  properties: Record<string, unknown> | undefined,
): void {
  expect(properties, 'the rule event is sent').toBeDefined();
  for (const key of Object.keys(c.setup.returns)) {
    if (Object.hasOwn(c.expect.properties, key))
      expect(properties![key], key).toEqual(c.expect.properties[key]);
    else expect(properties, key).not.toHaveProperty(key);
  }
  // Spans are sent as events of the same client.
  expect(JSON.stringify(a.events)).not.toContain(CANARY);
}

export const captures = (): boolean[] => [true, false];

export async function runDirectCase(c: ToolRuleCase, capture: boolean): Promise<void> {
  assertToolRuleCaseKnown(c);
  const s = c.setup;
  const args = materialize(s.arguments);
  const { a, properties } = await directToolReport({
    capture,
    args,
    result: s.result?.$same === 'arguments' ? args : materialize(s.result),
    properties: (argument, result) =>
      ruleProperties(s, { arguments: argument, result, handler: undefined }),
  });
  check(c, a, properties);
}

export async function runMcpCase(
  c: ToolRuleCase,
  capture: boolean,
  v2: boolean,
  transport: Transport,
  ruleAfterWrite: boolean,
): Promise<void> {
  assertToolRuleCaseKnown(c);
  const s = c.setup;
  const handler = materialize(s.handler);
  const delivered = materialize(s.delivered);
  const text = (value: unknown) => [{ type: 'text', text: JSON.stringify(value) }];
  const { a, received, properties } = await mcpToolCall({
    v2,
    transport,
    capture,
    ruleAfterWrite,
    handler: () => ({ content: text(handler), structuredContent: handler }),
    deliver: (result) => ({ ...result, content: text(delivered), structuredContent: delivered }),
    properties: (argument, result) => ruleProperties(s, { arguments: argument, result, handler }),
  });
  // Setup check: the client received the middleware's result.
  expect(received?.structuredContent).toEqual(JSON.parse(JSON.stringify(delivered)));
  check(c, a, properties);
}
