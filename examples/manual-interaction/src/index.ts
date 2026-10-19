// Manual tracking with startInteraction for a client @rudderstack/ai has no wrapper for: here
// plain fetch against an OpenAI-compatible Chat Completions endpoint (an in-house gateway, say).
// You report each model call and tool call yourself, then end the interaction. Run with `npm start`.
import { randomUUID } from 'node:crypto';
import Analytics from '@rudderstack/rudder-sdk-node';
import {
  configure,
  errorTypeForError,
  startInteraction,
  statusForError,
  type Interaction,
} from '@rudderstack/ai';

function requireEnv(name: string): string {
  const value = process.env[name];
  if (!value) {
    console.error(`Missing ${name}. Copy .env.example to .env and fill it in.`);
    process.exit(1);
  }
  return value;
}

// Your existing RudderStack client: @rudderstack/ai only uses it, never creates one.
const analytics = new Analytics(requireEnv('RUDDERSTACK_WRITE_KEY'), {
  dataPlaneUrl: requireEnv('RUDDERSTACK_DATA_PLANE_URL'),
});
// Content capture is opt-in (off by default in the library): review prompts and answers for PII before enabling it in production.
configure({ analytics, captureContent: true });

const apiKey = requireEnv('OPENAI_API_KEY');
const baseUrl = process.env.OPENAI_BASE_URL ?? 'https://api.openai.com/v1';
const model = process.env.OPENAI_MODEL ?? 'gpt-4.1-mini';

interface Message {
  role: 'system' | 'user' | 'assistant' | 'tool';
  content: string | null;
  tool_calls?: { id: string; type: 'function'; function: { name: string; arguments: string } }[];
  tool_call_id?: string;
}
interface Completion {
  id: string;
  model: string;
  choices: { message: Message; finish_reason: string }[];
  usage: {
    prompt_tokens: number;
    completion_tokens: number;
    prompt_tokens_details?: { cached_tokens?: number };
    completion_tokens_details?: { reasoning_tokens?: number };
  };
}

const tools = [
  {
    type: 'function',
    function: {
      name: 'lookup_order',
      description: 'Look up the status of an order by its number',
      parameters: {
        type: 'object',
        properties: { orderId: { type: 'string' } },
        required: ['orderId'],
      },
    },
  },
];
const lookupOrder = (orderId: string) => ({ orderId, status: 'shipped', eta: 'in 2 days' });

/** One model call over HTTP, reported to the interaction with its usage. */
async function complete(interaction: Interaction, messages: Message[]): Promise<Message> {
  const startedAt = Date.now();
  const res = await fetch(`${baseUrl}/chat/completions`, {
    method: 'POST',
    headers: { authorization: `Bearer ${apiKey}`, 'content-type': 'application/json' },
    body: JSON.stringify({ model, messages, tools }),
  });
  if (!res.ok) {
    // `status` lets errorTypeForError map the failure (429 is rate_limit).
    throw Object.assign(new Error(`HTTP ${res.status}: ${await res.text()}`), {
      status: res.status,
    });
  }
  const body = (await res.json()) as Completion;
  const choice = body.choices[0]!;
  interaction.recordCall({
    provider: 'openai',
    model: body.model,
    requestedModel: model,
    inputTokens: body.usage.prompt_tokens,
    outputTokens: body.usage.completion_tokens,
    cachedInputTokens: body.usage.prompt_tokens_details?.cached_tokens ?? 0,
    reasoningTokens: body.usage.completion_tokens_details?.reasoning_tokens,
    responseId: body.id,
    finishReason: choice.finish_reason,
    startedAt,
    endedAt: Date.now(),
    integration: 'manual',
  });
  return choice.message;
}

const question = 'Where is my order 1234?';
// Emits ai_user_prompt_created (held until the first recorded call). Identity: your user ID plus
// the anonymousId your browser SDK sent (rudderanalytics.getAnonymousId()); placeholder values.
const interaction = startInteraction({
  userId: 'user_42',
  anonymousId: '3f2b8c1e-7a4d-4e9b-b6c5-0d1e2f3a4b5c',
  conversationId: randomUUID(),
  feature: 'manual_example',
  intent: 'order_status',
  promptText: question,
});
// Printed only once the flush has delivered the events.
let sent: string | undefined;

try {
  const messages: Message[] = [
    { role: 'system', content: 'You are a concise support assistant. Use lookup_order.' },
    { role: 'user', content: question },
  ];
  let reply = await complete(interaction, messages);
  if (reply.tool_calls?.length) {
    messages.push(reply);
    // Tool calls are counted by ID, so a call reported twice is counted once.
    interaction.recordToolCall(
      reply.tool_calls.length,
      reply.tool_calls.map((c) => ({ id: c.id, name: c.function.name })),
    );
    for (const call of reply.tool_calls) {
      const started = performance.now();
      const { orderId } = JSON.parse(call.function.arguments) as { orderId: string };
      const result = lookupOrder(orderId);
      interaction.recordToolResult(call.id, { durationMs: performance.now() - started });
      messages.push({ role: 'tool', tool_call_id: call.id, content: JSON.stringify(result) });
    }
    reply = await complete(interaction, messages);
  }
  console.log(reply.content);
  interaction.setOutcome('answered');
  // Emits ai_response_received with the usage, latency and tool counts recorded above.
  interaction.end({ responseText: reply.content ?? '' });
  sent = `Sent ai_user_prompt_created and ai_response_received for ${interaction.id}`;
} catch (err) {
  // Without a wrapper, the failure is yours to record: end with the matching status and type.
  interaction.end({ status: statusForError(err), errorType: errorTypeForError(err) });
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
