import { randomUUID } from 'node:crypto';
import Analytics from '@rudderstack/rudder-sdk-node';
import OpenAI from 'openai';
import { aiInteraction, configure, registerPrice } from '@rudderstack/ai';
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
configure({ analytics, captureContent: true });
registerPrice('gpt-4.1-mini', {
  inputPerMtok: 0.4,
  outputPerMtok: 1.6,
  provider: 'openai',
});

const openai = wrapOpenAI(
  new OpenAI({
    apiKey: requireEnv('OPENAI_API_KEY'),
    maxRetries: 1,
    ...(process.env.OPENAI_BASE_URL ? { baseURL: process.env.OPENAI_BASE_URL } : {}),
  }),
);
const prompt = 'How long does standard shipping usually take?';

try {
  await aiInteraction(
    {
      userId: 'user_42',
      anonymousId: '3f2b8c1e-7a4d-4e9b-b6c5-0d1e2f3a4b5c',
      conversationId: randomUUID(),
      feature: 'openai_retry_example',
      promptText: prompt,
    },
    async (interaction) => {
      const response = await openai.chat.completions.create({
        model: 'gpt-4.1-mini',
        messages: [{ role: 'user', content: prompt }],
      });
      const answer = response.choices[0]?.message.content ?? '';
      interaction.setOutcome('answered');
      interaction.end({ responseText: answer });
      console.log(answer);
    },
  );
} catch (err) {
  console.error(`AI request failed: ${err instanceof Error ? err.message : String(err)}`);
  process.exitCode = 1;
} finally {
  await analytics.flush();
}
