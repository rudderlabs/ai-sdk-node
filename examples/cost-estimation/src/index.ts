// Cost with @rudderstack/ai: register your model prices once, and every ai_response_received
// carries total_cost_usd. estimateCost prices the same usage yourself, for budgets or a
// what-if on another model. Run with `npm start` (reads .env).
import { randomUUID } from 'node:crypto';
import Analytics from '@rudderstack/rudder-sdk-node';
import OpenAI from 'openai';
import { aiInteraction, configure, estimateCost, registerPrices } from '@rudderstack/ai';
import { wrapOpenAI } from '@rudderstack/ai/openai';

function requireEnv(name: string): string {
  const value = process.env[name];
  if (!value) {
    console.error(`Missing ${name}. Copy .env.example to .env and fill it in.`);
    process.exit(1);
  }
  return value;
}

// Your existing RudderStack client: @rudderstack/ai only uses it, never creates one.
const analytics = new Analytics(requireEnv('RUDDERSTACK_WRITE_KEY'), {
  dataPlaneUrl: requireEnv('RUDDERSTACK_DATA_PLANE_URL'),
});
configure({ analytics });

// Default list prices ship with the package; register your own (USD per million tokens) to
// override them. A name also prices its dated versions (gpt-4.1-mini prices
// gpt-4.1-mini-2025-04-14), never a longer model name.
registerPrices({
  'gpt-4.1-mini': { inputPerMtok: 0.4, outputPerMtok: 1.6, cachedInputPerMtok: 0.1 },
  'gpt-4.1': { inputPerMtok: 2, outputPerMtok: 8, cachedInputPerMtok: 0.5 },
});

requireEnv('OPENAI_API_KEY');
const openai = wrapOpenAI(new OpenAI());
const model = process.env.OPENAI_MODEL ?? 'gpt-4.1-mini';
const question = 'How long does standard shipping usually take?';
const usd = (cost: number | undefined) => (cost === undefined ? 'unpriced' : `$${cost.toFixed(8)}`);
// Printed only once the flush has delivered the events.
let sent: string | undefined;

try {
  const completion = await aiInteraction(
    {
      userId: 'user_42',
      // The anonymousId your browser SDK sent (placeholder), so AI events join the user journey.
      anonymousId: '3f2b8c1e-7a4d-4e9b-b6c5-0d1e2f3a4b5c',
      conversationId: randomUUID(),
      feature: 'cost_example',
    },
    () =>
      openai.chat.completions.create({ model, messages: [{ role: 'user', content: question }] }),
  );
  console.log(completion.choices[0]?.message.content ?? '');
  const usage = completion.usage;
  if (usage) {
    const cached = usage.prompt_tokens_details?.cached_tokens ?? 0;
    // The same price lookup the SDK did for total_cost_usd.
    const cost = estimateCost(
      'openai',
      completion.model,
      usage.prompt_tokens,
      usage.completion_tokens,
      cached,
    );
    // What the same tokens would cost on a larger model.
    const whatIf = estimateCost(
      'openai',
      'gpt-4.1',
      usage.prompt_tokens,
      usage.completion_tokens,
      cached,
    );
    console.log(`Cost on ${completion.model}: ${usd(cost)}`);
    console.log(`Same tokens on gpt-4.1: ${usd(whatIf)}`);
  }
  sent = 'Sent ai_response_received with total_cost_usd';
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
