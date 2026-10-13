# @rudderstack/ai

Server-side wrappers that turn your app's AI features into RudderStack events, following the **AI events spec v0.2** ([`spec/ai-events-v0.2.schema.json`](spec/ai-events-v0.2.schema.json)), plus an OpenTelemetry span exporter for raw AI traces. Both send through the RudderStack Node.js client you already use.

## Three ways to use it

Each use case loads only what it needs: OpenTelemetry is an optional peer dependency, imported only by the `@rudderstack/ai/tracing` entries.

**1. Product events only:** one `ai_user_prompt_created` and one `ai_response_received` per answer.

```sh
npm install --save-exact @rudderstack/ai @rudderstack/rudder-sdk-node openai
```

```ts
configure({ analytics: new Analytics(WRITE_KEY, { dataPlaneUrl: DATA_PLANE_URL }) });
const openai = wrapOpenAI(new OpenAI());
await aiInteraction({ userId, conversationId }, () =>
  openai.chat.completions.create({ model: 'gpt-4.1-mini', messages }),
);
```

**2. Tracing only:** one `ai_otel_span` event per OpenTelemetry AI span, from the instrumentation you already run ([Tracing](#tracing)).

```sh
npm install --save-exact @rudderstack/ai @rudderstack/rudder-sdk-node \
  @opentelemetry/api @opentelemetry/sdk-trace-base @opentelemetry/sdk-trace-node
```

```ts
import { registerTracing } from '@rudderstack/ai/tracing';

const tracing = registerTracing({ analytics });
// ... register your GenAI instrumentation and run your app ...
await tracing.shutdown();
```

**3. Both, joined:** spans started inside `aiInteraction()` carry its `interaction_id`, and its `ai_response_received` carries their `trace_id` ([The join](#the-join)).

```sh
npm install --save-exact @rudderstack/ai @rudderstack/rudder-sdk-node ai @ai-sdk/otel \
  @opentelemetry/api @opentelemetry/sdk-trace-base @opentelemetry/sdk-trace-node
```

```ts
import { registerVercelAISDKTracing } from '@rudderstack/ai/tracing/vercel-ai-sdk';

configure({ analytics });
registerVercelAISDKTracing(); // uses configure()'s client and captureContent
await aiInteraction({ userId, conversationId }, () => generateText({ model, prompt }));
```

## Product events

Every answer your app gives produces one `ai_user_prompt_created` and one `ai_response_received` with totals, however many model calls, tools or agents it took. Feedback becomes `ai_user_action`, joined to the answer by `interaction_id`. Because the events land next to the rest of your customer data, you can segment users by what they ask, how well the AI answered, and what it cost.

| Integration                 | Import                             | What it tracks                                                                                 |
| --------------------------- | ---------------------------------- | ---------------------------------------------------------------------------------------------- |
| OpenAI SDK                  | `@rudderstack/ai/openai`           | `chat.completions.create`, `responses.create` (streaming or not) and the helpers built on them |
| Anthropic SDK               | `@rudderstack/ai/anthropic`        | `messages.create`, `messages.stream()`, `messages.parse()`, `beta.messages`                    |
| Vercel AI SDK v7            | `@rudderstack/ai/vercel-ai-sdk`    | every model call through a wrapped model, each step of a tool loop                             |
| LangChain.js / LangGraph.js | `@rudderstack/ai/langchain`        | every chat model call and tool run in a chain, agent or graph                                  |
| Claude Agent SDK            | `@rudderstack/ai/claude-agent-sdk` | each turn of `query()`, with the SDK's own per-model cost                                      |

## Install

```sh
npm install --save-exact @rudderstack/ai @rudderstack/rudder-sdk-node
```

Then the framework you use (`openai`, `@anthropic-ai/sdk`, `ai`, `@langchain/core` or `@anthropic-ai/claude-agent-sdk`); they are optional peer dependencies, as are the OpenTelemetry packages [tracing](#tracing) needs. Node.js 24 or later. The package ships ESM and CommonJS builds with type declarations; its one runtime dependency, `@rudderstack/analytics-js-cookies`, loads only when [browser cookies](#identity-from-the-browser) are read.

## Quick start

Create your RudderStack client once and register it:

```ts
import Analytics from '@rudderstack/rudder-sdk-node';
import { configure } from '@rudderstack/ai';

const analytics = new Analytics(process.env.RUDDERSTACK_WRITE_KEY!, {
  dataPlaneUrl: process.env.RUDDERSTACK_DATA_PLANE_URL!,
});
configure({ analytics });
```

If the events load into a warehouse, also set up the [tracking plan and cost column types](#warehouse-column-types).

Wrap each user-visible answer in `aiInteraction()`. Model calls inside it, from any integration, add up into that answer's events:

```ts
import { aiInteraction } from '@rudderstack/ai';

const answer = await aiInteraction(
  { userId, conversationId, feature: 'support_bot' },
  async (interaction) => {
    // ...your model calls...
    return interaction.id; // give this to your client for feedback events
  },
);
```

Runnable versions of every snippet below are in [`examples/`](examples).

### OpenAI

```ts
import OpenAI from 'openai';
import { aiInteraction } from '@rudderstack/ai';
import { wrapOpenAI } from '@rudderstack/ai/openai';

const openai = wrapOpenAI(new OpenAI());

const completion = await aiInteraction({ userId, conversationId }, () =>
  openai.chat.completions.create({ model: 'gpt-4.1-mini', messages }),
);
```

`wrapOpenAI` returns a view of your client; the original is not modified (`wrapped.unwrapped` returns it). It tracks `chat.completions.create`, `responses.create` and `beta.responses.create`, streaming or not, plus `chat.completions.parse()`, `.stream()`, `.runTools()`, `responses.parse()` and `.stream()`, also on clients made with `.withOptions()`. `.withResponse()` keeps working. When you stream chat completions from `api.openai.com`, the wrapper asks for usage in the final chunk (`stream_options.include_usage`) and hides that extra chunk from your code. Other endpoints may reject that parameter, so for them it is only sent with `streamUsage: true`; without it, a streamed call's usage is unknown and unpriced unless you request it yourself. For OpenAI-compatible endpoints pass a provider label: `wrapOpenAI(client, { provider: 'openrouter', streamUsage: true })`.

### Anthropic

```ts
import Anthropic from '@anthropic-ai/sdk';
import { aiInteraction } from '@rudderstack/ai';
import { wrapAnthropic } from '@rudderstack/ai/anthropic';

const anthropic = wrapAnthropic(new Anthropic());

await aiInteraction({ userId, conversationId }, async () => {
  const stream = anthropic.messages.stream({
    model: 'claude-haiku-4-5',
    max_tokens: 1024,
    messages,
  });
  for await (const event of stream) send(event);
});
```

Tracks `messages.create` (with or without `stream: true`), `beta.messages.create` and the helpers built on them (`messages.stream()`, `messages.parse()`, the beta tool runner). Works with `AnthropicBedrock` and `AnthropicVertex` too; pass `{ provider: 'aws.bedrock' }` or `{ provider: 'gcp.vertex_ai' }`.

### Vercel AI SDK

```ts
import {
  createUIMessageStreamResponse,
  stepCountIs,
  streamText,
  toUIMessageStream,
  wrapLanguageModel,
} from 'ai';
import { openai } from '@ai-sdk/openai';
import { aiInteraction } from '@rudderstack/ai';
import { rudderstackMiddleware } from '@rudderstack/ai/vercel-ai-sdk';

const model = wrapLanguageModel({
  model: openai('gpt-4.1-mini'),
  middleware: rudderstackMiddleware(),
});

// Route handler: returning the streamed Response keeps the interaction open until the body has been sent.
export function POST(req: Request) {
  return aiInteraction({ userId, conversationId: chatId }, (interaction) => {
    const result = streamText({ model, messages, tools, stopWhen: stepCountIs(5) });
    return createUIMessageStreamResponse({
      headers: { 'x-interaction-id': interaction.id },
      stream: toUIMessageStream({ stream: result.stream }),
    });
  });
}
```

Every step of a tool loop, and any extra call in the same interaction (a router, a classifier), lands in the same `ai_response_received`. Pass `rudderstackMiddleware({ agentName: 'planner' })` to label a model's entries in `usage_breakdown`. With Express, `pipeUIMessageStreamToResponse(res)` runs after your handler returns: pass it `interaction.bind(result.toUIMessageStream())` so the calls stay in the interaction. Inside an interaction, an attempt the AI SDK retries successfully is not counted as a call; outside one, each failed attempt is reported as it happens.

### LangChain.js / LangGraph.js

```ts
import { aiInteraction } from '@rudderstack/ai';
import { RudderStackCallbackHandler } from '@rudderstack/ai/langchain';

const handler = new RudderStackCallbackHandler({ agentName: 'support_agent' });

const result = await aiInteraction({ userId, conversationId }, () =>
  graph.invoke({ messages }, { callbacks: [handler] }),
);
```

Works with any chat model, chain, agent or LangGraph.js graph. Outside `aiInteraction()`, each top-level run opens its own interaction (with an `ai_user_prompt_created`) and reads identity from the run's `metadata`:

```ts
await graph.invoke(input, {
  callbacks: [handler],
  metadata: { user_id: 'user_42', conversation_id: 'conv_123', intent: 'refund_request' },
  tags: ['agent:support_agent'],
});
```

Identity keys: `user_id`, `anonymous_id`, `conversation_id` (else LangGraph's `thread_id`), `interaction_id`, `feature`, `intent`, `trace_id`. `agent_name` in `usage_breakdown` comes from `agent_name` or `lc_agent_name` metadata (set by LangChain agents), an `agent:<name>` tag, or the handler's `agentName` option. Options: `emitPrompt` (default `true`) and `trigger` (`user` by default, `system` for background agents).

- **Pass the handler in the `invoke` / `stream` config**, not the model constructor: a handler on the constructor never sees the agent's run, so each model call would become its own answer (it logs a warning).
- **Interactions the handler opens** are not classified, and wrapped clients called inside the run do not join them: wrap the run in `aiInteraction` for both. A LangGraph resume (`Command({ resume })`) sends no new prompt event.
- **Stream cancellation.** LangChain tells callbacks nothing when a consumer breaks out of or aborts `model.stream()`. Inside `aiInteraction` the open call is recorded as cancelled when the interaction ends (with the tokens streamed so far, none when the consumer stops at the first chunk); an interaction the handler opened is ended as cancelled about 10 minutes later.

### Claude Agent SDK

```ts
import { trackedQuery } from '@rudderstack/ai/claude-agent-sdk';

for await (const message of trackedQuery(
  { prompt, options },
  { userId, conversationId, feature: 'agent' },
)) {
  // the same messages query() yields
}
```

`trackedQuery` is a drop-in for `query()` and keeps its control methods (`interrupt()`, `setPermissionMode()`…). Cost, tokens and models come from the SDK's result messages. A session already seen in this process, or one resumed with `usageBaseline`, reports the SDK's own cost for each turn; a session resumed or continued (`resume`, `continue`) from another process without `usageBaseline` reports this turn's tokens only, priced with registered prices. Outside `aiInteraction()` it owns one interaction per turn, all in one conversation (when resuming, the conversation that session already used in this process, else the session ID): with streaming input each user message is its own answer, and a turn no user message started (a background task's notification) has `trigger: system` and no prompt event. These turns are not classified unless you pass `classify: true`. Inside `aiInteraction()` it reports into it. Use `trackMessages(messages, options)` to track a message stream you run yourself, or `recordClaudeResult(resultMessage, options)` for single results.

**One `query()` per turn with `options.resume`:** the SDK restores the session's usage and cost from its transcript, so the first result of a resumed query counts every earlier turn too. Store `usageSnapshot(result)` with the session ID and pass it to the next turn as `usageBaseline`; the turn then reports exactly its own tokens and the SDK's cost for it (SDK versions that do not restore usage on resume are detected and the baseline is ignored):

```ts
import { trackedQuery, usageSnapshot } from '@rudderstack/ai/claude-agent-sdk';

for await (const message of trackedQuery(
  { prompt, options: { resume: sessionId } },
  { userId, conversationId, usageBaseline: saved.baseline },
)) {
  if (message.type === 'result') saved.baseline = usageSnapshot(message);
}
```

Without a baseline, a resumed run reports the main loop's tokens from the result's per-turn `usage` and subagents' from their messages, priced with your registered prices (no `cost_usd` otherwise); models that appear only in the SDK's totals, such as its internal calls, are left out. `recordClaudeResult(result, { usageBaseline })` takes the same option.

### Feedback

```ts
import { trackAction } from '@rudderstack/ai';

app.post('/feedback', (req, res) => {
  trackAction({
    userId: req.user.id,
    interactionId: req.body.interactionId,
    conversationId: req.body.conversationId,
    actionType: 'feedback_given',
    actionDetails: { feedback_type: 'thumbs', feedback_value: 1 },
  });
  res.end();
});
```

`actionType` is one of `feedback_given`, `feedback_retracted`, `copied_response`, `shared`, `reported`, `regenerated`. When a user takes their feedback back, send `feedback_retracted` with the same `feedback_type` (and the retracted `feedback_value`, for context): it clears the interaction's feedback, so the latest `feedback_given` or `feedback_retracted` per `interaction_id` is the final state. `interactionId` and `conversationId` are required (`conversationId` can also come from an enclosing `aiContext`); send both to your client with the answer. Without them the event is dropped with a warning. `trackAction` never throws.

## Interactions

```ts
await aiInteraction(
  {
    userId,
    anonymousId,
    conversationId,
    feature,
    intent,
    traceId,
    inputMethod,
    promptText,
    analytics,
    context,
  },
  async (interaction) => {
    interaction.setIntent('refund_request'); // before the first model call: lands on both events
    interaction.setOutcome('resolved'); // before the interaction ends
    interaction.setTraceId(span.traceId); // link to Langfuse, LangSmith or OpenTelemetry
    return interaction.id;
  },
);
```

- **Identity.** Every event needs `userId` or `anonymousId`. Pass both when you have them; the browser's `anonymousId` and session come from its cookies (see [Identity from the browser](#identity-from-the-browser)), so AI events join the same user journey. The SDK never invents an `anonymousId` when `userId` is set; only runs with neither use `anonymousId: 'ai_system'`.
- **`intent` and `outcome`** are set by your app. An intent passed to `aiInteraction`, or set with `setIntent()` before the first model call starts, goes on both events (the prompt event is sent when the first call starts); one set later goes on `ai_response_received` only, like `outcome` and `trace_id`.
- **Status: the last call decides.** If the interaction's final model call failed, `ai_response_received` has `response_status: error` (or `timeout` / `cancelled`) and that call's `error_type`, even after earlier successful calls and even when your code caught the error. A failed call followed by a successful retry is a success. `primary_model` and `primary_provider` name the last successful call; when no call succeeded, they name the last attempted one. An error thrown out of `aiInteraction` always fails the answer. An invalid `end({ status })` logs a warning and the status is derived from the calls instead.
- **`aiContext(values, fn)`** sets request-wide defaults (`userId`, `anonymousId`, `conversationId`, `feature`, `accountId`, `onBehalfOf`, `analytics`, `context`, `request`, `cookies`); nested contexts inherit.
- **Streaming.** Returning a stream from the handler keeps the interaction open until the stream ends: a `Response` with a body, a `ReadableStream` or an async generator (all bound for you), or a provider SDK stream such as `openai.chat.completions.create({ stream: true })` or `anthropic.messages.stream()` (returned as is, still yours to read). Anything else, such as Express's `pipeUIMessageStreamToResponse(res)` after the handler returned, needs `interaction.bind(stream)`; a model call that runs after its interaction ended logs a warning and is reported as a separate answer whose `parent_interaction_id` is the ended one. A client that disconnects produces `response_status: cancelled`. A provider stream your code stops reading before it completes (`break`, an abort, or one still open when the interaction ends) is recorded as a cancelled call: the tokens seen so far are kept, it is unpriced, and if it was the last call the answer is `cancelled`; the SDK never closes your stream. Providers that report usage only at the end (OpenAI Chat Completions, the Vercel AI SDK) leave such a call with 0 tokens.
- **Calls outside an interaction** emit their own `ai_response_received` (`trigger: system` unless the context has an identity). They are never classified.
- **Manual control.** `startInteraction(options)`, `interaction.run(fn)`, `interaction.end()`; `interaction.recordCall(...)` reports a call from a framework without an integration.
- **Failure isolation.** Tracking never throws into your code: provider errors are recorded and rethrown unchanged, and a failing RudderStack client is ignored. Set `RUDDERSTACK_AI_DEBUG=1` to log what tracking dropped.
- **No double counting.** A response ID seen twice from the same provider in an interaction is counted once. Use one integration per call path anyway (for example not a LangChain handler on top of a wrapped OpenAI client).

## Identity from the browser

When the page runs the RudderStack JavaScript SDK (v3), its cookies arrive with every same-origin request. The SDK reads them so server-side AI events carry the browser's `anonymousId` and session, with no identity plumbing in your app.

**Middleware** (`@rudderstack/ai/middleware`, no framework dependency) covers every interaction, adapter call and `trackAction` in the request:

```ts
import { aiContextMiddleware, withAiContext } from '@rudderstack/ai/middleware';

app.use(aiContextMiddleware()); // Express / Connect

export const POST = withAiContext(async (request: Request) => { ... }); // Next.js App Router route handler
serve({ fetch: withAiContext(app.fetch) }); // Hono, or any Fetch-style handler
```

**`request`**: pass the incoming request (Node `IncomingMessage`, Fetch `Request`, or anything with a `cookie` header) to `aiInteraction`, `startInteraction` or `aiContext`:

```ts
await aiInteraction({ request: req, userId: req.user?.id }, () => openai.responses.create(params));
```

**`cookies`**: a raw `Cookie` header or a name-to-value map, for queues, WebSockets or apps that read cookies elsewhere:

```ts
aiInteraction({ cookies: { rl_anonymous_id, rl_session } }, fn);
```

| Cookie            | Becomes             | Rule                                                                                                                                                                    |
| ----------------- | ------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `rl_anonymous_id` | `anonymousId`       | Unless set explicitly                                                                                                                                                   |
| `rl_session`      | `context.sessionId` | The session ID only (a number, as the JavaScript SDK sends it); never `sessionStart`; none once the session has expired (`expiresAt` or an enabled cut-off in the past) |
| `rl_user_id`      | `userId`            | Fallback only, for a visitor you did not identify: an explicit or context `userId` or `anonymousId` always wins                                                         |

- **Precedence:** explicit interaction options, then explicit `aiContext` values, then cookies. A `context.sessionId` you set yourself wins too.
- **Logout.** `rl_user_id` stays in the browser until the JavaScript SDK's `reset()` runs. If your app logs a user out server-side without calling `reset()` in the browser, the next person on that device is attributed to the previous user until it does: call `reset()` on logout, or pass `identityFromCookies: false` / an explicit `anonymousId` for signed-out requests.
- **Only RudderStack cookies are kept**: `aiContext` holds `rl_anonymous_id`, `rl_user_id` and `rl_session`, never the app's own cookies.
- **Unreadable cookies** are skipped silently (logged with `RUDDERSTACK_AI_DEBUG=1`); tracking never throws.
- **`aiTask` never reads cookies**, even inside a request that has them: background runs never act as the person.
- **Opt out** with `configure({ identityFromCookies: false })`, or per interaction with `identityFromCookies: false` (which also overrides a global `false` with `true`). `request` and `cookies` are then ignored for identity.
- **Decoding** uses [`@rudderstack/analytics-js-cookies`](https://www.npmjs.com/package/@rudderstack/analytics-js-cookies), loaded only the first time cookies are read. Legacy v1.1 SDK cookies (`RudderEncrypt:`, AES) are not supported; upgrade the browser SDK to v3.

## Background agents

For LLM work with no user in front of it (a schedule, a webhook, a Slack mention, a queue message or another agent), use `aiTask` instead of `aiInteraction`:

```ts
import { aiContext, aiTask } from '@rudderstack/ai';

// Set once per job, so every task and event in it carries them.
await aiContext({ accountId: job.workspaceId, onBehalfOf: job.createdBy }, () =>
  aiTask('alert-triage', { triggerSource: 'schedule' }, async (task) => {
    const verdict = await anthropic.messages.create({ model, max_tokens: 500, messages });
    // A sub-agent: chained to alert-triage automatically.
    await aiTask('draft-status-update', {}, () => draftUpdate(verdict));
  }),
);
```

`aiTask(taskName, options, fn)` runs `fn` as one interaction with `trigger: system` and no `ai_user_prompt_created`, returns `fn`'s result, and rethrows its errors unchanged (the answer is marked failed, as with `aiInteraction`). Options are the `aiInteraction` options except `trigger`, plus `flush`.

- **Actor vs beneficiary.** The task is the actor: its events have no `userId` (`anonymousId: 'ai_system'`), and it never inherits the `userId` or `anonymousId` of an enclosing interaction or context, so machine runs never count as a person's activity. Put the customer in `accountId` (`account_id`) and the human who asked for or owns the work in `onBehalfOf` (`on_behalf_of`). Pass `userId` explicitly only if a person really is the actor.
- **Chaining.** Inside another interaction or task, `parent_interaction_id` defaults to the current interaction's ID, `conversation_id` to its conversation, and `trigger_source` to `agent`. Pass `parentInteractionId` to link a run started elsewhere (for example an ID carried in a queue message; `trigger_source` then also defaults to `agent`), or `parentInteractionId: null` to start an unrelated run. Outside any interaction there is no parent and `conversation_id` is minted unless you pass one.
- **Flush.** When the task ends (success or error), `aiTask` calls and awaits the RudderStack client's `flush()`, so a cron script, queue worker or Lambda can exit right away. Pass `flush: false` to skip it. A failing flush is logged with `RUDDERSTACK_AI_DEBUG=1`, never thrown.
- **The fields work everywhere.** `aiInteraction` and `startInteraction` accept `accountId`, `onBehalfOf`, `triggerSource`, `taskName` and `parentInteractionId` too (no chaining or defaults there); `trackAction` accepts `accountId` and `onBehalfOf`, for example for a human's late feedback on a background run (the human is then the `userId`).
- **No group call.** `account_id` is an event property only; the SDK does not set a group ID in the event context. Call `analytics.group()` yourself if a destination needs the account as a group.

- **Tracing.** Spans started inside a task carry its `rudderstack.interaction_id`, and with `productEvents` their calls count toward the task's `ai_response_received`. The background fields are not span attributes: join spans to the task's events on `interaction_id`.

See [`examples/background-agent`](examples/background-agent).

## Configuration

```ts
import { configure, registerPrice } from '@rudderstack/ai';

configure({
  analytics, // default RudderStack client
  prices: { 'gpt-4.1-mini': { inputPerMtok: 0.4, outputPerMtok: 1.6, cachedInputPerMtok: 0.1 } },
  captureContent: false, // true: send prompt_text, response_text and feedback_text
  emitLlmCalls: false, // true: also send one ai_llm_response_received per model call
  toolBreakdown: false, // true: add tool_breakdown (calls, failures, duration per tool) to the answer
  identityFromCookies: true, // false: ignore the browser SDK's cookies
  redact: true, // mask emails, phones, cards, IPs and keys in captured text; a function adds your own; false: off
});
```

| Option                | Default | Meaning                                                                                                                                                                                                                                                                                                  |
| --------------------- | ------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `analytics`           | none    | Default RudderStack client. Anything with `track(message)` works.                                                                                                                                                                                                                                        |
| `prices`              | none    | Model prices in USD per million tokens, keyed by model name (see [Cost](#cost)). Merged into the registered prices; `clearPrices()` empties the table.                                                                                                                                                   |
| `captureContent`      | `false` | Send prompt, answer and feedback text. Per interaction: `aiInteraction({ captureContent })`.                                                                                                                                                                                                             |
| `emitLlmCalls`        | `false` | Also emit `ai_llm_response_received` for every model call.                                                                                                                                                                                                                                               |
| `toolBreakdown`       | `false` | Add [`tool_breakdown`](#tool-breakdown) to `ai_response_received`. Per interaction: `aiInteraction({ toolBreakdown })`, `aiTask`.                                                                                                                                                                        |
| `identityFromCookies` | `true`  | Read `anonymousId`, `context.sessionId` and a fallback `userId` from the RudderStack JavaScript SDK cookies of a `request` or `cookies` input. Per interaction: `aiInteraction({ identityFromCookies })`.                                                                                                |
| `redact`              | `true`  | [Masking](#masking) of captured text: built-in patterns, plus your `(text) => string` hook when you pass one. `false` turns it off. Anything else throws a `TypeError`.                                                                                                                                  |
| `eventRules`          | none    | [Declared tool events](#declared-tool-events): `{ tools: { toolName: 'event_name' \| { event, properties, when } } }`.                                                                                                                                                                                   |
| `classifier`          | none    | [Intent classification](#intent-classification) with your own model client, `{ client, model, intents, outcomes?, intentSummary?, timeoutMs? }`, or your own function, `{ classify, intents?, outcomes?, timeoutMs? }`. Invalid options log a warning and leave classification off; `null` turns it off. |

`configure` changes only the keys you pass.

**Which client is used:** `aiInteraction({ analytics })` or `aiContext({ analytics })`, then the client passed to the integration (`wrapOpenAI(client, { analytics })`, `rudderstackMiddleware({ analytics })`, `new RudderStackCallbackHandler({ analytics })`, `trackedQuery(params, { analytics })`), then `configure({ analytics })`.

**Serverless and scripts:** call `await flush()` from `@rudderstack/ai` before the process or handler exits. It waits for pending classifications, then flushes every RudderStack client the SDK has used (the configured one and those given to interactions, contexts, integrations and tracing), and resolves to `false` when a classification was still running at its timeout. A top-level `aiTask` flushes for you; a task that chains to the interaction it runs in (a sub-agent) does not, so it never waits on the network before returning (pass `flush: true` to change that).

**No client:** events with no RudderStack client anywhere are dropped, with one warning per process; so is a failing client's first `track()` error.

## Cost

No prices ship with the package: list prices change and many customers negotiate their own.

1. **Framework-reported cost** wins (the Claude Agent SDK reports it).
2. Otherwise **your prices**: `registerPrice(model, { inputPerMtok, outputPerMtok, cachedInputPerMtok?, cacheWritePerMtok?, provider? })`, `registerPrices({...})` or `configure({ prices })`, which all add to the same table (`clearPrices()` resets it). A registered name prices that exact model, or the same model with a version suffix (`gpt-4o` also prices `gpt-4o-2024-08-06`, `claude-3-5-sonnet` prices `claude-3-5-sonnet-v2@20241022`), never another model of the family: `gpt-4o` does not price `gpt-4o-mini`, so register each model you use. The longest matching name wins; a price with `provider` only matches that provider and beats a generic price for the same model, whatever the registration order. Cache reads and writes fall back to the input price; Anthropic 1-hour cache writes use `cacheWrite1hPerMtok`, falling back to `cacheWritePerMtok`. Costs are rounded half-up to 8 decimals.
3. Otherwise **tokens only**: no `cost_usd`.

The SDK never sends a cost it doesn't know: an unpriced, failed or cancelled call keeps its tokens but has no `cost_usd` and adds nothing to totals (a failed OpenAI Responses API response keeps its reported tokens). `total_cost_usd` is the sum of the priced calls, sent only when every successful call was priced, so a partial total never understates spend. A real priced `0` is sent as `0`.

Token totals follow the spec: `input_tokens` includes cached and cache-write tokens for every provider (Anthropic and Claude Agent SDK counts are normalised), with cache reads also reported as `cached_input_tokens`.

### Warehouse column types

RudderStack warehouse destinations create a column with the type of the first value they load, and never change it: a whole number such as `0` makes an integer column, and later decimal costs in it are truncated to whole numbers. That is why the SDK never sends a placeholder `0` for an unknown cost, but a real cost of `0` (a free model) arriving first still makes an integer column. A tracking plan does not change this: it validates events but does not set column types.

1. **Validate with the tracking plan.** [`spec/rudderstack-catalog/`](spec/rudderstack-catalog) holds the AI events as a RudderStack data catalog and tracking plan, with costs typed as decimal `number`s: `rudder-cli validate -l spec/rudderstack-catalog`, then `rudder-cli apply -l spec/rudderstack-catalog`, and connect the tracking plan to your source.
2. **Fix a cost column that is already an integer** (`total_cost_usd`, `cost_usd` on `ai_llm_response_received`, and `classifier_cost_usd` on `ai_interaction_classified`), then let RudderStack pick up the schema change (it caches the warehouse schema for up to 12 hours). Costs already loaded into it lost their decimals; replay them from the source if you need them.

| Warehouse                       | Fix                                                                                                                                    |
| ------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------- |
| PostgreSQL                      | `ALTER TABLE ai_response_received ALTER COLUMN total_cost_usd TYPE double precision;`                                                  |
| BigQuery                        | `ALTER TABLE ai_response_received ALTER COLUMN total_cost_usd SET DATA TYPE NUMERIC;`                                                  |
| ClickHouse                      | `ALTER TABLE ai_response_received MODIFY COLUMN total_cost_usd Nullable(Float64);`                                                     |
| Snowflake, Redshift, Databricks | Types cannot change in place: add a `double precision` / `DOUBLE` column, copy the values, drop the old column and rename the new one. |

## Privacy

Prompt, answer and feedback text is personal data, so it is off by default. With `captureContent: true`, `prompt_text` (from `promptText`), `response_text` (where the integration knows the final answer, or `interaction.end({ responseText })`) and `action_details.feedback_text` are sent, [masked](#masking). Everything else is metadata: IDs, models, token counts, latency, cost, status. RudderStack's 32 KB event limit applies; very long captured text makes the client reject the event (logged with `RUDDERSTACK_AI_DEBUG=1`).

### Masking

Captured text (`prompt_text`, `response_text`, `action_details.feedback_text` and the classifier's `intent_summary`) is masked before it is sent, by default:

| Pattern                                                                                                                                                                                                                                                                                          | Becomes    |
| ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ---------- |
| Email addresses (including non-ASCII ones)                                                                                                                                                                                                                                                       | `[email]`  |
| Phone numbers: `+` and 9-15 digits, or 10-12 digits in groups such as `(555) 123-4567` or `07700 900123`                                                                                                                                                                                         | `[phone]`  |
| Payment cards: 13-19 digits, optionally separated by spaces or hyphens, that pass the Luhn check                                                                                                                                                                                                 | `[card]`   |
| IPv4 and IPv6 addresses                                                                                                                                                                                                                                                                          | `[ip]`     |
| API keys and tokens: `sk-…` (OpenAI, Anthropic), Stripe `sk_live_…`/`rk_live_…`, Google `AIza…`, Slack `xox?-…`, GitHub `gh?_…`, AWS `AKIA…`/`ASIA…`, JWTs, `Bearer …`, the password in a connection URL (`postgres://user:…@host`), and values of `api_key=`, `token=`, `password=` and similar | `[secret]` |
| US Social Security numbers (`123-45-6789`, valid ranges only)                                                                                                                                                                                                                                    | `[ssn]`    |
| IBANs (checksum-validated)                                                                                                                                                                                                                                                                       | `[iban]`   |

```ts
configure({
  captureContent: true,
  // Runs after the built-in patterns, e.g. your NER or model-based masking. Must be synchronous.
  redact: (text) => text.replace(/\b(?:Mr|Mrs|Ms)\. [A-Z][a-z]+/g, '[name]'),
});
```

- If the hook throws (or returns something other than a string), that field is dropped: unmasked text is never sent. Set `RUDDERSTACK_AI_DEBUG=1` to see why.
- `redact: false` turns masking off entirely; `redact: true` restores the built-ins only.
- **Size cap.** Text over 32,000 characters (code points) is not masked: the field is withheld instead (RudderStack rejects events over 32 KB anyway).
- **Spans too.** With content capture on, the same masking applies to the content attributes and content events of exported `ai_otel_span` events; a value the masking withholds is removed from the span.
- **Limits.** Patterns catch fixed shapes only. Names, postal addresses, free-form account or order IDs and anything else without a fixed shape are **not** caught; a digit run shaped like a phone number (some order numbers) is masked as one. Use the hook, or leave `captureContent` off, when that matters.
- The patterns are shared with the Python SDK through [`spec/fixtures/redaction-v0.1.json`](spec/fixtures/redaction-v0.1.json), so both mask the same text the same way.

### AI analytics without personal data in events

AI events carry IDs and metrics only: conversation and interaction IDs, models, tokens, latency, cost and status. Prompt, answer and feedback text is opt-in (`captureContent`), and no traits or email are copied into events. Identify users with the same RudderStack client's `identify` call, so the `users` and `identifies` tables stay the one governed place for personal data and a deletion request only has to touch that profile. The `userId` on every AI event joins each prompt, answer, cost and feedback to that profile, ready for segments and activation through Audiences or Reverse ETL.

## Events

All events carry `conversation_id`, `interaction_id` and, when set, `feature`, `account_id`, `on_behalf_of`, `trigger_source`, `task_name` and `parent_interaction_id` (`ai_user_action`: `account_id` and `on_behalf_of`; see [Background agents](#background-agents)); the spec version travels in `context.wrapperLibrary.specVersion` (see below). Generated `interaction_id` values, and `conversation_id` values minted when you pass none, are UUID v4; IDs you pass are sent unchanged. See the [schema](spec/ai-events-v0.2.schema.json) for every field.

`ai_user_prompt_created`: the user asked something.

```json
{
  "event": "ai_user_prompt_created",
  "userId": "user_42",
  "properties": {
    "conversation_id": "8f1c2d3e-4b5a-4c6d-8e7f-9a0b1c2d3e4f",
    "interaction_id": "3b9e5d0a-7c2f-4e18-9a6b-2c4d6e8f0a1b",
    "feature": "support_bot",
    "input_method": "text"
  }
}
```

`ai_response_received`: one per answer, with totals across every call.

```json
{
  "event": "ai_response_received",
  "userId": "user_42",
  "properties": {
    "conversation_id": "8f1c2d3e-4b5a-4c6d-8e7f-9a0b1c2d3e4f",
    "interaction_id": "3b9e5d0a-7c2f-4e18-9a6b-2c4d6e8f0a1b",
    "feature": "support_bot",
    "response_status": "success",
    "trigger": "user",
    "intent": "refund_request",
    "outcome": "resolved",
    "primary_model": "gpt-4.1-mini-2025-04-14",
    "primary_provider": "openai",
    "latency_ms": 2140,
    "time_to_first_token_ms": 610,
    "llm_call_count": 3,
    "tool_call_count": 1,
    "total_input_tokens": 2310,
    "total_output_tokens": 164,
    "total_tokens": 2474,
    "total_cached_input_tokens": 1024,
    "total_cost_usd": 0.0008792,
    "finish_reason": "stop",
    "usage_breakdown": [
      {
        "agent_name": "classifier",
        "provider": "openai",
        "model": "gpt-4.1-mini-2025-04-14",
        "call_count": 1,
        "input_tokens": 410,
        "output_tokens": 4,
        "total_tokens": 414,
        "cached_input_tokens": 0,
        "cost_usd": 0.0001704
      },
      {
        "agent_name": "writer",
        "provider": "openai",
        "model": "gpt-4.1-mini-2025-04-14",
        "call_count": 2,
        "input_tokens": 1900,
        "output_tokens": 160,
        "total_tokens": 2060,
        "cached_input_tokens": 1024,
        "cost_usd": 0.0007088
      }
    ],
    "trace_id": "4bf92f3577b34da6a3ce929d0e0e4736"
  }
}
```

`response_status` is `success`, `error`, `timeout` or `cancelled`; on failure `error_type` is one of `rate_limit`, `timeout`, `cancelled`, `auth_error`, `invalid_request`, `connection_error`, `api_error` (or the Claude Agent SDK's own result subtypes: `max_turns`, `max_budget_usd`, `during_execution`, `max_structured_output_retries`, and `no_result` when the CLI exits without a result). Every HTTP 429 is `rate_limit`, including OpenAI `insufficient_quota` (exhausted credits), also when a stream reports it as an error event with that code. HTTP 408 and 504 are `timeout`. `tool_call_count` counts every tool the model invoked, including provider-hosted ones (Anthropic `server_tool_use` and `mcp_tool_use`, OpenAI Responses `web_search_call`, `file_search_call`, `code_interpreter_call`, `mcp_call` and other `*_call` items).

A background task's `ai_response_received` (from `aiTask`) adds:

```json
{
  "event": "ai_response_received",
  "anonymousId": "ai_system",
  "properties": {
    "trigger": "system",
    "account_id": "workspace_acme",
    "on_behalf_of": "user_42",
    "trigger_source": "agent",
    "task_name": "draft-status-update",
    "parent_interaction_id": "3b9e5d0a-7c2f-4e18-9a6b-2c4d6e8f0a1b"
  }
}
```

`trigger_source` is free text; documented values are `schedule`, `webhook`, `slack`, `queue`, `agent`, `api` and `user`. These names are owned by the SDK: extra properties with them are ignored.

### Tool breakdown

With `configure({ toolBreakdown: true })` (or `toolBreakdown` on one `aiInteraction` / `aiTask`), `ai_response_received` adds one entry per tool name, sorted by name, so you can see which tools fail or are slow, in which answers, per customer or feature:

```json
"tool_breakdown": [
  { "tool_name": "lookup_order", "call_count": 2, "error_count": 1, "duration_ms": 840 },
  { "tool_name": "search_kb", "call_count": 3 }
]
```

- Built from the same de-duplicated tool calls as `tool_call_count` (a call reported by a provider wrapper and a framework or span under one tool-call ID counts once), so the `call_count`s always add up to it. A call reported without a name is `unknown`.
- `error_count`: calls known to have failed. Sent only when the outcome of at least one call of that tool is known; calls with an unknown outcome are not counted.
- `duration_ms`: the sum of measured execution times, sent only when every call of that tool was measured. Never estimated from the gaps between model calls.
- Names only: tool inputs and outputs are never sent. Off, nothing changes; `tool_breakdown` in extra properties is always ignored.

What each integration can observe:

| Integration                          | `error_count` from                                                                                          | `duration_ms` from                      |
| ------------------------------------ | ----------------------------------------------------------------------------------------------------------- | --------------------------------------- |
| OpenAI (Chat Completions, Responses) | not observed: tool results carry no error flag                                                              | not observed                            |
| Anthropic                            | `tool_result` blocks a later request of the same interaction sends back (`is_error`)                        | not observed                            |
| Vercel AI SDK middleware             | tool results in the next step's prompt (`error-text` / `error-json`), provider-executed results (`isError`) | not observed                            |
| LangChain.js / LangGraph.js          | `handleToolError`, or a returned `ToolMessage` with `status: "error"`                                       | tool start to end                       |
| Claude Agent SDK (`trackedQuery`)    | `tool_result` blocks (`is_error`)                                                                           | `tool_use` message to its `tool_result` |
| Tracing `productEvents`              | tool span status (`ERROR`)                                                                                  | tool span start to end                  |

Report your own tools with `interaction.recordToolCall(1, [{ id, name, error, durationMs }])`, or settle a call an integration already counted with `interaction.recordToolResult(id, { error, durationMs })`.

### Declared tool events

Tool calls are often the product event you care about (a memory saved, a ticket created, a PR opened). Name the tools and the events they become; nothing else in the app changes:

```ts
configure({
  analytics,
  eventRules: {
    tools: {
      save_memory: 'memory_captured',
      create_ticket: {
        event: 'ticket_created',
        properties: (args, result) => ({ priority: args.priority }),
        when: (args, result) => !result?.isError,
      },
    },
  },
});
```

Each call of `create_ticket` then sends one `ticket_created` track event:

```json
{
  "event": "ticket_created",
  "userId": "user_42",
  "properties": {
    "priority": "high",
    "conversation_id": "8f1c2d3e-4b5a-4c6d-8e7f-9a0b1c2d3e4f",
    "interaction_id": "3b9e5d0a-7c2f-4e18-9a6b-2c4d6e8f0a1b",
    "trigger": "user",
    "tool_name": "create_ticket",
    "tool_call_id": "toolu_01A2b3C4",
    "tool_status": "success",
    "tool_duration_ms": 412
  }
}
```

- **When.** Once per tool call (the same de-duplicated calls as `tool_call_count`), as soon as the integration sees the call's outcome or output, otherwise when the interaction ends, with `tool_status: "unknown"`. Calls of tools without a rule send nothing.
- **SDK-owned properties.** `tool_name`, `tool_call_id` (the provider's ID; absent when there is none), `tool_status` (`success`, `error` or `unknown`), `tool_duration_ms` (only when measured), plus the interaction's IDs, `feature`, `trigger` and background fields (`account_id`, `on_behalf_of`, `trigger_source`, `task_name`, `parent_interaction_id`), `agent_name` when known, identity and `context`, as on the other AI events. They win over `properties()` output.
- **Your properties.** Only what `properties(args, result)` returns. Tool arguments and results are never sent otherwise. `args` and `result` are what the integration saw (`undefined` when it saw nothing; JSON text is parsed). `when(args, result)` returning false, or throwing, skips the event. If `properties()` throws, the event is still sent, without your properties (`RUDDERSTACK_AI_DEBUG=1` logs why).
- **Names.** Event names starting with `ai_` are reserved: `configure` throws, and changes nothing. `eventRules` replaces earlier rules; `eventRules: null` removes them. Rule keys are tool names as the model calls them: Claude Agent SDK MCP tools are `mcp__<server>__<tool>`.
- **Outside an interaction** each model call is its own answer, so a tool's result (sent in the next request) never reaches the rule: the event goes out with `tool_status: "unknown"` and `result` undefined. Wrap the whole tool loop in `aiInteraction` when a rule needs results.

What each integration gives a rule (`tool_status` and `tool_duration_ms` follow the [tool breakdown table](#tool-breakdown)):

| Integration                          | `args`                                                          | `result`                                                               | Sent when                       |
| ------------------------------------ | --------------------------------------------------------------- | ---------------------------------------------------------------------- | ------------------------------- |
| OpenAI Chat Completions              | `function.arguments` (also streamed)                            | the `role: "tool"` message of a later request                          | that request (status `unknown`) |
| OpenAI Responses                     | `arguments` / `input` of the `*_call`                           | the `*_call_output` item of a later request                            | that request (status `unknown`) |
| Anthropic                            | `tool_use.input` (also streamed)                                | the `tool_result` block's `content` in a later request                 | that request                    |
| Vercel AI SDK middleware             | the `tool-call` input                                           | the next step's `tool-result` output value; provider-executed `result` | the next step                   |
| LangChain.js / LangGraph.js          | the tool input                                                  | the tool's output (a `ToolMessage`'s `content`)                        | tool end or error               |
| Claude Agent SDK (`trackedQuery`)    | `tool_use.input`                                                | the `tool_result` block's `content`                                    | the `tool_result` message       |
| Tracing `productEvents` (tool spans) | `gen_ai.tool.call.arguments`, `input.value`, `ai.toolCall.args` | `gen_ai.tool.call.result`, `output.value`, `ai.toolCall.result`        | the tool span ends              |
| Manual                               | `recordToolCall(1, [{ id, name, args }])`                       | `recordToolResult(id, { error, result })`                              | the result, else the end        |

### Intent classification

Opt-in. After each answer, your own model client labels the interaction with one of your intents and an outcome, sent as one `ai_interaction_classified` event. Nothing waits for it: the answer and its events go out first.

```ts
import Anthropic from '@anthropic-ai/sdk';

configure({
  analytics,
  classifier: {
    client: new Anthropic(), // or an OpenAI client: your key, your provider; wrapped clients are fine
    model: 'claude-haiku-4-5',
    intents: ['refund_request', 'order_status', 'bug_report'], // required
    outcomes: ['resolved', 'partial', 'unresolved', 'unclear'], // optional, this default
    intentSummary: false, // optional: also send a one-sentence, masked intent_summary
    timeoutMs: 5000, // optional
  },
});

// Or bring your own classifier:
configure({
  analytics,
  classifier: { classify: async (turn) => ({ intent: 'refund_request', outcome: 'resolved' }) },
});
```

```json
{
  "event": "ai_interaction_classified",
  "userId": "user_42",
  "properties": {
    "conversation_id": "8f1c2d3e-4b5a-4c6d-8e7f-9a0b1c2d3e4f",
    "interaction_id": "3b9e5d0a-7c2f-4e18-9a6b-2c4d6e8f0a1b",
    "trigger": "user",
    "intent": "refund_request",
    "outcome": "resolved",
    "classifier": "model",
    "classifier_model": "claude-haiku-4-5-20251001",
    "classifier_duration_ms": 640,
    "classifier_cost_usd": 0.00041
  }
}
```

- **Labels.** `intent` is one of your `intents`, or `other`; `outcome` is one of `outcomes`, or `unclear` for anything else. They use the same names as the app-set `intent` and `outcome` on the prompt and answer events, so queries can coalesce them (the app-set value wins). `classifier` is `model` or `custom` (your `classify`); `classifier_model` and `classifier_duration_ms` track the classifier itself.
- **Which interactions.** One classification per interaction you open (`aiInteraction`, `startInteraction`) that succeeded; errors and cancelled answers are skipped. Interactions an integration opens on its own are not classified: a wrapped call outside any interaction, a LangChain handler run outside one, a `trackedQuery` turn outside one. To get labels for those, wrap the request (or turn) in `aiInteraction`, or pass `classify: true` to `trackedQuery` / `recordClaudeResult`. Off inside `aiTask` (no person typed a prompt): turn it on per task with `aiTask(name, { classify: true }, fn)`; turn it off for one interaction with `aiInteraction({ classify: false })`. Every eligible interaction is classified (no sampling); use `classify` to decide yourself.
- **Input.** The prompt, the final answer, the names of the tools called (never their arguments or results), and the most recent earlier messages of the request, within a fixed 12,000-character budget that keeps the start and end of long text. The turn is fenced as untrusted data in the classifier prompt, which asks for JSON only, from closed lists, and never to copy names, IDs or values. `classify(turn)` gets the same `turn` (`prompt`, `answer`, `toolNames`, `history`, `intents`, `outcomes`, IDs).
- **Cost.** `classifier_cost_usd` is sent only when the classifier's model is priced (see [Cost](#cost)). It is never added to the interaction's `total_cost_usd`, and the classifier's own call is never tracked: no AI events, no tokens or calls in any interaction, invisible to wrappers and to tracing `productEvents`.
- **Failures.** A timeout, an unparseable reply or a throwing `classify` sends no event; the first failure in a process logs a warning (`RUDDERSTACK_AI_DEBUG=1` logs every one); `ai_response_received` is the denominator. Up to 16 classifications run at once and up to 1,000 wait; beyond that, work is dropped with a warning (at most once a minute) rather than queued without bound. The classifier's model call runs with OpenTelemetry tracing suppressed, so no exporter records it.
- **Flushing.** `await flush()` waits for pending classifications, within the classifier timeout, then flushes the RudderStack clients. `aiTask` and the tracing processor's `forceFlush()` and `shutdown()` wait for them too.
- **Privacy.** By default only closed-list values leave, so the event cannot carry text from the turn. `intent_summary` is the one free-text field: opt-in, one sentence of at most 25 words, [masked](#masking), then capped at 280 characters, and withheld when it still matches a sensitive pattern; treat it as personal data, like `prompt_text`. Raw turns go only to your own provider, through your own client.

`ai_user_action`: what the user did with the answer.

```json
{
  "event": "ai_user_action",
  "userId": "user_42",
  "properties": {
    "conversation_id": "8f1c2d3e-4b5a-4c6d-8e7f-9a0b1c2d3e4f",
    "interaction_id": "3b9e5d0a-7c2f-4e18-9a6b-2c4d6e8f0a1b",
    "action_type": "feedback_given",
    "action_details": { "feedback_type": "thumbs", "feedback_value": 1 }
  }
}
```

`ai_llm_response_received` (only with `emitLlmCalls: true`): one per model call with `provider`, `model`, `input_tokens`, `output_tokens`, `total_tokens`, `cached_input_tokens`, `cost_usd`, `response_id`, `finish_reason`, `error_type`. Totals belong on `ai_response_received`; don't add these to it.

## `context.wrapperLibrary`

**Deviation from the original v0.2 draft:** `spec_version` is no longer an event property. It is sent as `context.wrapperLibrary.specVersion`, `usage_breakdown` entries gain `total_tokens`, and events can carry the optional [background-agent](#background-agents) properties. [`spec/ai-events-v0.2.schema.json`](spec/ai-events-v0.2.schema.json) (shared byte for byte with the Python SDK) reflects all three.

Every event carries `context.wrapperLibrary` next to the `context.library` set by the RudderStack SDK, so RudderStack can see which integration produced it:

```json
{
  "wrapperLibrary": {
    "name": "@rudderstack/ai",
    "version": "0.1.0",
    "specVersion": "0.2.0",
    "integration": "openai"
  }
}
```

`integration` is the integration that recorded the interaction's first model call (`openai`, `anthropic`, `vercel-ai-sdk`, `langchain`, `claude-agent-sdk`, or `tracing` / `tracing/vercel-ai-sdk` for [calls from spans](#product-events-from-spans)), or `manual` for `trackAction` and interactions without calls. If your own context (`aiContext({ context })`, `aiInteraction({ context })`, `trackAction({ context })`) already has a `wrapperLibrary`, it is nested inside ours as `wrapperLibrary.wrapperLibrary`. Because the prompt event carries the integration too, it is sent when the first model call is recorded (or when the interaction ends), with its original `timestamp`.

## Tracing

`@rudderstack/ai/tracing` is an OpenTelemetry span exporter. Keep your normal OpenTelemetry instrumentation (official `gen_ai` instrumentations, OpenInference, OpenLLMetry, the Vercel AI SDK's `@ai-sdk/otel`); each finished AI span becomes one `ai_otel_span` track event, following [`spec/ai-otel-span-v0.1.schema.json`](spec/ai-otel-span-v0.1.schema.json). `properties.otlp` is a complete OTLP/JSON `ExportTraceServiceRequest`, so a RudderStack destination can forward it verbatim to Langfuse, Braintrust or any OTLP `/v1/traces` endpoint.

|            | Product events                                   | Tracing                                                                  |
| ---------- | ------------------------------------------------ | ------------------------------------------------------------------------ |
| Unit       | One event per answer (`ai_response_received`, …) | One event per OpenTelemetry span                                         |
| Source     | Provider and framework integrations              | Your existing OpenTelemetry instrumentation                              |
| Use it for | Product analytics: intent, outcome, feedback     | Debugging, latency, cost per call, forwarding to LLM observability tools |

Install the OpenTelemetry peers (OpenTelemetry JS 2.x: `@opentelemetry/api` `^1.9.0`, `@opentelemetry/sdk-trace-base` and `-node` `^2.0.0`):

```sh
npm install --save-exact @opentelemetry/api @opentelemetry/sdk-trace-base @opentelemetry/sdk-trace-node
npm install --save-exact ai @ai-sdk/otel   # Vercel AI SDK v7 preset
```

### Setup

```ts
import { configure } from '@rudderstack/ai';
import { registerTracing } from '@rudderstack/ai/tracing';

configure({ analytics });
const tracing = registerTracing(); // or registerTracing({ analytics, resource, spanProcessors })

// ... register your GenAI instrumentation and run your app ...

await tracing.shutdown(); // exports pending spans and flushes the RudderStack client
```

`registerTracing` creates a `NodeTracerProvider` with RudderStack's span processor and registers it globally; it returns a `TracingHandle` (`tracerProvider`, `spanProcessor`, `forceFlush()`, `shutdown()`). It throws when a global tracer provider is already registered (another vendor's, or its own from an earlier call), because OpenTelemetry keeps the first one and the new provider would export nothing; pass `setGlobal: false` to skip global registration. Already building a tracer provider (or using `NodeSDK`)? Add the processor instead; OpenTelemetry JS 2.x providers take processors at construction:

```ts
import { createSpanProcessor } from '@rudderstack/ai/tracing';

const provider = new NodeTracerProvider({
  spanProcessors: [createSpanProcessor({ analytics }), yourOtlpProcessor],
});
provider.register();
```

`RudderStackSpanExporter` is the bare `SpanExporter`, for your own `BatchSpanProcessor`.

### Vercel AI SDK v7

AI SDK v7 moved OpenTelemetry into `@ai-sdk/otel`: once an integration (`OpenTelemetry` or `LegacyOpenTelemetry`) is registered with `registerTelemetry`, every `generateText` / `streamText` / `embed` / tool call is traced through the global tracer provider.

Add RudderStack's **span processor**, not only its exporter. Its `onStart` tags each span with the active `aiContext` / `aiInteraction` (`user.id`, `rudderstack.anonymous_id`, `gen_ai.conversation.id`, `rudderstack.interaction_id`) and sets the interaction's `trace_id`: that is [the join](#the-join).

**Already running OpenTelemetry** (an observability vendor's processor or exporter, `@vercel/otel`, `NodeSDK`): add `createVercelAISDKSpanProcessor()` next to your existing processors and keep your AI SDK integration. Next.js `instrumentation.ts` with `@vercel/otel` ([`examples/tracing-nextjs`](examples/tracing-nextjs)):

```ts
export async function register() {
  if (process.env.NEXT_RUNTIME !== 'nodejs') return;
  const { registerOTel } = await import('@vercel/otel');
  const { LegacyOpenTelemetry } = await import('@ai-sdk/otel');
  const { registerTelemetry } = await import('ai');
  const { createVercelAISDKSpanProcessor } = await import('@rudderstack/ai/tracing/vercel-ai-sdk');

  registerOTel({
    serviceName: 'chat',
    // 'auto' keeps @vercel/otel's default processors; add other vendors' processors here too.
    spanProcessors: ['auto', createVercelAISDKSpanProcessor({ analytics })],
  });
  registerTelemetry(new LegacyOpenTelemetry());
}
```

On Vercel, `@vercel/otel` flushes every processor at the end of each request (`waitUntil`), and RudderStack's `forceFlush()` also flushes the RudderStack client. `NodeSDK` from `@opentelemetry/sdk-node`, beside another vendor's processor:

```ts
const sdk = new NodeSDK({
  spanProcessors: [createVercelAISDKSpanProcessor({ analytics }), otherVendorSpanProcessor],
});
sdk.start();
registerTelemetry(new LegacyOpenTelemetry()); // or new OpenTelemetry({ runtimeContext: true })
```

**No OpenTelemetry yet:** `registerVercelAISDKTracing()` creates and registers a `NodeTracerProvider` with the processor, then registers `new OpenTelemetry({ runtimeContext: true })`:

```ts
import { registerVercelAISDKTracing } from '@rudderstack/ai/tracing/vercel-ai-sdk';

const tracing = registerVercelAISDKTracing({ analytics });
await generateText({
  model: openai('gpt-5-mini'),
  prompt,
  // Only runtime context keys listed in includeRuntimeContext reach telemetry.
  runtimeContext: { userId: 'user_123', sessionId: 'chat_9' },
  telemetry: {
    functionId: 'support-chat',
    includeRuntimeContext: { userId: true, sessionId: true },
  },
});
```

It takes every `registerTracing` option plus `aiSDKTelemetry` (options for `@ai-sdk/otel`'s `OpenTelemetry`, default `{ runtimeContext: true }`) and `registerAISDKTelemetry`. Every registered integration traces each call again, so it skips its own when an `OpenTelemetry` or `LegacyOpenTelemetry` integration is already registered; that one must use the global tracer (no `tracer` option) for its spans to reach RudderStack. `true` always registers, `false` never does. It cannot see an integration registered after it: register one. Like `registerTracing`, it throws when a global tracer provider already exists, before registering any AI SDK integration.

**Exporter only (raw spans, no join):** `RudderStackVercelAISDKExporter` goes wherever a `SpanExporter` does (`registerOTel({ traceExporter })`, `new BatchSpanProcessor(exporter)`). Spans then carry only what the instrumentation set: no `interaction_id`, no AI-context identity or conversation, and `ai_response_received` gets no `trace_id`.

Both integrations work. The preset fills the `gen_ai` summary from GenAI semconv attributes (`OpenTelemetry`) or from the AI SDK's `ai.model.*`, `ai.usage.*`, `ai.response.*` and `ai.operationId` attributes (`LegacyOpenTelemetry`). Runtime context keys listed in `telemetry.includeRuntimeContext` arrive as `ai.settings.context.<key>` from both (`OpenTelemetry` needs `runtimeContext: true`); AI SDK v6 `telemetry.metadata` arrived as `ai.telemetry.metadata.<key>` and is read as a fallback. See [Identity](#identity) for the keys.

### Options

Accepted by `RudderStackSpanExporter`, `createSpanProcessor` (`SpanProcessorOptions`) and `registerTracing` (`RegisterTracingOptions`), and their Vercel equivalents:

| Option                                    | Default                                    | Description                                                                                         |
| ----------------------------------------- | ------------------------------------------ | --------------------------------------------------------------------------------------------------- |
| `analytics`                               | `configure()`'s client                     | RudderStack client. Registration throws when neither is set. Without `flush()`, nothing is flushed. |
| `captureContent`                          | `configure()`'s `captureContent` (`false`) | Keep prompts, completions, tool arguments/results and content span events. An explicit value wins.  |
| `exportAllSpans`                          | `false`                                    | Export every span, not only AI spans.                                                               |
| `filter`                                  | `isAiSpan`                                 | Custom `(span) => boolean`; replaces the default filter and `exportAllSpans`.                       |
| `resolveIdentity`                         | see [Identity](#identity)                  | `(span) => ({ userId?, anonymousId? })`.                                                            |
| `maxEventBytes`                           | `32000`                                    | Serialized event budget; longer attribute values get truncated.                                     |
| `eventName`                               | `ai_otel_span`                             | Track event name.                                                                                   |
| `extraProperties`                         | -                                          | Object or `(span) => object` merged into `properties` (cannot override SDK keys).                   |
| `processor`                               | `batch`                                    | Processor/setup only. `simple` exports each span as it ends (serverless).                           |
| `batchConfig`                             | OTel defaults                              | Processor/setup only. `BatchSpanProcessor` tuning.                                                  |
| `propagateIdentity`                       | `true`                                     | Processor/setup only. Copy `user.id`/`session.id` from parent to child spans at start.              |
| `productEvents`                           | `false`                                    | Processor/setup only. Product events from spans, see [below](#product-events-from-spans).           |
| `resource`, `spanProcessors`, `setGlobal` | -, `[]`, `true`                            | Setup only. Provider resource, extra processors, global registration.                               |

**AI spans** (default filter): spans with any `gen_ai.*` attribute (GenAI semantic conventions), an OpenInference `openinference.span.kind` attribute, or an AI SDK `ai.operationId` attribute.

### Identity

`userId` comes from `user.id`, then Traceloop's `traceloop.association.properties.user_id`; `anonymousId` from `rudderstack.anonymous_id`, then `session.id`, then `traceloop.association.properties.session_id` (each from the span, then resource attributes), else the trace id, so every span of a trace lands on one anonymous profile and the span that carries `user.id` stitches it to the user. The span processor copies identity attributes from parent to child spans, because instrumentations usually set them on the root span only.

After those defaults, the Vercel preset reads AI SDK runtime context, `ai.settings.context.<key>`, then v6 metadata, `ai.telemetry.metadata.<key>`. First match wins:

| Field             | Precedence                                                                                            |
| ----------------- | ----------------------------------------------------------------------------------------------------- |
| `userId`          | `user.id` (instrumentation, else `aiInteraction` / `aiContext`), Traceloop, then `userId`             |
| `anonymousId`     | `rudderstack.anonymous_id`, `session.id`, Traceloop, then `anonymousId`, `sessionId`, else trace id   |
| `session_id`      | `session.id`, then `sessionId`                                                                        |
| `conversation_id` | `gen_ai.conversation.id` (instrumentation, else `aiInteraction` / `aiContext`), then `conversationId` |

So an active interaction wins over per-call runtime context, keeping spans on the identity of the product events they join.

Outside `aiContext`, set identity with your instrumentation's own API and the defaults above pick it up: OpenInference's `setUser` / `setSession` context helpers (`@arizeai/openinference-core`), Traceloop's `withAssociationProperties({ user_id, session_id })`, or `user.id` / `session.id` baggage copied onto spans by `@opentelemetry/baggage-span-processor`.

### The join

When a span starts inside `aiContext()` or an interaction, the span processor adds, never overwriting a value the instrumentation set:

- `user.id` and `rudderstack.anonymous_id` from the interaction's (or context's) `userId` and `anonymousId`;
- `gen_ai.conversation.id` from its `conversationId`, on AI spans only (so HTTP or database spans do not start passing the AI-span filter);
- `rudderstack.interaction_id` from the active interaction.

The interaction's `trace_id` is set to the first such span's trace id unless you set one (`traceId` or `setTraceId()`), so `ai_response_received.trace_id` matches the spans' `trace_id`, and each span event carries `properties.interaction_id` and `properties.conversation_id`. Join on either in the warehouse. [`examples/chat-app`](examples/chat-app) shows it with `RUDDERSTACK_TRACING=1`, and [`examples/tracing-nextjs`](examples/tracing-nextjs) in a Next.js route handler.

### Product events from spans

With `productEvents: true` (on `createSpanProcessor`, `registerTracing` or their Vercel equivalents), the span processor records each finished model-call span of an open `aiInteraction()` as a call of that interaction, as a wrapper would. Its `ai_response_received` (and `ai_llm_response_received` with `emitLlmCalls`) then carries models, tokens, cost, tool calls, finish reason and status without any wrapper:

```ts
registerTracing({ analytics, productEvents: true }); // plus your OpenTelemetry instrumentation
await aiInteraction({ userId, conversationId }, () => generateText({ model, prompt }));
```

Explicit mode only: spans count only inside `aiInteraction()` (they carry its `rudderstack.interaction_id` from `onStart`). Spans outside an interaction, and spans that end after it ended, produce no product events. `ai_user_prompt_created` and `ai_user_action` are unchanged. The product events go to the tracing setup's client (`analytics` there, else `configure()`'s), like an integration's.

Which spans count, one per model request (agent, workflow, step and embedding spans never do):

| Convention                                  | Model call                                                                                                         | Tool call                              |
| ------------------------------------------- | ------------------------------------------------------------------------------------------------------------------ | -------------------------------------- |
| GenAI semconv (also OpenLLMetry, AI SDK v7) | `gen_ai.operation.name` `chat`, `text_completion`, `generate_content`                                              | `execute_tool` (`gen_ai.tool.call.id`) |
| OpenInference                               | `openinference.span.kind` `LLM`                                                                                    | `TOOL` (`tool_call.id`, `tool.id`)     |
| Older OpenLLMetry                           | `llm.request.type` `chat`, `completion`                                                                            | -                                      |
| Vercel preset, `LegacyOpenTelemetry`        | `ai.generateText.doGenerate`, `ai.streamText.doStream`, `ai.generateObject.doGenerate`, `ai.streamObject.doStream` | `ai.toolCall` (`ai.toolCall.id`)       |

The first convention a span carries decides. Provider, model (response, else request), tokens (input including cache reads and writes, as GenAI semconv defines it), finish reason, response id and time to first token come from the span; cost from your registered prices. A span with status `ERROR` is a failed call (unpriced, like any failed call), its `error_type` from `http.response.status_code`, `error.type` or the exception event (429 is `rate_limit`, 408/504 `timeout`, aborts `cancelled`). With content capture on and no `responseText` passed to `end()`, `response_text` is the output text of the last successful model-call span; prompt text never comes from spans. Calls from spans carry `integration: "tracing"` (`"tracing/vercel-ai-sdk"` with the Vercel preset) when they are the interaction's first call.

**Wrapper and spans together count each call once.** A call with the same provider response id is recorded once. A call without a shared response id matches the closest overlapping call (in time, within a millisecond) from the same provider and model (the response model may extend the requested one) reported by the other source, each call matched at most once, keeping the wrapper's token counts; calls that do not overlap, or name different models, stay separate. A tool span without a call id completes the same tool's call a wrapper counted, rather than adding one.

### Span events

| Field                                   | Description                                                                                                                                                                  |
| --------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `messageId`                             | `<trace_id>-<span_id>`, so retries de-duplicate.                                                                                                                             |
| `timestamp`                             | Span end time.                                                                                                                                                               |
| `properties.schema_version`             | `"0.1"`.                                                                                                                                                                     |
| `trace_id`, `span_id`, `parent_span_id` | Lowercase hex; `parent_span_id` is `null` for roots.                                                                                                                         |
| `span_name`, `span_kind`                | Span name; `internal` / `server` / `client` / `producer` / `consumer`.                                                                                                       |
| `start_time`, `end_time`, `duration_ms` | UTC ISO 8601 (millisecond precision); duration with microsecond precision.                                                                                                   |
| `status_code`, `status_message`         | `unset` / `ok` / `error`, plus the message when set.                                                                                                                         |
| `session_id`                            | From `session.id` (or AI SDK runtime context).                                                                                                                               |
| `interaction_id`, `conversation_id`     | From `rudderstack.interaction_id` and `gen_ai.conversation.id` (or AI SDK runtime context), when present.                                                                    |
| `gen_ai`                                | GenAI summary: `provider_name`, `operation_name`, `request_model`, `response_model`, `input_tokens`, `output_tokens`, `finish_reasons`, `conversation_id`. GenAI spans only. |
| `truncated`                             | `true` when attribute values were shortened to fit the size limit.                                                                                                           |
| `otlp`                                  | Complete OTLP/JSON `ExportTraceServiceRequest` holding this one span.                                                                                                        |
| `context.wrapperLibrary`                | `{ name: "@rudderstack/ai", version, integration: "tracing" \| "tracing/vercel-ai-sdk" }`, beside the client's own `context.library`.                                        |

Token usage is reported on every span that carries it: an AI SDK `invoke_agent` root span totals its `chat` child spans. Sum `operation_name = 'chat'` spans (or roots only) to avoid double counting.

### Tracing privacy

Content capture is off by default. Before export, the exporter removes the attributes and span events listed in the exported `CONTENT_ATTRIBUTE_KEYS`, `CONTENT_ATTRIBUTE_PREFIXES`, `CONTENT_EVENT_NAMES` and `CONTENT_EVENT_NAME_PATTERN` (identical in the Python SDK):

- GenAI semantic conventions: `gen_ai.input.messages`, `gen_ai.output.messages`, `gen_ai.system_instructions`, `gen_ai.tool.call.arguments` / `.result`, `gen_ai.retrieval.*`, legacy `gen_ai.prompt*` / `gen_ai.completion*`, and the `gen_ai.<role>.message`, `gen_ai.choice` and `gen_ai.client.inference.operation.details` events;
- OpenInference: `input.value`, `output.value`, `llm.input_messages*`, `llm.output_messages*`, `llm.prompts*`, `llm.prompt_template.*`, retrieval, embedding and reranker documents;
- Vercel AI SDK: `ai.prompt*`, `ai.response.text` / `.object` / `.reasoning` / `.toolCalls` / `.files`, `ai.toolCall.args` / `.result`, `ai.value(s)`, `ai.embedding(s)` and similar.

Other events keep their non-content attributes. Set `captureContent: true` (or `configure({ captureContent: true })`) to keep content. With capture on, captured content is [masked](#masking) like product-event text. Per-call HTTP headers the Vercel AI SDK records (`ai.request.headers.*`, which can hold API keys) are never exported, and `ai.response.providerMetadata` counts as content. Identity attributes (`user.id`, `session.id`, `rudderstack.anonymous_id`, `rudderstack.interaction_id`, `gen_ai.conversation.id`, AI SDK runtime context you opt in to) are not content and are kept. The span processor adds them only to AI spans, never to HTTP, database or other spans that may go to other exporters; inside `aiTask`, spans never take the requesting person's identity from a parent span; outside an interaction, AI spans take the browser cookie identity of the `aiContext`.

### Size limits, forwarding and diagnostics

- RudderStack rejects events over 32 KB. When the serialized event exceeds `maxEventBytes` (default 32000, leaving room for fields the RudderStack client adds), the exporter repeatedly shortens the longest attribute string value inside `otlp` (UTF-8 safe, suffixed `...[truncated]`) and sets `truncated: true`. A span that still does not fit is dropped with a diagnostic warning.
- `properties.otlp` is standard OTLP/JSON (hex ids, nanosecond timestamps and int64 values as strings), forwardable as is: `POST <endpoint>/v1/traces` with `content-type: application/json`. Tests can post every payload to a real OpenTelemetry Collector.
- Tracing never throws into your app. Mapping errors are logged through OpenTelemetry's `diag` logger (`diag.setLogger(new DiagConsoleLogger(), DiagLogLevel.WARN)`), and a failing RudderStack client produces a `FAILED` export result.

## Compatibility

| Package                                             | Supported versions                | Tested in CI             |
| --------------------------------------------------- | --------------------------------- | ------------------------ |
| Node.js                                             | `>=24`                            | 24, 26                   |
| `openai`                                            | `>=7.0.0 <8.0.0`                  | 7.0.0 and latest 7.x     |
| `@anthropic-ai/sdk`                                 | `>=0.100.0 <1.0.0`                | 0.100.0 and latest       |
| `ai` (Vercel AI SDK)                                | `>=7.0.0 <8.0.0`                  | 7.0.0 and latest 7.x     |
| `@langchain/core`                                   | `>=1.2.14 <2.0.0`                 | 1.2.14 and latest 1.x    |
| `@anthropic-ai/claude-agent-sdk`                    | `>=0.3.142 <0.4.0`                | 0.3.142 and latest 0.3.x |
| `@opentelemetry/api` (tracing)                      | `^1.9.0`                          | 1.9.0 and latest 1.x     |
| `@opentelemetry/sdk-trace-base` / `-node` (tracing) | `^2.0.0`                          | 2.0.0 and latest 2.x     |
| `@ai-sdk/otel` (Vercel tracing)                     | `^1.0.0`                          | 1.0.0 and latest 1.x     |
| `@rudderstack/rudder-sdk-node`                      | any version with `track(message)` | 3.x                      |

The Python SDK, [`rudderstack-ai`](https://github.com/rudderlabs/ai-sdk-python), emits the same events: both run the shared scenarios in [`spec/fixtures/conformance-v0.2.json`](spec/fixtures/conformance-v0.2.json), [`spec/fixtures/tracing-conformance-v0.1.json`](spec/fixtures/tracing-conformance-v0.1.json) (span events), [`spec/fixtures/tracing-product-events-v0.1.json`](spec/fixtures/tracing-product-events-v0.1.json) (product events from spans), [`spec/fixtures/redaction-v0.1.json`](spec/fixtures/redaction-v0.1.json) (masking) and [`spec/fixtures/cookies-v3.json`](spec/fixtures/cookies-v3.json) (browser cookies).

## Known limitations

- OpenAI background responses (`responses.create({ background: true })`) are not tracked: polling with `responses.retrieve` is not intercepted.
- OpenAI `Stream.tee()` bypasses tracking; iterate the stream or use `toReadableStream()`. A call consumed only through `.asResponse()` is not recorded.
- The LangChain handler runs its callbacks inline (`awaitHandlers`), which tracking needs to keep the request context.
- Claude Agent SDK call counts come from the streamed assistant messages; with `emitLlmCalls`, `ai_llm_response_received` is per model and turn, not per API call.
- A resumed Claude Agent SDK run without `usageBaseline` takes subagent output tokens from their streamed messages, which can undercount them; pass a baseline for exact figures.
- MCP traffic, LiteLLM, the OpenAI Agents SDK and Mastra are not covered yet.
- Identity from cookies supports the v3 JavaScript SDK's cookies only, not legacy v1.1 `RudderEncrypt:` cookies.

## Contributing and releases

See [CONTRIBUTING.md](CONTRIBUTING.md) and [RELEASING.md](RELEASING.md). Report security issues as described in [SECURITY.md](SECURITY.md).

## License

[MIT](LICENSE.md)
