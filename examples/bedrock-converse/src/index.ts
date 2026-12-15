// @rudderstack/ai example with Amazon Bedrock Converse: a tool call, the tool run locally, then the
// streamed answer, all in one interaction. Run with `npm start`.
import { randomUUID } from 'node:crypto';
import {
  BedrockRuntimeClient,
  ConverseCommand,
  ConverseStreamCommand,
  type Message,
  type Tool,
} from '@aws-sdk/client-bedrock-runtime';
import Analytics from '@rudderstack/rudder-sdk-node';
import { aiInteraction, configure, registerPrice } from '@rudderstack/ai';
import { wrapBedrock } from '@rudderstack/ai/bedrock';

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
configure({ analytics, toolBreakdown: true });

// Default list prices ship with @rudderstack/ai; register yours (USD per 1M tokens) to override them. Bedrock model IDs
// such as `us.anthropic.claude-sonnet-4-5-20250929-v1:0` are priced from the base model name.
registerPrice('claude-sonnet-4-5', {
  inputPerMtok: 3,
  outputPerMtok: 15,
  cachedInputPerMtok: 0.3,
  cacheWritePerMtok: 3.75,
});

// The client reads AWS credentials from the usual environment or profile chain.
const bedrock = wrapBedrock(
  new BedrockRuntimeClient({ region: process.env.AWS_REGION ?? 'us-east-1' }),
);
const modelId = process.env.BEDROCK_MODEL_ID ?? 'us.anthropic.claude-sonnet-4-5-20250929-v1:0';

const tools: Tool[] = [
  {
    toolSpec: {
      name: 'get_weather',
      description: 'Current weather for a city',
      inputSchema: {
        json: {
          type: 'object',
          properties: { city: { type: 'string' } },
          required: ['city'],
        },
      },
    },
  },
];
// The system prompt is cached: later calls read it from the prompt cache.
const system = [
  { text: 'You are a concise travel assistant. Use tools for live data.' },
  { cachePoint: { type: 'default' as const } },
];
const getWeather = (_city: string) => ({ temperature_c: 18, conditions: 'cloudy' });

const question = 'What is the weather in Paris right now?';

// Printed only once the flush has delivered the events.
let sent: string | undefined;

try {
  await aiInteraction(
    {
      userId: 'user_42',
      conversationId: randomUUID(),
      feature: 'bedrock_converse_example',
      promptText: question,
    },
    async () => {
      const messages: Message[] = [{ role: 'user', content: [{ text: question }] }];
      const first = await bedrock.send(
        new ConverseCommand({ modelId, system, messages, toolConfig: { tools } }),
      );
      const reply = first.output?.message;
      if (!reply) throw new Error('Bedrock returned no message');
      messages.push(reply);
      const toolUse = reply.content?.find((block) => block.toolUse)?.toolUse;
      if (toolUse?.toolUseId) {
        const { city } = toolUse.input as { city: string };
        messages.push({
          role: 'user',
          content: [
            {
              toolResult: {
                toolUseId: toolUse.toolUseId,
                content: [{ json: getWeather(city) }],
                status: 'success',
              },
            },
          ],
        });
      }
      const second = await bedrock.send(
        new ConverseStreamCommand({ modelId, system, messages, toolConfig: { tools } }),
      );
      for await (const event of second.stream ?? []) {
        const text = event.contentBlockDelta?.delta?.text;
        if (text) process.stdout.write(text);
      }
      process.stdout.write('\n');
    },
  );
  sent = 'Sent ai_user_prompt_created and ai_response_received';
} catch (err) {
  // The failure is already recorded: ai_response_received carries response_status and error_type.
  console.error(`AI request failed: ${err instanceof Error ? err.message : String(err)}`);
  process.exitCode = 1;
}

// Flush before exiting, also after an error, so the events are delivered.
try {
  await analytics.flush();
  if (sent) console.log(sent);
} catch (err) {
  console.error(`RudderStack flush failed: ${err instanceof Error ? err.message : String(err)}`);
  process.exitCode = 1;
}
