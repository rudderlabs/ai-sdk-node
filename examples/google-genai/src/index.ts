// Minimal @rudderstack/ai example with the Google Gen AI SDK: a Gemini chat that calls a
// weather function, gets its result back and streams the answer, as one interaction.
// Run with `npm start`.
import { randomUUID } from 'node:crypto';
import { GoogleGenAI, Type, type Part } from '@google/genai';
import Analytics from '@rudderstack/rudder-sdk-node';
import { aiInteraction, configure, registerPrice } from '@rudderstack/ai';
import { wrapGoogleGenAI } from '@rudderstack/ai/google-genai';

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
// toolBreakdown adds per-tool counts (tool_breakdown) to ai_response_received.
configure({ analytics, captureContent: true, toolBreakdown: true });

// Default list prices ship with @rudderstack/ai; register yours (USD per 1M tokens; Gemini bills
// thinking tokens as output) to override them. Vertex AI (`gcp.vertex_ai`) calls need their own price.
registerPrice('gemini-3.5-flash-lite', {
  inputPerMtok: 0.3,
  outputPerMtok: 2.5,
  provider: 'gcp.gemini',
});

const baseUrl = process.env.GEMINI_BASE_URL;
const google = wrapGoogleGenAI(
  new GoogleGenAI({
    vertexai: false,
    apiKey: requireEnv('GEMINI_API_KEY'),
    ...(baseUrl ? { httpOptions: { baseUrl } } : {}),
  }),
);
const model = process.env.GEMINI_MODEL ?? 'gemini-3.5-flash-lite';

function getWeather(city: string): { city: string; conditions: string; temperatureC: number } {
  return { city, conditions: 'sunny', temperatureC: 20 };
}

// Identity: your user ID plus the anonymousId your browser SDK sent with the request
// (rudderanalytics.getAnonymousId()), so AI events join the same user journey.
// The value below is a placeholder.
const userId = 'user_42';
const anonymousId = '3f2b8c1e-7a4d-4e9b-b6c5-0d1e2f3a4b5c';
const question = 'What is the weather in Paris? Answer in one sentence.';

// Printed only once the flush has delivered the events.
let sent: string | undefined;

try {
  const interactionId = await aiInteraction(
    {
      userId,
      anonymousId,
      conversationId: randomUUID(),
      feature: 'google_genai_example',
      promptText: question,
    },
    async (interaction) => {
      const chat = google.chats.create({
        model,
        config: {
          tools: [
            {
              functionDeclarations: [
                {
                  name: 'get_weather',
                  description: 'Current weather for a city',
                  parameters: {
                    type: Type.OBJECT,
                    properties: { city: { type: Type.STRING } },
                    required: ['city'],
                  },
                },
              ],
            },
          ],
        },
      });
      // Gemini reports finishReason STOP for a function call too: the call is in the parts.
      const first = await chat.sendMessage({ message: question });
      const results: Part[] = (first.functionCalls ?? []).map((call) => ({
        functionResponse: {
          ...(call.id ? { id: call.id } : {}),
          name: call.name ?? 'get_weather',
          response: { output: getWeather(String(call.args?.city ?? 'Paris')) },
        },
      }));
      let answer = '';
      const stream = await chat.sendMessageStream({ message: results.length ? results : question });
      for await (const chunk of stream) {
        process.stdout.write(chunk.text ?? '');
        answer += chunk.text ?? '';
      }
      process.stdout.write('\n');
      interaction.end({ responseText: answer });
      return interaction.id;
    },
  );
  sent = `Sent ai_user_prompt_created and ai_response_received for ${interactionId}`;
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
