# @rudderstack/ai

Server-side wrappers that turn your app's AI features into RudderStack events, following the **AI events spec v0.2** ([`spec/ai-events-v0.2.schema.json`](spec/ai-events-v0.2.schema.json)). They send through the RudderStack Node.js client you already use.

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

Then the framework you use (`openai`, `@anthropic-ai/sdk`, `ai`, `@langchain/core` or `@anthropic-ai/claude-agent-sdk`); they are optional peer dependencies. Node.js 24 or later. The package ships ESM and CommonJS builds with type declarations and has no runtime dependencies.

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

`wrapOpenAI` returns a view of your client; the original is not modified (`wrapped.unwrapped` returns it). It tracks `chat.completions.create` and `responses.create`, streaming or not, plus `chat.completions.parse()`, `.stream()`, `.runTools()`, `responses.parse()` and `.stream()`. `.withResponse()` keeps working. When you stream chat completions, the wrapper asks for usage in the final chunk and hides that extra chunk from your code. For OpenAI-compatible endpoints pass a provider label: `wrapOpenAI(client, { provider: 'openrouter' })`.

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

Every step of a tool loop, and any extra call in the same interaction (a router, a classifier), lands in the same `ai_response_received`. Pass `rudderstackMiddleware({ agentName: 'planner' })` to label a model's entries in `usage_breakdown`.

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

Identity keys: `user_id`, `anonymous_id`, `conversation_id`, `interaction_id`, `feature`, `intent`, `trace_id`. `agent_name` in `usage_breakdown` comes from `agent_name` or `lc_agent_name` metadata (set by LangChain agents), an `agent:<name>` tag, or the handler's `agentName` option. Options: `emitPrompt` (default `true`) and `trigger` (`user` by default, `system` for background agents).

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

`trackedQuery` is a drop-in for `query()` and keeps its control methods (`interrupt()`, `setPermissionMode()`…). Cost, tokens and models come from the SDK's result message, so no prices are needed. Outside `aiInteraction()` it owns one interaction per turn (streaming-input sessions get one per result, each with that turn's usage); inside one, it reports into it. Use `recordClaudeResult(resultMessage, options)` if you consume `query()` yourself.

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

`actionType` is one of `feedback_given`, `copied_response`, `shared`, `reported`, `regenerated`. `interactionId` and `conversationId` are required (`conversationId` can also come from an enclosing `aiContext`); send both to your client with the answer. Without them the event is dropped with a warning. `trackAction` never throws.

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

- **Identity.** Every event needs `userId` or `anonymousId`. Pass both when you have them: forward the `anonymousId` your browser SDK generated (`rudderanalytics.getAnonymousId()`, e.g. in a request header) so AI events join the same user journey. The SDK never invents an `anonymousId` when `userId` is set; only runs with neither use `anonymousId: 'ai_system'`.
- **`intent` and `outcome`** are set by your app. An intent passed to `aiInteraction`, or set with `setIntent()` before the first model call, goes on both events (the prompt event is sent at the first call); one set later goes on `ai_response_received` only, like `outcome` and `trace_id`.
- **Status: the last call decides.** If the interaction's final model call failed, `ai_response_received` has `response_status: error` (or `timeout` / `cancelled`) and that call's `error_type`, even after earlier successful calls and even when your code caught the error. A failed call followed by a successful retry is a success. `primary_model` and `primary_provider` name the last successful call; when no call succeeded, they name the last attempted one. An error thrown out of `aiInteraction` always fails the answer.
- **`aiContext(values, fn)`** sets request-wide defaults (`userId`, `anonymousId`, `conversationId`, `feature`, `analytics`, `context`); nested contexts inherit.
- **Streaming.** Returning a `Response` with a body, or calling `interaction.bind(stream)` (async iterable, `ReadableStream` or `Response`), keeps the interaction open until the stream ends. A client that disconnects produces `response_status: cancelled`. A provider stream your code stops reading before it completes (`break`, an abort, or one still open when the interaction ends) is recorded as a cancelled call: its tokens are kept, it is unpriced, and if it was the last call the answer is `cancelled`.
- **Calls outside an interaction** emit their own `ai_response_received` (`trigger: system` unless the context has an identity).
- **Manual control.** `startInteraction(options)`, `interaction.run(fn)`, `interaction.end()`; `interaction.recordCall(...)` reports a call from a framework without an integration.
- **Failure isolation.** Tracking never throws into your code: provider errors are recorded and rethrown unchanged, and a failing RudderStack client is ignored. Set `RUDDERSTACK_AI_DEBUG=1` to log what tracking dropped.
- **No double counting.** A response ID seen twice from the same provider in an interaction is counted once. Use one integration per call path anyway (for example not a LangChain handler on top of a wrapped OpenAI client).

