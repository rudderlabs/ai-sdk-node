// Deep Agents (the `deepagents` package) with @rudderstack/ai: a named root agent plans with
// write_todos, delegates a lookup to a subagent through the `task` tool and saves its answer with
// write_file. One callback handler reports every model call and tool run in one answer, with
// per-agent usage and the parent tool of each subagent tool call. Run with `npm start`.
import { randomUUID } from 'node:crypto';
import { ChatAnthropic } from '@langchain/anthropic';
import { tool } from '@langchain/core/tools';
import Analytics from '@rudderstack/rudder-sdk-node';
import { createDeepAgent } from 'deepagents';
import { todoListMiddleware, type AnyAgentMiddleware } from 'langchain';
import { z } from 'zod';
import { aiInteraction, configure } from '@rudderstack/ai';
import { RudderStackCallbackHandler } from '@rudderstack/ai/langchain';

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
configure({ analytics, captureContent: true, toolBreakdown: true });
requireEnv('ANTHROPIC_API_KEY');

const lookupOrder = tool(
  async ({ orderId }) => JSON.stringify({ orderId, status: 'shipped', eta: 'in 2 days' }),
  {
    name: 'lookup_order',
    description: 'Look up the status of an order by its number',
    schema: z.object({ orderId: z.string() }),
  },
);

const model = new ChatAnthropic({
  model: process.env.ANTHROPIC_MODEL ?? 'claude-haiku-4-5',
  maxTokens: 1024,
  maxRetries: 0,
  ...(process.env.ANTHROPIC_BASE_URL ? { anthropicApiUrl: process.env.ANTHROPIC_BASE_URL } : {}),
});

const agent = createDeepAgent({
  model,
  // The root agent's name labels its calls in usage_breakdown; subagents carry their own.
  name: 'support_agent',
  // Deep Agents.js adds the file and task tools; write_todos comes from LangChain's middleware.
  // Cast: its zod v3 tool types fail exactOptionalPropertyTypes against createDeepAgent's.
  middleware: [todoListMiddleware() as AnyAgentMiddleware],
  systemPrompt:
    'You are a concise support agent. Always work in exactly this order: ' +
    '1) call write_todos once with a two-item plan; ' +
    '2) call the task tool once with subagent_type "researcher" to look up the order; ' +
    '3) call write_file once to save a one-sentence answer to /answer.md; ' +
    '4) reply with that one sentence. Never call a tool twice.',
  subagents: [
    {
      name: 'researcher',
      description: 'Looks up the status of an order',
      systemPrompt: 'Call lookup_order exactly once, then reply in one short sentence.',
      tools: [lookupOrder],
    },
  ],
});

// One handler covers the root agent, the subagent and every tool run.
const handler = new RudderStackCallbackHandler();

// Identity: your user ID plus the anonymousId your browser SDK sent with the request
// (rudderanalytics.getAnonymousId()). The value below is a placeholder.
const userId = 'user_42';
const anonymousId = '3f2b8c1e-7a4d-4e9b-b6c5-0d1e2f3a4b5c';
const question = 'Where is my order 1234?';

try {
  const answer = await aiInteraction(
    {
      userId,
      anonymousId,
      conversationId: randomUUID(),
      feature: 'deep_agents_example',
      promptText: question,
    },
    async (interaction) => {
      const state = await agent.invoke(
        { messages: [{ role: 'user', content: question }] },
        { callbacks: [handler], recursionLimit: 30 },
      );
      const text = String(state.messages.at(-1)?.content ?? '');
      interaction.end({ responseText: text });
      return text;
    },
  );
  console.log(answer);
  console.log('Sent ai_user_prompt_created and ai_response_received');
} catch (err) {
  // The failure is already recorded: ai_response_received carries response_status and error_type.
  console.error(`AI request failed: ${err instanceof Error ? err.message : String(err)}`);
  process.exitCode = 1;
} finally {
  // Flush before exiting, also after an error, so the events are delivered.
  await analytics.flush();
}
