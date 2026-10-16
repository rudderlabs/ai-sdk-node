// Expected events of one `npm run demo` (src/demo.ts): two sessions, stdio and Streamable HTTP,
// each with a tool call, a tool call refused with a protocol error, a resource read and a prompt.
import assert from 'node:assert/strict';
import type { TrackedEvent } from '@internal/testkit';

const SESSION = ['mcp_tool_called', 'mcp_tool_called', 'mcp_resource_read', 'mcp_prompt_used'];

export const ready = (events: TrackedEvent[]): boolean =>
  events.filter((e) => e.event === 'mcp_prompt_used').length >= 2;

export function checkEvents(events: TrackedEvent[]): void {
  for (const e of events) {
    assert.equal(
      (e.context?.wrapperLibrary as { integration?: string } | undefined)?.integration,
      'mcp',
    );
    assert.equal(e.userId, 'user_42');
    assert.equal(e.properties!.server_name, 'delivery-mcp');
    assert.equal(e.properties!.account_id, 'workspace_acme');
  }
  const seen = events.filter((e) => e.event === 'mcp_client_seen').map((e) => e.properties!);
  assert.deepEqual(seen.map((s) => s.transport).sort(), ['stdio', 'streamable_http']);
  for (const s of seen)
    assert.partialDeepStrictEqual(s, {
      server_version: '0.3.0',
      client_name: 'example-agent',
      client_title: 'Example Agent',
      client_version: '1.0.0',
      auth_method: 'none',
    });
  // One session per interaction, in order; the HTTP session has an Mcp-Session-Id.
  const sessions = Map.groupBy(
    events.filter((e) => e.event !== 'mcp_client_seen'),
    (e) => e.properties!.interaction_id,
  );
  assert.equal(sessions.size, 2);
  for (const [interaction, session] of sessions) {
    assert.deepEqual(
      session.map((e) => e.event),
      SESSION,
    );
    const [status, replay, read, prompt] = session.map((e) => e.properties!);
    const traceId = status!.trace_id;
    assert.match(String(traceId), /^[0-9a-f]{32}$/);
    for (const p of [replay, read, prompt]) assert.equal(p!.trace_id, traceId);
    assert.partialDeepStrictEqual(status, {
      tool_name: 'get_delivery_status',
      tool_status: 'success',
      is_error_result: false,
      argument_keys: ['destination_id'],
      intent: 'debug_delivery',
      result_content_types: ['text'],
      call_index: 0,
    });
    assert.partialDeepStrictEqual(replay, {
      tool_name: 'replay_failed_events',
      tool_status: 'error',
      error_type: 'invalid_request',
      argument_keys: ['destination_id'],
      call_index: 1,
    });
    assert.ok(!('result_size_bytes' in replay!), String(interaction));
    assert.partialDeepStrictEqual(read, {
      resource_name: 'deliveries://{destination_id}',
      tool_status: 'success',
    });
    assert.partialDeepStrictEqual(prompt, {
      prompt_name: 'triage_failure',
      tool_status: 'success',
    });
  }
  // Arguments, URIs, results and prompt text are never sent.
  assert.ok(!JSON.stringify(events).includes('dst_1'));
}
