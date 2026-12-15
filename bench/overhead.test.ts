// Per-interaction and per-MCP-call overhead. Run with `npm run bench`; BENCH_OPS and BENCH_BATCHES
// scale it, `-t <scenario>` picks scenarios. The same scenario IDs run in the Python and Go SDKs.

import { randomUUID } from 'node:crypto';
import type OpenAI from 'openai';
import { afterAll, it } from 'vitest';
import { aiInteraction, configure } from '../src/index.ts';
import { wrapMcpServer } from '../src/mcp/index.ts';
import { wrapOpenAI } from '../src/openai/index.ts';
import { report, run, type Result, type Scenario } from './harness.ts';
import {
  chatParams,
  CJK_TEXT,
  connectMcp,
  EMOJI_TEXT,
  fakeOpenAI,
  LONG_PROMPT,
  mcpServer,
  nullAnalytics,
} from './support.ts';

const TIMEOUT = 600_000;
const STREAM_CHUNKS = 100;
const user = { userId: 'bench-user', conversationId: 'bench-conversation' };
const results: Result[] = [];

afterAll(() => {
  if (results.length) process.stdout.write(`\n${report(results)}\n`);
});

function settings({ captureContent = false, emitSpans = false, emitLlmCalls = false } = {}): void {
  configure({
    analytics: nullAnalytics,
    captureContent,
    emitSpans,
    emitLlmCalls,
    flushOnExit: false,
  });
}

async function consume(client: OpenAI): Promise<void> {
  // Ask for usage on both sides: the fake always sends it, and the wrapper would otherwise hide it.
  const stream = await client.chat.completions.create({
    ...chatParams,
    stream: true,
    stream_options: { include_usage: true },
  });
  for await (const _ of stream);
}

// `long: true` is the 4 KB prompt and answer; a string uses that text for both.
function openaiScenario(
  id: string,
  what: string,
  options: { long?: boolean | string } = {},
): Scenario {
  const long = options.long ?? false;
  const raw = fakeOpenAI({ longAnswer: long });
  const wrapped = wrapOpenAI(fakeOpenAI({ longAnswer: long }));
  const prompt = typeof long === 'string' ? long : LONG_PROMPT;
  const params = long
    ? { ...chatParams, messages: [{ role: 'user' as const, content: prompt }] }
    : chatParams;
  const start = long ? { ...user, promptText: prompt } : user;
  return {
    id,
    what,
    baseline: () => raw.chat.completions.create(params),
    sdk: () => aiInteraction(start, () => wrapped.chat.completions.create(params)),
  };
}

function streamScenario(id: string, what: string): Scenario {
  const raw = fakeOpenAI({ streamChunks: STREAM_CHUNKS });
  const wrapped = wrapOpenAI(fakeOpenAI({ streamChunks: STREAM_CHUNKS }));
  return {
    id,
    what,
    baseline: () => consume(raw),
    sdk: () => aiInteraction(user, () => consume(wrapped)),
    units: { name: 'chunk', count: STREAM_CHUNKS },
    scale: 0.2,
  };
}

async function bench(scenario: Scenario, options?: Parameters<typeof settings>[0]): Promise<void> {
  settings(options);
  results.push(await run(scenario));
}

it(
  'interaction/manual',
  () =>
    bench({
      id: 'interaction/manual',
      what: 'aiInteraction with one recordCall',
      sdk: () =>
        aiInteraction(user, (interaction) => {
          interaction.recordCall({
            provider: 'openai',
            model: 'gpt-4.1-mini',
            inputTokens: 12,
            outputTokens: 5,
          });
        }),
    }),
  TIMEOUT,
);

it(
  'interaction/tool-no-rule',
  () =>
    bench({
      id: 'interaction/tool-no-rule',
      what: 'one argument and result report without a matching tool rule',
      sdk: () =>
        aiInteraction(user, (interaction) => {
          interaction.recordToolCall(1, [{ id: 'call', name: 'lookup', args: { key: 'profile' } }]);
          interaction.recordToolResult('call', { result: { found: true }, error: false });
        }),
    }),
  TIMEOUT,
);

// Every event walks the app context for cycles before encoding it (SDK-7314).
const appContext = Object.fromEntries(
  Array.from({ length: 50 }, (_, i) => [
    `key_${i}`,
    { a: i, b: `value-${i}`, c: [1, 2, 3], d: { e: true } },
  ]),
);

it(
  'interaction/app-context',
  () =>
    bench({
      id: 'interaction/app-context',
      what: 'aiInteraction with one recordCall and a 50-key nested context',
      sdk: () =>
        aiInteraction({ ...user, context: appContext }, (interaction) => {
          interaction.recordCall({
            provider: 'openai',
            model: 'gpt-4.1-mini',
            inputTokens: 12,
            outputTokens: 5,
          });
        }),
    }),
  TIMEOUT,
);

it(
  'interaction/openai',
  () => bench(openaiScenario('interaction/openai', 'one wrapped chat completion')),
  TIMEOUT,
);

it(
  'interaction/openai-stream',
  () =>
    bench(
      streamScenario(
        'interaction/openai-stream',
        `one streamed chat completion, ${String(STREAM_CHUNKS)} chunks`,
      ),
    ),
  TIMEOUT,
);

it(
  'interaction/openai+content',
  () =>
    bench(
      openaiScenario(
        'interaction/openai+content',
        '4 KB prompt and answer, captureContent and emitLlmCalls on, all text masked',
        { long: true },
      ),
      { captureContent: true, emitLlmCalls: true },
    ),
  TIMEOUT,
);

it(
  'interaction/openai+content-cjk',
  () =>
    bench(
      openaiScenario(
        'interaction/openai+content-cjk',
        'CJK text with fullwidth punctuation, captureContent and emitLlmCalls on, all text masked',
        { long: CJK_TEXT },
      ),
      { captureContent: true, emitLlmCalls: true },
    ),
  TIMEOUT,
);

it(
  'interaction/openai+content-emoji',
  () =>
    bench(
      openaiScenario(
        'interaction/openai+content-emoji',
        'emoji with ZWJ sequences, captureContent and emitLlmCalls on, all text masked',
        { long: EMOJI_TEXT },
      ),
      { captureContent: true, emitLlmCalls: true },
    ),
  TIMEOUT,
);

it(
  'interaction/openai+spans',
  () =>
    bench(openaiScenario('interaction/openai+spans', 'interaction/openai with emitSpans'), {
      emitSpans: true,
    }),
  TIMEOUT,
);

it(
  'interaction/openai-stream+spans',
  () =>
    bench(
      streamScenario('interaction/openai-stream+spans', 'interaction/openai-stream with emitSpans'),
      {
        emitSpans: true,
      },
    ),
  TIMEOUT,
);

it(
  'mcp/tools-call',
  async () => {
    const plain = await connectMcp(mcpServer('bench-plain'));
    const server = mcpServer('bench-mcp');
    wrapMcpServer(server, { analytics: nullAnalytics });
    const wrapped = await connectMcp(server);
    // A new interaction ID per call, as from an agent answering many users.
    const call = (client: typeof plain) =>
      client.callTool({
        name: 'lookup_order',
        arguments: { order: 'A-1' },
        _meta: { 'com.rudderstack/interaction_id': randomUUID() },
      });
    try {
      await bench({
        id: 'mcp/tools-call',
        what: 'one tools/call through wrapMcpServer, in-memory transport',
        baseline: () => call(plain),
        sdk: () => call(wrapped),
      });
    } finally {
      await Promise.all([plain.close(), wrapped.close()]);
    }
  },
  TIMEOUT,
);
