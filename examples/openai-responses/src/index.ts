// @rudderstack/ai with the OpenAI Responses API and a reasoning model: a streamed function call,
// its output sent back with previous_response_id, then a follow-up cut off at max_output_tokens
// (status `incomplete`). Run with `npm start` (reads .env).
import { randomUUID } from 'node:crypto';
import Analytics from '@rudderstack/rudder-sdk-node';
import OpenAI from 'openai';
import { aiInteraction, configure, registerPrice } from '@rudderstack/ai';
import { wrapOpenAI } from '@rudderstack/ai/openai';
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
// Content capture is opt-in: review prompts and answers for PII before enabling it in production.
configure({ analytics, captureContent: true });
const model = process.env.OPENAI_MODEL ?? MODEL;
registerPrice(model, { ...PRICE, provider: 'openai' });

requireEnv('OPENAI_API_KEY');
const openai = wrapOpenAI(new OpenAI());

const identity = {
  userId: 'user_42',
  anonymousId: '3f2b8c1e-7a4d-4e9b-b6c5-0d1e2f3a4b5c', // placeholder: forward your browser SDK's
  conversationId: randomUUID(),
  feature: 'responses_example',
};
const lookupOrderTool: OpenAI.Responses.FunctionTool = {
  type: 'function',
  name: 'lookup_order',
  description: 'Look up an order by its ID.',
  parameters: {
    type: 'object',
    properties: { orderId: { type: 'string' } },
    required: ['orderId'],
    additionalProperties: false,
  },
  strict: true,
};

function lookupOrder(orderId: string): string {
  return JSON.stringify({ orderId, status: 'shipped', eta: 'in 2 days' });
}

/** Streams one response; returns its ID, text and function calls. */
async function stream(params: Omit<OpenAI.Responses.ResponseCreateParamsStreaming, 'stream'>) {
  let id = '';
  let text = '';
  const calls: OpenAI.Responses.ResponseFunctionToolCall[] = [];
  for await (const event of await openai.responses.create({ ...params, stream: true })) {
    if (event.type === 'response.output_text.delta') {
      text += event.delta;
      process.stdout.write(event.delta);
    } else if (event.type === 'response.output_item.done' && event.item.type === 'function_call') {
      calls.push(event.item);
    } else if (event.type === 'response.completed') {
      id = event.response.id;
    }
  }
  return { id, text, calls };
}

try {
  const question = 'Where is order 1234?';
  const answered = await aiInteraction(
    { ...identity, intent: 'order_status', promptText: question },
    async (interaction) => {
      const first = await stream({
        model,
        input: question,
        tools: [lookupOrderTool],
        reasoning: { effort: 'low' },
      });
      const outputs = first.calls.map((call) => ({
        type: 'function_call_output' as const,
        call_id: call.call_id,
        output: lookupOrder(String((JSON.parse(call.arguments) as { orderId: string }).orderId)),
      }));
      // The API keeps the conversation: only the tool output goes back, chained to the first response.
      const second = await stream({
        model,
        previous_response_id: first.id,
        input: outputs,
        tools: [lookupOrderTool],
        reasoning: { effort: 'low' },
      });
      process.stdout.write('\n');
      interaction.end({ responseText: second.text });
      return second.id;
    },
  );

  const followUp = 'Explain every delivery option in detail.';
  await aiInteraction(
    { ...identity, intent: 'delivery_options', promptText: followUp },
    async (interaction) => {
      // A reasoning model can spend the whole max_output_tokens on reasoning: status `incomplete`.
      const response = await openai.responses.create({
        model,
        previous_response_id: answered,
        input: followUp,
        max_output_tokens: 16,
        reasoning: { effort: 'low' },
      });
      console.log(
        `status: ${response.status} (${response.incomplete_details?.reason ?? 'complete'})`,
      );
      interaction.end({ responseText: response.output_text });
    },
  );
} catch (err) {
  // The failure is already recorded: ai_response_received carries response_status and error_type.
  console.error(`AI request failed: ${err instanceof Error ? err.message : String(err)}`);
  process.exitCode = 1;
} finally {
  await analytics.flush();
}
