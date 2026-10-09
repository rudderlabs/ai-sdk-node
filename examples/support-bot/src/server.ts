// Starts the support bot. Run with `npm start` (reads .env).
import type { AddressInfo } from 'node:net';
import { createAnthropic } from '@ai-sdk/anthropic';
import { openai } from '@ai-sdk/openai';
import Analytics from '@rudderstack/rudder-sdk-node';
import { configure, registerPrice } from '@rudderstack/ai';
import { createApp } from './app.ts';

function requireEnv(name: string): string {
  const value = process.env[name];
  if (!value) {
    console.error(`Missing ${name}. Copy .env.example to .env and fill it in.`);
    process.exit(1);
  }
  return value;
}

const analytics = new Analytics(requireEnv('RUDDERSTACK_WRITE_KEY'), {
  dataPlaneUrl: requireEnv('RUDDERSTACK_DATA_PLANE_URL'),
});
// LLM_PROVIDER picks the model provider; it defaults to Anthropic when ANTHROPIC_API_KEY is set.
const provider =
  process.env.LLM_PROVIDER ?? (process.env.ANTHROPIC_API_KEY ? 'anthropic' : 'openai');
if (provider !== 'anthropic' && provider !== 'openai') {
  console.error(`LLM_PROVIDER must be anthropic or openai, got ${provider}`);
  process.exit(1);
}
requireEnv(provider === 'anthropic' ? 'ANTHROPIC_API_KEY' : 'OPENAI_API_KEY');

// Your negotiated prices, USD per 1M tokens. Models without a price report tokens only.
configure({
  prices: { 'gpt-4.1-mini': { inputPerMtok: 0.4, outputPerMtok: 1.6, cachedInputPerMtok: 0.1 } },
  // Content capture is opt-in (off by default in the library): review prompts and answers for PII before enabling it in production.
  captureContent: true,
});
registerPrice('gpt-4o-mini', { inputPerMtok: 0.15, outputPerMtok: 0.6, cachedInputPerMtok: 0.075 });
registerPrice('claude-haiku-4-5', {
  inputPerMtok: 1,
  outputPerMtok: 5,
  cachedInputPerMtok: 0.1,
  cacheWritePerMtok: 1.25,
  provider: 'anthropic',
});

// The AI SDK Anthropic provider wants the /v1 suffix that ANTHROPIC_BASE_URL omits.
const anthropicBaseURL = process.env.ANTHROPIC_BASE_URL
  ? `${process.env.ANTHROPIC_BASE_URL.replace(/\/$/, '')}/v1`
  : undefined;
const model =
  provider === 'anthropic'
    ? createAnthropic(anthropicBaseURL ? { baseURL: anthropicBaseURL } : {})(
        process.env.ANTHROPIC_MODEL ?? 'claude-haiku-4-5',
      )
    : openai(process.env.OPENAI_MODEL ?? 'gpt-4.1-mini');

const app = createApp({ analytics, model });
const server = app.listen(Number(process.env.PORT ?? 3000), () => {
  const { port } = server.address() as AddressInfo;
  console.log(`support bot listening on http://localhost:${port}`);
  console.log(
    `try: curl -N -X POST localhost:${port}/chat -H 'content-type: application/json' -d '{"message":"Where is my order 1234?"}'`,
  );
});

// Flush queued events before exiting so nothing is lost on deploys and restarts.
async function shutdown() {
  server.close();
  await analytics.flush();
  process.exit(0);
}
process.on('SIGTERM', () => void shutdown());
process.on('SIGINT', () => void shutdown());
