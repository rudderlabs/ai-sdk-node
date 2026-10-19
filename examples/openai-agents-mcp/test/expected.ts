// The join of one openai-agents-mcp run: each of the agent's two answers has exactly one
// mcp_tool_called from the MCP server, with the same interaction_id and trace_id.
import assert from 'node:assert/strict';
import type { TrackedEvent } from '@internal/testkit';

export const ready = (events: TrackedEvent[]): boolean =>
  events.filter((e) => e.event === 'ai_response_received').length >= 2 &&
  events.filter((e) => e.event === 'mcp_tool_called').length >= 2;

export function checkJoin(events: TrackedEvent[]): void {
  const answers = events.filter((e) => e.event === 'ai_response_received');
  const calls = events.filter((e) => e.event === 'mcp_tool_called');
  assert.equal(answers.length, 2);
  assert.equal(calls.length, 2);
  for (const answer of answers) {
    const p = answer.properties!;
    assert.equal(
      (answer.context?.wrapperLibrary as { integration?: string } | undefined)?.integration,
      'openai-agents',
    );
    // The answer's trace: its OpenTelemetry span, sent to the server as `com.rudderstack/trace_id`.
    assert.match(String(p.trace_id), /^[0-9a-f]{32}$/);
    const joined = calls.filter((c) => c.properties!.interaction_id === p.interaction_id);
    assert.equal(joined.length, 1, `one mcp_tool_called for ${String(p.interaction_id)}`);
    assert.partialDeepStrictEqual(joined[0]!.properties, {
      server_name: 'workspace-mcp',
      tool_name: 'list_destinations',
      tool_status: 'success',
      trace_id: p.trace_id,
    });
  }
  assert.notEqual(answers[0]!.properties!.trace_id, answers[1]!.properties!.trace_id);
  for (const e of events.filter((x) => x.event?.startsWith('mcp_'))) {
    assert.equal(e.userId, 'user_42');
    assert.equal(
      (e.context?.wrapperLibrary as { integration?: string } | undefined)?.integration,
      'mcp',
    );
  }
  // One long-lived server: one client seen, on the revision the calls ran on (the 2.x client's
  // 2026-07-28 probe, which the 1.x server rejects, is not reported).
  const seen = events.filter((e) => e.event === 'mcp_client_seen');
  assert.equal(seen.length, 1);
  assert.partialDeepStrictEqual(seen[0]!.properties, {
    server_name: 'workspace-mcp',
    server_version: '1.4.0',
    transport: 'stdio',
    auth_method: 'none',
    protocol_version: calls[0]!.properties!.protocol_version,
  });
}
