// Runs examples against a real model server through the recording proxy and checks every
// emitted event against the recorded provider traffic (spec/fixtures/CASSETTE-FORMAT.md).
// The live tier also runs the MCP examples against the real data plane (DATA_PLANE_EXAMPLES).
//   node scripts/run-tier.mjs ollama|litellm|live [example ...]
import { mkdtempSync } from 'node:fs';
import { appendFile, mkdir, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  assertCassetteEvents,
  assertCassetteRuns,
  assertEventsConform,
  providerFacts,
  routeOf,
  runExample,
  startMockDataPlane,
  startRecordingProxy,
} from '../testkit/src/index.ts';

const EXAMPLES = {
  openai: { cassette: 'node-openai', provider: 'openai' },
  anthropic: { cassette: 'node-anthropic', provider: 'anthropic' },
  mastra: { cassette: 'node-mastra', provider: 'anthropic', check: 'mastra' },
  'openai-responses': { cassette: 'node-openai-responses', provider: 'openai' },
  'anthropic-thinking-cache': { cassette: 'node-anthropic-thinking-cache', provider: 'anthropic' },
  // Live, the provider rarely throttles: the recording is then the one successful call.
  'provider-retries': { cassette: 'node-provider-retries', provider: 'anthropic' },
  'azure-openai': { cassette: 'node-azure-openai', provider: 'azure.ai.openai' },
  // Gemini API through wrapGoogleGenAI (the mock tier replays spec/fixtures/cassettes/google-genai.json).
  'google-genai': { cassette: 'node-google-genai', provider: 'gcp.gemini' },
  'google-adk': { cassette: 'node-google-adk', provider: 'gcp.gemini' },
  'google-adk-agent-tool': {
    dir: 'google-adk',
    cassette: 'node-google-adk-agent-tool',
    provider: 'gcp.gemini',
    args: ['agent-tool'],
  },
  // `dir`: the example directory, when one example records several cassettes.
  'anthropic-cloud-bedrock': {
    dir: 'anthropic-cloud',
    cassette: 'node-anthropic-cloud-bedrock',
    provider: 'aws.bedrock',
    env: { ANTHROPIC_CLOUD: 'bedrock' },
  },
  'anthropic-cloud-vertex': {
    dir: 'anthropic-cloud',
    cassette: 'node-anthropic-cloud-vertex',
    provider: 'gcp.vertex_ai',
    env: { ANTHROPIC_CLOUD: 'vertex' },
  },
  langchain: {
    cassette: 'node-langchain-openai',
    provider: 'openai',
    env: { LLM_PROVIDER: 'openai' },
  },
  'vercel-ai-sdk': {
    cassette: 'node-vercel-ai-sdk-openai',
    provider: 'openai',
    env: { LLM_PROVIDER: 'openai' },
  },
  // Reported under the served model's vendor (openai/gpt-oss-20b -> openai).
  openrouter: { cassette: 'node-openrouter', provider: 'openrouter' },
  // LiteLLM tier only: the proxy falls back from a model Ollama lacks to the local model.
  'litellm-proxy': { cassette: 'node-litellm-proxy', provider: 'litellm', live: false },
  // Claude orchestrator and billing subagent, Gemini researcher: live needs both keys.
  'deep-agents': {
    cassette: 'node-deep-agents',
    provider: 'anthropic',
    providers: ['anthropic', 'google'],
    check: 'deep-agents',
  },
  // Two processes, one answer: paused at interrupt(), then resumed from the checkpoint.
  'langgraph-checkpoint': {
    cassette: 'node-langgraph-checkpoint',
    provider: 'anthropic',
    env: () => ({
      LLM_PROVIDER: 'anthropic',
      LANGGRAPH_CHECKPOINT_FILE: join(mkdtempSync(join(tmpdir(), 'langgraph-')), 'checkpoint.json'),
    }),
    runs: [[], ['resume']],
    overrides: [{ status: 'paused' }, { status: 'success' }],
  },
  // `args`: passed to src/index.ts; `check`: the example's test/expected.ts, whose ready() and
  // checkEvents() replace the defaults.
  'cookieless-bot': {
    cassette: 'node-cookieless-bot',
    provider: 'anthropic',
    check: 'cookieless-bot',
  },
  // One handler invocation that flushes before returning.
  'lambda-handler': {
    cassette: 'node-lambda-handler',
    provider: 'openai',
    check: 'lambda-handler',
  },
  // The MCP tool on a real local server over stdio; the HTTP transport replays the same calls.
  'claude-agent-sdk': {
    cassette: 'node-claude-agent-sdk-mcp',
    provider: 'anthropic',
    // No session-title call: the recording holds the agent's own calls only, as in replay.
    env: () => ({
      CLAUDE_CONFIG_DIR: mkdtempSync(join(tmpdir(), 'claude-example-')),
      CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1',
    }),
    check: 'claude-agent-sdk',
  },
  // Only the user abort runs live: a provider cannot be made to fail mid-stream on demand.
  'streaming-failures': {
    cassette: 'node-streaming-failures',
    provider: 'anthropic',
    args: ['abort'],
    check: 'streaming-failures',
  },
};

