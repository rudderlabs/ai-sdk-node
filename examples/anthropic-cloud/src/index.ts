// @rudderstack/ai with Anthropic models on Amazon Bedrock (AnthropicBedrock) or Google Vertex AI
// (AnthropicVertex): one answer, then one streamed answer. Set ANTHROPIC_CLOUD to bedrock or
// vertex. Run with `npm start` (reads .env).
import { randomUUID } from 'node:crypto';
import { AnthropicBedrock } from '@anthropic-ai/bedrock-sdk';
import { AnthropicVertex } from '@anthropic-ai/vertex-sdk';
import Analytics from '@rudderstack/rudder-sdk-node';
import { OAuth2Client } from 'google-auth-library';
import { aiInteraction, configure, registerPrice } from '@rudderstack/ai';
import { wrapAnthropic } from '@rudderstack/ai/anthropic';
import { MODEL, PRICE } from './prices.ts';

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

const cloud = process.env.ANTHROPIC_CLOUD ?? 'bedrock';
if (cloud !== 'bedrock' && cloud !== 'vertex') {
  console.error('ANTHROPIC_CLOUD must be bedrock or vertex.');
  process.exit(1);
}
// The provider label is what the wrapper reports (OpenTelemetry names); prices are per provider.
const provider = cloud === 'bedrock' ? 'aws.bedrock' : 'gcp.vertex_ai';
// A Bedrock inference profile (`us.anthropic.claude-haiku-4-5-...`) and a Vertex ID
// (`claude-haiku-4-5@20251001`) both match the price registered for `claude-haiku-4-5`.
registerPrice(MODEL, { ...PRICE, provider });

function withToken(token: string): OAuth2Client {
  const auth = new OAuth2Client();
  auth.setCredentials({ access_token: token });
  return auth;
}

const client =
  cloud === 'bedrock'
    ? new AnthropicBedrock({
        apiKey: requireEnv('AWS_BEARER_TOKEN_BEDROCK'),
        awsRegion: requireEnv('AWS_REGION'),
        baseURL: process.env.ANTHROPIC_BEDROCK_BASE_URL,
      })
    : new AnthropicVertex({
        projectId: requireEnv('ANTHROPIC_VERTEX_PROJECT_ID'),
        region: requireEnv('CLOUD_ML_REGION'),
        // An access token (`gcloud auth print-access-token`), else Application Default Credentials.
        ...(process.env.ANTHROPIC_VERTEX_ACCESS_TOKEN && {
          authClient: withToken(process.env.ANTHROPIC_VERTEX_ACCESS_TOKEN),
        }),
        baseURL: process.env.ANTHROPIC_VERTEX_BASE_URL,
      });
const anthropic = wrapAnthropic(client, { provider });
const model =
  cloud === 'bedrock'
    ? (process.env.BEDROCK_MODEL_ID ?? 'us.anthropic.claude-haiku-4-5-20251001-v1:0')
    : (process.env.VERTEX_MODEL_ID ?? 'claude-haiku-4-5@20251001');

const identity = {
  userId: 'user_42',
  anonymousId: '3f2b8c1e-7a4d-4e9b-b6c5-0d1e2f3a4b5c', // placeholder: forward your browser SDK's
  conversationId: randomUUID(),
  feature: 'anthropic_cloud_example',
};
const text = (content: Array<{ type: string; text?: string }>) =>
  content.map((block) => (block.type === 'text' ? block.text : '')).join('');

try {
  const question = 'Can I change the delivery address after ordering?';
  await aiInteraction({ ...identity, promptText: question }, async (interaction) => {
    const message = await anthropic.messages.create({
      model,
      max_tokens: 300,
      system: 'You are a concise support assistant for an online shop.',
      messages: [{ role: 'user', content: question }],
    });
    console.log(text(message.content));
    interaction.end({ responseText: text(message.content) });
  });

  const greeting = 'Say hello in five words.';
  await aiInteraction({ ...identity, promptText: greeting }, async (interaction) => {
    const stream = anthropic.messages.stream({
      model,
      max_tokens: 100,
      messages: [{ role: 'user', content: greeting }],
    });
    stream.on('text', (delta) => process.stdout.write(delta));
    const message = await stream.finalMessage();
    process.stdout.write('\n');
    interaction.end({ responseText: text(message.content) });
  });
} catch (err) {
  // The failure is already recorded: ai_response_received carries response_status and error_type.
  console.error(`AI request failed: ${err instanceof Error ? err.message : String(err)}`);
  process.exitCode = 1;
} finally {
  await analytics.flush();
}
