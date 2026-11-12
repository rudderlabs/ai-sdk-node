// Expected events of one `npm run demo` (src/demo.ts): the same agent session over stdio and over
// Streamable HTTP. Used by the e2e test.
import assert from 'node:assert/strict';
import type { TrackedEvent } from '@internal/testkit';

export const LOCAL_USER = '3f2b8c1e-7a4d-4e9b-b6c5-0d1e2f3a4b5c';
const TRACE_ID = '4bf92f3577b34da6a3ce929d0e0e4736';

export const ready = (events: TrackedEvent[]): boolean =>
  events.filter((e) => e.event === 'mcp_feedback_submitted').length >= 2;

export function checkEvents(events: TrackedEvent[]): void {
  const sessions = [
    { transport: 'stdio', userId: LOCAL_USER, auth: { auth_method: 'none' } },
    {
      transport: 'streamable_http',
      userId: 'oauth|8812',
      auth: {
        auth_method: 'oauth',
        oauth_client_id: 'mcpc_demo_client',
        token_scopes: ['workspace:read', 'audiences:write'],
        account_id: 'workspace_acme',
      },
    },
  ];
  assert.equal(events.length, 10, `events: ${events.map((e) => e.event).join(', ')}`);
  for (const { transport, userId, auth } of sessions) {
    const session = events.filter((e) => e.userId === userId);
    assert.deepEqual(
      session.map((e) => e.event),
      [
        'mcp_client_seen',
        'mcp_tool_called',
        'mcp_tool_called',
        'audience_created',
        'mcp_feedback_submitted',
      ],
      transport,
    );
    const [seen, listed, created, declared, capability] = session.map((e) => e.properties!);
    assert.partialDeepStrictEqual(seen, {
      server_name: 'workspace-mcp',
      server_version: '1.4.0',
      client_name: 'example-agent',
      client_version: '1.0.0',
      transport,
      ...auth,
    });
    const interaction = listed!.interaction_id;
    assert.match(String(interaction), /^[0-9a-f-]{36}$/);
    assert.partialDeepStrictEqual(listed, {
      tool_name: 'list_destinations',
      tool_status: 'success',
      argument_keys: ['workspace_id'],
      intent: 'debug_delivery',
      user_sentiment: 'negative',
      result_paginated: true,
      result_content_types: ['text', 'structured'],
      trace_id: TRACE_ID,
      call_index: 0,
    });
    assert.partialDeepStrictEqual(created, {
      tool_name: 'create_audience',
      tool_status: 'success',
      interaction_id: interaction,
      call_index: 1,
    });
    assert.partialDeepStrictEqual(declared, {
      tool_name: 'create_audience',
      tool_status: 'success',
      audience_type: 'computed',
      interaction_id: interaction,
    });
    assert.partialDeepStrictEqual(capability, {
      feedback_category: 'feature_request',
      capability: 'bulk_export',
      interaction_id: interaction,
    });
    if (transport === 'streamable_http')
      for (const p of [listed, created, declared, capability])
        assert.equal(p!.mcp_session_id, seen!.mcp_session_id);
  }
  // Tool arguments and results are never sent.
  assert.ok(!JSON.stringify(events).includes('Churn risk'));
}