// Live tier only: these send to the RudderStack source in RUDDERSTACK_WRITE_KEY /
// RUDDERSTACK_DATA_PLANE_URL, not to a local data plane, and must exit 0. Their events are
// checked field by field against the mock data plane in `npm run test:examples`.
const DATA_PLANE_EXAMPLES = {
  'mcp-server': { entry: 'src/demo.ts' },
  'mcp-server-lowlevel': { entry: 'src/demo.ts' },
  'mcp-server-v2': { entry: 'src/demo.ts' },
  'openai-agents-mcp': { entry: 'src/index.ts', keys: ['OPENAI_API_KEY'] },
};

const LOCAL_MODEL = 'qwen3:1.7b';
// The settings a live run needs; the first is the provider's key.
const KEYS = {
  openai: ['OPENAI_API_KEY'],
  anthropic: ['ANTHROPIC_API_KEY'],
  openrouter: ['OPENROUTER_API_KEY'],
  google: ['GOOGLE_API_KEY'],
  'gcp.gemini': ['GEMINI_API_KEY'],
  'azure.ai.openai': ['AZURE_OPENAI_API_KEY', 'AZURE_OPENAI_ENDPOINT'],
  // A Bedrock API key: the proxy changes the host, which would break a SigV4 signature.
  'aws.bedrock': ['AWS_BEARER_TOKEN_BEDROCK', 'AWS_REGION'],
  'gcp.vertex_ai': [
    'ANTHROPIC_VERTEX_ACCESS_TOKEN',
    'ANTHROPIC_VERTEX_PROJECT_ID',
    'CLOUD_ML_REGION',
  ],
};
const UPSTREAMS = {
  openai: () => 'https://api.openai.com',
  anthropic: () => 'https://api.anthropic.com',
  openrouter: () => 'https://openrouter.ai',
  google: () => 'https://generativelanguage.googleapis.com',
  'gcp.gemini': () => 'https://generativelanguage.googleapis.com',
  'azure.ai.openai': () => process.env.AZURE_OPENAI_ENDPOINT,
  'aws.bedrock': () => `https://bedrock-runtime.${process.env.AWS_REGION}.amazonaws.com`,
  'gcp.vertex_ai': () => `https://${process.env.CLOUD_ML_REGION}-aiplatform.googleapis.com`,
};

