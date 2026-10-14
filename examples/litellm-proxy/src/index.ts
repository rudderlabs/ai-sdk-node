import Analytics from '@rudderstack/rudder-sdk-node';
import OpenAI from 'openai';
import { aiInteraction, configure } from '@rudderstack/ai';
import { wrapOpenAI } from '@rudderstack/ai/openai';

function requireEnv(name: string): string {
  const value = process.env[name];
  if (!value) throw new Error(`Missing ${name}. Copy .env.example to .env and fill it in.`);
  return value;
}

const analytics = new Analytics(requireEnv('RUDDERSTACK_WRITE_KEY'), {
  dataPlaneUrl: requireEnv('RUDDERSTACK_DATA_PLANE_URL'),
});
configure({ analytics });

const litellm = wrapOpenAI(
  new OpenAI({
    apiKey: process.env.LITELLM_API_KEY ?? 'local-proxy-key',
    baseURL: requireEnv('LITELLM_BASE_URL'),
  }),
  { provider: 'litellm' },
);
const model = process.env.LITELLM_MODEL || 'fallback-chain';

try {
  const response = await aiInteraction(
    {
      userId: 'user_42',
      conversationId: 'litellm-proxy-example',
      feature: 'litellm_proxy_example',
    },
    () =>
      litellm.chat.completions.create({
        model,
        messages: [{ role: 'user', content: 'Reply with one short greeting.' }],
      }),
  );
  console.log(response.choices[0]?.message.content ?? 'No response text');
  console.log(`LiteLLM fallback served ${response.model}`);
} catch (err) {
  console.error(`LiteLLM request failed: ${err instanceof Error ? err.message : String(err)}`);
  process.exitCode = 1;
} finally {
  await analytics.flush();
}
