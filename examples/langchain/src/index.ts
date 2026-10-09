// Minimal @rudderstack/ai example with LangGraph.js: an agent loop (model -> tool ->
// model) tracked by one callback handler. Run with `npm start`.
import { randomUUID } from 'node:crypto';
import { tool } from '@langchain/core/tools';
import { END, MessagesAnnotation, START, StateGraph } from '@langchain/langgraph';
import { ToolNode, toolsCondition } from '@langchain/langgraph/prebuilt';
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
configure({ analytics });
requireEnv('OPENAI_API_KEY');

const lookupOrder = tool(
  async ({ orderId }) => JSON.stringify({ orderId, status: 'shipped', eta: 'in 2 days' }),
  {
    name: 'lookup_order',
    description: 'Look up the status of an order by its number',
    schema: z.object({ orderId: z.string() }),
  },
);

const model = new ChatOpenAI({ model: process.env.OPENAI_MODEL ?? 'gpt-4.1-mini' }).bindTools([
  lookupOrder,
]);
const agent = new StateGraph(MessagesAnnotation)
  .addNode('agent', async (state) => ({ messages: [await model.invoke(state.messages)] }))
  .addNode('tools', new ToolNode([lookupOrder]))
  .addEdge(START, 'agent')
  .addConditionalEdges('agent', toolsCondition, ['tools', END])
  .addEdge('tools', 'agent')
  .compile();

// One handler covers every model call and tool run in the graph.
const handler = new RudderStackCallbackHandler({ agentName: 'support_agent' });

const result = await aiInteraction(
  { userId: 'user_123', conversationId: randomUUID(), feature: 'langchain_example' },
  () =>
    agent.invoke(
      { messages: [{ role: 'user', content: 'Where is my order 1234?' }] },
      { callbacks: [handler] },
    ),
);
console.log(result.messages.at(-1)?.content);

await analytics.flush();
console.log('Sent ai_user_prompt_created and ai_response_received');