## Configuration

```ts
import { configure, registerPrice } from '@rudderstack/ai';

configure({
  analytics, // default RudderStack client
  prices: { 'gpt-4.1-mini': { inputPerMtok: 0.4, outputPerMtok: 1.6, cachedInputPerMtok: 0.1 } },
  captureContent: false, // true: send prompt_text, response_text and feedback_text
  emitLlmCalls: false, // true: also send one ai_llm_response_received per model call
});
```

| Option           | Default | Meaning                                                                                                                                   |
| ---------------- | ------- | ----------------------------------------------------------------------------------------------------------------------------------------- |
| `analytics`      | none    | Default RudderStack client. Anything with `track(message)` works.                                                                         |
| `prices`         | none    | Model prices in USD per million tokens, keyed by model-name prefix. Merged into the registered prices; `clearPrices()` empties the table. |
| `captureContent` | `false` | Send prompt, answer and feedback text. Per interaction: `aiInteraction({ captureContent })`.                                              |
| `emitLlmCalls`   | `false` | Also emit `ai_llm_response_received` for every model call.                                                                                |

`configure` changes only the keys you pass.

**Which client is used:** `aiInteraction({ analytics })` or `aiContext({ analytics })`, then the client passed to the integration (`wrapOpenAI(client, { analytics })`, `rudderstackMiddleware({ analytics })`, `new RudderStackCallbackHandler({ analytics })`, `trackedQuery(params, { analytics })`), then `configure({ analytics })`.

**Serverless and scripts:** call `await analytics.flush()` before the process or handler exits.

## Cost

No prices ship with the package: list prices change and many customers negotiate their own.

1. **Framework-reported cost** wins (the Claude Agent SDK reports it).
2. Otherwise **your prices**: `registerPrice(model, { inputPerMtok, outputPerMtok, cachedInputPerMtok?, cacheWritePerMtok?, provider? })`, `registerPrices({...})` or `configure({ prices })`, which all add to the same table (`clearPrices()` resets it). Models match by longest prefix (`gpt-4o` also prices `gpt-4o-2024-08-06`); a price with `provider` only matches that provider and beats a generic price for the same model, whatever the registration order. Cache reads and writes fall back to the input price.
3. Otherwise **tokens only**: no `cost_usd`.

`total_cost_usd` is sent only when every call in the interaction was priced, so a partial total never understates spend. Calls with unknown usage and cancelled calls keep their tokens but stay unpriced; failed calls cost 0 (a failed OpenAI Responses API response keeps its reported tokens).

Token totals follow the spec: `input_tokens` includes cached and cache-write tokens for every provider (Anthropic and Claude Agent SDK counts are normalised), with cache reads also reported as `cached_input_tokens`.

## Privacy

Prompt, answer and feedback text is personal data, so it is off by default. With `captureContent: true`, `prompt_text` (from `promptText`), `response_text` (where the integration knows the final answer, or `interaction.end({ responseText })`) and `action_details.feedback_text` are sent. Everything else is metadata: IDs, models, token counts, latency, cost, status. RudderStack's 32 KB event limit applies; very long captured text makes the client reject the event (logged with `RUDDERSTACK_AI_DEBUG=1`).

## Events

