import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  assertEventsConform,
  mockEnv,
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
import { checkEvents } from './expected.ts';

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

it.each(['stdio', 'http'] as const)(
  'runs a real local MCP server over %s and attributes its tool to mcp_server (node-claude-agent-sdk-mcp)',
  async (transport) => {
    dataPlane.events.length = 0;
    // Both transports send the model the same requests, so they replay one recording.
    const cassette = readCassette('examples/node-claude-agent-sdk-mcp.json');
    replayCassette(llm, cassette);
    const runEnv: Record<string, string> = {
      ...env(),
      MCP_TRANSPORT: transport,
      MCP_HTTP_PORT: '0',
    };
    const server =
      transport === 'http'
        ? runExample('src/mcp-server.ts', { cwd, env: runEnv, args: ['http'] })
        : undefined;
    if (server) {
      const [, url] = await server.waitForOutput(/MCP_HTTP_URL=(\S+)/);
      runEnv.MCP_HTTP_URL = url!;
    }
    try {
      const run = runExample('src/index.ts', { cwd, env: runEnv });
      expect(await run.exited, run.output()).toBe(0);
      expect(llm.pending()).toBe(0);
      const events = await dataPlane.waitFor((e) => e.length >= 2);
      assertEventsConform(events, packageJson.version);
      // Usage, model, finish reason and tools of the recorded calls, field by field.
      checkEvents(events, cassette);
      // identity forwarding and opt-in content capture
      for (const e of events.filter((e) => e.event !== 'ai_user_action')) {
        expect(e.userId).toBe('user_42');
        expect(e.anonymousId).toBe('3f2b8c1e-7a4d-4e9b-b6c5-0d1e2f3a4b5c');
      }
      expect(
        events.find((e) => e.event === 'ai_user_prompt_created')!.properties!.prompt_text,
      ).toEqual(expect.any(String));
      expect(
        events.find((e) => e.event === 'ai_response_received')!.properties!.response_text,
      ).toEqual(expect.any(String));
      expect(events.map((e) => e.event)).toEqual([
        'ai_user_prompt_created',
        'ai_response_received',
      ]);
      const response = events[1]!.properties!;
      expect(response).toMatchObject({
        response_status: 'success',
        tool_call_count: 1,
        llm_call_count: 2,
        primary_provider: 'anthropic',
        tool_breakdown: [{ tool_name: 'lookup_order', mcp_server: 'orders', call_count: 1 }],
      });
      expect(response.total_cost_usd).toBeGreaterThan(0);
      expect(
        events.every(
          (e) =>
            (e.context!.wrapperLibrary as Record<string, unknown>).integration ===
            'claude-agent-sdk',
        ),
      ).toBe(true);
    } finally {
      await server?.stop();
    }
  },
);

it('reports a provider error (Claude Code retries 429s for minutes, so a non-retryable 400 stands in), exits 1 and still delivers the error event', async () => {
  dataPlane.events.length = 0;
  const run = runExample('src/index.ts', {
    cwd,
    env: { ...env(), ANTHROPIC_MODEL: 'claude-bad-request' },
  });
  expect(await run.exited, run.output()).toBe(1);
  expect(run.output()).toContain('AI request failed');
  const events = await dataPlane.waitFor((e) => e.some((x) => x.event === 'ai_response_received'));
  assertEventsConform(events, packageJson.version);
  const response = events.find((e) => e.event === 'ai_response_received')!.properties!;
  expect(response).toMatchObject({ response_status: 'error', error_type: 'invalid_request' });
});
