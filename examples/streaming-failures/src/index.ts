// A streamed Anthropic answer with parallel tool calls that does not finish:
//   npm start abort           the user presses stop while the second tool call streams in
//   npm start provider-error  the provider sends an `error` event mid-stream
// Either way ai_response_received keeps the tokens and tool calls seen before the failure.
import { randomUUID } from 'node:crypto';
import Anthropic from '@anthropic-ai/sdk';
import Analytics from '@rudderstack/rudder-sdk-node';
import { aiInteraction, configure, registerPrice } from '@rudderstack/ai';
import { wrapAnthropic } from '@rudderstack/ai/anthropic';
import { stopRule } from './stop-rule.ts';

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

const model = process.env.ANTHROPIC_MODEL ?? 'claude-haiku-4-5';
// A cancelled or failed call is never priced: its usage is partial, not what the provider bills.
registerPrice(model, { inputPerMtok: 1, outputPerMtok: 5, provider: 'anthropic' });
requireEnv('ANTHROPIC_API_KEY');
const anthropic = wrapAnthropic(new Anthropic({ maxRetries: 0 }));

const scenario = process.argv[2] ?? 'abort';
const question = 'Customer C-42 asks where order 1234 is. Look up the customer and the order.';
const tools: Anthropic.Tool[] = [
  {
    name: 'lookup_customer',
    description: 'Look up a customer by ID.',
    input_schema: {
      type: 'object',
      properties: { customer_id: { type: 'string' } },
      required: ['customer_id'],
    },
  },
  {
    name: 'lookup_order',
    description: 'Look up an order by ID.',
    input_schema: {
      type: 'object',
      properties: { order_id: { type: 'string' } },
      required: ['order_id'],
    },
  },
];

try {
  await aiInteraction(
    {
      userId: 'user_42',
      anonymousId: '3f2b8c1e-7a4d-4e9b-b6c5-0d1e2f3a4b5c',
      conversationId: randomUUID(),
      feature: 'streaming_failures_example',
      promptText: question,
    },
    async () => {
      const stream = await anthropic.messages.create({
        model,
        max_tokens: 400,
        system: 'Call independent tools in parallel, in one turn.',
        tools,
        messages: [{ role: 'user', content: question }],
        stream: true,
      });
      const stopsHere = stopRule();
      for await (const event of stream) {
        // Leaving the loop closes the stream: the SDK records a cancelled call.
        if (scenario === 'abort' && stopsHere(event)) break;
      }
    },
  );
  console.log(`Stream ${scenario === 'abort' ? 'stopped by the user' : 'finished'}`);
} catch (err) {
  // ai_response_received already carries response_status: error and the tokens seen so far.
  console.error(`AI request failed: ${err instanceof Error ? err.message : String(err)}`);
  process.exitCode = 1;
}

// Flush before exiting, also after an error, so the events are delivered.
try {
  await analytics.flush();
} catch (err) {
  console.error(`RudderStack flush failed: ${err instanceof Error ? err.message : String(err)}`);
  process.exitCode = 1;
}
