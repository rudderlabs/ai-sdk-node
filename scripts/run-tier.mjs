// Runs examples against a real model server through the recording proxy and checks every
// emitted event against the recorded provider traffic (spec/fixtures/CASSETTE-FORMAT.md).
//   node scripts/run-tier.mjs ollama|litellm|live
import { appendFile, mkdir, writeFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import {
  assertCassetteEvents,
  assertEventsConform,
  providerFacts,
  runExample,
  startMockDataPlane,
  startRecordingProxy,
} from '../testkit/src/index.ts';

const EXAMPLES = {
  openai: { cassette: 'node-openai', provider: 'openai' },
  anthropic: { cassette: 'node-anthropic', provider: 'anthropic' },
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
};

const LOCAL_MODEL = 'qwen3:1.7b';
const KEYS = {
  openai: 'OPENAI_API_KEY',
  anthropic: 'ANTHROPIC_API_KEY',
  openrouter: 'OPENROUTER_API_KEY',
};
const UPSTREAMS = {
  openai: 'https://api.openai.com',
  anthropic: 'https://api.anthropic.com',
  openrouter: 'https://openrouter.ai',
};

const TIERS = {
  ollama: {
    examples: ['openai', 'vercel-ai-sdk', 'langchain'],
    upstream: () => 'http://127.0.0.1:11434',
    // qwen3 otherwise thinks for minutes per call on CPU runners.
    bodyOverride: { pathSuffix: '/chat/completions', body: { reasoning_effort: 'none' } },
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
    upstream: (provider) => UPSTREAMS[provider],
    env: (proxy, provider) =>
      ({
        openai: { OPENAI_BASE_URL: `${proxy}/v1` },
        anthropic: { ANTHROPIC_BASE_URL: proxy },
        openrouter: { OPENROUTER_BASE_URL: `${proxy}/api/v1` },
      })[provider],
  },
};

const tierName = process.argv[2];
const tier = TIERS[tierName];
if (!tier) throw new Error(`usage: run-tier.mjs ${Object.keys(TIERS).join('|')}`);

async function runOne(example) {
  const { cassette: name, provider, env = {} } = EXAMPLES[example];
  if (tierName === 'live' && !process.env[KEYS[provider]]) {
    console.log(`${example}: skipped, no key (${KEYS[provider]})`);
    if (process.env.GITHUB_STEP_SUMMARY)
      await appendFile(
        process.env.GITHUB_STEP_SUMMARY,
        `- ${example} skipped: no key (${KEYS[provider]})\n`,
      );
    return;
  }
  const [proxy, dataPlane] = await Promise.all([
    startRecordingProxy({ upstream: tier.upstream(provider), bodyOverride: tier.bodyOverride }),
    startMockDataPlane(),
  ]);
  try {
    const run = runExample('src/index.ts', {
      cwd: fileURLToPath(new URL(`../examples/${example}/`, import.meta.url)),
      env: {
        RUDDERSTACK_WRITE_KEY: 'tier-write-key',
        RUDDERSTACK_DATA_PLANE_URL: dataPlane.url,
        ...env,
        ...tier.env(proxy.url, provider),
      },
    });
    const code = await run.exited;
    console.log(run.output());
    const cassette = proxy.cassette();
    if (tierName === 'live') {
      // Same name as the committed cassette, so promoting a recording is a copy.
      await mkdir('artifacts/cassettes/examples', { recursive: true });
      await writeFile(
        `artifacts/cassettes/examples/${name}.json`,
        `${JSON.stringify(cassette, null, 2)}\n`,
      );
    }
    if (code !== 0) throw new Error(`${example} exited ${code}`);
    const events = await dataPlane.waitFor((e) =>
      e.some((x) => x.event === 'ai_response_received'),
    );
    assertEventsConform(events);
    // A router's call is reported under its served model's vendor prefix (openai/... -> openai;
    // the served models here need no alias, see spec/fixtures/providers-v0.1.json).
    const served = providerFacts(cassette).at(-1)?.model ?? '';
    const routed = ['openrouter', 'litellm'].includes(provider) && served.indexOf('/') > 0;
    assertCassetteEvents(events, cassette, routed ? served.split('/')[0] : provider);
    console.log(
      `${example}: ${events.length} event(s) match ${cassette.interactions.length} recorded call(s)`,
    );
  } finally {
    await Promise.all([proxy.close(), dataPlane.close()]);
  }
}

const failures = [];
for (const example of tier.examples) {
  try {
    await runOne(example);
  } catch (err) {
    console.error(`${example} failed:`, err);
    failures.push(example);
  }
}
if (failures.length) {
  console.error(`${tierName}: failed ${failures.join(', ')}`);
  process.exitCode = 1;
}
