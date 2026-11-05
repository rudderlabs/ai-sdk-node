// Expected events of one deep-agents run, derived from the cassette: which agent made each call,
// its provider, model, tokens and tools. Used by the e2e test (replayed cassette) and by
// scripts/run-tier.mjs (live recording).
import { canonicalModel } from '../../../src/core/provider-normalization.ts';
import {
  assertAiEvents,
  EXAMPLE_IDENTITY,
  expectedInteractions,
  providerFacts,
  routeOf,
  type CallFact,
  type Cassette,
  type TrackedEvent,
} from '@internal/testkit';

export const ROOT = 'support'; // createDeepAgent({ name })
export const CONVERSATION_ID = 'support-thread-1001';
export const QUESTION = 'My invoice INV-42 looks wrong and I want to know how refunds work.';
// The prices src/index.ts registers, USD per 1M tokens, and LangChain's provider label per route.
const PRICES = {
  anthropic: { input: 1, output: 5, cached: 0.1, cacheWrite: 1.25 },
  'gcp.gemini': { input: 0.3, output: 2.5, cached: 0.3, cacheWrite: 0.3 },
};
const PROVIDER_OF_API = { anthropic: 'anthropic', google: 'gcp.gemini' } as const;
const round8 = (n: number): number => Math.round(n * 1e8) / 1e8;

type Json = Record<string, unknown>;
export interface AgentCall {
  agent: string;
  provider: keyof typeof PRICES;
  fact: CallFact;
  cost: number;
  /** The subagents this call asked for through `task`. */
  tasks: string[];
}

export const ready = (events: TrackedEvent[]): boolean =>
  events.some((e) => e.event === 'ai_response_received');

/** `subagent_type` of every `task` call in an Anthropic reply (JSON body or stream). */
function taskTargets(response: Cassette['interactions'][number]['response']): string[] {
  const body = response.body as { content?: Json[] } | undefined;
  if (body?.content)
    return body.content
      .filter((b) => b.type === 'tool_use' && b.name === 'task')
      .map((b) => String((b.input as Json | undefined)?.subagent_type));
  // Streamed: a task block's input arrives as input_json_delta fragments.
  const blocks = new Map<number, string>();
  for (const { payload } of response.events ?? []) {
    const p = payload as Json;
    const block = p.content_block as Json | undefined;
    if (p.type === 'content_block_start' && block?.type === 'tool_use' && block.name === 'task')
      blocks.set(Number(p.index), '');
    const delta = p.delta as Json | undefined;
    if (p.type === 'content_block_delta' && blocks.has(Number(p.index)))
      blocks.set(Number(p.index), blocks.get(Number(p.index))! + String(delta?.partial_json ?? ''));
  }
  return [...blocks.values()].map((json) => String((JSON.parse(json) as Json).subagent_type));
}

/**
 * Each recorded call with the agent that made it. Gemini calls are the researcher's (the only
 * agent on Gemini). Anthropic calls are the root's, except that after the root asks for
 * `billing`, the calls up to and including billing's final answer (no tool calls) are billing's.
 */
export function agentCalls(cassette: Cassette): AgentCall[] {
  const calls: AgentCall[] = [];
  let billing = 0;
  for (const { request, response } of cassette.interactions) {
    const api = routeOf(request.path);
    if (!api) continue;
    const [fact] = providerFacts({ synthetic: false, interactions: [{ request, response }] });
    const provider = PROVIDER_OF_API[api.startsWith('google.') ? 'google' : 'anthropic'];
    let agent = 'researcher';
    const tasks = provider === 'anthropic' ? taskTargets(response) : [];
    if (provider === 'anthropic') {
      agent = billing ? 'billing' : ROOT;
      if (agent === ROOT) billing += tasks.filter((t) => t === 'billing').length;
      else if (fact!.tools.length === 0) billing -= 1;
    }
    const price = PRICES[provider];
    const u = fact!.usage;
    const cost = round8(
      (Math.max(u.input - u.cached - u.cache_write, 0) * price.input +
        u.cached * price.cached +
        u.cache_write * price.cacheWrite +
        u.output * price.output) /
        1e6,
    );
    calls.push({ agent, provider, fact: fact!, cost, tasks });
  }
  return calls;
}

function fail(message: string): never {
  throw new Error(message);
}

