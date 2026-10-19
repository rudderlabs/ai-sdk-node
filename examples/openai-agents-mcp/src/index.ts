// An OpenAI Agents SDK agent calling the examples/mcp-server MCP server over stdio. The agent's
// interaction ID and trace_id travel in each tools/call `_meta` (rudderStackMcpToolMeta), so
// the server's mcp_tool_called joins the agent's ai_response_received on interaction_id and
// trace_id.
import { fileURLToPath } from 'node:url';
import { Agent, MCPServerStdio, OpenAIProvider, Runner } from '@openai/agents';
import { trace } from '@opentelemetry/api';
import { NodeTracerProvider } from '@opentelemetry/sdk-trace-node';
import Analytics from '@rudderstack/rudder-sdk-node';
import { configure } from '@rudderstack/ai';
import { rudderStackMcpToolMeta, trackedRun } from '@rudderstack/ai/openai-agents';

function requireEnv(name: string): string {
  const value = process.env[name];
  if (!value) {
    console.error(`Missing ${name}. Copy .env.example to .env and fill it in.`);
    process.exit(1);
  }
  return value;
}

const writeKey = requireEnv('RUDDERSTACK_WRITE_KEY');
const dataPlaneUrl = requireEnv('RUDDERSTACK_DATA_PLANE_URL');
const analytics = new Analytics(writeKey, { dataPlaneUrl });
// Content capture is opt-in (off by default): review prompts and answers for PII before production use.
configure({ analytics, captureContent: true, toolBreakdown: true });

// Your app's OpenTelemetry setup: each answer's span gives it a trace_id.
new NodeTracerProvider().register();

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

const userId = 'user_42';
const QUESTIONS = [
  'Which destinations does workspace ws_1 have?',
  'List the destinations of workspace ws_2.',
];
// One server process for the whole run, as a desktop client keeps a local server open. It sends
// its own events to the same source; over stdio its user is the local one.
const workspace = new MCPServerStdio({
  name: 'workspace-mcp',
  command: process.execPath,
  args: [fileURLToPath(new URL('../../mcp-server/src/index.ts', import.meta.url))],
  env: {
    RUDDERSTACK_WRITE_KEY: writeKey,
    RUDDERSTACK_DATA_PLANE_URL: dataPlaneUrl,
    MCP_LOCAL_USER_ID: userId,
  },
  cacheToolsList: true,
  toolMetaResolver: rudderStackMcpToolMeta(),
});
const agent = new Agent({
  name: 'workspace_assistant',
  instructions:
    'Answer questions about RudderStack workspaces. Always call list_destinations with the workspace ID.',
  model,
  mcpServers: [workspace],
});

const runner = new Runner({ modelProvider: provider });
const tracer = trace.getTracer('openai-agents-mcp');
await workspace.connect();
try {
  for (const question of QUESTIONS)
    // One span per answer: its trace is the answer's trace_id, sent to the server as
    // com.rudderstack/trace_id (traceparent only with registerTracing({ linkTraceId: true })).
    await tracer.startActiveSpan('answer', async (span) => {
      try {
        const result = await trackedRun(
          runner,
          agent,
          question,
          {},
          {
            userId,
            // Placeholder: forward the anonymousId the RudderStack JavaScript SDK set in the user's browser.
            anonymousId: '3f2b8c1e-7a4d-4e9b-b6c5-0d1e2f3a4b5c',
            feature: 'workspace_assistant',
            traceId: span.spanContext().traceId,
          },
        );
        console.log(result.finalOutput);
      } finally {
        span.end();
      }
    });
} catch (error) {
  // The interaction already recorded the failure (response_status "error"); just report it.
  console.error(`Agent run failed: ${error instanceof Error ? error.message : String(error)}`);
  process.exitCode = 1;
} finally {
  // Closing the stdio connection stops the server, which flushes its events.
  await workspace.close();
  await provider.close();
  await analytics.flush().catch((err: unknown) => {
    console.error(`RudderStack flush failed: ${err instanceof Error ? err.message : String(err)}`);
    process.exitCode = 1;
  });
}
