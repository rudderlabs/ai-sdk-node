// @rudderstack/ai with Azure OpenAI: a streamed answer from a deployment, with its token usage
// (stream_options.include_usage). Run with `npm start` (reads .env).
import { randomUUID } from 'node:crypto';
import Analytics from '@rudderstack/rudder-sdk-node';
import { AzureOpenAI } from 'openai';
import { aiInteraction, configure, registerPrice } from '@rudderstack/ai';
import { wrapOpenAI } from '@rudderstack/ai/openai';
import { BASE_MODEL, PRICE } from './prices.ts';

function requireEnv(name: string): string {
  const value = process.env[name];
  if (!value) {
    console.error(`Missing ${name}. Copy .env.example to .env and fill it in.`);
    process.exit(1);
  }
  return value;
}

const deployment = process.env.AZURE_OPENAI_DEPLOYMENT ?? 'support-chat';
const baseModel = process.env.AZURE_OPENAI_BASE_MODEL ?? BASE_MODEL;

const analytics = new Analytics(requireEnv('RUDDERSTACK_WRITE_KEY'), {
  dataPlaneUrl: requireEnv('RUDDERSTACK_DATA_PLANE_URL'),
});
// Events carry the model Azure reports (the deployment's base model, e.g. gpt-4o-mini-2024-07-18).
// The mapping prices a call by its deployment name when a response names no model.
configure({
  analytics,
  captureContent: true,
  azureDeploymentModels: { [deployment]: baseModel },
});
registerPrice(baseModel, { ...PRICE, provider: 'azure.ai.openai' });

const azure = new AzureOpenAI({
  apiKey: requireEnv('AZURE_OPENAI_API_KEY'),
  endpoint: requireEnv('AZURE_OPENAI_ENDPOINT'),
  apiVersion: process.env.AZURE_OPENAI_API_VERSION ?? '2024-10-21',
  deployment,
});
// streamUsage asks streamed calls for their usage; Azure supports it from API version 2024-10-21.
const openai = wrapOpenAI(azure, { provider: 'azure.ai.openai', streamUsage: true });

const question = 'Can I change the delivery address after ordering?';
try {
  await aiInteraction(
    {
      userId: 'user_42',
      anonymousId: '3f2b8c1e-7a4d-4e9b-b6c5-0d1e2f3a4b5c', // placeholder: forward your browser SDK's
      conversationId: randomUUID(),
      feature: 'azure_openai_example',
      promptText: question,
    },
    async (interaction) => {
      // With a deployment client the model field names the deployment.
      const stream = await openai.chat.completions.create({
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
      interaction.end({ responseText: answer });
    },
  );
} catch (err) {
  // The failure is already recorded: ai_response_received carries response_status and error_type.
  console.error(`AI request failed: ${err instanceof Error ? err.message : String(err)}`);
  process.exitCode = 1;
} finally {
  await analytics.flush();
}
