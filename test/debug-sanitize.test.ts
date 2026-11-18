import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { DiagLogLevel, diag } from '@opentelemetry/api';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { CallToolRequestSchema, ListToolsRequestSchema } from '@modelcontextprotocol/sdk/types.js';
import { captureCallContent } from '../src/core/call-content.ts';
import { cookieHeader } from '../src/core/cookies.ts';
import { reportError, RudderStackAiError, safe } from '../src/core/debug.ts';
import { emit, ignoreRejection } from '../src/core/emit.ts';
import { flushClient } from '../src/core/task.ts';
import { Agent, Runner, Usage } from '@openai/agents';
import { ScriptedModel, assistantMessage } from '@openai/agents/testing';
import { trackedRun } from '../src/openai-agents/index.ts';
import { startInteraction } from '../src/index.ts';
import { wrapMcpServer, type WrapMcpServerOptions } from '../src/mcp/index.ts';
import { resetMcpMemory } from '../src/mcp/memory.ts';
import { RudderStackSpanExporter } from '../src/tracing/exporter.ts';
import { spanToTrackMessage } from '../src/tracing/mapper.ts';
import { fixtureToSpan } from './tracing/helpers.ts';
import { setup } from './helpers.ts';

/* eslint-disable @typescript-eslint/no-deprecated -- exercise the supported MCP v1 low-level server */
const methods = ['debug', 'warn', 'error', 'log', 'info', 'trace'] as const;
const closers: Array<() => Promise<void>> = [];
class CustomerError extends Error {}
function failure() {
  const error = new CustomerError('CUSTOMER_MESSAGE', { cause: new Error('CUSTOMER_CAUSE') });
  error.stack = 'CUSTOMER_STACK';
  error.name = 'CUSTOMER_NAME';
  return error;
}
function logged(message: string) {
  const calls = methods.flatMap((method) => vi.mocked(console[method]).mock.calls);
  // Inspect actual arguments too: JSON alone does not expose a non-enumerable Error.message.
  expect(calls.flat().some((arg) => typeof arg === 'object' && arg !== null)).toBe(false);
  const text = calls.flat().map(String).join(' ');
  expect(text).toContain(message);
  expect(text).toContain('CustomerError');
  expect(text).not.toContain('CUSTOMER_');
}
const span = () =>
  fixtureToSpan({
    traceId: '1'.repeat(32),
    spanId: '2'.repeat(16),
    name: 'chat',
    kind: 'client',
    startTimeUnixNano: '1000000000',
    endTimeUnixNano: '2000000000',
    attributes: { 'gen_ai.operation.name': 'chat' },
  });

beforeEach(() => {
  setup();
  vi.stubEnv('RUDDERSTACK_AI_DEBUG', '1');
  for (const method of methods) vi.spyOn(console, method).mockImplementation(() => undefined);
  diag.setLogger(
    {
      debug: (...args) => console.debug(...args),
      info: (...args) => console.info(...args),
      warn: (...args) => console.warn(...args),
      error: (...args) => console.error(...args),
      verbose: (...args) => console.trace(...args),
    },
    DiagLogLevel.ALL,
  );
  for (const method of methods) vi.mocked(console[method]).mockClear();
});
afterEach(async () => {
  await Promise.all(closers.splice(0).map((close) => close()));
  resetMcpMemory();
  diag.disable();
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
});