All events carry `conversation_id`, `interaction_id` and, when set, `feature`; the spec version travels in `context.wrapperLibrary.specVersion` (see below). Generated `interaction_id` values, and `conversation_id` values minted when you pass none, are UUID v4; IDs you pass are sent unchanged. See the [schema](spec/ai-events-v0.2.schema.json) for every field.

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

`response_status` is `success`, `error`, `timeout` or `cancelled`; on failure `error_type` is one of `rate_limit`, `timeout`, `cancelled`, `auth_error`, `invalid_request`, `connection_error`, `api_error` (or the Claude Agent SDK's own, such as `max_turns`). Every HTTP 429 is `rate_limit`, including OpenAI `insufficient_quota` (exhausted credits). HTTP 408 and 504 are `timeout`. `tool_call_count` counts every tool the model invoked, including provider-hosted ones (Anthropic `server_tool_use` and `mcp_tool_use`, OpenAI Responses `web_search_call`, `file_search_call`, `code_interpreter_call`, `mcp_call` and other `*_call` items).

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

**Deviation from the original v0.2 draft:** `spec_version` is no longer an event property. It is sent as `context.wrapperLibrary.specVersion`, and `usage_breakdown` entries gain `total_tokens`. [`spec/ai-events-v0.2.schema.json`](spec/ai-events-v0.2.schema.json) (shared byte for byte with the Python SDK) reflects both.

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

`integration` is the integration that recorded the interaction's first model call (`openai`, `anthropic`, `vercel-ai-sdk`, `langchain`, `claude-agent-sdk`), or `manual` for `trackAction` and interactions without calls. If your own context (`aiContext({ context })`, `aiInteraction({ context })`, `trackAction({ context })`) already has a `wrapperLibrary`, it is nested inside ours as `wrapperLibrary.wrapperLibrary`. Because the prompt event carries the integration too, it is sent when the first model call is recorded (or when the interaction ends), with its original `timestamp`.

## Compatibility

| Package                          | Supported versions                | Tested in CI             |
| -------------------------------- | --------------------------------- | ------------------------ |
| Node.js                          | `>=24`                            | 24, 26                   |
| `openai`                         | `>=7.0.0 <8.0.0`                  | 7.0.0 and latest 7.x     |
| `@anthropic-ai/sdk`              | `>=0.100.0 <1.0.0`                | 0.100.0 and latest       |
| `ai` (Vercel AI SDK)             | `>=7.0.0 <8.0.0`                  | 7.0.0 and latest 7.x     |
| `@langchain/core`                | `>=1.2.14 <2.0.0`                 | 1.2.14 and latest 1.x    |
| `@anthropic-ai/claude-agent-sdk` | `>=0.3.142 <0.4.0`                | 0.3.142 and latest 0.3.x |
| `@rudderstack/rudder-sdk-node`   | any version with `track(message)` | 3.x                      |

The Python SDK, [`rudderstack-ai`](https://github.com/rudderlabs/ai-sdk-python), emits identical events: both run the shared scenarios in [`spec/fixtures/conformance-v0.2.json`](spec/fixtures/conformance-v0.2.json).

## Known limitations

- OpenAI background responses (`responses.create({ background: true })`) are not tracked: polling with `responses.retrieve` is not intercepted.
- OpenAI `Stream.tee()` bypasses tracking; iterate the stream or use `toReadableStream()`. A call consumed only through `.asResponse()` is not recorded.
- The LangChain handler runs its callbacks inline (`awaitHandlers`), which tracking needs to keep the request context.
- Claude Agent SDK call counts come from the streamed assistant messages; with `emitLlmCalls`, `ai_llm_response_received` is per model and turn, not per API call.
- MCP traffic, LiteLLM, the OpenAI Agents SDK and Mastra are not covered yet.

## Contributing and releases

See [CONTRIBUTING.md](CONTRIBUTING.md) and [RELEASING.md](RELEASING.md). Report security issues as described in [SECURITY.md](SECURITY.md).

## License

[MIT](LICENSE.md)
