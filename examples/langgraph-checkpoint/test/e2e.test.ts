import { randomUUID } from 'node:crypto';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  assertCassetteRuns,
  assertEventsConform,
  mockEnv,
  readCassette,
  replayCassette,
  runExample,
  startMockDataPlane,
  startMockLlmServer,
  type Cassette,
  type MockDataPlane,
  type MockLlmServer,
  type TrackedEvent,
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

const responses = (events: TrackedEvent[]) =>
  events.filter((e) => e.event === 'ai_response_received');

/** Runs the example, then its resume in a new process; returns each process's events. */
async function pauseAndResume(env: Record<string, string>) {
  dataPlane.events.length = 0;
  const threadId = `thread-${randomUUID()}`;
  const runEnv = {
    ...env,
    LANGGRAPH_CHECKPOINT_FILE: join(mkdtempSync(join(tmpdir(), 'langgraph-')), 'checkpoint.json'),
    LANGGRAPH_THREAD_ID: threadId,
  };
  const requestsBefore = llm.requests.length;
  const paused = runExample('src/index.ts', { cwd, env: runEnv });
  expect(await paused.exited, paused.output()).toBe(0);
  expect(paused.output()).toContain('paused for approval');
  const first = [...(await dataPlane.waitFor((e) => responses(e).length >= 1))];
  const firstCalls = llm.requests.length - requestsBefore;

  const resumed = runExample('src/index.ts', { cwd, env: runEnv, args: ['resume'] });
  expect(resumed.child.pid).not.toBe(paused.child.pid);
  expect(await resumed.exited, resumed.output()).toBe(0);
  const all = await dataPlane.waitFor((e) => responses(e).length >= 2);
  const second = all.slice(first.length);
  assertEventsConform(all, packageJson.version);

  // One answer: one prompt, paused in the first process, answered by the resume, nothing else.
  expect(first.map((e) => e.event)).toEqual(['ai_user_prompt_created', 'ai_response_received']);
  expect(second.map((e) => e.event)).toEqual(['ai_response_received']);
  for (const e of all) {
    expect(e.properties).toMatchObject({
      interaction_id: `report-${threadId}`,
      conversation_id: threadId,
    });
  }
  // The paused answer counts every call its process made: the plan and both Send branches of
  // the section subgraph.
  expect(responses(first)[0]!.properties!.llm_call_count).toBe(firstCalls);
  return { first, second, threadId };
}

it('pauses at interrupt() and resumes in a new process as the same answer (recorded cassette)', async () => {
  const cassette = readCassette('examples/node-langgraph-checkpoint.json');
  replayCassette(llm, cassette);
  const { first, second, threadId } = await pauseAndResume({
    ...mockEnv(llm, dataPlane),
    LLM_PROVIDER: 'anthropic',
  });
  expect(llm.pending()).toBe(0);
  assertCassetteRuns([first, second], cassette, 'anthropic', [
    { status: 'paused', conversation_id: threadId },
    { status: 'success', conversation_id: threadId, response: finalText(cassette) },
  ]);
});

it('pauses and resumes the same answer with an OpenAI-compatible model', async () => {
  const { first, second } = await pauseAndResume({
    ...mockEnv(llm, dataPlane),
    LLM_PROVIDER: 'openai',
  });
  expect(responses(first)[0]!.properties).toMatchObject({
    response_status: 'paused',
    primary_provider: 'openai',
  });
  expect(responses(second)[0]!.properties).toMatchObject({
    response_status: 'success',
    llm_call_count: 1,
  });
});

/** Text of the last recorded model reply: the report the resumed run answers with. */
function finalText(cassette: Cassette): string {
  const body = cassette.interactions.at(-1)!.response.body as {
    content: Array<{ type: string; text?: string }>;
  };
  return body.content.map((b) => b.text ?? '').join('');
}
