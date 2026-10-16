// LiteLLM proxy through the OpenAI client: one answer from a model group that fails over to
// another model. The proxy runs the fallback, so the app sees (and reports) one call: the served
// deployment (x-litellm-model-name) and the proxy's cost (x-litellm-response-cost).
// Run with `npm start` (reads .env).
import { randomUUID } from 'node:crypto';
import Analytics from '@rudderstack/rudder-sdk-node';
import OpenAI from 'openai';
import { aiInteraction, configure } from '@rudderstack/ai';
import { wrapOpenAI } from '@rudderstack/ai/openai';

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
configure({ analytics });

const litellm = wrapOpenAI(
  new OpenAI({
    apiKey: process.env.LITELLM_API_KEY ?? 'sk-litellm',
    baseURL: process.env.LITELLM_BASE_URL ?? 'http://127.0.0.1:4000/v1',
  }),
  { provider: 'litellm' },
);
// A model group with a fallback in the proxy's config (see README).
const model = process.env.LITELLM_MODEL ?? 'unavailable-model';

try {
  const response = await aiInteraction(
    {
      userId: 'user_42',
      // The anonymousId your browser SDK sent (placeholder), so AI events join the user journey.
      anonymousId: '3f2b8c1e-7a4d-4e9b-b6c5-0d1e2f3a4b5c',
      conversationId: randomUUID(),
      feature: 'litellm_proxy_example',
    },
    () =>
      litellm.chat.completions.create({
        model,
        messages: [{ role: 'user', content: 'How long does standard shipping usually take?' }],
      }),
  );
  console.log(response.choices[0]?.message.content ?? '');
} catch (err) {
  console.error(`AI request failed: ${err instanceof Error ? err.message : String(err)}`);
  process.exitCode = 1;
}

try {
  await analytics.flush();
} catch (err) {
  console.error(`RudderStack flush failed: ${err instanceof Error ? err.message : String(err)}`);
  process.exitCode = 1;
}
