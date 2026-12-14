import { randomUUID } from 'node:crypto';
import { createAnthropic } from '@ai-sdk/anthropic';
import { Agent } from '@mastra/core/agent';
import { Mastra } from '@mastra/core/mastra';
import { createTool } from '@mastra/core/tools';
import { Observability } from '@mastra/observability';
import Analytics from '@rudderstack/rudder-sdk-node';
import { configure, registerPrice } from '@rudderstack/ai';
import { RudderStackExporter } from '@rudderstack/ai/mastra';
import { z } from 'zod';

function requireEnv(name: string): string {
  const value = process.env[name];
  if (!value) throw new Error(`Missing ${name}. Copy .env.example to .env and fill it in.`);
  return value;
}
const client = new Analytics(requireEnv('RUDDERSTACK_WRITE_KEY'), {
  dataPlaneUrl: requireEnv('RUDDERSTACK_DATA_PLANE_URL'),
});
const provider = createAnthropic({
  apiKey: requireEnv('ANTHROPIC_API_KEY'),
  ...(process.env.ANTHROPIC_BASE_URL
    ? { baseURL: `${process.env.ANTHROPIC_BASE_URL.replace(/\/$/, '')}/v1` }
    : {}),
});
// Content is opt-in. Review your application's content policy before enabling it.
configure({ captureContent: true, toolBreakdown: true, flushOnExit: false });
// The SDK ships default list prices. Supply the rates you pay, in USD per million tokens, to override them.
registerPrice('claude-haiku-4-5', {
  provider: 'anthropic',
  inputPerMtok: 1,
  outputPerMtok: 5,
  cachedInputPerMtok: 0.1,
  cacheWritePerMtok: 1.25,
  cacheWrite1hPerMtok: 2,
});
const exporter = new RudderStackExporter({
  client,
  feature: 'mastra_example',
  intent: 'order_status',
});
const observability = new Observability({
  configs: { rudderstack: { serviceName: 'support', exporters: [exporter] } },
});
const support = new Agent({
  id: 'support',
  name: 'Support',
  instructions: 'You are a support assistant. Use lookup_order for order questions.',
  model: provider(process.env.ANTHROPIC_MODEL ?? 'claude-haiku-4-5'),
  tools: {
    lookup_order: createTool({
      id: 'lookup_order',
      description: 'Look up the status of an order by number',
      inputSchema: z.object({ orderId: z.string() }),
      execute: async ({ orderId }) => ({ orderId, status: 'shipped', eta: 'in 2 days' }),
    }),
  },
});
const mastra = new Mastra({ agents: { support }, observability, logger: false });
try {
  const answer = await mastra.getAgent('support').generate('Where is my order 1234?', {
    maxSteps: 3,
    tracingOptions: {
      metadata: {
        userId: 'user_42',
        // Placeholder for the anonymousId forwarded by your browser SDK.
        anonymousId: '3f2b8c1e-7a4d-4e9b-b6c5-0d1e2f3a4b5c',
        conversationId: randomUUID(),
      },
    },
  });
  if (answer.error) throw answer.error;
  console.log(answer.text);
} catch (error) {
  console.error(`AI request failed: ${error instanceof Error ? error.message : String(error)}`);
  process.exitCode = 1;
} finally {
  // Drain Mastra's bus before flushing/shutting down the exporter (also after an error).
  await observability.flush();
  await exporter.shutdown();
}
