// An Express route whose AI events take the browser's identity from the RudderStack JavaScript
// SDK cookies (rl_anonymous_id, rl_user_id, rl_session) via aiContextMiddleware.
// Run with `npm start` (reads .env).
import { randomUUID } from 'node:crypto';
import Analytics from '@rudderstack/rudder-sdk-node';
import express from 'express';
import OpenAI from 'openai';
import { aiInteraction, configure } from '@rudderstack/ai';
import { aiContextMiddleware } from '@rudderstack/ai/middleware';
import { wrapOpenAI } from '@rudderstack/ai/openai';

const { RUDDERSTACK_WRITE_KEY, RUDDERSTACK_DATA_PLANE_URL } = process.env;
if (!RUDDERSTACK_WRITE_KEY || !RUDDERSTACK_DATA_PLANE_URL || !process.env.OPENAI_API_KEY) {
  throw new Error(
    'Set OPENAI_API_KEY, RUDDERSTACK_WRITE_KEY and RUDDERSTACK_DATA_PLANE_URL (see .env.example)',
  );
}

// Your existing RudderStack client: @rudderstack/ai only uses it, never creates one.
const analytics = new Analytics(RUDDERSTACK_WRITE_KEY, {
  dataPlaneUrl: RUDDERSTACK_DATA_PLANE_URL,
});
// Content capture is opt-in (off by default in the library): review prompts and answers for PII before enabling it in production.
configure({ analytics, captureContent: true });

// The OpenAI client reads OPENAI_API_KEY (and OPENAI_BASE_URL, if set) itself.
const openai = wrapOpenAI(new OpenAI());
const model = process.env.OPENAI_MODEL ?? 'gpt-4.1-mini';

const app = express();
app.use(express.json());
// Every interaction in the request takes anonymousId, context.sessionId and a fallback userId
// from the cookies the browser sent; no identity is passed below.
app.use(aiContextMiddleware());

// POST /chat  { "message": "...", "conversationId": "..." }
app.post('/chat', async (req, res) => {
  const { message, conversationId } = (req.body ?? {}) as {
    message?: string;
    conversationId?: string;
  };
  if (!message) {
    res.status(400).json({ error: 'message is required' });
    return;
  }
  try {
    const result = await aiInteraction(
      {
        conversationId: conversationId ?? randomUUID(),
        feature: 'express_chat',
        promptText: message,
      },
      async (interaction) => {
        const completion = await openai.chat.completions.create({
          model,
          messages: [
            { role: 'system', content: 'You are a concise support assistant for an online shop.' },
            { role: 'user', content: message },
          ],
        });
        const answer = completion.choices[0]?.message.content ?? '';
        interaction.end({ responseText: answer });
        return { answer, interactionId: interaction.id };
      },
    );
    res.json(result);
  } catch (err) {
    // The failure is already recorded: ai_response_received carries response_status and error_type.
    console.error(`AI request failed: ${err instanceof Error ? err.message : String(err)}`);
    res.status(502).json({ error: 'AI request failed' });
  }
});

const port = Number(process.env.PORT ?? 3000);
const server = app.listen(port, () => {
  const address = server.address();
  console.log(`listening on ${typeof address === 'object' && address ? address.port : port}`);
});

// Flush pending RudderStack events before exiting.
async function shutdown(): Promise<void> {
  server.close();
  await analytics.flush();
  process.exit(0);
}
process.once('SIGTERM', () => void shutdown());
process.once('SIGINT', () => void shutdown());
