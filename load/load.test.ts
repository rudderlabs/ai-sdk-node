// Sustained load: concurrent interactions (wrapped OpenAI calls, tool calls, streams, provider
// errors) and MCP tools/call requests, each from a new interaction, through the real RudderStack client to a
// local data plane. Phase 1 has a healthy data plane, phase 2 one that answers HTTP 500.
//
// Run with `npm run load`; LOAD_SECONDS (phase 1; phase 2 runs half as long), LOAD_RATE
// (interactions per second, each followed by one MCP call) and LOAD_WORKERS scale it. Phase 1 also
// waits while the RudderStack client's queue is half full: a fast machine outruns the client, which
// then drops events, and that says nothing about this SDK. Phase 2 lets the queue fill, and every
// event must be delivered, refused by the full queue, or lost after the client's retries. The same
// workload runs in the Python and Go SDKs.

import { appendFileSync } from 'node:fs';
import { performance } from 'node:perf_hooks';
import Analytics from '@rudderstack/rudder-sdk-node';
import type { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { expect, it, onTestFinished } from 'vitest';
import { aiInteraction, configure, flush } from '../src/index.ts';
import { state } from '../src/core/state.ts';
import { wrapMcpServer } from '../src/mcp/index.ts';
import { callState, memory, serverMemory } from '../src/mcp/memory.ts';
import { wrapOpenAI } from '../src/openai/index.ts';
import { chatParams, connectMcp, fakeOpenAI, mcpServer } from '../bench/support.ts';
import { startCountingDataPlane } from './data-plane.ts';

const SECONDS = Number(process.env.LOAD_SECONDS ?? 30);
const WORKERS = Number(process.env.LOAD_WORKERS ?? 200);
const RATE = Number(process.env.LOAD_RATE ?? 500);
/** Lowered from 10,000 so a short run fills the MCP maps and evicts from them. */
const MAX_MAP_ENTRIES = 2_000;
/** Allowed heap growth from the end of warm-up to the end of the run, after a full GC. */
const HEAP_GROWTH = 1.25;
const HEAP_SLACK = 8 * 1024 * 1024;
const SERVER = 'load-mcp';
const EVENTS = {
  prompts: 'ai_user_prompt_created',
  responses: 'ai_response_received',
  mcpCalls: 'mcp_tool_called',
} as const;
type Counts = Record<keyof typeof EVENTS, number>;

/** The client, counting by event name what its full queue refused and what it lost after retries. */
class CountingClient extends Analytics {
  readonly refused = new Map<string, number>();
  readonly lost = new Map<string, number>();

  private get internals(): { queue: unknown[]; maxInternalQueueSize: number } {
    return this as unknown as { queue: unknown[]; maxInternalQueueSize: number };
  }

  full(): boolean {
    return this.internals.queue.length >= this.internals.maxInternalQueueSize;
  }

  /** Over half full: phase 1 workers wait, so that phase measures the SDK, not the client's throughput. */
  backedUp(): boolean {
    return this.internals.queue.length > this.internals.maxInternalQueueSize / 2;
  }

  override track(message: Parameters<Analytics['track']>[0], callback?: () => void) {
    const name = message.event;
    if (this.full()) this.refused.set(name, (this.refused.get(name) ?? 0) + 1);
    // The client calls this per event with the error once its retries are spent.
    const counted = (err?: Error): void => {
      if (err) this.lost.set(name, (this.lost.get(name) ?? 0) + 1);
      (callback as unknown as ((err?: Error) => void) | undefined)?.(err);
    };
    return super.track(message, counted);
  }
}
const total = (counts: Map<string, number>): number =>
  [...counts.values()].reduce((a, b) => a + b, 0);

const tools = [
  {
    type: 'function' as const,
    function: { name: 'lookup_order', parameters: { type: 'object', properties: {} } },
  },
];
const gc = (globalThis as { gc?: () => void }).gc;

async function heapAfterGc(): Promise<number> {
  await new Promise((resolve) => setTimeout(resolve, 50));
  gc?.();
  return process.memoryUsage().heapUsed;
}

const mb = (bytes: number): string => (bytes / 1024 / 1024).toFixed(1);

it('keeps memory bounded and delivers every event under sustained load', async () => {
  expect(gc, 'run with --expose-gc (npm run load)').toBeTypeOf('function');
  const dataPlane = await startCountingDataPlane();
  const analytics = new CountingClient('LOAD_WRITE_KEY', {
    dataPlaneUrl: dataPlane.url,
    flushAt: 200,
    flushInterval: 1000,
    logLevel: 'none',
    errorHandler: () => {},
  });
  // Registered first, so a failed assertion or worker still releases everything.
  const sessions: Array<{ client: Client }> = [];
  onTestFinished(async () => {
    await Promise.allSettled(sessions.map(({ client }) => client.close()));
    await dataPlane.close();
    configure({ analytics: null, limits: null, onError: null });
  });
  const errors = new Map<string, number>();
  configure({
    analytics,
    flushOnExit: false,
    limits: { maxMapEntries: MAX_MAP_ENTRIES },
    onError: (_error, { kind }) => errors.set(kind, (errors.get(kind) ?? 0) + 1),
  });
  const openai = wrapOpenAI(fakeOpenAI({ streamChunks: 20, failEvery: 50 }));
  // One MCP server per connection, all with one name: their state is shared, as when a server is
  // rebuilt per request.
  for (let w = 0; w < WORKERS; w++) {
    const server = mcpServer(SERVER);
    wrapMcpServer(server);
    sessions.push({ client: await connectMcp(server) });
  }

  let seq = 0;
  const done = { interactions: 0, mcpCalls: 0 };

  async function turn(n: number): Promise<string | undefined> {
    let id: string | undefined;
    await aiInteraction(
      { userId: `user-${String(n % 50_000)}`, conversationId: `c-${String(n % 5_000)}` },
      async (interaction) => {
        id = interaction.id;
        if (n % 10 === 0) {
          const stream = await openai.chat.completions.create({ ...chatParams, stream: true });
          for await (const _ of stream);
          return;
        }
        const first = await openai.chat.completions.create({ ...chatParams, tools });
        const message = first.choices[0]!.message;
        const call = message.tool_calls?.[0];
        await openai.chat.completions.create({
          ...chatParams,
          tools,
          messages: [
            ...chatParams.messages,
            message,
            ...(call ? [{ role: 'tool' as const, tool_call_id: call.id, content: 'shipped' }] : []),
          ],
        });
      },
    ).catch(() => undefined); // every 50th provider request fails with 429
    return id;
  }

  async function phase(
    seconds: number,
    warmup?: () => Promise<void>,
    keepUp = false,
  ): Promise<number> {
    const started = performance.now();
    const until = started + seconds * 1000;
    let next = started;
    let warm: Promise<void> | undefined;
    // The first failure stops every worker at its next slot; it is rethrown once all have stopped.
    let failure: { error: unknown } | undefined;
    await Promise.all(
      sessions.map(async ({ client }) => {
        for (;;) {
          if (failure) break;
          // Claim a shared slot only when starting; sleepers recheck failure, the deadline and
          // the next start time so scheduler stalls cannot cause catch-up bursts.
          const now = performance.now();
          if (now >= until) break;
          if (now < next) {
            await new Promise((resolve) => setTimeout(resolve, next - now));
            continue;
          }
          if (keepUp && analytics.backedUp()) {
            next = now + 10; // every worker waits for the client to catch up
            continue;
          }
          next = now + 1000 / RATE;
          const n = seq++;
          const interactionId = await turn(n);
          done.interactions += 1;
          try {
            await client.callTool({
              name: 'lookup_order',
              arguments: { order: `A-${String(n % 100)}` },
              ...(interactionId
                ? { _meta: { 'com.rudderstack/interaction_id': interactionId } }
                : {}),
            });
          } catch (error) {
            failure ??= { error };
            break;
          }
          done.mcpCalls += 1;
          if (warmup && !warm && performance.now() - started > seconds * 250) warm = warmup();
        }
      }),
    );
    await warm;
    if (failure) throw failure.error;
    return (performance.now() - started) / 1000;
  }

  let warmHeap = 0;
  const phase1 = await phase(
    SECONDS,
    async () => {
      warmHeap = await heapAfterGc();
    },
    true,
  );
  const sent1 = { ...done };
  expect(await flush({ timeoutMs: 30_000 })).toBe(true);
  const delivered = (): Counts => ({
    prompts: dataPlane.counts.get(EVENTS.prompts) ?? 0,
    responses: dataPlane.counts.get(EVENTS.responses) ?? 0,
    mcpCalls: dataPlane.counts.get(EVENTS.mcpCalls) ?? 0,
  });
  const delivered1 = delivered();
  const refused1 = total(analytics.refused);
  analytics.refused.clear();
  analytics.lost.clear();

  dataPlane.failing = true;
  const phase2 = await phase(SECONDS / 2);
  dataPlane.failing = false;
  const recovered = await flush({ timeoutMs: 30_000 });
  const delivered2 = delivered();
  const sent2: Counts = {
    prompts: done.interactions - sent1.interactions,
    responses: done.interactions - sent1.interactions,
    mcpCalls: done.mcpCalls - sent1.mcpCalls,
  };
  // Each phase-2 event is delivered, refused by the full queue or lost after the client's retries.
  const accounted2 = Object.fromEntries(
    Object.entries(EVENTS).map(([key, event]) => [
      key,
      delivered2[key as keyof Counts] -
        delivered1[key as keyof Counts] +
        (analytics.refused.get(event) ?? 0) +
        (analytics.lost.get(event) ?? 0),
    ]),
  );
  await Promise.all(sessions.map(({ client }) => client.close()));
  const endHeap = await heapAfterGc();
  const calls = callState(SERVER);
  const server = serverMemory(SERVER);
  const maps = {
    'mcp.scopes': calls.scopes.size,
    'mcp.argHashes': calls.argHashes.size,
    'mcp.clients': calls.clients.size,
    'mcp.clientSeen': calls.clientSeen.size,
    'mcp.servers': memory.servers.size,
    'mcp.calls': memory.calls.size,
    'mcp.inputRequired': memory.inputRequired.size,
    'mcp.expiries': memory.expiries.size,
    'mcp.toolSchemas': server.toolSchemas.size,
    'mcp.nativeContext': server.nativeContext.size,
    'mcp.resources': server.resources.size,
    'mcp.templates': server.templates.length,
  };

  const summary = [
    `### Node.js load test (${process.version}, ${String(WORKERS)} workers, ${String(RATE)} interactions/s target)`,
    '',
    '| Phase | Seconds | Interactions | MCP calls | Interactions/s | Data plane |',
    '| --- | --- | --- | --- | --- | --- |',
    `| 1 healthy | ${phase1.toFixed(0)} | ${String(sent1.interactions)} | ${String(sent1.mcpCalls)} | ${(sent1.interactions / phase1).toFixed(0)} | ${String(delivered1.prompts)} prompts, ${String(delivered1.responses)} answers, ${String(delivered1.mcpCalls)} tool calls delivered; ${String(refused1)} events refused by the full client queue |`,
    `| 2 HTTP 500 | ${phase2.toFixed(0)} | ${String(done.interactions - sent1.interactions)} | ${String(done.mcpCalls - sent1.mcpCalls)} | ${((done.interactions - sent1.interactions) / phase2).toFixed(0)} | ${String(dataPlane.rejectedBatches)} batches rejected; ${String(total(analytics.refused))} events refused by the full client queue, ${String(total(analytics.lost))} lost after retries |`,
    '',
    `Heap after GC: ${mb(warmHeap)} MB after warm-up, ${mb(endHeap)} MB at the end. Open interactions at the end: ${String(state.openInteractions.size)}. MCP map sizes (cap ${String(MAX_MAP_ENTRIES)}): ${JSON.stringify(maps)}. Contained errors: ${JSON.stringify(Object.fromEntries(errors))}.`,
    '',
  ].join('\n');
  process.stdout.write(`\n${summary}\n`);
  if (process.env.GITHUB_STEP_SUMMARY)
    appendFileSync(process.env.GITHUB_STEP_SUMMARY, `${summary}\n`);

  expect(delivered1).toEqual({
    prompts: sent1.interactions,
    responses: sent1.interactions,
    mcpCalls: sent1.mcpCalls,
  });
  expect(dataPlane.rejectedBatches, 'phase 2 never reached a failing data plane').toBeGreaterThan(
    0,
  );
  expect(recovered, 'flush after the data plane recovered').toBe(true);
  expect(accounted2, 'each phase-2 event is delivered, refused by the full queue or lost').toEqual(
    sent2,
  );
  expect(state.openInteractions.size).toBe(0);
  expect(state.pausedInteractions.size).toBe(0);
  for (const size of Object.values(maps)) expect(size).toBeLessThanOrEqual(MAX_MAP_ENTRIES);
  if (done.mcpCalls > MAX_MAP_ENTRIES) {
    expect(calls.scopes.size).toBe(MAX_MAP_ENTRIES);
    expect(calls.argHashes.size).toBe(MAX_MAP_ENTRIES);
  }
  expect(errors.get('internal') ?? 0, 'no SDK step may fail').toBe(0);
  expect(endHeap).toBeLessThanOrEqual(warmHeap * HEAP_GROWTH + HEAP_SLACK);
});
