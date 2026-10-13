// Minimal @rudderstack/ai example with the OpenAI Agents SDK: an agent that calls a
// local function tool. trackedRun returns the SDK result unchanged. Run with `npm start`.
import { randomUUID } from 'node:crypto';
import { Agent, setDefaultOpenAIClient, tool } from '@openai/agents';
import Analytics from '@rudderstack/rudder-sdk-node';
import OpenAI from 'openai';
import { z } from 'zod';
import { configure } from '@rudderstack/ai';
import { trackedRun } from '@rudderstack/ai/openai-agents-sdk';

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
requireEnv('OPENAI_API_KEY');
configure({ captureContent: true });
// The OpenAI client reads OPENAI_API_KEY (and OPENAI_BASE_URL, if set) itself.
setDefaultOpenAIClient(new OpenAI());

const lookupOrder = tool({
  name: 'lookup_order',
  description: 'Look up the status of an order by its number',
  parameters: z.object({ orderId: z.string() }),
  execute: ({ orderId }) => JSON.stringify({ orderId, status: 'shipped', eta: 'in 2 days' }),
});
const agent = new Agent({
  name: 'support_agent',
  model: process.env.OPENAI_MODEL ?? 'gpt-4.1-mini',
  instructions: 'You are a concise support agent. Use lookup_order for order questions.',
  tools: [lookupOrder],
});

try {
  const result = await trackedRun(agent, 'Where is my order 1234?', undefined, {
    analytics,
    userId: 'user_42',
    anonymousId: '3f2b8c1e-7a4d-4e9b-b6c5-0d1e2f3a4b5c',
    conversationId: randomUUID(),
    feature: 'openai_agents_example',
    toolBreakdown: true,
  });
  console.log(result.finalOutput);
  console.log('Sent ai_user_prompt_created and ai_response_received');
} catch (err) {
  // The failure is already recorded: ai_response_received carries response_status and error_type.
  console.error(`AI request failed: ${err instanceof Error ? err.message : String(err)}`);
  process.exitCode = 1;
} finally {
  // Flush before exiting, also after an error, so the events are delivered.
  await analytics.flush();
}