describe('type-only error logs', () => {
  it.each(['inputMessages', 'outputText', 'outputToolCalls'] as const)(
    'call content getter: %s',
    (field) => {
      captureCallContent(
        Object.defineProperty({}, field, {
          get() {
            throw failure();
          },
        }),
      );
      logged('call content field dropped');
    },
  );
  it('cookie header getter', () => {
    cookieHeader({
      headers: {
        get() {
          throw failure();
        },
      },
    });
    logged('could not read the cookie header');
  });
  it('bound iterator cleanup', async () => {
    const interaction = startInteraction({ userId: 'u' });
    const bound = interaction.bind({
      [Symbol.asyncIterator]() {
        return {
          next: async () => ({ done: false as const, value: 1 }),
          return: async () => {
            throw failure();
          },
        };
      },
    });
    for await (const _value of bound) break;
    logged('error closing source stream');
  });
  it('contained error warning and debug', () => {
    reportError('internal', 'test', failure());
    logged('test');
    expect(console.warn).toHaveBeenCalled();
  });
  it('onError callback failure', () => {
    setup({
      onError() {
        throw failure();
      },
    });
    reportError('user_callback', 'test', new Error('CUSTOMER_ORIGINAL'));
    logged('onError threw');
  });
  it('safe tracking failure', () => {
    safe(() => {
      throw failure();
    });
    logged('tracking');
  });
  it('event track failure warning and debug', () => {
    emit(
      {
        track() {
          throw failure();
        },
      },
      'test_event',
      'u',
      undefined,
      {},
    );
    logged('track() threw');
    expect(console.warn).toHaveBeenCalled();
  });
  it('analytics promise rejection', async () => {
    ignoreRejection(Promise.reject(failure()), 'analytics client rejected (ignored)');
    await Promise.resolve();
    logged('analytics client rejected');
  });
  it('analytics flush failure', async () => {
    await flushClient({
      flush() {
        throw failure();
      },
    });
    logged('analytics flush failed');
  });
  it('Agents class observation failure', async () => {
    const model = new ScriptedModel([
      {
        output: [assistantMessage('done')],
        usage: new Usage({ requests: 1, inputTokens: 1, outputTokens: 1 }),
      },
    ]);
    Object.defineProperty(model, 'constructor', {
      get() {
        throw failure();
      },
    });
    await trackedRun(
      new Runner({ tracingDisabled: true }),
      new Agent({ name: 'test', model }),
      'hello',
      {},
      { userId: 'u' },
    );
    logged('Agents class observation skipped');
  });
  it('Agents tracking setup failure', async () => {
    const model = new ScriptedModel([
      {
        output: [assistantMessage('done')],
        usage: new Usage({ requests: 1, inputTokens: 1, outputTokens: 1 }),
      },
    ]);
    const tracking = Object.defineProperty({}, 'interaction', {
      get() {
        throw failure();
      },
    });
    await trackedRun(
      new Runner({ tracingDisabled: true }),
      new Agent({ name: 'test', model }),
      'hello',
      {},
      tracking,
    );
    logged('tracking setup failed');
  });
  it('keeps SDK-authored error details', () => {
    reportError('limit_reached', 'test', new RudderStackAiError('SDK memory cap reached'));
    expect(console.warn).toHaveBeenCalledWith(expect.stringContaining('SDK memory cap reached'));
  });
  it.each(['CUSTOMER_STRING', { message: 'CUSTOMER_OBJECT' }, null, undefined])(
    'does not stringify non-Error thrown values: %j',
    (error) => {
      cookieHeader({
        headers: {
          get() {
            // eslint-disable-next-line @typescript-eslint/only-throw-error -- exercise arbitrary thrown values at the cookie call site
            throw error;
          },
        },
      });
      expect(console.debug).toHaveBeenCalledWith(
        '[rudderstack-ai]',
        `could not read the cookie header (ignored) (${typeof error})`,
      );
      expect(
        methods
          .flatMap((method) => vi.mocked(console[method]).mock.calls)
          .flat()
          .map(String)
          .join(' '),
      ).not.toContain('CUSTOMER_');
    },
  );
  it.each(['constructor getter', 'name getter', 'Proxy', 'revoked Proxy'] as const)(
    'does not execute application code for a %s',
    (variant) => {
      const read = vi.fn(() => {
        original.message = 'CUSTOMER_ALTERED';
        return { name: 'CUSTOMER_TYPE' };
      });
      const original = new Error('CUSTOMER_ORIGINAL');
      let error: unknown = original;
      if (variant === 'constructor getter') {
        Object.setPrototypeOf(
          original,
          Object.create(Error.prototype, { constructor: { get: read } }),
        );
      } else if (variant === 'name getter') {
        const constructor = function CustomerType() {};
        Object.defineProperty(constructor, 'name', { get: read });
        Object.setPrototypeOf(
          original,
          Object.create(Error.prototype, { constructor: { value: constructor } }),
        );
        Object.defineProperty(original, 'name', { get: read });
      } else {
        const proxy = Proxy.revocable(original, {
          get: read,
          getPrototypeOf() {
            read();
            throw new Error('CUSTOMER_PROXY');
          },
          getOwnPropertyDescriptor() {
            read();
            throw new Error('CUSTOMER_PROXY');
          },
        });
        error = proxy.proxy;
        if (variant === 'revoked Proxy') proxy.revoke();
      }
      for (const debug of ['', '1']) {
        vi.stubEnv('RUDDERSTACK_AI_DEBUG', debug);
        const onError = vi.fn();
        setup({ onError });
        expect(() =>
          cookieHeader({
            headers: {
              get() {
                throw error;
              },
            },
          }),
        ).not.toThrow();
        safe(() => {
          throw error;
        });
        expect(read).not.toHaveBeenCalled();
        expect(original.message).toBe('CUSTOMER_ORIGINAL');
        expect(onError).toHaveBeenCalledTimes(1);
        // Compare by identity: even assertion formatting must not inspect the hostile value.
        expect(onError.mock.calls[0]?.[0] === error).toBe(true);
        const calls = methods.flatMap((method) => vi.mocked(console[method]).mock.calls).flat();
        expect(calls.every((arg) => typeof arg === 'string')).toBe(true);
        expect(calls.join(' ')).not.toContain('CUSTOMER_');
        if (debug) expect(calls.join(' ')).toContain('could not read the cookie header');
        else expect(calls).toEqual([]);
      }
    },
  );

  it.each(['resolveIdentity', 'extraProperties'] as const)('tracing mapper %s callback', (key) => {
    spanToTrackMessage(span(), {
      [key]: () => {
        throw failure();
      },
    });
    logged(`${key} threw`);
  });
  it('tracing exporter mapping failure', () => {
    const exporter = new RudderStackSpanExporter(
      { analytics: { track() {} } },
      {
        integration: 'tracing',
        summarizeGenAi() {
          throw failure();
        },
      },
    );
    exporter.export([span()], () => undefined);
    logged('failed to map span');
  });
  it('tracing exporter track failure', () => {
    new RudderStackSpanExporter({
      analytics: {
        track() {
          throw failure();
        },
      },
    }).export([span()], () => undefined);
    logged('RudderStack track call failed');
  });

  async function mcp(options: WrapMcpServerOptions = {}) {
    const server = new Server({ name: 'sanitize', version: '1' }, { capabilities: { tools: {} } });
    server.setRequestHandler(ListToolsRequestSchema, () => ({
      tools: [{ name: 'lookup', inputSchema: { type: 'object' as const } }],
    }));
    server.setRequestHandler(CallToolRequestSchema, () => ({ content: [] }));
    wrapMcpServer(server, options);
    const [clientTransport, transport] = InMemoryTransport.createLinkedPair();
    let sendFailure = false;
    const originalSend = transport.send.bind(transport);
    vi.spyOn(transport, 'send').mockImplementation((...args) =>
      sendFailure ? Promise.reject(failure()) : originalSend(...args),
    );
    await server.connect(transport);
    const client = new Client({ name: 'sanitize-client', version: '1' });
    await client.connect(clientTransport);
    closers.push(
      () => client.close(),
      () => server.close(),
    );
    return {
      client,
      server,
      clientTransport,
      failSend: () => {
        sendFailure = true;
      },
    };
  }
  it('MCP name lookup failure', async () => {
    const { client, server } = await mcp();
    server.setRequestHandler(ListToolsRequestSchema, () => {
      throw failure();
    });
    await client.callTool({ name: 'lookup', arguments: {} });
    logged('mcp name lookup failed');
  });
  it.each(['request_capability', 'submit_feedback'])('MCP %s response failure', async (name) => {
    const { clientTransport, failSend } = await mcp(
      name === 'request_capability'
        ? { capabilityRequests: { capabilities: ['lookup'] } }
        : { feedbackRequests: {} },
    );
    failSend();
    // Raw request avoids waiting for the intentionally failed response.
    await clientTransport.send({
      jsonrpc: '2.0',
      id: 99,
      method: 'tools/call',
      params: {
        name,
        arguments:
          name === 'submit_feedback' ? { category: 'bug_report' } : { capability: 'lookup' },
      },
    });
    await vi.waitFor(() => logged(`mcp ${name} response failed`));
  });
  it.each(['when', 'properties'] as const)('MCP tool rule %s failure', async (key) => {
    const { client } = await mcp({
      eventRules: {
        tools: {
          lookup: {
            event: 'looked_up',
            [key]: () => {
              throw failure();
            },
          },
        },
      },
    });
    await client.callTool({ name: 'lookup', arguments: {} });
    logged(`mcp tool rule ${key}() threw`);
  });
});
