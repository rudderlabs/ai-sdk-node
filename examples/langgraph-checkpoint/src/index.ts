// LangGraph.js report graph with human approval, tracked by @rudderstack/ai.
// plan -> Send fan-out to a section subgraph (one model call per section) -> interrupt() for
// approval -> finish. `npm start` stops at the interrupt (the answer is `paused`);
// `npm run resume` continues it from the checkpoint in a new process (the same answer, `success`).
import { ChatAnthropic } from '@langchain/anthropic';
import { HumanMessage, SystemMessage } from '@langchain/core/messages';
import { Annotation, Command, END, interrupt, Send, START, StateGraph } from '@langchain/langgraph';
import { ChatOpenAI } from '@langchain/openai';
import Analytics from '@rudderstack/rudder-sdk-node';
import { aiInteraction, configure } from '@rudderstack/ai';
import { RudderStackCallbackHandler } from '@rudderstack/ai/langchain';
import { JsonFileSaver } from './json-file-saver.ts';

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
const model =
  provider === 'anthropic'
    ? new ChatAnthropic({
        model: process.env.ANTHROPIC_MODEL ?? 'claude-haiku-4-5',
        maxTokens: 200,
        ...(process.env.ANTHROPIC_BASE_URL
          ? { anthropicApiUrl: process.env.ANTHROPIC_BASE_URL }
          : {}),
      })
    : new ChatOpenAI({ model: process.env.OPENAI_MODEL ?? 'gpt-4.1-mini', maxTokens: 200 });
const text = (message: { content: unknown }): string =>
  typeof message.content === 'string'
    ? message.content
    : (message.content as Array<{ text?: string }>).map((b) => b.text ?? '').join('');

const sections = Annotation<string[]>({ reducer: (a, b) => a.concat(b), default: () => [] });

// Subgraph: drafts one section; the parent graph runs it once per Send. Only `sections` is
// shared with the parent, so parallel branches merge through its reducer.
const Section = Annotation.Root({
  name: Annotation<string>(),
  brief: Annotation<string>(),
  sections,
});
const sectionGraph = new StateGraph(Section)
  .addNode('draft', async ({ name, brief }) => {
    const reply = await model.invoke(
      `Write one short sentence for the "${name}" section of this report outline: ${brief}`,
    );
    return { sections: [`${name}: ${text(reply)}`] };
  })
  .addEdge(START, 'draft')
  .addEdge('draft', END)
  .compile();

const Report = Annotation.Root({
  question: Annotation<string>(),
  outline: Annotation<string>(),
  sections,
  approved: Annotation<boolean>(),
  report: Annotation<string>(),
});
const graph = new StateGraph(Report)
  .addNode('plan', async ({ question }) => {
    const reply = await model.invoke([
      new SystemMessage('You outline short internal reports. Answer in one sentence.'),
      new HumanMessage(question),
    ]);
    return { outline: text(reply) };
  })
  .addNode('section', sectionGraph)
  .addNode('approve', ({ sections }) => ({
    // Stops the run until a human answers; the resume returns the answer here.
    approved: interrupt({ question: 'Publish this report?', sections }) === true,
  }))
  .addNode('finish', async ({ sections, approved }) => {
    const reply = await model.invoke(
      `Combine these sections into a two-sentence report${approved ? '' : ' marked DRAFT'}:\n${sections.join('\n')}`,
    );
    return { report: text(reply) };
  })
  .addEdge(START, 'plan')
  .addConditionalEdges('plan', ({ outline }) =>
    ['summary', 'risks'].map((name) => new Send('section', { name, brief: outline })),
  )
  .addEdge('section', 'approve')
  .addEdge('approve', 'finish')
  .addEdge('finish', END)
  .compile({
    checkpointer: new JsonFileSaver(
      process.env.LANGGRAPH_CHECKPOINT_FILE ?? '.langgraph-checkpoint.json',
    ),
  });

// Identity: your user ID plus the anonymousId your browser SDK sent with the request
// (rudderanalytics.getAnonymousId()), so AI events join the same user journey.
// The value below is a placeholder.
const userId = 'user_42';
const anonymousId = '3f2b8c1e-7a4d-4e9b-b6c5-0d1e2f3a4b5c';
const threadId = process.env.LANGGRAPH_THREAD_ID ?? 'thread-42';
// One report per thread, so the thread names the answer: the resume reports into the same
// interaction from another process. A chat thread would keep a per-turn ID in graph state.
const interactionId = `report-${threadId}`;
const resuming = process.argv[2] === 'resume';
const question = 'Prepare a short report on last week’s checkout outage.';
const config = {
  callbacks: [new RudderStackCallbackHandler({ agentName: 'report_graph' })],
  configurable: { thread_id: threadId },
  // Write each checkpoint before the process can exit.
  durability: 'sync' as const,
};

try {
  const state = await aiInteraction(
    {
      userId,
      anonymousId,
      conversationId: threadId,
      interactionId,
      feature: 'langgraph_report',
      promptText: resuming ? undefined : question,
      // The resume continues the same answer: the user sent no new prompt.
      emitPrompt: !resuming,
    },
    async (interaction) => {
      const result = resuming
        ? await graph.invoke(new Command({ resume: true }), config)
        : await graph.invoke({ question }, config);
      // A run stopped at interrupt() ends as paused by itself; a finished one has the report.
      if (result.report) interaction.end({ responseText: result.report });
      return result;
    },
  );
  console.log(state.report ?? `paused for approval (thread ${threadId}); run: npm run resume`);
} catch (error) {
  console.error(`AI request failed: ${error instanceof Error ? error.message : String(error)}`);
  process.exitCode = 1;
}

// Flush before exiting, also after an error, so the events are delivered.
try {
  await analytics.flush();
} catch (err) {
  console.error(`RudderStack flush failed: ${err instanceof Error ? err.message : String(err)}`);
  process.exitCode = 1;
}