function same(label: string, actual: unknown, expected: unknown): void {
  if (JSON.stringify(actual) !== JSON.stringify(expected))
    fail(`${label}: expected ${JSON.stringify(expected)}, got ${JSON.stringify(actual)}`);
}

export function checkEvents(events: TrackedEvent[], cassette: Cassette): void {
  const responses = events.filter((e) => e.event === 'ai_response_received');
  same('ai_response_received count', responses.length, 1);
  const calls = agentCalls(cassette);
  const [expected] = expectedInteractions(providerFacts(cassette), responses);
  assertAiEvents(events, {
    ...expected!,
    identity: EXAMPLE_IDENTITY,
    conversation_id: CONVERSATION_ID,
    provider: 'anthropic',
    cost_usd: round8(calls.reduce((a, c) => a + c.cost, 0)),
    prompt: QUESTION,
  });

  // The root delegated to both subagents through `task`.
  const delegated = calls.filter((c) => c.agent === ROOT).flatMap((c) => c.tasks);
  same('subagents the root asked for', [...new Set(delegated)].sort(), ['billing', 'researcher']);

  const p = responses[0]!.properties!;
  const rows = p.usage_breakdown as Json[];
  const agents = [...new Set(calls.map((c) => c.agent))];
  same('usage_breakdown agents', rows.map((r) => r.agent_name).sort(), [...agents].sort());
  for (const agent of agents) {
    const own = calls.filter((c) => c.agent === agent);
    const sum = (k: 'input' | 'output' | 'cached' | 'reasoning') =>
      own.reduce((a, c) => a + c.fact.usage[k], 0);
    const row = rows.find((r) => r.agent_name === agent)!;
    const model = own.at(-1)!.fact.model;
    same(`usage_breakdown ${agent}`, row, {
      ...row,
      provider: own[0]!.provider,
      model: model ? canonicalModel(model) : model,
      call_count: own.length,
      input_tokens: sum('input'),
      output_tokens: sum('output'),
      cached_input_tokens: sum('cached'),
      ...(sum('reasoning') || row.reasoning_tokens !== undefined
        ? { reasoning_tokens: sum('reasoning') }
        : {}),
      cost_usd: round8(own.reduce((a, c) => a + c.cost, 0)),
    });
  }

  // Tool rows by agent; a subagent's tools name the root's `task` call as their parent.
  const toolRows = p.tool_breakdown as Json[];
  const wanted = new Map<string, number>();
  for (const c of calls)
    for (const name of c.fact.tools) {
      const key = `${c.agent}/${name}`;
      wanted.set(key, (wanted.get(key) ?? 0) + 1);
    }
  same('tool_breakdown rows', toolRows.length, wanted.size);
  for (const [key, count] of wanted) {
    const [agent, name] = key.split('/') as [string, string];
    const row = toolRows.find((r) => r.agent_name === agent && r.tool_name === name);
    if (!row) fail(`tool_breakdown: no row for ${key}`);
    same(`tool_breakdown ${key} call_count`, row.call_count, count);
    same(`tool_breakdown ${key} parent_tool`, row.parent_tool, agent === ROOT ? undefined : 'task');
  }

  // Totals are the sums of the breakdown rows.
  const total = (k: string) => rows.reduce((a, r) => a + Number(r[k] ?? 0), 0);
  same('llm_call_count = sum of rows', p.llm_call_count, total('call_count'));
  same('total_input_tokens = sum of rows', p.total_input_tokens, total('input_tokens'));
  same('total_output_tokens = sum of rows', p.total_output_tokens, total('output_tokens'));
  same(
    'total_cached_input_tokens = sum of rows',
    p.total_cached_input_tokens,
    total('cached_input_tokens'),
  );
  same(
    'total_reasoning_tokens = sum of rows',
    p.total_reasoning_tokens ?? 0,
    total('reasoning_tokens'),
  );
  if (Math.abs(Number(p.total_cost_usd) - total('cost_usd')) > 1e-9)
    fail(`total_cost_usd: ${String(p.total_cost_usd)} is not the rows' sum ${total('cost_usd')}`);
  same(
    'tool_call_count = sum of tool rows',
    p.tool_call_count,
    toolRows.reduce((a, r) => a + Number(r.call_count), 0),
  );
}
