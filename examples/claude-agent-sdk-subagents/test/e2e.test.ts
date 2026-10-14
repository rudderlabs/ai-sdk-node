import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  assertAiEvents,
  assertEventsConform,
  EXAMPLE_IDENTITY,
  expectedInteractions,
  mockEnv,
  providerFacts,
  readCassette,
  replayCassette,
  runExample,
  startMockDataPlane,
  startMockLlmServer,
  type MockDataPlane,
  type MockLlmServer,
} from '@internal/testkit';
import { afterAll, beforeAll, expect, it } from 'vitest';
import packageJson from '../../../package.json' with { type: 'json' };

const cwd = fileURLToPath(new URL('..', import.meta.url));
let llm: MockLlmServer;
let dataPlane: MockDataPlane;
beforeAll(async () => {
  [llm, dataPlane] = await Promise.all([startMockLlmServer(), startMockDataPlane()]);
});
afterAll(() => Promise.all([llm.close(), dataPlane.close()]));

const env = () => ({
  ...mockEnv(llm, dataPlane),
  CLAUDE_CONFIG_DIR: mkdtempSync(join(tmpdir(), 'claude-example-')),
});
// The SDK reports an MCP tool `mcp__<server>__<tool>` as `<tool>` with its mcp_server.
const toolName = (name: string) => name.replace(/^mcp__[^_]+__/, '');

it('attributes the subagent calls and tools recorded in node-claude-agent-sdk-subagents', async () => {
  const cassette = readCassette('examples/node-claude-agent-sdk-subagents.json');
  replayCassette(llm, cassette);
  const run = runExample('src/index.ts', { cwd, env: env() });
  expect(await run.exited, run.output()).toBe(0);
  expect(llm.pending()).toBe(0);
  const events = await dataPlane.waitFor((e) => e.some((x) => x.event === 'ai_response_received'));
  assertEventsConform(events, packageJson.version);
  expect(events.map((e) => e.event)).toEqual(['ai_user_prompt_created', 'ai_response_received']);

  const calls = providerFacts(cassette);
  const [expected] = expectedInteractions(
    calls,
    events.filter((e) => e.event === 'ai_response_received'),
  );
  const tools = Object.fromEntries(
    Object.entries(expected!.tools).map(([name, n]) => [toolName(name), n]),
  );
  assertAiEvents(events, {
    ...expected!,
    // The Claude Agent SDK reports no thinking-token count (docs/events.md), so none is summed.
    usage: { ...expected!.usage, reasoning: 0 },
    tools,
    identity: EXAMPLE_IDENTITY,
    provider: 'anthropic',
  });

  // Foreground delegation: the calls after the main loop's Agent call, up to its final answer,
  // are the subagent's.
  const launch = calls.findIndex((c) => c.tools.includes('Agent'));
  const subagent = calls.slice(launch + 1, -1);
  expect(subagent.length).toBeGreaterThan(0);
  const response = events[1]!.properties!;
  const rows = response.usage_breakdown as Array<Record<string, unknown>>;
  expect(rows.find((r) => r.agent_name === 'researcher')).toMatchObject({
    call_count: subagent.length,
    input_tokens: subagent.reduce((a, c) => a + c.usage.input, 0),
    output_tokens: subagent.reduce((a, c) => a + c.usage.output, 0),
  });
  const toolRows = response.tool_breakdown as Array<Record<string, unknown>>;
  for (const name of subagent.flatMap((c) => c.tools))
    expect(toolRows.find((r) => r.tool_name === toolName(name))).toMatchObject({
      agent_name: 'researcher',
      parent_tool: 'Agent',
      mcp_server: 'orders',
    });
  expect(toolRows.find((r) => r.tool_name === 'Agent')).not.toHaveProperty('agent_name');
});

it('reports a provider error, exits 1 and still delivers the error event', async () => {
  dataPlane.events.length = 0;
  const run = runExample('src/index.ts', {
    cwd,
    env: { ...env(), ANTHROPIC_MODEL: 'claude-bad-request' },
  });
  expect(await run.exited, run.output()).toBe(1);
  expect(run.output()).toContain('AI request failed');
  const events = await dataPlane.waitFor((e) => e.some((x) => x.event === 'ai_response_received'));
  assertEventsConform(events, packageJson.version);
  expect(events.find((e) => e.event === 'ai_response_received')!.properties).toMatchObject({
    response_status: 'error',
    error_type: 'invalid_request',
  });
});
