// @rudderstack/ai Anthropic examples: direct API advanced features, or the Anthropic SDK's
// Bedrock and Vertex clients. Run with `npm start -- [advanced|bedrock|vertex]`.
import { randomUUID } from 'node:crypto';
import { AnthropicBedrock } from '@anthropic-ai/bedrock-sdk';
import Anthropic from '@anthropic-ai/sdk';
import { AnthropicVertex } from '@anthropic-ai/vertex-sdk';
import Analytics from '@rudderstack/rudder-sdk-node';
import { aiInteraction, configure, registerPrice } from '@rudderstack/ai';
import { wrapAnthropic } from '@rudderstack/ai/anthropic';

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
// Content capture is opt-in (off by default in the library): review prompts and answers for PII before enabling it in production.
configure({ analytics, captureContent: true });

const mode = process.argv[2] ?? 'advanced';
const modes = ['advanced', 'bedrock', 'vertex'];
if (!modes.includes(mode)) {
  console.error(`Usage: npm start -- [${modes.join('|')}]`);
  process.exit(1);
}

const directModel = process.env.ANTHROPIC_MODEL ?? 'claude-sonnet-4-5';
const bedrockModel =
  process.env.ANTHROPIC_BEDROCK_MODEL ?? 'global.anthropic.claude-sonnet-4-5-20250929-v1:0';
const vertexModel = process.env.ANTHROPIC_VERTEX_MODEL ?? 'claude-sonnet-4-5@20250929';
const model = mode === 'bedrock' ? bedrockModel : mode === 'vertex' ? vertexModel : directModel;
const provider =
  mode === 'bedrock' ? 'aws.bedrock' : mode === 'vertex' ? 'gcp.vertex_ai' : 'anthropic';

// One Anthropic price applies to the direct, Bedrock and Vertex model IDs. Bedrock's vendor and
// inference-profile prefixes are stripped for matching; Vertex's @revision is a version suffix.
// 1-hour cache writes use their own price, rather than the 5-minute cache-write price.
registerPrice('claude-sonnet-4-5', {
  inputPerMtok: 3,
  outputPerMtok: 15,
  cachedInputPerMtok: 0.3,
  cacheWritePerMtok: 3.75,
  cacheWrite1hPerMtok: 6,
});

function client() {
  if (mode === 'bedrock') {
    return wrapAnthropic(
      new AnthropicBedrock({
        awsRegion: process.env.AWS_REGION ?? 'us-east-1',
        ...(process.env.ANTHROPIC_BEDROCK_BASE_URL
          ? { baseURL: process.env.ANTHROPIC_BEDROCK_BASE_URL, skipAuth: true }
          : {}),
        maxRetries: 0,
      }),
      { provider },
    );
  }
  if (mode === 'vertex') {
    return wrapAnthropic(
      new AnthropicVertex({
        region: process.env.CLOUD_ML_REGION ?? 'us-east5',
        projectId: process.env.ANTHROPIC_VERTEX_PROJECT_ID ?? 'example-project',
        ...(process.env.ANTHROPIC_VERTEX_BASE_URL
          ? {
              baseURL: process.env.ANTHROPIC_VERTEX_BASE_URL,
              // The local cassette route needs no OAuth exchange. Live runs omit this override and
              // use Application Default Credentials through google-auth-library.
              authClient: {
                projectId: process.env.ANTHROPIC_VERTEX_PROJECT_ID ?? 'example-project',
                getRequestHeaders: async () => new Headers(),
              } as unknown as NonNullable<
                ConstructorParameters<typeof AnthropicVertex>[0]
              >['authClient'],
            }
          : {}),
        maxRetries: 0,
      }),
      { provider },
    );
  }
  requireEnv('ANTHROPIC_API_KEY');
  return wrapAnthropic(new Anthropic({ maxRetries: 0 }), { provider });
}

const anthropic = client();
const userId = 'user_42';
const anonymousId = '3f2b8c1e-7a4d-4e9b-b6c5-0d1e2f3a4b5c';
const question = 'A customer has 37 blue widgets and orders 28 more. How many will they have?';

try {
  const interactionId = await aiInteraction(
    {
      userId,
      anonymousId,
      conversationId: randomUUID(),
      feature: `anthropic_${mode}_example`,
      promptText: question,
    },
    async (interaction) => {
      const request = {
        model,
        max_tokens: 1200,
        messages: [{ role: 'user' as const, content: question }],
        ...(mode === 'advanced'
          ? {
              // Cache this stable prefix for one hour. Anthropic reports writes and reads separately.
              system: [
                {
                  type: 'text' as const,
                  text: 'You are a careful arithmetic assistant. Explain briefly, then give the total.',
                  cache_control: { type: 'ephemeral' as const, ttl: '1h' as const },
                },
              ],
              // Thinking tokens are part of output tokens and are also reported as reasoning tokens.
              thinking: { type: 'enabled' as const, budget_tokens: 1024 },
            }
          : {}),
      };
      const first = await anthropic.messages.create(request);
      // Repeat the advanced request so a live recording can demonstrate both a 1-hour cache write
      // and the subsequent cache read. Cloud routes make one call each.
      const messages =
        mode === 'advanced' ? [first, await anthropic.messages.create(request)] : [first];
      const answer = messages
        .at(-1)!
        .content.map((block) => (block.type === 'text' ? block.text : ''))
        .join('');
      process.stdout.write(`${answer}\n`);
      interaction.end({ responseText: answer });
      return interaction.id;
    },
  );
  console.log(`Sent ai_user_prompt_created and ai_response_received for ${interactionId}`);
} catch (err) {
  // The failure is already recorded: ai_response_received carries response_status and error_type.
  console.error(`AI request failed: ${err instanceof Error ? err.message : String(err)}`);
  process.exitCode = 1;
} finally {
  await analytics.flush();
}
