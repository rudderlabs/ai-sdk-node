import { fileURLToPath } from 'node:url';
import {
  assertCassetteEvents,
  assertEventsConform,
  mockEnv,
  providerFacts,
  readCassette,
  replayCassette,
  runExample,
  startMockDataPlane,
  startMockLlmServer,
  type Cassette,
  type MockDataPlane,
  type MockLlmServer,
} from '@internal/testkit';
import { afterAll, beforeAll, expect, it } from 'vitest';
import packageJson from '../../../package.json' with { type: 'json' };

const cwd = fileURLToPath(new URL('..', import.meta.url));
const ROOT_AGENT = 'support_agent'; // the example's createDeepAgent({ name })
let llm: MockLlmServer;
let dataPlane: MockDataPlane;
beforeAll(async () => {
  [llm, dataPlane] = await Promise.all([startMockLlmServer(), startMockDataPlane()]);
});
afterAll(() => Promise.all([llm.close(), dataPlane.close()]));

interface AgentShare {
  calls: number;
  input: number;
  output: number;
  cached: number;
  tools: string[];
}

/**
 * Splits the recorded calls between the root agent and the subagent its `task` call started:
 * the subagent makes the calls after `task` up to and including its own final answer (a call
 * without tool calls). The subagent's name is the `subagent_type` the model asked for.
 */
function sharesOf(cassette: Cassette) {
  const facts = providerFacts(cassette);
  const shares = new Map<string, AgentShare>();
  let agent = ROOT_AGENT;
  facts.forEach((fact, i) => {
    const share = shares.get(agent) ?? { calls: 0, input: 0, output: 0, cached: 0, tools: [] };
    share.calls += 1;
    share.input += fact.usage.input;
    share.output += fact.usage.output;
    share.cached += fact.usage.cached;
    share.tools.push(...fact.tools);
    shares.set(agent, share);
    const body = cassette.interactions[i]!.response.body as {
      content?: Array<{ type: string; name?: string; input?: { subagent_type?: string } }>;
    };
    const task = body.content?.find((b) => b.type === 'tool_use' && b.name === 'task');
    if (task) agent = task.input!.subagent_type!;
    else if (fact.tools.length === 0) agent = ROOT_AGENT;
  });
  return shares;
}

it('matches the Deep Agents run recorded in the node-deep-agents cassette', async () => {
  const cassette = readCassette('examples/node-deep-agents.json');
  replayCassette(llm, cassette);
  const run = runExample('src/index.ts', { cwd, env: mockEnv(llm, dataPlane) });
  expect(await run.exited, run.output()).toBe(0);
  expect(llm.pending()).toBe(0);
  const events = await dataPlane.waitFor((e) => e.some((x) => x.event === 'ai_response_received'));
  assertEventsConform(events, packageJson.version);
  expect(events.map((e) => e.event)).toEqual(['ai_user_prompt_created', 'ai_response_received']);
  assertCassetteEvents(events, cassette, 'anthropic');

  const response = events[1]!.properties!;
  const shares = sharesOf(cassette);
  expect(shares.size, 'the recording delegates to a subagent').toBe(2);
  const tools = [...shares.values()].flatMap((s) => s.tools);
  expect(tools).toEqual(expect.arrayContaining(['write_todos', 'task', 'write_file']));

  // One usage row per agent, with that agent's calls and tokens.
  const rows = response.usage_breakdown as Array<Record<string, unknown>>;
  for (const [agent, share] of shares) {
    const own = rows.filter((r) => r.agent_name === agent);
    expect(own, agent).toHaveLength(1);
    expect(own[0], agent).toMatchObject({
      call_count: share.calls,
      input_tokens: share.input,
      output_tokens: share.output,
      cached_input_tokens: share.cached,
    });
  }
  expect(rows).toHaveLength(shares.size);

  // Tool rows by agent; the subagent's tools name the root's `task` call as their parent.
  const toolRows = response.tool_breakdown as Array<Record<string, unknown>>;
  for (const [agent, share] of shares) {
    const counts = new Map<string, number>();
    for (const name of share.tools) counts.set(name, (counts.get(name) ?? 0) + 1);
    for (const [name, count] of counts) {
      expect(toolRows, `${agent} ${name}`).toContainEqual(
        expect.objectContaining({
          agent_name: agent,
          tool_name: name,
          call_count: count,
          ...(agent === ROOT_AGENT ? {} : { parent_tool: 'task' }),
        }),
      );
    }
  }
  for (const row of toolRows.filter((r) => r.agent_name === ROOT_AGENT))
    expect(row).not.toHaveProperty('parent_tool');
});
