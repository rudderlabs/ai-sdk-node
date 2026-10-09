// Minimal @rudderstack/ai example with the Claude Agent SDK: an agent that calls a
// custom tool. trackedQuery is a drop-in for query(); cost and tokens come from the
// SDK's own result message. Run with `npm start`.
import { randomUUID } from 'node:crypto';
import { createSdkMcpServer, tool } from '@anthropic-ai/claude-agent-sdk';
import Analytics from '@rudderstack/rudder-sdk-node';
import { z } from 'zod';
import { trackedQuery } from '@rudderstack/ai/claude-agent-sdk';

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
requireEnv('ANTHROPIC_API_KEY');

const support = createSdkMcpServer({
  name: 'support',
  tools: [
    tool(
      'lookup_order',
      'Look up the status of an order by its number',
      { orderId: z.string() },
      async ({ orderId }) => ({
        content: [
          { type: 'text', text: JSON.stringify({ orderId, status: 'shipped', eta: 'in 2 days' }) },
        ],
      }),
    ),
  ],
});

const messages = trackedQuery(
  {
    prompt: 'Where is my order 1234?',
    options: {
      model: process.env.ANTHROPIC_MODEL ?? 'claude-haiku-4-5',
      systemPrompt: 'You are a support assistant. Use the lookup_order tool for order questions.',
      mcpServers: { support },
      allowedTools: ['mcp__support__lookup_order'],
      maxTurns: 4,
      settingSources: [],
      persistSession: false,
    },
  },
  // Outside aiInteraction(), trackedQuery owns the interaction: pass identity here.
  { analytics, userId: 'user_123', conversationId: randomUUID(), feature: 'claude_agent_example' },
);

for await (const message of messages) {
  if (message.type === 'result' && message.subtype === 'success') console.log(message.result);
}

await analytics.flush();
console.log('Sent ai_user_prompt_created and ai_response_received');
