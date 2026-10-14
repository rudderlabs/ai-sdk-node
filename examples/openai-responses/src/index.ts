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
configure({ analytics, captureContent: true, toolBreakdown: true });
registerPrice('o4-mini', {
  inputPerMtok: 1.1,
  outputPerMtok: 4.4,
  cachedInputPerMtok: 0.275,
  provider: 'openai',
});

const openai = wrapOpenAI(
  new OpenAI({
    apiKey: requireEnv('OPENAI_API_KEY'),
    ...(process.env.OPENAI_BASE_URL ? { baseURL: process.env.OPENAI_BASE_URL } : {}),
  }),
);
const model = process.env.OPENAI_RESPONSES_MODEL ?? 'o4-mini';
const prompt = 'Look up order 12345 and summarize its shipping status.';

try {
  await aiInteraction(
    {
      userId: 'user_42',
      anonymousId: '3f2b8c1e-7a4d-4e9b-b6c5-0d1e2f3a4b5c',
      conversationId: randomUUID(),
      feature: 'openai_responses_example',
      promptText: prompt,
    },
    async (interaction) => {
      const first = await openai.responses.create({
        model,
        input: prompt,
        stream: true,
        reasoning: { effort: 'medium' },
        tools: [
          {
            type: 'function',
            name: 'lookup_order',
            description: 'Look up an order by ID.',
            parameters: {
              type: 'object',
              properties: { orderId: { type: 'string' } },
              required: ['orderId'],
              additionalProperties: false,
            },
            strict: true,
          },
        ],
      });
      let previousResponseId: string | undefined;
      let callId: string | undefined;
      for await (const event of first) {
        if (event.type === 'response.completed') previousResponseId = event.response.id;
        if (event.type === 'response.output_item.done' && event.item.type === 'function_call') {
          callId = event.item.call_id;
        }
      }
      if (!previousResponseId || !callId) throw new Error('The model did not request lookup_order');

      const final = await openai.responses.create({
        model,
        previous_response_id: previousResponseId,
        input: [
          {
            type: 'function_call_output',
            call_id: callId,
            output: JSON.stringify({ status: 'shipped', eta: 'Friday' }),
          },
        ],
        reasoning: { effort: 'medium' },
        max_output_tokens: 16,
      });
      interaction.setOutcome('answered');
      interaction.end({ responseText: final.output_text });
      console.log(final.output_text);
    },
  );
} catch (err) {
  console.error(`AI request failed: ${err instanceof Error ? err.message : String(err)}`);
  process.exitCode = 1;
} finally {
  await analytics.flush();
}