const TIERS = {
  ollama: {
    examples: ['openai', 'vercel-ai-sdk', 'langchain', 'langgraph-checkpoint'],
    upstream: () => 'http://127.0.0.1:11434',
    // qwen3 otherwise thinks for minutes per call on CPU runners.
    bodyOverride: { pathSuffix: '/chat/completions', body: { reasoning_effort: 'none' } },
    uniqueCompletionIds: true,
    env: (proxy) => ({
      OPENAI_BASE_URL: `${proxy}/v1`,
      OPENAI_API_KEY: 'ollama',
      OPENAI_MODEL: LOCAL_MODEL,
      LLM_PROVIDER: 'openai',
    }),
  },
  litellm: {
    examples: ['anthropic', 'litellm-proxy'],
    upstream: () => 'http://127.0.0.1:4000',
    env: (proxy) => ({
      ANTHROPIC_BASE_URL: proxy,
      ANTHROPIC_API_KEY: 'litellm',
      ANTHROPIC_MODEL: LOCAL_MODEL,
      LITELLM_BASE_URL: `${proxy}/v1`,
      LITELLM_API_KEY: 'litellm',
      // testkit/litellm/config.yaml: fails over to the local model.
      LITELLM_MODEL: 'unavailable-model',
    }),
  },
  live: {
    examples: Object.keys(EXAMPLES).filter((name) => EXAMPLES[name].live !== false),
    upstream: (provider) => UPSTREAMS[provider](),
    env: (proxy, provider) =>
      ({
        openai: { OPENAI_BASE_URL: `${proxy}/v1` },
        anthropic: { ANTHROPIC_BASE_URL: proxy },
        openrouter: { OPENROUTER_BASE_URL: `${proxy}/api/v1` },
        google: { GEMINI_BASE_URL: proxy },
        'gcp.gemini': { GEMINI_BASE_URL: proxy },
        'azure.ai.openai': { AZURE_OPENAI_ENDPOINT: proxy },
        'aws.bedrock': { ANTHROPIC_BEDROCK_BASE_URL: proxy },
        'gcp.vertex_ai': { ANTHROPIC_VERTEX_BASE_URL: `${proxy}/v1` },
      })[provider],
  },
};

const tierName = process.argv[2];
const tier = TIERS[tierName];
if (!tier) throw new Error(`usage: run-tier.mjs ${Object.keys(TIERS).join('|')}`);

/** Logs a visible skip, naming the variables that are not set, also in the job summary. */
async function skip(example, missing) {
  console.log(`${example}: skipped, not set (${missing.join(', ')})`);
  if (process.env.GITHUB_STEP_SUMMARY)
    await appendFile(
      process.env.GITHUB_STEP_SUMMARY,
      `- ${example} skipped: not set (${missing.join(', ')})\n`,
    );
}

async function runAgainstDataPlane(example) {
  const { entry, keys = [] } = DATA_PLANE_EXAMPLES[example];
  const missing = ['RUDDERSTACK_WRITE_KEY', 'RUDDERSTACK_DATA_PLANE_URL', ...keys].filter(
    (name) => !process.env[name],
  );
  if (missing.length) return skip(example, missing);
  const run = runExample(entry, {
    cwd: fileURLToPath(new URL(`../examples/${example}/`, import.meta.url)),
  });
  const code = await run.exited;
  console.log(run.output());
  if (code !== 0) throw new Error(`${example} exited ${code}`);
  console.log(`${example}: sent to the data plane`);
}

