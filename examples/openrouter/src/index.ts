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

const openrouter = wrapOpenAI(
  new OpenAI({
    apiKey: requireEnv('OPENROUTER_API_KEY'),
    baseURL: process.env.OPENROUTER_BASE_URL ?? 'https://openrouter.ai/api/v1',
  }),
  { provider: 'openrouter' },
);
const model = process.env.OPENROUTER_MODEL ?? 'deepseek/deepseek-chat-v3-0324:free';

try {
  const response = await aiInteraction(
    {
      userId: 'user_42',
      conversationId: 'openrouter-example',
      feature: 'openrouter_example',
    },
    () =>
      openrouter.chat.completions.create({
        model,
        messages: [{ role: 'user', content: 'Reply with one short greeting.' }],
      }),
  );
  console.log(response.choices[0]?.message.content ?? 'No response text');
  const gatewayCost = (response.usage as { cost?: unknown } | null)?.cost;
  console.log(`OpenRouter served ${response.model}; usage.cost=${String(gatewayCost)}`);
} catch (err) {
  console.error(`OpenRouter request failed: ${err instanceof Error ? err.message : String(err)}`);
  process.exitCode = 1;
} finally {
  await analytics.flush();
}
