// Deep Agents (the `deepagents` package) with @rudderstack/ai, across two providers: a `support`
// orchestrator on Claude delegates through the `task` tool to a `researcher` subagent on Gemini
// (search_docs) and a `billing` subagent on Claude (lookup_invoice). One callback handler reports
// every model call and tool run in one ai_response_received, with a usage row per agent and the
// parent tool of each subagent tool call. Run with `npm start`.
import { ChatAnthropic } from '@langchain/anthropic';
import { BaseCallbackHandler } from '@langchain/core/callbacks/base';
import type { Serialized } from '@langchain/core/load/serializable';
import type { BaseMessage } from '@langchain/core/messages';
import type { LLMResult } from '@langchain/core/outputs';
import { tool } from '@langchain/core/tools';
import { ChatGoogleGenerativeAI } from '@langchain/google-genai';
import Analytics from '@rudderstack/rudder-sdk-node';
import { createDeepAgent } from 'deepagents';
import { createAgent } from 'langchain';
import { z } from 'zod';
import { aiInteraction, configure, registerPrice } from '@rudderstack/ai';
import { RudderStackCallbackHandler } from '@rudderstack/ai/langchain';

function requireEnv(...names: string[]): string {
  const value = names.map((name) => process.env[name]).find(Boolean);
  if (!value) {
    console.error(`Missing ${names.join(' or ')}. Copy .env.example to .env and fill it in.`);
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
// LangChain's Gemini model reads GOOGLE_API_KEY, else GEMINI_API_KEY.
requireEnv('GOOGLE_API_KEY', 'GEMINI_API_KEY');

const claudeModel = process.env.ANTHROPIC_MODEL ?? 'claude-haiku-4-5';
const geminiModel = process.env.GEMINI_MODEL ?? 'gemini-3.5-flash-lite';

// Default list prices ship with @rudderstack/ai. Register yours (USD per 1M tokens) to override
// them in cost_usd per usage row and total_cost_usd. LangChain reports Gemini API calls as provider `gcp.gemini`.
registerPrice(claudeModel, {
  inputPerMtok: 1,
  outputPerMtok: 5,
  cachedInputPerMtok: 0.1,
  cacheWritePerMtok: 1.25,
  provider: 'anthropic',
});
registerPrice(geminiModel, { inputPerMtok: 0.3, outputPerMtok: 2.5, provider: 'gcp.gemini' });

const claude = () =>
  new ChatAnthropic({
    model: claudeModel,
    maxTokens: 1024,
    maxRetries: 0,
    ...(process.env.ANTHROPIC_BASE_URL ? { anthropicApiUrl: process.env.ANTHROPIC_BASE_URL } : {}),
  });

const gemini = new ChatGoogleGenerativeAI({
  model: geminiModel,
  maxRetries: 0,
  ...(process.env.GEMINI_BASE_URL ? { baseUrl: process.env.GEMINI_BASE_URL } : {}),
});

const searchDocs = tool(
  async () =>
    'Refund policy: refunds are available within 30 days of the invoice date. ' +
    'Billing errors are refunded in full to the original payment method within 5-7 business days ' +
    'once billing confirms the error. Request a refund from Settings > Billing or by replying to support.',
  {
    name: 'search_docs',
    description: 'Search the help center for a topic',
    schema: z.object({ query: z.string() }),
  },
);

const lookupInvoice = tool(
  async ({ invoiceId }) =>
    JSON.stringify({
      invoiceId,
      date: '2026-09-30',
      currency: 'USD',
      lines: [
        { item: 'Pro plan (September)', amount: 49 },
        { item: 'Pro plan (September)', amount: 49 },
      ],
      total: 98,
      note: 'The Pro plan line appears twice.',
    }),
  {
    name: 'lookup_invoice',
    description: 'Look up an invoice by its number, e.g. INV-42',
    schema: z.object({ invoiceId: z.string() }),
  },
);

const agent = createDeepAgent({
  model: claude(),
  // Agent names label the rows of usage_breakdown and tool_breakdown.
  name: 'support',
  systemPrompt:
    'You are the support lead. Never answer from memory: delegate with the task tool. ' +
    'Send invoice questions to subagent_type "billing" and policy or how-to questions to ' +
    'subagent_type "researcher". When a message has both, call task for both in the same turn. ' +
    'Then answer the customer in at most three sentences.',
  subagents: [
    {
      name: 'researcher',
      description: 'Answers policy and how-to questions from the help center',
      // A compiled subagent with only its own tool: through @langchain/google-genai, Gemini rejects
      // the JSON schema of the file tools Deep Agents gives a plain subagent.
      runnable: createAgent({
        model: gemini,
        name: 'researcher',
        tools: [searchDocs],
        systemPrompt: 'Call search_docs exactly once, then summarise the answer in two sentences.',
      }),
    },
    {
      name: 'billing',
      description: 'Looks up invoices and explains charges',
      systemPrompt: 'Call lookup_invoice exactly once, then explain the charges in two sentences.',
      model: claude(),
      tools: [lookupInvoice],
    },
  ],
});

/** Prints what each provider reported for each model call, next to what the event carries. */
class UsagePrinter extends BaseCallbackHandler {
  name = 'usage_printer';
  override awaitHandlers = true;
  readonly #calls = new Map<string, string>();
  override handleChatModelStart(
    _llm: Serialized,
    _messages: BaseMessage[][],
    runId: string,
    _parentRunId?: string,
    _extraParams?: Record<string, unknown>,
    _tags?: string[],
    metadata?: Record<string, unknown>,
  ): void {
    this.#calls.set(runId, `${String(metadata?.lc_agent_name)} ${String(metadata?.ls_provider)}`);
  }
  override handleLLMEnd(output: LLMResult, runId: string): void {
    const message = (output.generations[0]?.[0] as { message?: Record<string, unknown> })?.message;
    console.log(
      `model call  ${this.#calls.get(runId)}  usage_metadata=${JSON.stringify(message?.usage_metadata)}`,
    );
  }
}

// Shows the ai_response_received properties the SDK sends.
const track = analytics.track.bind(analytics);
analytics.track = (message, callback) => {
  if (message.event === 'ai_response_received') printSummary(message.properties ?? {});
  return track(message, callback);
};

function printSummary(p: Record<string, unknown>): void {
  console.log('\nai_response_received');
  for (const row of (p.usage_breakdown ?? []) as Array<Record<string, unknown>>)
    console.log(
      `  usage  ${String(row.agent_name)}  ${String(row.provider)} ${String(row.model)}  calls=${String(row.call_count)} ` +
        `input=${String(row.input_tokens)} output=${String(row.output_tokens)} cached=${String(row.cached_input_tokens ?? 0)} ` +
        `reasoning=${String(row.reasoning_tokens ?? 0)} cost_usd=${String(row.cost_usd)}`,
    );
  for (const row of (p.tool_breakdown ?? []) as Array<Record<string, unknown>>)
    console.log(
      `  tool   ${String(row.agent_name)}  ${String(row.tool_name)}  calls=${String(row.call_count)}` +
        (row.parent_tool ? `  parent_tool=${String(row.parent_tool)}` : ''),
    );
  console.log(
    `  total  calls=${String(p.llm_call_count)} input=${String(p.total_input_tokens)} output=${String(p.total_output_tokens)} ` +
      `cached=${String(p.total_cached_input_tokens)} reasoning=${String(p.total_reasoning_tokens ?? 0)} ` +
      `tools=${String(p.tool_call_count)} cost_usd=${String(p.total_cost_usd)} primary=${String(p.primary_provider)} ${String(p.primary_model)}`,
  );
}

// Identity: your user ID, the anonymousId your browser SDK sent with the request
// (rudderanalytics.getAnonymousId()) and your chat thread ID. The values below are placeholders.
const userId = 'user_42';
const anonymousId = '3f2b8c1e-7a4d-4e9b-b6c5-0d1e2f3a4b5c';
const conversationId = 'support-thread-1001';
const question = 'My invoice INV-42 looks wrong and I want to know how refunds work.';

try {
  const answer = await aiInteraction(
    { userId, anonymousId, conversationId, feature: 'support_desk', promptText: question },
    async (interaction) => {
      const state = await agent.invoke(
        { messages: [{ role: 'user', content: question }] },
        { callbacks: [new RudderStackCallbackHandler(), new UsagePrinter()], recursionLimit: 30 },
      );
      const text = String(state.messages.at(-1)?.content ?? '');
      interaction.end({ responseText: text });
      return text;
    },
  );
  console.log(`\n${answer}`);
} catch (err) {
  // The failure is already recorded: ai_response_received carries response_status and error_type.
  console.error(`AI request failed: ${err instanceof Error ? err.message : String(err)}`);
  process.exitCode = 1;
}

// Flush before exiting, also after an error, so the events are delivered.
try {
  await analytics.flush();
} catch (err) {
  console.error(`RudderStack flush failed: ${err instanceof Error ? err.message : String(err)}`);
  process.exitCode = 1;
}