async function runOne(example) {
  const spec = EXAMPLES[example];
  const name = spec.cassette;
  // Ollama serves the OpenAI API whatever the example records live.
  const provider = tierName === 'ollama' ? 'openai' : spec.provider;
  const env = typeof spec.env === 'function' ? spec.env() : (spec.env ?? {});
  const expected = spec.check
    ? await import(`../examples/${spec.check}/test/expected.ts`)
    : undefined;
  const ready = expected?.ready ?? ((e) => e.some((x) => x.event === 'ai_response_received'));
  // Live, an example calling several providers sends each model route to its own provider.
  const providers = tierName === 'live' ? (spec.providers ?? [provider]) : [provider];
  const missing =
    tierName === 'live' ? providers.flatMap((p) => KEYS[p].filter((k) => !process.env[k])) : [];
  if (missing.length) {
    const keys = missing.join(', ');
    console.log(`${example}: skipped, no key (${keys})`);
    if (process.env.GITHUB_STEP_SUMMARY)
      await appendFile(process.env.GITHUB_STEP_SUMMARY, `- ${example} skipped: no key (${keys})\n`);
    return;
  }
  const upstream =
    providers.length > 1
      ? (path) =>
          tier.upstream(providers.find((p) => routeOf(path)?.startsWith(`${p}.`)) ?? provider)
      : tier.upstream(provider);
  const [proxy, dataPlane] = await Promise.all([
    startRecordingProxy({
      upstream,
      bodyOverride: tier.bodyOverride,
      uniqueCompletionIds: tier.uniqueCompletionIds,
    }),
    startMockDataPlane(),
  ]);
  try {
    // Each process's events, checked on their own when an answer spans processes.
    const runs = [];
    for (const args of spec.runs ?? [spec.args ?? []]) {
      const run = runExample('src/index.ts', {
        cwd: fileURLToPath(new URL(`../examples/${spec.dir ?? example}/`, import.meta.url)),
        args,
        env: {
          RUDDERSTACK_WRITE_KEY: 'tier-write-key',
          RUDDERSTACK_DATA_PLANE_URL: dataPlane.url,
          ...env,
          ...Object.assign({}, ...providers.map((p) => tier.env(proxy.url, p))),
        },
      });
      const code = await run.exited;
      console.log(run.output());
      if (code !== 0) {
        throw new Error(`${example} ${args.join(' ')} exited ${code}`);
      }
      const seen = runs.flat().length;
      const events = await dataPlane.waitFor((e) => ready(e.slice(seen)));
      runs.push(events.slice(seen));
    }
    await proxy.idle();
    const events = runs.flat();
    const cassette = proxy.cassette();
    assertEventsConform(events);
    // A router's call is reported under its served model's vendor prefix (openai/... -> openai;
    // the served models here need no alias, see spec/fixtures/providers-v0.1.json).
    const served = providerFacts(cassette).at(-1)?.model ?? '';
    const routed = ['openrouter', 'litellm'].includes(provider) && served.indexOf('/') > 0;
    const reported = routed ? served.split('/')[0] : provider;
    if (expected) expected.checkEvents(events, cassette);
    else if (spec.runs) assertCassetteRuns(runs, cassette, reported, spec.overrides);
    else assertCassetteEvents(events, cassette, reported);
    console.log(
      `${example}: ${events.length} event(s) match ${cassette.interactions.length} recorded call(s)`,
    );
  } finally {
    if (tierName === 'live') {
      // Same name as the committed cassette, so promoting a recording is a copy; written for a
      // failed run too, once an aborted stream has been recorded to its end.
      await proxy.idle();
      await mkdir('artifacts/cassettes/examples', { recursive: true });
      await writeFile(
        `artifacts/cassettes/examples/${name}.json`,
        `${JSON.stringify(proxy.cassette(), null, 2)}\n`,
      );
    }
    await Promise.all([proxy.close(), dataPlane.close()]);
  }
}

const failures = [];
// Optional example names after the tier run only those (e.g. to record one example).
const only = process.argv.slice(3);
const queue = [
  ...tier.examples.map((e) => [e, runOne]),
  ...(tierName === 'live' ? Object.keys(DATA_PLANE_EXAMPLES) : []).map((e) => [
    e,
    runAgainstDataPlane,
  ]),
];
for (const [example, run] of queue.filter(([e]) => !only.length || only.includes(e))) {
  try {
    await run(example);
  } catch (err) {
    console.error(`${example} failed:`, err);
    failures.push(example);
  }
}
if (failures.length) {
  console.error(`${tierName}: failed ${failures.join(', ')}`);
  process.exitCode = 1;
}
