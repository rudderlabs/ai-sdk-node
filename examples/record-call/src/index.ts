// Manual instrumentation for a provider @rudderstack/ai does not wrap: a plain fetch to the
// Mistral chat API, reported with interaction.recordCall() and priced with registerPrice().
// Run with `npm start` (reads .env).
import { randomUUID } from 'node:crypto';
import Analytics from '@rudderstack/rudder-sdk-node';
import { aiInteraction, configure, errorTypeForError, registerPrice } from '@rudderstack/ai';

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

const apiKey = requireEnv('MISTRAL_API_KEY');
const baseUrl = process.env.MISTRAL_BASE_URL ?? 'https://api.mistral.ai';
const model = process.env.MISTRAL_MODEL ?? 'mistral-small-latest';
const provider = 'mistral'; // the name the SDKs use (spec/fixtures/providers-v0.1.json)

// Default list prices ship with the library; register your own (USD per million tokens) to override them.
registerPrice(model, { provider, inputPerMtok: 0.1, outputPerMtok: 0.3 });

interface ChatResponse {
  id: string;
  model: string;
  choices: Array<{ message: { content: string }; finish_reason: string }>;
  usage: { prompt_tokens: number; completion_tokens: number };
}

// Identity: your user ID plus the anonymousId your browser SDK sent with the request.
// The value below is a placeholder.
const userId = 'user_42';
const anonymousId = '3f2b8c1e-7a4d-4e9b-b6c5-0d1e2f3a4b5c';
const question = 'How long does standard shipping usually take?';

try {
  await aiInteraction(
    {
      userId,
      anonymousId,
      conversationId: randomUUID(),
      feature: 'record_call_example',
      promptText: question,
    },
    async (interaction) => {
      const res = await fetch(`${baseUrl}/v1/chat/completions`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', authorization: `Bearer ${apiKey}` },
        body: JSON.stringify({
          model,
          messages: [
            { role: 'system', content: 'You are a concise support assistant for an online shop.' },
            { role: 'user', content: question },
          ],
        }),
      });
      if (!res.ok) {
        const err = Object.assign(new Error(`Mistral API returned ${res.status}`), {
          status: res.status,
        });
        // A failed call is recorded too: it ends the answer as response_status: error.
        interaction.recordCall({ provider, model, errorType: errorTypeForError(err) });
        throw err;
      }
      const data = (await res.json()) as ChatResponse;
      const choice = data.choices[0];
      interaction.recordCall({
        provider,
        model: data.model,
        inputTokens: data.usage.prompt_tokens,
        outputTokens: data.usage.completion_tokens,
        responseId: data.id,
        finishReason: choice?.finish_reason,
      });
      const answer = choice?.message.content ?? '';
      console.log(answer);
      interaction.end({ responseText: answer });
    },
  );
  console.log('Sent ai_user_prompt_created and ai_response_received');
} catch (err) {
  // The failure is already recorded: ai_response_received carries response_status and error_type.
  console.error(`AI request failed: ${err instanceof Error ? err.message : String(err)}`);
  process.exitCode = 1;
} finally {
  // Flush before exiting, also after an error, so the events are delivered.
  await analytics.flush();
}
