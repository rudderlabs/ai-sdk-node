// @rudderstack/ai with Claude Agent SDK subagents: the main agent delegates to a declared
// `researcher` subagent through the built-in Agent (formerly Task) tool, and the subagent
// calls a custom tool. Each subagent message carries parent_tool_use_id, so usage_breakdown
// and tool_breakdown name the subagent and the tool that launched it. Run with `npm start`.
import { randomUUID } from 'node:crypto';
import { createSdkMcpServer, tool } from '@anthropic-ai/claude-agent-sdk';
import Analytics from '@rudderstack/rudder-sdk-node';
import { z } from 'zod';
import { configure } from '@rudderstack/ai';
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
// Content capture is opt-in; toolBreakdown adds per-tool rows with agent_name and parent_tool.
configure({ captureContent: true, toolBreakdown: true });

// Identity: your user ID plus the anonymousId your browser SDK sent (placeholder values).
const userId = 'user_42';
const anonymousId = '3f2b8c1e-7a4d-4e9b-b6c5-0d1e2f3a4b5c';

const orders = createSdkMcpServer({
  name: 'orders',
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

// Printed only once the flush has delivered the events.
let sent: string | undefined;

try {
  const messages = trackedQuery(
    {
      prompt: 'Ask the researcher agent for the status of order 1234, then answer in one sentence.',
      options: {
        model: process.env.ANTHROPIC_MODEL ?? 'claude-haiku-4-5',
        systemPrompt:
          'You are a concise support agent. Always delegate order lookups to the researcher agent.',
        mcpServers: { orders },
        tools: ['Agent'], // only the subagent tool among the built-ins: keeps the prompt small
        allowedTools: ['Agent', 'mcp__orders__lookup_order'],
        agents: {
          researcher: {
            description: 'Looks up order status with lookup_order',
            prompt: 'Look up the order with lookup_order and reply with its status in one line.',
            tools: ['mcp__orders__lookup_order'],
            model: 'inherit',
          },
        },
        // Subagents run in the background by default, and their result then arrives in a later
        // system-triggered turn; in the foreground the whole delegation is this one answer.
        env: { ...process.env, CLAUDE_CODE_DISABLE_BACKGROUND_TASKS: '1' },
        maxTurns: 4,
        settingSources: [], // ignore local Claude Code settings
        persistSession: false,
      },
    },
    {
      analytics,
      userId,
      anonymousId,
      conversationId: randomUUID(),
      feature: 'claude_subagents_example',
    },
  );

  for await (const message of messages) {
    if (message.type === 'result' && message.subtype === 'success') console.log(message.result);
  }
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
