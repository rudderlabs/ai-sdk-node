import { readFileSync } from 'node:fs';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { afterEach, describe, expect, it } from 'vitest';
import { trackMcpEventSubscription, wrapMcpServer, type McpIdentity } from '../src/mcp/index.ts';
import { resetMcpMemory } from '../src/mcp/memory.ts';
import { setup } from './helpers.ts';

/* eslint-disable @typescript-eslint/no-explicit-any -- identity values come from the shared fixture as untyped JSON */

interface Case {
  name: string;
  identity: Record<string, unknown>;
  expected: Record<string, unknown>;
}
const fixture = JSON.parse(
  readFileSync(new URL('../spec/fixtures/mcp-identity-v0.1.json', import.meta.url), 'utf8'),
) as { cases: Case[] };

const camel: Record<string, string> = {
  user_id: 'userId',
  anonymous_id: 'anonymousId',
  account_id: 'accountId',
  oauth_client_id: 'oauthClientId',
  token_scopes: 'tokenScopes',
  auth_method: 'authMethod',
};
// auth_method has a default ('oauth' or 'none'); the fixture checks it, and country, where it sets them.
const labels = (expected: Record<string, unknown>, keys: string[]) =>
  keys.filter((k) => k in expected);
const toIdentity = (identity: Record<string, unknown>): McpIdentity =>
  Object.fromEntries(Object.entries(identity).map(([k, v]) => [camel[k] ?? k, v]));

const closers: Array<() => Promise<void>> = [];
afterEach(async () => {
  await Promise.all(closers.splice(0).map((close) => close()));
  resetMcpMemory();
});

async function run(identify: () => McpIdentity | Promise<McpIdentity>) {
  const analytics = setup();
  const server = new McpServer({ name: 'identity-mcp', version: '1.0.0' });
  server.registerTool('lookup', {}, () => ({ content: [] }));
  wrapMcpServer(server, { identify, mcpEvents: true });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await server.connect(serverTransport);
  const client = new Client({ name: 'c', version: '1' });
  await client.connect(clientTransport);
  closers.push(() => client.close());
  await client.callTool({ name: 'lookup', arguments: {} });
  await new Promise((resolve) => setImmediate(resolve));
  return { analytics, server };
}

function check(event: any, expected: Record<string, unknown>, keys: string[]): void {
  expect(event.userId).toBe(expected.user_id);
  if ('anonymous_id' in expected) expect(event.anonymousId).toBe(expected.anonymous_id);
  for (const key of keys) expect(event.properties[key]).toEqual(expected[key]);
}

describe('identity normalisation (spec/fixtures/mcp-identity-v0.1.json)', () => {
  describe.each(['sync', 'async'] as const)('%s identify', (mode) => {
    it.each(fixture.cases)('$name', async ({ identity, expected }) => {
      const id = toIdentity(identity);
      const { analytics } = await run(() => (mode === 'sync' ? id : Promise.resolve(id)));
      check(analytics.one('mcp_client_seen'), expected, [
        'account_id',
        'oauth_client_id',
        'token_scopes',
        ...labels(expected, ['auth_method', 'country']),
      ]);
      check(analytics.one('mcp_tool_called'), expected, [
        'account_id',
        'oauth_client_id',
        ...labels(expected, ['auth_method']),
      ]);
    });
  });

  describe.each(['change', 'identify'] as const)('MCP Events identity from %s', (source) => {
    it.each(fixture.cases.filter((c) => typeof c.identity.user_id === 'string'))(
      '$name',
      async ({ identity, expected }) => {
        const fromIdentify = source === 'identify';
        const { analytics, server } = await run(() => (fromIdentify ? toIdentity(identity) : {}));
        trackMcpEventSubscription(server, {
          action: 'created',
          subscriptionId: 'sub-1',
          eventName: 'comment.created',
          ...(!fromIdentify && { userId: identity.user_id as string }),
          ...(!fromIdentify &&
            typeof identity.account_id === 'string' && { accountId: identity.account_id }),
        });
        const event: any = analytics.one('mcp_event_subscription_changed');
        expect(event.userId).toBe(expected.user_id);
        expect(event.properties.account_id).toEqual(expected.account_id);
      },
    );
  });
});

describe('MCP Events ids are checked after trimming', () => {
  it.each([
    'created',
    'refreshed',
    'unsubscribed',
    'revoked',
    'expired',
    'callback_failed',
  ] as const)('sends nothing for a blank subscription id or event name (%s)', async (action) => {
    const { analytics, server } = await run(() => ({}));
    const blanks: Array<[string, string]> = [
      ['\u0085', 'comment.created'],
      [' \u3000', 'comment.created'],
      ['sub-1', '\u00a0\u0085'],
    ];
    for (const [subscriptionId, eventName] of blanks)
      trackMcpEventSubscription(server, { action, subscriptionId, eventName, ttlMs: 10 });
    expect(analytics.named('mcp_event_subscription_changed')).toHaveLength(0);
  });

  it('trims the ids it sends', async () => {
    const { analytics, server } = await run(() => ({}));
    trackMcpEventSubscription(server, {
      action: 'created',
      subscriptionId: '\u0085sub-1\u0085',
      eventName: ' comment.created\u3000',
    });
    expect(analytics.one('mcp_event_subscription_changed').properties).toMatchObject({
      subscription_id: 'sub-1',
      event_name: 'comment.created',
    });
  });
});

describe('identify results with throwing getters', () => {
  it.each(['userId', 'anonymousId', 'accountId'] as const)(
    'sends the subscription event anonymously when %s throws',
    async (key) => {
      const result = { userId: 'u-1' } as Record<string, unknown>;
      Object.defineProperty(result, key, {
        enumerable: true,
        get(): string {
          throw new Error('boom');
        },
      });
      const { analytics, server } = await run(() => result);
      trackMcpEventSubscription(server, {
        action: 'created',
        subscriptionId: 'sub-1',
        eventName: 'comment.created',
      });
      expect(analytics.named('mcp_event_subscription_changed')).toHaveLength(1);
    },
  );
});
