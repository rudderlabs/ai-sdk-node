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
import { afterAll, beforeAll, beforeEach, expect, it } from 'vitest';
import packageJson from '../../../package.json' with { type: 'json' };
import { checkEvents, ready } from './expected.ts';

const cwd = fileURLToPath(new URL('..', import.meta.url));
let llm: MockLlmServer;
let dataPlane: MockDataPlane;
beforeAll(async () => {
  [llm, dataPlane] = await Promise.all([startMockLlmServer(), startMockDataPlane()]);
});
beforeEach(() => {
  dataPlane.events.length = 0;
});
afterAll(() => Promise.all([llm.close(), dataPlane.close()]));

it.each([
  ['abort', 'node-streaming-failures', 0],
  ['provider-error', 'node-streaming-failures-provider-error', 1],
])(
  '%s: keeps the tokens and parallel tool calls seen before the failure',
  async (scenario, name, code) => {
    const cassette = readCassette(`examples/${name}.json`);
    replayCassette(llm, cassette);
    const run = runExample('src/index.ts', { cwd, args: [scenario], env: mockEnv(llm, dataPlane) });
    expect(await run.exited, run.output()).toBe(code);
    expect(llm.pending()).toBe(0);
    const events = await dataPlane.waitFor(ready);
    assertEventsConform(events, packageJson.version);
    expect(events.map((e) => e.event)).toEqual(['ai_user_prompt_created', 'ai_response_received']);
    checkEvents(events, cassette);
  },
);
