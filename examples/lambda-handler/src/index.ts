// AWS Lambda-style handler: await flush() before returning so the runtime cannot freeze with a
// response or classification event still queued. Run directly with `npm start` for a local demo.
import { pathToFileURL } from 'node:url';
import Analytics from '@rudderstack/rudder-sdk-node';
import OpenAI from 'openai';
import { aiInteraction, configure, flush } from '@rudderstack/ai';
import { wrapOpenAI } from '@rudderstack/ai/openai';

function requireEnv(name: string): string {
  const value = process.env[name];
  if (!value) throw new Error(`Missing ${name}. Copy .env.example to .env and fill it in.`);
  return value;
}

const analytics = new Analytics(requireEnv('RUDDERSTACK_WRITE_KEY'), {
  dataPlaneUrl: requireEnv('RUDDERSTACK_DATA_PLANE_URL'),
});
configure({
  analytics,
  captureContent: true,
  classifier: {
    classify: async () => ({ intent: 'support', outcome: 'resolved' }),
  },
});
requireEnv('OPENAI_API_KEY');
const openai = wrapOpenAI(new OpenAI());
const model = process.env.OPENAI_MODEL ?? 'gpt-4.1-mini';

export interface LambdaEvent {
  question?: string;
  userId?: string;
}

export async function handler(event: LambdaEvent): Promise<{ statusCode: number; body: string }> {
  try {
    const question = event.question ?? 'Describe RudderStack in one sentence.';
    const answer = await aiInteraction(
      { userId: event.userId ?? 'user_42', promptText: question },
      async (interaction) => {
        const response = await openai.responses.create({ model, input: question });
        interaction.end({ responseText: response.output_text });
        return response.output_text;
      },
    );
    return { statusCode: 200, body: answer };
  } finally {
    await flush();
  }
}

if (pathToFileURL(process.argv[1] ?? '').href === import.meta.url) {
  try {
    console.log(await handler({}));
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    process.exitCode = 1;
  }
}
