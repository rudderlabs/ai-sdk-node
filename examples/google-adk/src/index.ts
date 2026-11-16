import { randomUUID } from 'node:crypto';
import {
  AgentTool,
  FunctionTool,
  Gemini,
  InMemoryRunner,
  LlmAgent,
  StreamingMode,
} from '@google/adk';
import type { HttpOptions } from '@google/genai';
import Analytics from '@rudderstack/rudder-sdk-node';
import { configure, registerPrice } from '@rudderstack/ai';
import { RudderStackAdkPlugin } from '@rudderstack/ai/google-adk';
import { z } from 'zod';

function requireEnv(name: string): string {
  const value = process.env[name];
  if (!value) throw new Error(`Missing ${name}. Copy .env.example to .env and fill it in.`);
  return value;
}
const client = new Analytics(requireEnv('RUDDERSTACK_WRITE_KEY'), {
  dataPlaneUrl: requireEnv('RUDDERSTACK_DATA_PLANE_URL'),
});
// Map the environment key to ADK's preferred variable without writing or printing it.
process.env.GOOGLE_GENAI_API_KEY = requireEnv('GEMINI_API_KEY');
// Override the public HTTP-options hook to route through the recording/replay proxy.
class RoutedGemini extends Gemini {
  protected override getHttpOptions(): HttpOptions {
    return {
      ...super.getHttpOptions(),
      ...(process.env.GEMINI_BASE_URL ? { baseUrl: process.env.GEMINI_BASE_URL } : {}),
    };
  }
}
// Content is opt-in and off by default in the library. Register the rates you pay.
configure({ captureContent: true, toolBreakdown: true, flushOnExit: false });
registerPrice('gemini-3.5-flash-lite', {
  provider: 'gcp.gemini',
  inputPerMtok: 0.3,
  outputPerMtok: 2.5,
});
const plugin = new RudderStackAdkPlugin({
  client,
  anonymousId: '3f2b8c1e-7a4d-4e9b-b6c5-0d1e2f3a4b5c',
  feature: 'google_adk_example',
});
const model = new RoutedGemini({
  model: process.env.GEMINI_MODEL ?? 'gemini-3.5-flash-lite',
  vertexai: false,
});
const lookupOrder = new FunctionTool({
  name: 'lookup_order',
  description: 'Get order status by number',
  parameters: z.object({ orderId: z.string() }),
  execute: ({ orderId }) => ({ orderId, status: 'shipped', eta: 'in 2 days' }),
});
// `agent-tool`: an orders agent run through AgentTool looks the order up. Its model calls and
// tools count in the support agent's answer.
const agent = process.argv.includes('agent-tool')
  ? new LlmAgent({
      name: 'support',
      instruction:
        'Ask the orders agent exactly once to answer order questions, then answer in one sentence.',
      model,
      tools: [
        new AgentTool({
          agent: new LlmAgent({
            name: 'orders',
            description: 'Looks up an order by number and reports its status and ETA',
            instruction: 'Use lookup_order exactly once, then reply with the status and ETA.',
            model,
            tools: [lookupOrder],
          }),
        }),
      ],
    })
  : new LlmAgent({
      name: 'support',
      instruction:
        'Use lookup_order exactly once to answer order questions, then answer in one sentence.',
      model,
      tools: [lookupOrder],
    });
const runner = new InMemoryRunner({ agent, appName: 'google-adk-example', plugins: [plugin] });
const session = await runner.sessionService.createSession({
  appName: runner.appName,
  userId: 'user_42',
  sessionId: randomUUID(),
});
try {
  for await (const event of runner.runAsync({
    userId: session.userId,
    sessionId: session.id,
    newMessage: { role: 'user', parts: [{ text: 'Where is my order 1234?' }] },
    runConfig: { streamingMode: StreamingMode.SSE, maxLlmCalls: 3 },
  })) {
    if (event.errorCode) throw new Error('Model request failed');
    if (!event.partial) {
      const text = event.content?.parts
        ?.filter((p) => !p.thought)
        .map((p) => p.text ?? '')
        .join('');
      if (text) console.log(text);
    }
  }
} catch {
  // Provider errors can contain credentials. Product events contain the classified error_type.
  console.error('AI request failed');
  process.exitCode = 1;
} finally {
  await runner.close();
  await client.flush();
}
