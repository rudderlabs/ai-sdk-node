// Minimal @rudderstack/ai example with the Claude Agent SDK: an agent that calls a
// tool on a real local MCP server over stdio or Streamable HTTP. trackedQuery is a
// drop-in for query(); cost and tokens come from the SDK's own result message.
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import type { McpServerConfig } from '@anthropic-ai/claude-agent-sdk';
import Analytics from '@rudderstack/rudder-sdk-node';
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
// Content capture is opt-in (off by default in the library): review prompts and answers for PII before enabling it in production.
configure({ captureContent: true, toolBreakdown: true });

// Identity: your user ID plus the anonymousId your browser SDK sent with the request
// (rudderanalytics.getAnonymousId()), so AI events join the same user journey.
// The value below is a placeholder.
const userId = 'user_42';
const anonymousId = '3f2b8c1e-7a4d-4e9b-b6c5-0d1e2f3a4b5c';

const mcpTransport = process.env.MCP_TRANSPORT ?? 'stdio';
if (mcpTransport !== 'stdio' && mcpTransport !== 'http') {
  console.error(`MCP_TRANSPORT must be stdio or http, got ${mcpTransport}`);
  process.exit(1);
}
const mcpServer = fileURLToPath(new URL('mcp-server.ts', import.meta.url));
const orders: McpServerConfig =
  mcpTransport === 'stdio'
    ? {
        type: 'stdio',
        command: process.execPath,
        args: [mcpServer, 'stdio'],
      }
    : {
        type: 'http',
        url: requireEnv('MCP_HTTP_URL'),
      };

// Printed only once the flush has delivered the events.
let sent: string | undefined;

try {
  const messages = trackedQuery(
    {
      prompt: 'Where is my order 1234?',
      options: {
        model: process.env.ANTHROPIC_MODEL ?? 'claude-haiku-4-5',
        systemPrompt: 'You are a concise support agent. Use lookup_order for order questions.',
        mcpServers: { orders },
        tools: [], // no built-in Claude Code tools, only ours: keeps the prompt small and cheap
        allowedTools: ['mcp__orders__lookup_order'],
        maxTurns: 4,
        settingSources: [], // ignore local Claude Code settings
        persistSession: false,
      },
    },
    // Outside aiInteraction(), trackedQuery owns the interaction: pass identity here.
    {
      analytics,
      userId,
      anonymousId,
      conversationId: randomUUID(),
      feature: 'claude_agent_example',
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
