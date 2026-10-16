// OpenRouter through the OpenAI client: one streamed answer. The call is reported under the
// served model's vendor (`openai/...` -> `openai`) with OpenRouter's own `usage.cost`.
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

const openrouter = wrapOpenAI(
  new OpenAI({
    apiKey: requireEnv('OPENROUTER_API_KEY'),
    baseURL: process.env.OPENROUTER_BASE_URL ?? 'https://openrouter.ai/api/v1',
  }),
  { provider: 'openrouter' },
);
const model = process.env.OPENROUTER_MODEL ?? 'openai/gpt-oss-20b:free';

try {
  await aiInteraction(
    {
      userId: 'user_42',
      // The anonymousId your browser SDK sent (placeholder), so AI events join the user journey.
      anonymousId: '3f2b8c1e-7a4d-4e9b-b6c5-0d1e2f3a4b5c',
      conversationId: randomUUID(),
      feature: 'openrouter_example',
    },
    async () => {
      const stream = await openrouter.chat.completions.create({
        model,
        stream: true,
        messages: [{ role: 'user', content: 'How long does standard shipping usually take?' }],
      });
      for await (const chunk of stream) process.stdout.write(chunk.choices[0]?.delta.content ?? '');
      process.stdout.write('\n');
    },
  );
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
