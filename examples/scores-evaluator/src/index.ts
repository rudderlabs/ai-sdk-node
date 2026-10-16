// Evaluation scores with @rudderstack/ai: an evaluator configured once scores every successful
// answer (a code check and an LLM judge), and trackScore sends a score given later, here a
// human review. Each score is one ai_interaction_scored event. Run with `npm start` (reads .env).
import { randomUUID } from 'node:crypto';
import Analytics from '@rudderstack/rudder-sdk-node';
import OpenAI from 'openai';
import {
  aiInteraction,
  configure,
  flush,
  trackScore,
  type EvaluateFn,
  type Score,
} from '@rudderstack/ai';
import { wrapOpenAI } from '@rudderstack/ai/openai';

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

requireEnv('OPENAI_API_KEY');
const openai = wrapOpenAI(new OpenAI());
const model = process.env.OPENAI_MODEL ?? 'gpt-4.1-mini';

// Runs after each successful answer is out; nothing waits for it. The judge's own model call is
// never tracked, even through the wrapped client.
const evaluator: EvaluateFn = async (turn) => {
  const answer = turn.answer ?? '';
  const concise: Score = {
    evaluationName: 'concise',
    scoreLabel: answer.length <= 300 ? 'pass' : 'fail',
    scoreValue: answer.length,
    evaluator: 'code',
  };
  const verdict = await openai.chat.completions.create({
    model,
    messages: [
      {
        role: 'user',
        content: `Is this answer to a shop customer helpful? Reply with exactly one of: unhelpful, helpful.\nMessage: ${answer}`,
      },
    ],
  });
  const text = verdict.choices[0]?.message.content?.toLowerCase() ?? '';
  const helpful: Score = {
    evaluationName: 'helpfulness',
    scoreLabel: text.includes('unhelpful') ? 'unhelpful' : 'helpful',
    evaluator: 'model',
  };
  return [concise, helpful];
};
// Content capture is opt-in (off by default in the library): with it on, a score's
// `explanation` is sent too. Review for PII before enabling it in production.
configure({ analytics, captureContent: true, evaluator });

// Identity: your user ID plus the anonymousId your browser SDK sent with the request
// (rudderanalytics.getAnonymousId()), so AI events join the same user journey.
// The value below is a placeholder.
const userId = 'user_42';
const anonymousId = '3f2b8c1e-7a4d-4e9b-b6c5-0d1e2f3a4b5c';
const conversationId = randomUUID();
const question = 'How long does standard shipping usually take?';

try {
  const interactionId = await aiInteraction(
    {
      userId,
      anonymousId,
      conversationId,
      feature: 'scores_example',
      promptText: question,
    },
    async (interaction) => {
      const completion = await openai.chat.completions.create({
        model,
        messages: [{ role: 'user', content: question }],
      });
      const answer = completion.choices[0]?.message.content ?? '';
      console.log(answer);
      interaction.end({ responseText: answer });
      return interaction.id;
    },
  );

  // Later, from your review tool: a support agent rates the answer 4 of 5.
  trackScore({
    interactionId,
    conversationId,
    userId,
    anonymousId,
    feature: 'scores_example',
    evaluationName: 'agent_review',
    scoreValue: 4,
    evaluator: 'human',
    explanation: 'Correct, but could link the shipping policy.',
  });
} catch (err) {
  // The failure is already recorded: ai_response_received carries response_status and error_type.
  console.error(`AI request failed: ${err instanceof Error ? err.message : String(err)}`);
  process.exitCode = 1;
}

// The SDK's flush() waits for the evaluator, then flushes the RudderStack client. It never
// throws: a failed delivery is logged by the RudderStack client ([Rudder] error).
await flush();
