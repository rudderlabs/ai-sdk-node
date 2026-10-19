// Expected events of one `npm run demo` (src/demo.ts): four sessions, stdio and Streamable HTTP on
// 2025-06-18 and 2026-07-28. Used by the e2e test.
//
// 2.x builds a server per stdio connection (plus a discarded probe) and per HTTP request. The client
// window and call counters are per server name, per process: each stdio server process reports its
// client once; the HTTP process reports the (client, user) once across both sessions, and
// `call_index` counts on across each session's per-request servers.
import assert from 'node:assert/strict';
import type { TrackedEvent } from '@internal/testkit';

const LEGACY = '2025-06-18';
const MODERN = '2026-07-28';
const LOCAL_USER = '3f2b8c1e-7a4d-4e9b-b6c5-0d1e2f3a4b5c';
const TRACE_ID = '5bf92f3577b34da6a3ce929d0e0e4736';
const OAUTH = {
  auth_method: 'oauth',
  oauth_client_id: 'mcpc_demo_client',
  token_scopes: ['workspace:read', 'audiences:write'],
  account_id: 'workspace_acme',
};

const SESSIONS = [
  { userId: LOCAL_USER, revision: LEGACY, transport: 'stdio', elicit: true, seen: 1 },
  // The client starts a short-lived server process to probe the revision first: two processes.
  { userId: LOCAL_USER, revision: MODERN, transport: 'stdio', elicit: true, seen: 2 },
  // A stateless 2025-06-18 server cannot ask the client anything: the demo skips delete_source.
  { userId: 'oauth|8812', revision: LEGACY, transport: 'streamable_http', elicit: false, seen: 1 },
  // Same process, client and user as the session before: inside its window, not reported again.
  { userId: 'oauth|8812', revision: MODERN, transport: 'streamable_http', elicit: true, seen: 0 },
];

export const ready = (events: TrackedEvent[]): boolean =>
  events.filter((e) => e.event === 'audience_created').length >= SESSIONS.length;

export function checkEvents(events: TrackedEvent[]): void {
  let checked = 0;
  for (const { userId, revision, transport, elicit, seen: seenCount } of SESSIONS) {
    const label = `${transport} ${revision}`;
    const session = events.filter(
      (e) => e.userId === userId && e.properties?.protocol_version === revision,
    );
    checked += session.length;
    assert.ok(
      session.every(
        (e) =>
          (e.context?.wrapperLibrary as { integration?: string } | undefined)?.integration ===
          'mcp',
      ),
      label,
    );
    const seen = session.filter((e) => e.event === 'mcp_client_seen');
    assert.equal(seen.length, seenCount, `${label}: mcp_client_seen`);
    for (const e of seen)
      assert.partialDeepStrictEqual(e.properties, {
        server_name: 'workspace-mcp',
        server_version: '2.0.0',
        client_name: 'example-agent',
        client_version: '1.0.0',
        client_capabilities: ['elicitation'],
        transport,
        ...(transport === 'stdio' ? { auth_method: 'none' } : OAUTH),
      });
    const calls = session.filter((e) => e.event !== 'mcp_client_seen');
    assert.deepEqual(
      calls.map((e) => e.event),
      [
        'mcp_tool_called',
        'mcp_tool_called',
        'audience_created',
        ...(elicit ? ['mcp_elicitation_completed', 'mcp_tool_called'] : []),
      ],
      label,
    );
    const [listed, created, declared, elicitation, deleted] = calls.map((e) => e.properties!);
    // Every event of the session joins the agent's interaction and trace.
    const interaction = listed!.interaction_id;
    assert.match(String(interaction), /^[0-9a-f-]{36}$/, label);
    for (const p of calls.map((e) => e.properties!)) {
      assert.equal(p.interaction_id, interaction, label);
      assert.equal(p.trace_id, TRACE_ID, label);
      assert.equal(p.server_name, 'workspace-mcp', label);
      if (transport === 'streamable_http') assert.equal(p.account_id, 'workspace_acme', label);
    }
    assert.partialDeepStrictEqual(listed, {
      tool_name: 'list_destinations',
      tool_status: 'success',
      is_error_result: false,
      argument_keys: ['workspace_id'],
      intent: 'debug_delivery',
      user_sentiment: 'neutral',
      result_content_types: ['text', 'structured'],
      result_paginated: true,
    });
    assert.equal(listed!.call_index, 0, label);
    assert.equal(created!.call_index, 1, label);
    for (const p of [listed, created]) {
      assert.equal(typeof p!.duration_ms, 'number', label);
      assert.equal(typeof p!.result_size_bytes, 'number', label);
    }
    assert.partialDeepStrictEqual(created, {
      tool_name: 'create_audience',
      tool_status: 'success',
      argument_keys: ['name', 'type'],
    });
    assert.partialDeepStrictEqual(declared, {
      tool_name: 'create_audience',
      tool_status: 'success',
      audience_type: 'computed',
    });
    if (!elicit) continue;
    assert.partialDeepStrictEqual(elicitation, {
      elicitation_action: 'accept',
      tool_name: 'delete_source',
    });
    assert.equal(typeof elicitation!.duration_ms, 'number', label);
    // 2026-07-28: the input_required leg is a call of its own, so the retry is the fourth.
    assert.equal(deleted!.call_index, revision === LEGACY ? 2 : 3, label);
    assert.partialDeepStrictEqual(deleted, {
      tool_name: 'delete_source',
      tool_status: 'success',
      intent: 'clean_up',
      argument_keys: ['source_id'],
    });
    // 2025-06-18: the server asked within the call. 2026-07-28: the input_required leg answers
    // the elicitation and the client's retry, the next request, completes the call.
    if (revision === LEGACY) assert.equal(elicitation!.request_id, deleted!.request_id, label);
    else assert.equal(Number(elicitation!.request_id), Number(deleted!.request_id) - 1, label);
  }
  assert.equal(checked, events.length, 'every event belongs to a session');
  // Tool arguments, results and elicitation messages are never sent.
  const sent = JSON.stringify(events);
  for (const secret of ['ws_demo', 'Churn risk', 'src_demo'])
    assert.ok(!sent.includes(secret), secret);
}
