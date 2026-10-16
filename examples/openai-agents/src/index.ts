// OpenAI Agents SDK example: a triage agent hands off to an orders or a returns specialist, each
// with its own tool. The whole multi-agent run is one RudderStack interaction.
import { randomUUID } from 'node:crypto';
import { Agent, MemorySession, OpenAIProvider, Runner, tool } from '@openai/agents';
import Analytics from '@rudderstack/rudder-sdk-node';
import { configure } from '@rudderstack/ai';
import { trackedRun } from '@rudderstack/ai/openai-agents';
import { z } from 'zod';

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
// Content capture is opt-in (off by default): review prompts and answers for PII before production use.
configure({ analytics, captureContent: true, toolBreakdown: true });

const baseURL = process.env.OPENAI_BASE_URL;
// OpenAI-compatible servers (Ollama, LiteLLM, vLLM) usually speak only Chat Completions.
const api =
  process.env.OPENAI_AGENTS_API ??
  (baseURL && new URL(baseURL).hostname !== 'api.openai.com' ? 'chat_completions' : 'responses');
if (api !== 'responses' && api !== 'chat_completions') {
  console.error(`OPENAI_AGENTS_API must be responses or chat_completions, got ${api}`);
  process.exit(1);
}
const provider = new OpenAIProvider({
  apiKey: requireEnv('OPENAI_API_KEY'),
  ...(baseURL ? { baseURL } : {}),
  useResponses: api === 'responses',
});
const model = process.env.OPENAI_MODEL ?? 'gpt-4.1-mini';

const lookupOrder = tool({
  name: 'lookup_order',
  description: 'Look up the shipping status of an order.',
  parameters: z.object({ order_id: z.string() }),
  execute: ({ order_id }) => `Order ${order_id} shipped and arrives Friday.`,
});
const startReturn = tool({
  name: 'start_return',
  description: 'Start a return for an order.',
  parameters: z.object({ order_id: z.string() }),
  execute: ({ order_id }) => `Return started for order ${order_id}; label emailed.`,
});
const orders = new Agent({
  name: 'orders',
  instructions: 'Answer order-status questions. Always call lookup_order with the order ID.',
  model,
  tools: [lookupOrder],
});
const returns = new Agent({
  name: 'returns',
  instructions: 'Handle return requests. Always call start_return with the order ID.',
  model,
  tools: [startReturn],
});
const triage = new Agent({
  name: 'triage',
  instructions: 'Route order-status questions to orders and return requests to returns.',
  model,
  handoffs: [orders, returns],
});

// The session's ID becomes the interaction's conversation_id.
const session = new MemorySession({ sessionId: randomUUID() });
try {
  const result = await trackedRun(
    new Runner({ modelProvider: provider }),
    triage,
    'Where is order 1234?',
    { session },
    {
      userId: 'user_42',
      // Placeholder: forward the anonymousId the RudderStack JavaScript SDK set in the user's browser.
      anonymousId: '3f2b8c1e-7a4d-4e9b-b6c5-0d1e2f3a4b5c',
      feature: 'support_agent',
    },
  );
  console.log(result.finalOutput);
} catch (error) {
  // The interaction already recorded the failure (response_status "error"); just report it.
  console.error(`Agent run failed: ${error instanceof Error ? error.message : String(error)}`);
  process.exitCode = 1;
} finally {
  await provider.close();
  await analytics.flush().catch((err: unknown) => {
    console.error(`RudderStack flush failed: ${err instanceof Error ? err.message : String(err)}`);
    process.exitCode = 1;
  });
}
