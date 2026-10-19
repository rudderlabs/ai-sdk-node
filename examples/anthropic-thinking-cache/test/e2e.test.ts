import { fileURLToPath } from 'node:url';
import {
  assertCassetteEvents,
  assertEventsConform,
  expectedCost,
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
import { afterAll, beforeAll, beforeEach, expect, it } from 'vitest';
import packageJson from '../../../package.json' with { type: 'json' };
import { PRICE } from '../src/prices.ts';

const cwd = fileURLToPath(new URL('..', import.meta.url));
let llm: MockLlmServer;
let dataPlane: MockDataPlane;
beforeAll(async () => {
  [llm, dataPlane] = await Promise.all([startMockLlmServer(), startMockDataPlane()]);
});
beforeEach(() => {
  llm.reset();
  dataPlane.events.length = 0;
});
afterAll(() => Promise.all([llm.close(), dataPlane.close()]));

type Json = Record<string, any>; // eslint-disable-line @typescript-eslint/no-explicit-any

/** Per call: the 1-hour cache writes and the answer's text (thinking blocks excluded). */
function recorded(cassette: Cassette): Array<{ write1h: number; text: string }> {
  return cassette.interactions.map(({ response }) => {
    if (!response.events) {
      const body = response.body as Json;
      return {
        write1h: body.usage.cache_creation.ephemeral_1h_input_tokens,
        text: body.content.map((b: Json) => (b.type === 'text' ? b.text : '')).join(''),
      };
    }
    const payloads = response.events.map((e) => e.payload as Json);
    const start = payloads.find((p) => p.type === 'message_start')!;
    return {
      write1h: start.message.usage.cache_creation.ephemeral_1h_input_tokens,
      text: payloads
        .filter((p) => p.type === 'content_block_delta' && p.delta.type === 'text_delta')
        .map((p) => p.delta.text)
        .join(''),
    };
  });
}

it('matches the recorded node-anthropic-thinking-cache cassette: thinking, 1-hour cache, cost', async () => {
  const cassette = readCassette('examples/node-anthropic-thinking-cache.json');
  replayCassette(llm, cassette);
  const run = runExample('src/index.ts', { cwd, env: mockEnv(llm, dataPlane) });
  expect(await run.exited, run.output()).toBe(0);
  const events = await dataPlane.waitFor((e) => e.length >= 4);
  assertEventsConform(events, packageJson.version);
  // Tokens (cached, cache writes, thinking as reasoning), model and finish reason per interaction.
  assertCassetteEvents(events, cassette, 'anthropic');
  expect(llm.pending()).toBe(0);

  // The recording shows the cache at work: the first call writes it for 1 hour, the second reads it.
  const calls = providerFacts(cassette).map((c) => c.usage);
  const extra = recorded(cassette);
  expect(extra[0]!.write1h).toBe(calls[0]!.cache_write);
  expect(calls[0]!.cache_write).toBeGreaterThan(0);
  expect(calls[1]!.cached).toBe(calls[0]!.cache_write);
  expect(calls.every((c) => c.reasoning > 0)).toBe(true);

  const responses = events.filter((e) => e.event === 'ai_response_received');
  responses.forEach((response, i) => {
    // 1-hour writes at their own rate; the answer leaves the thinking out.
    expect(response.properties!.total_cost_usd).toBe(
      expectedCost([{ ...calls[i]!, cache_write_1h: extra[i]!.write1h }], PRICE),
    );
    expect(response.properties!.response_text).toBe(extra[i]!.text);
  });

  const bodies = llm.requests.filter((r) => r.path === '/v1/messages').map((r) => r.body!);
  expect(bodies.map((b) => b.stream ?? false)).toEqual([false, true]);
  for (const body of bodies) {
    expect(body.thinking).toEqual({ type: 'enabled', budget_tokens: 1024 });
    expect(body.system).toEqual([
      expect.objectContaining({ cache_control: { type: 'ephemeral', ttl: '1h' } }),
    ]);
  }
});

it('reports a provider error (429), exits 1 and still delivers the error event', async () => {
  const throttled = {
    status: 429,
    json: {
      type: 'error',
      error: { type: 'rate_limit_error', message: 'Too many requests (mock)' },
    },
  };
  // The client's two default retries fail too.
  llm.script('anthropic.messages', throttled, throttled, throttled);
  const run = runExample('src/index.ts', { cwd, env: mockEnv(llm, dataPlane) });
  expect(await run.exited, run.output()).toBe(1);
  expect(run.output()).toContain('AI request failed');
  const events = await dataPlane.waitFor((e) => e.some((x) => x.event === 'ai_response_received'));
  assertEventsConform(events, packageJson.version);
  expect(events.find((e) => e.event === 'ai_response_received')!.properties).toMatchObject({
    response_status: 'error',
    error_type: 'rate_limit',
  });
});
