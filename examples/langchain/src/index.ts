// Minimal @rudderstack/ai example with LangGraph.js: an agent loop (model -> tool ->
// model) tracked by one callback handler. Run with `npm start`.
import { randomUUID } from 'node:crypto';
import { tool } from '@langchain/core/tools';
import { END, MessagesAnnotation, START, StateGraph } from '@langchain/langgraph';
import { ToolNode, toolsCondition } from '@langchain/langgraph/prebuilt';
import { ChatAnthropic } from '@langchain/anthropic';
import { ChatOpenAI } from '@langchain/openai';
import Analytics from '@rudderstack/rudder-sdk-node';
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
// Content capture is opt-in (off by default in the library): review prompts and answers for PII before enabling it in production.
configure({ analytics, captureContent: true });
// LLM_PROVIDER picks the model provider; it defaults to Anthropic when ANTHROPIC_API_KEY is set.
const provider =
  process.env.LLM_PROVIDER ?? (process.env.ANTHROPIC_API_KEY ? 'anthropic' : 'openai');
if (provider !== 'anthropic' && provider !== 'openai') {
  console.error(`LLM_PROVIDER must be anthropic or openai, got ${provider}`);
  process.exit(1);
}
requireEnv(provider === 'anthropic' ? 'ANTHROPIC_API_KEY' : 'OPENAI_API_KEY');

const lookupOrder = tool(
  async ({ orderId }) => JSON.stringify({ orderId, status: 'shipped', eta: 'in 2 days' }),
  {
    name: 'lookup_order',
    description: 'Look up the status of an order by its number',
    schema: z.object({ orderId: z.string() }),
  },
);

const chatModel =
  provider === 'anthropic'
    ? new ChatAnthropic({
        model: process.env.ANTHROPIC_MODEL ?? 'claude-haiku-4-5',
        ...(process.env.ANTHROPIC_BASE_URL
          ? { anthropicApiUrl: process.env.ANTHROPIC_BASE_URL }
          : {}),
      })
    : new ChatOpenAI({ model: process.env.OPENAI_MODEL ?? 'gpt-4.1-mini' });
const model = chatModel.bindTools([lookupOrder]);
const agent = new StateGraph(MessagesAnnotation)
  .addNode('agent', async (state) => ({ messages: [await model.invoke(state.messages)] }))
  .addNode('tools', new ToolNode([lookupOrder]))
  .addEdge(START, 'agent')
  .addConditionalEdges('agent', toolsCondition, ['tools', END])
  .addEdge('tools', 'agent')
  .compile();

// One handler covers every model call and tool run in the graph.
const handler = new RudderStackCallbackHandler({ agentName: 'support_agent' });

// Identity: your user ID plus the anonymousId your browser SDK sent with the request
// (rudderanalytics.getAnonymousId()), so AI events join the same user journey.
// The value below is a placeholder.
const userId = 'user_42';
const anonymousId = '3f2b8c1e-7a4d-4e9b-b6c5-0d1e2f3a4b5c';
const question = 'Where is my order 1234?';

// Printed only once the flush has delivered the events.
let sent: string | undefined;

try {
  const result = await aiInteraction(
    {
      userId,
      anonymousId,
      conversationId: randomUUID(),
      feature: 'langchain_example',
      promptText: question,
    },
    async (interaction) => {
      const state = await agent.invoke(
        { messages: [{ role: 'user', content: question }] },
        { callbacks: [handler] },
      );
      interaction.end({ responseText: String(state.messages.at(-1)?.content ?? '') });
      return state;
    },
  );
  console.log(result.messages.at(-1)?.content);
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
