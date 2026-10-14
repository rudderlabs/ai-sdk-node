// Azure OpenAI through the real OpenAI SDK: one streamed answer with usage and an explicit
// deployment-to-model mapping for pricing. Run with `npm start` (reads .env).
import { randomUUID } from 'node:crypto';
import Analytics from '@rudderstack/rudder-sdk-node';
import { AzureOpenAI } from 'openai';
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
const deployment = requireEnv('AZURE_OPENAI_DEPLOYMENT');
const model = process.env.AZURE_OPENAI_MODEL ?? 'gpt-4o-mini';

// Azure deployment names are arbitrary. Events retain `deployment`; the explicit mapping is used
// only to match the base-model price. No prices or deployment guesses ship with the library.
configure({
  analytics,
  captureContent: true,
  azureDeploymentModels: { [deployment]: model },
});
registerPrice(model, {
  inputPerMtok: 0.15,
  outputPerMtok: 0.6,
  cachedInputPerMtok: 0.075,
  provider: 'azure.ai.openai',
});

const azure = wrapOpenAI(
  new AzureOpenAI({
    apiKey: requireEnv('AZURE_OPENAI_API_KEY'),
    apiVersion: process.env.OPENAI_API_VERSION ?? '2024-10-21',
    deployment,
    ...(process.env.AZURE_OPENAI_BASE_URL
      ? { baseURL: process.env.AZURE_OPENAI_BASE_URL }
      : { endpoint: requireEnv('AZURE_OPENAI_ENDPOINT') }),
  }),
  { provider: 'azure.ai.openai', streamUsage: true },
);

const question = 'How long does standard shipping usually take?';

try {
  await aiInteraction(
    {
      userId: 'user_42',
      // The anonymousId your browser SDK sent (placeholder), so AI events join the user journey.
      anonymousId: '3f2b8c1e-7a4d-4e9b-b6c5-0d1e2f3a4b5c',
      conversationId: randomUUID(),
      feature: 'azure_openai_example',
      promptText: question,
    },
    async (interaction) => {
      const stream = await azure.chat.completions.create({
        // AzureOpenAI routes with its configured deployment; using it here also makes the
        // requested model and the deployment retained in the event unambiguous.
        model: deployment,
        stream: true,
        messages: [
          { role: 'system', content: 'You are a concise support assistant for an online shop.' },
          { role: 'user', content: question },
        ],
      });
      let answer = '';
      for await (const chunk of stream) {
        const text = chunk.choices[0]?.delta.content ?? '';
        answer += text;
        process.stdout.write(text);
      }
      process.stdout.write('\n');
      interaction.setOutcome('answered');
      interaction.end({ responseText: answer });
    },
  );
} catch (err) {
  console.error(`AI request failed: ${err instanceof Error ? err.message : String(err)}`);
  process.exitCode = 1;
} finally {
  await analytics.flush();
}
