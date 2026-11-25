# @rudderstack/ai

Standard AI product events for Node.js backends. Each answer your AI feature gives becomes a small set of RudderStack track events (prompt, answer with totals, feedback), sent through the RudderStack Node.js client you already use and following the [AI events spec v0.4](spec/ai-events-v0.4.schema.json).

## How it fits

```
your app ─ provider wrapper / framework handler ─ aiInteraction() ─ your RudderStack client ─ RudderStack ─ warehouse, destinations
```

One answer is one `ai_response_received`, however many model calls it took, reported by provider wrappers and framework integrations, for product analytics: usage, cost, intent, outcome, feedback. This is not an observability tool: it complements Langfuse, LangSmith or your APM by putting AI usage next to the rest of your customer data; set `trace_id` to join the two ([Advanced: OpenTelemetry export](#advanced-opentelemetry-export)). It is private by default: no prompt or answer text is sent unless you turn content capture on, and captured text is masked.

## Install

```sh
npm install --save-exact @rudderstack/ai @rudderstack/rudder-sdk-node
```

`@rudderstack/rudder-sdk-node` must be 3.0.16 or later: it is an optional peer dependency with `>=3.0.16`, so npm stops with `ERESOLVE` when an older version is installed. Upgrade it in the same command.

Then the framework you use (`openai`, `@openai/agents`, `@anthropic-ai/sdk`, `@google/genai`, `@aws-sdk/client-bedrock-runtime`, `ai`, `@langchain/core`, `@anthropic-ai/claude-agent-sdk`, `@modelcontextprotocol/sdk` 1.x or `@modelcontextprotocol/server` 2.x for MCP servers; `@opentelemetry/api`, `@opentelemetry/sdk-trace-base` and `@opentelemetry/sdk-trace-node`, plus `@ai-sdk/otel` for the Vercel AI SDK, for [tracing](docs/tracing.md)); all are optional peer dependencies. Node.js 24 or later; ESM and CommonJS builds with type declarations.

## Quick start

```ts
import Analytics from '@rudderstack/rudder-sdk-node';
import OpenAI from 'openai';
import { aiInteraction, configure, flush, trackAction } from '@rudderstack/ai';
import { wrapOpenAI } from '@rudderstack/ai/openai';

configure({
  analytics: new Analytics(process.env.RUDDERSTACK_WRITE_KEY!, {
    dataPlaneUrl: process.env.RUDDERSTACK_DATA_PLANE_URL!,
  }),
});
const openai = wrapOpenAI(new OpenAI());

// One aiInteraction per user turn: every model call inside it adds up into one answer.
const { answer, interactionId } = await aiInteraction(
  { userId, conversationId, feature: 'support_bot' },
  async (interaction) => {
    const res = await openai.responses.create({ model: 'gpt-4.1-mini', input: question });
    return { answer: res.output_text, interactionId: interaction.id }; // send the ID to the client
  },
);

// Later, from your feedback endpoint:
trackAction({
  userId,
  interactionId,
  conversationId,
  actionType: 'feedback_given',
  actionDetails: { feedback_type: 'thumbs', feedback_value: 1 },
});

await flush(); // scripts, workers and serverless handlers: before exiting
```

This sends `ai_user_prompt_created`, `ai_response_received` (models, tokens, latency, status, cost when [priced](docs/configuration.md#cost)) and `ai_user_action`. If the events load into a warehouse, set up the [cost column types](docs/configuration.md#warehouse-column-types) first. Runnable apps for every integration are in [`examples/`](examples), including [LangGraph interrupt and resume](examples/langgraph-checkpoint), [Deep Agents across Claude and Gemini](examples/deep-agents), [Claude subagents](examples/claude-agent-sdk-subagents), a [cookieless bot](examples/cookieless-bot) and [stream failures](examples/streaming-failures).

## Choose your integration

| Integration                                          | Import                             | Tracks                                                                |
| ---------------------------------------------------- | ---------------------------------- | --------------------------------------------------------------------- |
| [OpenAI](#openai)                                    | `@rudderstack/ai/openai`           | Chat Completions, Responses, their helpers; streaming or not          |
| [OpenAI Agents SDK](#openai-agents-sdk)              | `@rudderstack/ai/openai-agents`    | Agent runs, model turns, tools and handoffs; streaming or not         |
| [Gateways and routers](#gateways-and-routers)        | `@rudderstack/ai/openai`           | OpenRouter, a LiteLLM proxy, the Vercel AI Gateway                    |
| [Anthropic](#anthropic)                              | `@rudderstack/ai/anthropic`        | Messages (also Bedrock and Vertex clients), helpers, beta tool runner |
| [Google Gen AI](#google-gen-ai-gemini-and-vertex-ai) | `@rudderstack/ai/google-genai`     | Gemini API and Vertex AI `generateContent`, chats, function calls     |
| [Google ADK](docs/integrations.md#google-adk)        | `@rudderstack/ai/google-adk`       | Runner turns, Gemini model calls, tools and agent transfers           |
| [Amazon Bedrock](#amazon-bedrock-converse)           | `@rudderstack/ai/bedrock`          | Converse and ConverseStream, including tools and cache usage          |
| [Vercel AI SDK](#vercel-ai-sdk)                      | `@rudderstack/ai/vercel-ai-sdk`    | Every model call and tool-loop step of a wrapped model                |
| [LangChain and LangGraph](#langchain-and-langgraph)  | `@rudderstack/ai/langchain`        | Every chat model call and tool run in a chain, agent or graph         |
| [Claude Agent SDK](#claude-agent-sdk)                | `@rudderstack/ai/claude-agent-sdk` | Each turn of `query()`, with the SDK's own cost                       |
| [Mastra](docs/integrations.md#mastra)                | `@rudderstack/ai/mastra`           | Agent/workflow answers, model steps and nested tools                  |
| [MCP servers](#mcp-servers)                          | `@rudderstack/ai/mcp`              | Clients, tool calls, elicitations, resources and prompts of a server  |
| [Other frameworks](#other-frameworks)                | `@rudderstack/ai`                  | Calls you report with `interaction.recordCall()`                      |

Rules that apply to all of them, because breaking them produces wrong numbers:

- **One `aiInteraction` per user turn**, not per conversation or per process. Pass your chat or thread ID as `conversationId` so turns group into a conversation. A one-shot feature with no thread (a Generate button, a suggested fix) sets `oneShot: true`: without an explicit or context conversation ID, `conversation_id` is the interaction's ID. The default still mints a separate conversation ID.
- **Resending the history each turn is fine** (`useChat`, a LangGraph checkpointer, your own message array): each turn reports only the calls it made, and the resent messages count as that call's input tokens, as the provider bills them.
- **Streaming**: return the stream (or a streaming `Response`) from the `aiInteraction` callback, or pass it through `interaction.bind(stream)`. The interaction then ends when the stream does. A call that runs after its interaction ended is reported as a separate answer, with a warning.
- **One integration per call path**: a call reported twice with the same provider response ID counts once, but do not stack a LangChain handler on a wrapped client on purpose.
- **Serverless and workers**: `await flush()` before the handler returns ([details](#serverless-and-workers)).

Full setup, options and edge cases per integration: [docs/integrations.md](docs/integrations.md).

### OpenAI

```ts
const openai = wrapOpenAI(new OpenAI()); // a tracked view; the original client is not modified

const stream = await aiInteraction({ userId, conversationId }, () =>
  openai.chat.completions.create({ model: 'gpt-4.1-mini', messages, stream: true }),
);
for await (const chunk of stream) send(chunk); // the interaction ends when the stream does
```

For streamed Chat Completions the wrapper requests usage (`stream_options.include_usage`) on every host, including OpenAI-compatible endpoints (Azure, Groq, OpenRouter, Ollama, vLLM). A request the host rejects (HTTP 400 or 422 naming the parameter, or with no error code) is sent once more without it, and once a host names it that client stops adding it there; `streamUsage: false` never adds it. Without usage, a streamed call has no token counts or cost.

### OpenAI Agents SDK

```ts
import { Runner } from '@openai/agents';
import { trackedRun } from '@rudderstack/ai/openai-agents';

const result = await trackedRun(
  new Runner(),
  triageAgent,
  question,
  { session },
  {
    userId,
    feature: 'support_agent',
  },
);
```

One run is one interaction (`trackedRunStreamed` for streamed runs): every model call with the agent that made it (`agent_name` in `usage_breakdown`), function and hosted tools, handoffs, agents used as tools, guardrail trips (`error_type: guardrail_trip`) and failures. A run stopped at `maxTurns` or cut off at the output-token limit is `response_status: incomplete` (`error_type` `max_turns` or `length`, the call keeps its usage); a run waiting on a tool approval (`interruptions`) is `paused` with `pause_reason: approval`. A session's ID becomes `conversation_id`. Calls that `wrapOpenAI` also sees are counted once. For MCP servers, `toolMetaResolver: rudderStackMcpToolMeta()` sends the interaction's IDs in each `tools/call` `_meta` ([MCP servers](#mcp-servers)). See [docs/integrations.md](docs/integrations.md#openai-agents-sdk) for what needs Agents SDK tracing.

### Gateways and routers

- **OpenRouter**: `wrapOpenAI(new OpenAI({ baseURL: 'https://openrouter.ai/api/v1' }), { provider: 'openrouter' })`. Its `usage.cost` is the call's cost.
- **LiteLLM proxy**: `wrapOpenAI(new OpenAI({ baseURL: 'http://localhost:4000/v1' }), { provider: 'litellm' })`. The served deployment comes from the `x-litellm-model-name` header (the body's `model` is the alias you asked for), the cost from `x-litellm-response-cost`, or from `usage.cost` in a stream. Node.js reaches LiteLLM through its proxy only; the Python SDK also instruments the LiteLLM SDK.
- **Vercel AI Gateway** (Node.js only): `rudderstackMiddleware` on a `gateway(...)` model ([Vercel AI SDK](#vercel-ai-sdk)) reads `providerMetadata.gateway`: `cost` is the call's cost and `routing.finalProvider` the provider that served it.

A gateway's call is reported under the served model's vendor (`openai/gpt-4o` → `openai`, full name in `model`). When a router or fallback served another model than the one asked for, `requested_model` (on `usage_breakdown` entries and `ai_llm_response_received`) holds the requested one; a dated version of the same model is not another model. Cost: the provider's or gateway's reported cost, then your registered price (which also matches the name after the vendor prefix: `gpt-4o` prices `openai/gpt-4o-2024-08-06`), otherwise none.

### Anthropic

```ts
const anthropic = wrapAnthropic(new Anthropic()); // AnthropicBedrock: { provider: 'aws.bedrock' }; AnthropicVertex: { provider: 'gcp.vertex_ai' }

await aiInteraction({ userId, conversationId }, async () => {
  const stream = anthropic.messages.stream({
    model: 'claude-haiku-4-5',
    max_tokens: 1024,
    messages,
  });
  for await (const event of stream) send(event);
});
```

A registered Claude price also prices the Bedrock and Vertex model IDs: see [Cloud model IDs and pricing](#cloud-model-ids-and-pricing).

### Google Gen AI (Gemini and Vertex AI)

```ts
import { GoogleGenAI } from '@google/genai';
import { wrapGoogleGenAI } from '@rudderstack/ai/google-genai';

const gemini = wrapGoogleGenAI(new GoogleGenAI({ apiKey: process.env.GEMINI_API_KEY }));
const vertex = wrapGoogleGenAI(
  new GoogleGenAI({ vertexai: true, project, location: 'us-central1' }),
);
```

Tracks `models.generateContent`, `models.generateContentStream` and the `sendMessage` / `sendMessageStream` of chats from `chats.create`, including parallel function calls and automatic function calling. Provider `gcp.gemini` for the Gemini API, `gcp.vertex_ai` for a Vertex AI client (`vertexai: true`); the `provider` option overrides it. The two are priced separately, so register each provider you call; prices registered under `google` and `google.vertex` (the labels before 0.5.0) still price `gcp.gemini` and `gcp.vertex_ai` calls.

- Thinking tokens (`thoughtsTokenCount`) are output tokens and `reasoning_tokens`; input + output equals Google's `totalTokenCount`.
- Automatic function calling without streaming returns only the last request's usage: the call counts every request but is left unpriced. A stream reports every request's usage.
- `embedContent` and every other method pass through untracked.

Details: [docs/integrations.md](docs/integrations.md#google-gen-ai), example: [`examples/google-genai`](examples/google-genai).

### Amazon Bedrock (Converse)

```ts
import { BedrockRuntimeClient, ConverseStreamCommand } from '@aws-sdk/client-bedrock-runtime';
import { wrapBedrock } from '@rudderstack/ai/bedrock';

const bedrock = wrapBedrock(new BedrockRuntimeClient({ region: 'us-east-1' }));

await aiInteraction({ userId, conversationId }, async () => {
  const { stream } = await bedrock.send(
    new ConverseStreamCommand({ modelId, messages, toolConfig }),
    { abortSignal: controller.signal }, // optional: an abort is a cancelled call
  );
  for await (const event of stream ?? []) send(event);
});
```

Tracks `send()` of `ConverseCommand` and `ConverseStreamCommand`, and `converse()` / `converseStream()` of the aggregated `BedrockRuntime` client. Other commands and callback-style `send(command, callback)` pass through untracked. Provider `aws.bedrock`, integration `bedrock`, `model` the request `modelId`, `response_id` the AWS request ID.

- Usage: AWS `inputTokens` excludes cache reads and writes, so `input_tokens` = `inputTokens + cacheReadInputTokens + cacheWriteInputTokens`. For 30 + 10 read + 5 written input and 8 output tokens at 3 / 15 / 0.3 / 3.75 USD per million: `input_tokens` 45, cost `(30×3 + 10×0.3 + 5×3.75 + 8×15) / 1e6` = 0.00023175.
- `finish_reason` from `stopReason`: `end_turn` and `stop_sequence` → `stop`, `tool_use` → `tool_calls`, `max_tokens` → `length`, `guardrail_intervened` and `content_filtered` → `content_filter`; other values as sent.
- Tool calls from `toolUse` blocks (streamed ones by content block index); outcomes from the `toolResult` blocks (`status: 'error'` is a failure) a later request in the same interaction sends back.
- Errors: `ThrottlingException` is `rate_limit`, `ValidationException` `invalid_request`, `AccessDeniedException` `auth_error`, otherwise the HTTP status from `$metadata`. A stream that throws mid-way, or ends without `messageStop`, is a failed call; inside your own `aiInteraction` the answer stays open, so you can retry in it.
- A stream you stop early (`break`, or `abortSignal`) is a cancelled call: tokens kept, no cost.

The Python SDK wraps boto3's `converse` / `converse_stream` instead of `send()`.

### Vercel AI SDK

```ts
const model = wrapLanguageModel({
  model: anthropic('claude-haiku-4-5'),
  middleware: rudderstackMiddleware(),
});

export async function POST(req: Request) {
  const { id, messages } = (await req.json()) as { id: string; messages: UIMessage[] }; // useChat sends the full history
  const modelMessages = await convertToModelMessages(messages);
  return aiInteraction({ userId, conversationId: id }, (interaction) => {
    const result = streamText({ model, messages: modelMessages, tools, stopWhen: stepCountIs(5) });
    return createUIMessageStreamResponse({
      headers: { 'x-interaction-id': interaction.id },
      stream: toUIMessageStream({ stream: result.stream }),
    });
  });
}
```

Every step of the tool loop lands in the one answer. With Express, pass `interaction.bind(...)` the UI message stream before piping it. A client that disconnects mid-stream produces `response_status: cancelled`. A step that ends on a tool-approval request ends the answer `paused` (`pause_reason: approval`) unless a later call in the interaction answers it.

### LangChain and LangGraph

```ts
const handler = new RudderStackCallbackHandler({ agentName: 'support_agent' });

await aiInteraction({ userId, conversationId: threadId }, () =>
  graph.invoke({ messages }, { callbacks: [handler], configurable: { thread_id: threadId } }),
);
```

Pass the handler in the `invoke` / `stream` config, not the model constructor (it warns). Without `aiInteraction`, each top-level run opens its own interaction with identity from run `metadata` (`user_id`, `conversation_id`, else LangGraph's `thread_id`, ...), and is not classified. A graph stopped at `interrupt()` ends its answer as `response_status: paused`; pass the same `interaction_id` metadata to the resume so it reports the same turn ([example](examples/langgraph-checkpoint)).

### Claude Agent SDK

```ts
for await (const message of trackedQuery(
  { prompt, options: { resume: sessionId } },
  {
    userId,
    conversationId: sessionId,
    usageBaseline: saved.baseline,
    onUsageSnapshot(snapshot) {
      if (snapshot === null) delete saved.baseline;
      else saved.baseline = snapshot; // persist with the session ID
    },
  },
)) {
  // consume every message before ending an outer interaction
}
```

**Without an outer interaction, each run opens its own interaction (one per turn).** The interaction is taken when the stream is first read. Set `requireInteraction: true` on `trackedQuery` or `trackMessages` to warn once and pass the stream through untracked when no interaction is current or explicitly supplied. Default: `false`. End an outer interaction only after the tracked stream is fully consumed, or pass an explicit status to `interaction.end({ status })`; ending early without a status records an empty `cancelled` answer.

Pass `agentName` to `trackedQuery` or `trackMessages` to label a run, for example `trackMessages(query(params), { agentName: 'router' })`. Runs named `router`, `main` and `summarizer` inside one interaction produce separate `usage_breakdown` entries with `agent_name`, tokens and cost. Claude subagent names take precedence; calls and tools without a derived subagent name use the run's name. Omitting the option preserves unnamed main-loop groups. An untracked stream with `requireInteraction: true` ignores it.

Pass `primary: true` to `trackedQuery` or `trackMessages` to use that run's main model (the served model of its main-loop calls) for `primary_model` and `primary_provider`. For router (haiku) → main (sonnet, primary) → summarizer (haiku), the primary model stays sonnet. The option works with `agentName`; if several runs are marked, the last started marked run that records a successful call wins, regardless of result or cleanup order. It defaults to `false`, preserving the last-successful-call rule. A marked run that records no successful call leaves that rule in place; a successful result stays primary even if a later consumer or stream error occurs. An untracked stream ignores it.

`onUsageSnapshot` is called exactly once at stream close, after unfinished-turn cleanup, with the latest fresh result snapshot (the same value `usageSnapshot(result)` returns), or `null` when the run ends without a result, or its last result is cancelled or empty; an error result that reports usage is still a valid baseline. A run that throws or has an unfinished later turn also delivers `null`. Each accepted streaming-input prompt needs a result: the snapshot stays stale until no accepted prompts remain unanswered, even before any user message or assistant output. Save on a value and delete your persisted baseline on `null`. It also runs for an untracked stream with `requireInteraction`. Async callbacks are accepted and run without delaying stream close. Callback failures are reported through `onError` as `user_callback`, without breaking the stream. `usageSnapshot(result)` still works independently.

`trackedQuery` is a drop-in for `query()`. A session resumed or continued (`resume`, `continue`) in another process restores its cumulative usage, so store `usageSnapshot(result)` with the session ID and pass it as `usageBaseline` next turn; without it the turn reports its own tokens, priced with your registered prices, and no SDK cost. Turns it opens are not classified unless you pass `classify: true` or wrap the turn in `aiInteraction`. A turn stopped at `maxTurns` or `maxBudgetUsd`, or cut off at `max_tokens`, is `response_status: incomplete`; a tool deferred by a `PreToolUse` hook ends it `paused` (`pause_reason: deferred_tool`).

Internal Claude CLI bookkeeping calls that appear only in `ResultMessage.modelUsage` are excluded when the tracked message stream proves no assistant response and no subagent used that model. A standalone `recordClaudeResult()` has no stream to distinguish them, so it maps every reported row.

### Cloud model IDs and pricing

Claude models use the same family name in `primary_model`, `usage_breakdown.model` and per-call events across adapters: `global.anthropic.claude-haiku-4-5-20251001-v1:0` and `claude-haiku-4-5@20251001` become `claude-haiku-4-5`. Pricing and credits use each deployed ID with its own usage, even when a Claude Agent SDK usage alias covers several deployed IDs; returned provider messages keep those IDs. OpenAI and Gemini names keep their existing forms.

No prices ship with the package. A registered name prices that exact model or the model plus a version suffix (`-2024-08-06`, `-20251001`, `-0613`, `-v2`, `:0`, `@20241022`, `-latest`), never another model of the family (`gpt-4o` does not price `gpt-4o-mini`); a router's vendor-prefixed name (`openai/gpt-4o`) matches the bare name on any provider. Register the base model once; cloud model IDs find it:

- Amazon Bedrock (provider `aws.bedrock`, from `wrapBedrock` or `wrapAnthropic(client, { provider: 'aws.bedrock' })`): `anthropic.claude-sonnet-4-5-20250929-v1:0`, inference profiles `us.`, `us-gov.`, `eu.`, `apac.`, `jp.`, `au.`, `in.` and `global.` in front of it, and other vendors (`amazon.nova-pro-v1:0` → `nova-pro`). The profile, then the vendor prefix, is dropped; a price registered for the full ID still wins.
- Vertex AI: `claude-sonnet-4-5@20250929` → `claude-sonnet-4-5` (an `@revision` is a version suffix).
- Gemini: the Gemini API (`gcp.gemini`) and Vertex AI (`gcp.vertex_ai`) are priced separately, so register each provider you call. `google` and `google.vertex` are accepted aliases: a price for `google` prices `gcp.gemini` calls, one for `google.vertex` prices `gcp.vertex_ai` calls. A price with no provider prices every provider.
- Azure OpenAI deployment names are your own, so map them explicitly. Calls keep the deployment name; only the price lookup uses the base model.

```ts
const openai = wrapOpenAI(new AzureOpenAI({ deployment: 'support-prod' }), {
  provider: 'azure.ai.openai',
});
configure({ azureDeploymentModels: { 'support-prod': 'gpt-4o' } });
```

Never guessed: an Azure deployment without a mapping, a Bedrock profile or `vendor.` prefix on any provider but `aws.bedrock`, and another model of the family (`anthropic.claude-sonnet-4-5-mini-v1:0` is not `claude-sonnet-4-5`). On equal names, a price for the call's provider beats one for its alias, which beats one with no provider. Tier multipliers, long-context rates and server-tool fees: [Cost](docs/configuration.md#cost).

### Other frameworks

```ts
await aiInteraction({ userId, conversationId }, async (interaction) => {
  const res = await myLlm.complete(prompt);
  interaction.recordCall({
    provider: 'mistral_ai',
    model: res.model,
    inputTokens: res.usage.in,
    outputTokens: res.usage.out,
  });
});
```

`inputTokens` includes cached and cache-write tokens; see [`LlmCall`](docs/integrations.md#other-frameworks) for every field. For frameworks with their own lifecycle hooks, `startInteraction(options)` creates an interaction without entering it: run the work in `interaction.run(fn)` and call `interaction.end()`.

## Identity

Every event needs `userId` or `anonymousId`. Pass them to `aiInteraction`, or set them once per request with `aiContext({ userId, accountId, ... }, fn)`; nested contexts inherit. Runs with neither use `anonymousId: 'ai_system'`.

### Request middleware

When the browser runs the RudderStack JavaScript SDK (v3), its cookies give server-side AI events the browser's `anonymousId` and session, so they join the same user journey. Add the middleware (no framework dependency):

```ts
import { aiContextMiddleware, withAiContext } from '@rudderstack/ai/middleware';

app.use(aiContextMiddleware()); // Express, Connect
export const POST = withAiContext(async (request: Request) => handle(request)); // Next.js App Router
serve({ fetch: withAiContext(app.fetch) }); // Hono, or any Fetch-style handler
```

Without middleware, pass `request` (an `IncomingMessage`, a Fetch `Request`, anything with a `cookie` header) or `cookies` (a raw `Cookie` header or a name-to-value map, for queues and WebSockets) to `aiInteraction`, `startInteraction` or `aiContext`.

| Cookie            | Becomes             | Rule                                                                        |
| ----------------- | ------------------- | --------------------------------------------------------------------------- |
| `rl_anonymous_id` | `anonymousId`       | Unless set explicitly                                                       |
| `rl_session`      | `context.sessionId` | Session ID only; none once the session has expired                          |
| `rl_user_id`      | `userId`            | Fallback only: an explicit or context `userId` or `anonymousId` always wins |

- **Precedence**: interaction options, then `aiContext` values, then cookies. A `context.sessionId` you set wins too.
- **`rl_user_id` after logout**: the cookie stays until the browser SDK's `reset()` runs. If you log users out server-side without calling `reset()`, the next person on that device is attributed to the previous user. Call `reset()` on logout, or pass `identityFromCookies: false` or an explicit `anonymousId` for signed-out requests.
- Only `rl_anonymous_id`, `rl_user_id` and `rl_session` are kept; unreadable cookies are skipped; legacy v1.1 (`RudderEncrypt:`) cookies are not supported. Opt out with `configure({ identityFromCookies: false })`.

## Background agents

For LLM work with no user in front of it (a schedule, webhook, Slack mention, queue message or another agent) use `aiTask` instead of `aiInteraction`:

```ts
await aiContext({ accountId: job.workspaceId, onBehalfOf: job.createdBy }, () =>
  aiTask('alert-triage', { triggerSource: 'schedule' }, async () => {
    const verdict = await anthropic.messages.create({
      model: 'claude-haiku-4-5',
      max_tokens: 500,
      messages,
    });
    await aiTask('draft-status-update', {}, () => draftUpdate(verdict)); // a sub-agent, chained automatically
  }),
);
```

- **The system is the actor**: task events have no `userId` (`anonymousId: 'ai_system'`) and never inherit the person of an enclosing interaction, context, cookie or parent span. Put the customer in `accountId` and the human the work is for in `onBehalfOf`. Always set a stable, scoped `conversationId` for bots and jobs; using only the shared `ai_system` identity can merge unrelated traffic ([cookieless bot example](examples/cookieless-bot)).
- **Chaining**: inside another interaction or task, `parent_interaction_id`, `conversation_id` and `trigger_source: agent` default from it. Pass `parentInteractionId` to link a run started elsewhere, or `null` for none.
- **Flush**: a top-level task flushes every client when it ends, so a cron script or Lambda can exit; a chained sub-agent does not (`flush: true` / `false` overrides).
- No prompt event, and no classification unless you pass `classify: true`.
- **Waiting for an approval or a person**: `task.pause({ reason: 'approval' })` sends a `paused` answer for the work so far and returns a JSON snapshot; pass it as `resume` to the `aiTask` that continues, in any process. The final answer carries `pause_count` and `total_paused_ms` ([Pauses and resumes](docs/configuration.md#pauses-and-resumes), [example](examples/approval-loop)).
- `configure({ emitTaskStarted: true })` also sends `ai_task_started` when a run starts, so runs in flight or abandoned show up.

`pause()` called from the same interaction's SDK callback returns `undefined` and reports `pause_refused` with `reason: in_callback` to `onError` (one warning without it). This includes credits/retries, analytics track, redactors, content getters/serializers, and event rules. The interaction is unchanged and credits are kept; pause never throws. `onError`, application/task code, and callbacks for other interactions may pause normally. The shared pricing-wait bound is 5 s (`pricing_in_flight` on expiry); Node's synchronous pricing cannot reach that path.

## MCP servers

For an MCP server built on either MCP TypeScript SDK line, `@modelcontextprotocol/sdk` 1.x or `@modelcontextprotocol/server` 2.x (`McpServer` or the low-level `Server`), call `wrapMcpServer` once, before `connect()`. On 2.x, wrap each server your `createMcpHandler` or `serveStdio` factory returns. Tools stay untouched:

```ts
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { wrapMcpServer } from '@rudderstack/ai/mcp';

const server = new McpServer({ name: 'workspace-mcp', version: '1.4.0' });
server.registerTool('create_audience', { inputSchema }, createAudience);
wrapMcpServer(server, {
  analytics,
  // The OAuth subject is the user, a workspace claim the account.
  identify: (auth) => ({
    userId: auth?.extra?.sub as string,
    accountId: auth?.extra?.workspace_id as string,
  }),
  eventRules: { tools: { create_audience: 'audience_created' } },
  requestContext: { intents: ['debug_delivery', 'build_audience'] },
});
await server.connect(transport);
```

- **Events**: `mcp_client_seen` (once per client name, OAuth client and user per `clientSeenWindowMs`, default 24 hours), `mcp_tool_called` (status, error type, duration, argument names, invalid arguments, retries, result size), `mcp_elicitation_completed`, `mcp_resource_read`, `mcp_prompt_used` and your declared tool events (names starting with `ai_` or `mcp_` are reserved). Never arguments, results, resource contents, prompt text or elicitation answers.
- **Both SDK lines**: 1.x serves the `initialize` handshake revisions (2025-06-18, up to 2025-11-25; client details from `initialize`, `Mcp-Session-Id` as `mcp_session_id`); 2.x serves those and the stateless 2026-07-28 (client details from each request's `_meta`, `mcp_client_seen` after the first successful request, elicitation by an `input_required` result and the client's retry). Same options and events on both. Transport (`stdio`, `streamable_http`, `sse`) is detected.
- **Identity**: `identify(authInfo)` maps the transport's verified auth info to `userId`, `accountId` and OAuth details, once per request; it may be async. If it throws, the request is anonymous (`ai_system`). `oauth_client_id` and `auth_method` accompany every request event, including declared tool events. The token and client IP are never sent.
- **Joins**: `com.rudderstack/interaction_id` and the W3C `traceparent` (else `com.rudderstack/trace_id`) in a request's `_meta` become `interaction_id` and `trace_id`, so a call joins the agent's answer that made it; attribution also reads client, protocol and caller-model metadata. The two `com.rudderstack/` keys count only as a UUID or 32 hex digits: send one of those to join, as this SDK's interaction IDs and OpenTelemetry trace IDs are. On the agent side, the OpenAI Agents SDK's `toolMetaResolver: rudderStackMcpToolMeta()` sends `com.rudderstack/interaction_id` always, `com.rudderstack/trace_id` only when the interaction has a `trace_id`, and `traceparent` only with `linkTraceId: true` and an active span in that trace. By default neither trace key is sent ([details](docs/mcp.md#joining-the-calling-agent)).
- **Why it was called**: off by default. Opt in with `requestContext: true` or an options object such as `requestContext: { intents: ['debug_delivery'] }`. This adds an optional `request_context` argument (`intent` from your list, `user_sentiment`; `call_reason` with `captureContent`, masked, at most 200 characters, withheld if it still looks sensitive, before or after the cut) to each tool's schema and removes it before the tool runs. With `false` or no option, no schema is added and client-sent `request_context` passes through unchanged. A high-level `McpServer` tool that declares its own `request_context` always keeps it. On a low-level `Server`, `request_context` is a reserved argument name: a tool's own `request_context` is kept only once the SDK has seen the tool in a `tools/list`; name tool arguments something else.
- **State is in memory, per server name, per process**: the `mcp_client_seen` window, remembered clients, the call counters and pending elicitations survive servers rebuilt per request, at most 10,000 entries each (argument hashes for `retry_count`: the latest 1,000 per session or interaction). Give each distinct server a unique name. Replicas and restarts each emit their own `mcp_client_seen` and restart their counters.
- **Stateless client attribution**: request events use the client name and version remembered from the latest successful `initialize` for the same account, OAuth client id and user identity (`userId`, else `anonymousId`), per server name, per process, after request metadata, connection/session state and `resolveClient`. Set `clientInfoFallback: (ctx) => ({ name, version })` to supply client details only when all earlier sources, including the remembered client, provide no name or version. Without one (or when it returns nothing), HTTP requests fall back to the `User-Agent`: known clients by their own initialize name, anything else as `other`; the raw header is never sent. It shares `resolveClient`'s context, error swallowing and stateless `mcp_client_seen` behavior. The TTL is `clientSeenWindowMs` (default 24 hours); 0 disables remembering. One user running two clients under the same OAuth client can be attributed to whichever initialized last. `mcp_session_id` is still absent on stateless endpoints.
- **Why it failed**: with `captureContent`, failed tool calls, resource reads and prompt gets carry `error_message` from the tool's error text or the JSON-RPC error message, masked, at most 200 characters, withheld if it still looks sensitive, before or after the cut.
- **Opt-in**: `feedbackRequests: { capabilities: [...] }` adds `submit_feedback` (`mcp_feedback_submitted`) for problems, missing capabilities and positive feedback. Deprecated `capabilityRequests` / `request_capability`: use `feedbackRequests`; enabling both throws `TypeError`. `mcpEvents: true` enables the experimental MCP Events helpers (`trackMcpEventSubscription`, `wrapMcpEventSender`).

MCP event tool, prompt, argument and capability names must be registered or known, or become `unknown`; request IDs are decimal strings, `sha256:` hashes or `unknown`; `client_name` and `client_title` are cleaned, masked with the built-in rules and capped at 64 code points (left out if they still look sensitive, before or after the cut), and `client_version` is sent only when it is version-shaped; and counters, remembered clients and pending continuations are isolated by the raw account, user and session.

Options, every event and both protocol revisions: [docs/mcp.md](docs/mcp.md). Runnable servers over stdio and Streamable HTTP: [`examples/mcp-server`](examples/mcp-server) (`McpServer`), [`examples/mcp-server-lowlevel`](examples/mcp-server-lowlevel) (low-level `Server`) and [`examples/mcp-server-v2`](examples/mcp-server-v2) (SDK 2.x, both protocol revisions); an agent joined to its server: [`examples/openai-agents-mcp`](examples/openai-agents-mcp).

## Product signals

### Feedback

`trackAction({ userId, interactionId, conversationId, actionType, actionDetails })` sends `ai_user_action` ([quick start](#quick-start)). `actionType` is one of `feedback_given`, `feedback_retracted`, `feedback_dismissed`, `copied_response`, `shared`, `exported`, `reported`, `regenerated`, `accepted`, `rejected`, `edited` and `reverted` (the user kept, discarded, changed or undid an AI suggestion or artifact) and `clicked_through` (with `card_kind` and `target_type` in `actionDetails`). Send `feedback_retracted` with the same `feedback_type` when a user takes feedback back: the latest event per `interaction_id` is the final state. `interactionId` and `conversationId` are required (else the event is dropped with a warning); for a one-shot interaction, pass its ID as both. `action_details.feedback_text` is content, sent only with content capture on. When the client app (web or mobile) sends its own copy of these events (`source: "client"`), `configure({ serverFeedback: false })` turns the server copy off; see [client events](docs/client-events.md).

### Scores

`trackScore({ interactionId, conversationId, evaluationName, scoreValue, scoreLabel, evaluator })` sends `ai_interaction_scored` for a score from elsewhere (a human review, an offline judge); `evaluator` is `model`, `code` or `human`. To score every successful answer as it happens, pass your own function: `configure({ evaluator: async (turn) => ({ evaluationName: 'groundedness', scoreValue, evaluator: 'model' }) })`. It runs after the answer is out and never blocks it. Details: [docs/events.md](docs/events.md#ai_interaction_scored).

`classifyError(error)` from `@rudderstack/ai` returns the same `ErrorType` an interaction ended by that error records: `rate_limit`, `timeout`, `api_error`, `context_limit`, `cancelled`, `auth_error`, `invalid_request`, `connection_error`, run-limit types, or `app_error` for ordinary application failures. Provider errors in retry/cause chains keep their type. The shared case table is [classify-errors-v0.1.json](spec/fixtures/classify-errors-v0.1.json).

### Intent classification

`trackClassification({ interactionId, conversationId, intent, outcome, classifierModel, classifierDurationMs, classifierCostUsd })` sends `ai_interaction_classified` from your own pipeline for any interaction, including errored, cancelled or finished turns. It uses the same identity and context options as `trackScore`. See [Send your own classification](docs/events.md#send-your-own-classification).

Opt-in. After each successful answer of an interaction you opened (`aiInteraction`, `startInteraction`, a task with `classify: true`), your own model client labels it with one of your intents and an outcome, sent as `ai_interaction_classified`. Nothing waits for it.

```ts
configure({
  classifier: {
    client: new Anthropic(), // or an OpenAI client; your key, your provider; its calls are never tracked
    model: 'claude-haiku-4-5',
    intents: ['refund_request', 'order_status', 'bug_report'],
  },
});
// Or your own function: configure({ classifier: { classify: async (turn) => ({ intent, outcome }) } })
```

The classifier hook skips calls outside any interaction and interactions an integration opened on its own (a LangChain run or `trackedQuery` turn outside `aiInteraction`): wrap the request in `aiInteraction` to get labels, or pass `classify: true` to `trackedQuery`. `aiInteraction({ classify: false })` skips one. `intent` is `other` and `outcome` is `unclear` when the label is not in your lists, so both values are always possible, even with your own `intents` and `outcomes`. An interaction with neither prompt nor answer text is skipped with a warning: classification needs prompt or answer text (`promptText`, or `captureContent` for the answer). Input, limits, cost and privacy: [docs/events.md](docs/events.md#ai_interaction_classified).

### Declared tool events

Turn tool calls into your own product events (a ticket created, a memory saved):

```ts
configure({
  eventRules: {
    tools: {
      save_memory: 'memory_captured',
      create_ticket: {
        event: 'ticket_created',
        properties: (args) => ({ priority: (args as { priority: string }).priority }),
      },
    },
  },
});
```

Each call sends one track event with `tool_name`, `tool_call_id`, `tool_status`, `tool_duration_ms`, the interaction's IDs and whatever `properties()` returns; tool arguments and results are never sent otherwise. If `properties()` throws, or its output takes the event over the 30,000-byte budget, the event is sent without it; if `when()` throws, the event is not sent. Names starting with `ai_` or `mcp_` are reserved and throw at `configure()`. Details: [docs/events.md](docs/events.md#declared-tool-events).

### Tool breakdown

`configure({ toolBreakdown: true })` adds multi-agent-safe `tool_breakdown` entries to `ai_response_received`: agent and MCP identity, call/error counts by fixed category, and partial/max measured durations where observable. Nested tool durations are inclusive ([details](docs/events.md#tool-breakdown)).

### Multi-agent

`usage_breakdown` has one entry per agent, provider and model, and `tool_breakdown` one per agent, MCP server, tool and parent tool, so the same model or tool used by several agents stays apart. Agents are named by:

- LangChain.js / LangGraph.js: `agent_name` / `lc_agent_name` run metadata (Deep Agents subagents set it), an `agent:<name>` tag, the parent run's agent, the handler's `agentName`, else the root run's name (a LangGraph graph or Deep Agents agent). A tool run inside another tool run (a Deep Agents subagent inside `task`) has that tool as `parent_tool` in `tool_breakdown`.
- Claude Agent SDK: a subagent's calls and tools take the `subagent_type` of the `Task` / `Agent` call that launched it, and its tools carry that call's name as `parent_tool`; calls and tools without a derived subagent name use the run's `agentName`, when supplied. Each model's tokens and cost still add up to the SDK's `modelUsage`: a subagent's answer, which is not streamed, counts from its tool result's usage; when the streamed messages still fall short, the main loop keeps the result's own usage and the subagents share the rest, and a model's cost is split between its agents by Claude's price ratios.
- Vercel AI SDK middleware, `recordCall` and `recordToolCall`: the `agentName` you pass.

Every `usage_breakdown` entry has `cache_write_tokens` (summed in `total_cache_write_tokens`) and `error_count` (failed calls, retries included). Nested `aiTask`s report separately; roll a run tree up by `parent_interaction_id` ([query](docs/events.md#nested-task-rollups)).

## Privacy

Sent by default: IDs, models, token counts, latency, cost, status, tool names. Never sent by default: prompt, answer and feedback text, tool arguments and results, traits.

Custom properties named `prompt_text`, `response_text`, `feedback_text`, `intent_summary`, `explanation`, `call_reason` or `capability_detail` are dropped while content capture is off, with one warning per name. Use another name for non-content metadata.

`configure({ captureContent: true })` (or per interaction) adds `prompt_text` (from `promptText`), `response_text` and `action_details.feedback_text`, and, with `emitLlmCalls`, each call's `input_messages`, `output_text` and `output_tool_calls`. Captured text, and the classifier's `intent_summary` are masked before they leave the process:

| Pattern                                                                                                                                                                                                                           | Becomes    |
| --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------- |
| Email addresses                                                                                                                                                                                                                   | `[email]`  |
| Phone numbers: `+` and 9-15 digits, or 10-12 digits in common groupings                                                                                                                                                           | `[phone]`  |
| Payment card numbers that pass the Luhn check                                                                                                                                                                                     | `[card]`   |
| IPv4 and IPv6 addresses                                                                                                                                                                                                           | `[ip]`     |
| PEM private keys, API keys and tokens (`sk-`, Stripe `sk_live_`/`rk_live_`, Google `AIza` and `ya29.`, Slack, GitHub, AWS, JWTs, `Bearer`), passwords in connection URLs, values of `api_key=`, `token=`, `password=` and similar | `[secret]` |
| US Social Security numbers                                                                                                                                                                                                        | `[ssn]`    |
| IBANs (checksum-validated)                                                                                                                                                                                                        | `[iban]`   |

```ts
configure({
  captureContent: true,
  redact: (text) => text.replace(/\b(?:Mr|Mrs|Ms)\. [A-Z][a-z]+/g, '[name]'), // runs after the built-ins; synchronous
});
```

- **Limits**: patterns catch fixed shapes only. Names, postal addresses and free-form IDs are not caught; some order numbers look like phone numbers and get masked. Use the hook, or leave capture off.
- **Fail closed**: if the hook throws or returns a non-string, the field is dropped. Text over 32,000 characters is withheld rather than masked.
- `redact: false` turns masking off; `redact: true` restores the built-ins only. Agent-written MCP text (`call_reason`, `capability_detail`, `feedback_text`, `error_message`) that still matches a built-in rule is withheld either way ([`spec/fixtures/mcp-agent-text-v0.1.json`](spec/fixtures/mcp-agent-text-v0.1.json)). Both SDKs share the patterns ([`spec/fixtures/redaction-v0.1.json`](spec/fixtures/redaction-v0.1.json)).
- `maskText(text): string | undefined` applies the built-ins to text you send yourself, such as a declared tool event's `properties`, which are sent as returned.
- Keep personal data in RudderStack `identify` calls, not in AI events: the `userId` on every event joins it to that profile.

## Serverless and workers

The RudderStack client batches in the background. Before a script, queue worker or serverless handler exits:

```ts
const done = await flush(); // false if it ran out of time (flush_timeout) or your client's flush failed (flush_failed)
```

`flush()` waits for pending classifications and evaluations, then sends everything queued in every RudderStack client the SDK has used (`configure()`'s and those given to interactions, contexts, wrappers, handlers and tracing) until their queues are empty, all within one `flush({ timeoutMs })` (default 10 s). A data plane that never answers cannot hang the handler. It never throws. Because it drains your client's queue, your own `client.flush()` afterwards has nothing left to fail on: when your client's flush fails, the SDK passes your client's error, unchanged, to `onError` as `flush_failed` (from `flush()`, `shutdown()`, `aiTask` and tracing `forceFlush()`, including an error that arrives after the deadline), so handle flush errors there. `flush()` and `shutdown()` then resolve `false`; `aiTask` keeps its own result and `forceFlush()` resolves `undefined` ([Errors](docs/configuration.md#errors)). A top-level `aiTask` flushes for you, waiting at most 2 s (`aiTask(name, { flush: { timeoutMs } }, fn)` changes it, `flush: false` skips it).

## Production

- **Shutdown.** `shutdown({ timeoutMs })` stops queueing new classifications and evaluations, ends every open interaction as `response_status: incomplete` with `end_reason: shutdown`, then flushes. It never closes your RudderStack client. The SDK installs no signal handlers, so call it from yours: `process.once('SIGTERM', async () => { await shutdown(); process.exit(0); })`.
- **Process exit.** With `flushOnExit` (on by default), a process whose event loop empties (`beforeExit`) with events sent since the last flush flushes for at most 2 s first. `configure({ flushOnExit: false })` turns it off.
- **Serverless.** AWS Lambda: `await flush()` before returning. Vercel: `waitUntil(flush())`. Cloud Run and containers: `shutdown()` on SIGTERM.
- **Client.** Use `@rudderstack/rudder-sdk-node` 3.0.16 or later. Older versions slow down bursts of events (the SDK warns once, as `client_outdated`). For bursty servers, set `flushAt` to 100–200 so each request carries more events.
- **Overhead.** The SDK adds about 45 µs to an interaction with one wrapped model call on a 2-vCPU CI runner (17 µs on a laptop), against hundreds of milliseconds for the model call itself, and about 25 µs to an MCP `tools/call`. [Budget, measurements, load test and limits](docs/performance.md).
- **Memory and errors.** [Limits](docs/configuration.md#limits) keep memory bounded. [Errors](docs/configuration.md#errors) explains `onError`: nothing the SDK does throws into your code.

## Events

| Event                       | When                                                                                          |
| --------------------------- | --------------------------------------------------------------------------------------------- |
| `ai_user_prompt_created`    | A user-triggered interaction starts (sent when its first model call starts)                   |
| `ai_response_received`      | The interaction ends: status, models, tokens, cost, latency, tool counts                      |
| `ai_user_action`            | `trackAction`: feedback, copy, share, report, regenerate, accept, reject, edit, click-through |
| `ai_interaction_classified` | From the classifier hook or `trackClassification`, with `intent` and `outcome`                |
| `ai_interaction_scored`     | One per score: from your `evaluator`, or `trackScore`                                         |
| `ai_limit_reached`          | `trackLimitReached`: a user or account hit a usage limit of your AI feature                   |
| `ai_llm_response_received`  | One per model call, only with `emitLlmCalls: true` (do not sum it with the totals)            |
| Your declared tool events   | One per call of a tool listed in `eventRules`                                                 |
| `mcp_*` events              | From a server wrapped with `wrapMcpServer` ([MCP servers](#mcp-servers))                      |

Interaction events carry `interaction_id` and, when set, `conversation_id`, `feature` and `surface` (where the user met the AI: `web`, `slack`, `api`...; set it on `aiContext` or the interaction), plus `context.wrapperLibrary` with the integration and `specVersion` `0.4.0`. `response_status` is `success`, `error`, `timeout`, `cancelled`, `paused` (with `pause_reason`), `blocked` (the app declined to answer, with `block_reason`: `interaction.end({ status: 'blocked', blockReason: 'guardrail' })`) or `incomplete` (stopped at a cap: `error_type` `max_turns`, `max_budget_usd` or `length`); a last answer cut off at the output-token limit is `incomplete`, a filtered one (`content_filter`) `error`. `trace_id` is sent only when you pass one (`traceId`, `setTraceId()`) or link spans with `linkTraceId: true`. An event's properties are kept within 30,000 bytes (RudderStack rejects events over 32 KiB): an oversized event drops captured text first, then `tool_breakdown` and `usage_breakdown` entries from the end; a declared tool event drops its `properties()` output.

With `emitSpans`, retained provider call events also carry a matching `span_id` (overflow aggregates omit it). Standalone manual spans capture the start context’s identity, falling back to `anonymousId: "ai_system"`. Raw `asResponse()` paths finish only the wrapper span with HTTP status, without parsed usage or content; `withResponse()` observes parsed data. With `emitLlmCalls`, every `ai_llm_response_received` carries `call_index` (1-based within the interaction). With both `emitLlmCalls` and `captureContent` it also carries `input_messages` (system prompt, history and tool results sent on that call), `input_truncated`, `output_text` and `output_tool_calls`. This is personal data: it is masked like `prompt_text` and the `redact` hook applies; an oversized input drops the oldest messages after the system prompt first. Details: [docs/events.md](docs/events.md#ai_llm_response_received).

Sample payloads, every property, error types and `context.wrapperLibrary`: [docs/events.md](docs/events.md). Schema: [`spec/ai-events-v0.4.schema.json`](spec/ai-events-v0.4.schema.json); tracking plan: [`spec/rudderstack-catalog/`](spec/rudderstack-catalog).

## Configuration

`configure()` changes only the keys you pass; an invalid `eventRules`, `evaluator`, `azureDeploymentModels` or `redact` throws and changes nothing.

| Option                  | Default  | Meaning                                                                                                                                                                      |
| ----------------------- | -------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `analytics`             | none     | Default RudderStack client (anything with `track(message)`); a client passed to an interaction, context or wrapper wins; `null` clears it                                    |
| `prices`                | none     | `{ model: { inputPerMtok, outputPerMtok, ... } }` in USD per million tokens, merged into the registered prices (`registerPrice`, `clearPrices`)                              |
| `azureDeploymentModels` | none     | Azure OpenAI deployment name → base model, for [pricing](#cloud-model-ids-and-pricing) only; replaces the previous map                                                       |
| `captureContent`        | `false`  | Send prompt, answer and feedback text (masked); or per kind, see [Content capture](docs/configuration.md#content-capture)                                                    |
| `redact`                | `true`   | Masking: `true` (built-ins), `false` (off), or a `(text) => string` hook run after the built-ins                                                                             |
| `identityFromCookies`   | `true`   | Read identity from RudderStack JavaScript SDK cookies of a `request` / `cookies` input                                                                                       |
| `toolBreakdown`         | `false`  | Add `tool_breakdown` to `ai_response_received`                                                                                                                               |
| `emitLlmCalls`          | `false`  | Also send `ai_llm_response_received` per model call                                                                                                                          |
| `emitSpans`             | `false`  | Send provider wrapper chat spans and manual `span()` operations, independently of `emitLlmCalls`; see [tracing](docs/tracing.md#sdk-wrapper-and-manual-spans).               |
| `eventRules`            | none     | `{ tools: { name: rule } }`: declared tool events; replaces earlier rules; `null` clears them                                                                                |
| `classifier`            | none     | Intent classification: `{ client, model, intents, outcomes, intentSummary, timeoutMs }` or `{ classify, ... }`; `null`: off                                                  |
| `evaluator`             | none     | Your scoring function, run after each successful answer; `null`: off                                                                                                         |
| `serverFeedback`        | `true`   | `false`: `trackAction` sends nothing (the client app sends `ai_user_action`)                                                                                                 |
| `onError`               | none     | `(error, { kind, where }) => void` for failures the SDK contained; default: one `console.warn` per kind, never the error message                                             |
| `limits`                | see docs | Memory limits: `maxOpenInteractions` (10000), `interactionTtlMs` (1 h), `maxCallsPerInteraction` (1000), `maxMapEntries` (10000); see [Limits](docs/configuration.md#limits) |
| `flushOnExit`           | `true`   | Flush for at most 2 s on `beforeExit` when events were sent since the last flush                                                                                             |
| `sampleRates`           | none     | `{ event_name: rate }`: send that share of each event, keyed on `interaction_id`; kept events carry `sample_rate` ([Sampling](docs/configuration.md#sampling))               |

Per-interaction overrides, client precedence, cost rules, warehouse column types and the API reference: [docs/configuration.md](docs/configuration.md).

## Advanced: OpenTelemetry export

Three setups: product only (the default), traces only (your OpenTelemetry instrumentation and `registerTracing()`), or both (`configure({ emitSpans: true })`); see [choose a setup](docs/tracing.md#choose-a-setup). To send each AI span from your OpenTelemetry instrumentation to RudderStack as well, or to build product events from spans instead of wrapping clients, see [docs/tracing.md](docs/tracing.md). With `emitSpans` and the span processor together, each model call is still sent as one span. The span events join `ai_response_received` on `interaction_id`; `trace_id` is set from the spans only when you register the processor with `linkTraceId: true` ([the join](docs/tracing.md#the-join)).

## Checking a migration

When you move an app's own AI events to this SDK, record what the app sends and check it. In the harness or test that drives the app, make the recorder the app's own RudderStack client, wherever the app builds it and before `configure()` runs, so legacy calls are recorded too:

```ts
import { configure } from '@rudderstack/ai';
import { Recorder } from '@rudderstack/ai/testing';

// instead of new Analytics(writeKey, options): every track, identify, page, screen, group and alias
// call is appended to the file as one JSON line
const analytics = new Recorder('events.jsonl');
configure({ analytics });
```

The recorder creates the file in the current folder, where it's easy to commit by accident: record outside the repo (for example in a temp folder) or add the capture file to `.gitignore`.

Then drive the app and check the capture, or compare a capture with the AI events switched off (`before.jsonl`) with one switched on, for the PR description:

```sh
npx @rudderstack/ai check events.jsonl --expect-legacy chatTurnCompleted --feature support_bot --expect-joins
npx @rudderstack/ai what-changes before.jsonl after.jsonl
```

`check` validates every AI event against the spec schema this package emits and the client-event schema, and checks legacy events, client and server copies of each turn, identity, content capture and MCP events. Useful flags (`--help` lists them all; repeat list flags once per value):

| Flag                                                                                                                                  | Checks                                                                                                                                     |
| ------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------ |
| `--expect-legacy <event>` / `--absent <event>`                                                                                        | A legacy event is still sent / is no longer sent (its switch is off)                                                                       |
| `--no-ai-events`                                                                                                                      | Captured with the AI events switch off: no AI event may appear                                                                             |
| `--feature <value>`, `--surface <value>`, `--user-id <id>`, `--mcp-user-id <id>` or `--mcp-anonymous`                                 | Allowed `feature` and `surface` values, the `userId` on the user's turns and server feedback, the identity on every MCP event              |
| `--expect-joins`, `--client-surface <[feature:]surface>`, `--client-opt-out <copy>`, `--feedback-endpoint <[[feature:]surface:]type>` | Every browser copy joins its server event, feedback per action type and count (only for those surfaces; opted-out copies must not be sent) |
| `--failed-interaction <id>`                                                                                                           | A turn the app failed and caught reports the failure                                                                                       |
| `--capture-content`                                                                                                                   | The plan captures prompt and response text (else any text sent fails)                                                                      |

Exit code 0: pass, 1: a check failed, 2: bad usage or an unreadable file. `what-changes` prints an event table and a redacted before/after pair per changed event (IDs, emails and traits redacted; review the rest before sharing). Both commands work on any capture, with or without an agent skill; the Python (`python -m rudderstack.ai.check`) and Go (`aicheck`) SDKs ship the same command, which prints the same lines.

## Troubleshooting

| Symptom                                    | Cause and fix                                                                                                                                                                                |
| ------------------------------------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| No events, warning `no RudderStack client` | No client anywhere: call `configure({ analytics })`.                                                                                                                                         |
| Events missing from a Lambda or script     | The process exited before the client sent its batch: `await flush()`.                                                                                                                        |
| One answer split into many                 | Calls ran outside `aiInteraction`, a stream was read after it ended, or a LangChain handler is on the model constructor. Wrap each user turn; return or `bind` streams.                      |
| No `total_cost_usd`                        | The provider/gateway reported no cost and a model is not priced (see [Cost](docs/configuration.md#cost)), a call failed or was cancelled, or a streamed OpenAI-compatible call had no usage. |
| No `ai_interaction_classified`             | No classifier, an interaction the SDK opened itself, an answer that failed, or a classifier error (logged once).                                                                             |
| Cost column is an integer in the warehouse | The first loaded value was `0`: see [warehouse column types](docs/configuration.md#warehouse-column-types).                                                                                  |
| No `trace_id`                              | It is opt-in since 0.5.0: pass `traceId` / `setTraceId()`, or register the span processor with `linkTraceId: true`.                                                                          |
| Prompt event arrives late                  | It is held until the first model call starts, so it carries that call's integration; it keeps its original timestamp.                                                                        |
| Declared tool event without its properties | `properties()` threw, or its output took the event over the 30,000-byte budget (warning logged).                                                                                             |

Set `RUDDERSTACK_AI_DEBUG` to any non-empty value (read on every log call) to log everything tracking drops or ignores with `console.debug`, prefixed `[rudderstack-ai]`: errors by type only, never event payloads or captured text. Warnings (`console.warn`, same prefix) print without it, most once per process; an option value outside its list (a surface, confidence, status, pause or block reason, or action type) is named by its type only, never the value. Tracking never throws into your code: failures it contained go to `configure({ onError })` when set ([Errors](docs/configuration.md#errors)).

## Compatibility

| Package                                                                    | Supported                                                          | Tested in CI                               |
| -------------------------------------------------------------------------- | ------------------------------------------------------------------ | ------------------------------------------ |
| Node.js                                                                    | `>=24`                                                             | 24, 26                                     |
| `openai`                                                                   | `>=7.0.0 <8.0.0`                                                   | 7.0.0 and latest 7.x                       |
| `@anthropic-ai/sdk`                                                        | `>=0.100.0 <1.0.0`                                                 | 0.100.0 and latest                         |
| `@aws-sdk/client-bedrock-runtime`                                          | `>=3.779.0 <4.0.0`                                                 | 3.779.0 and latest 3.x                     |
| `@google/genai`                                                            | `>=2.0.0 <3.0.0`                                                   | 2.0.0 and latest 2.x                       |
| `ai` (Vercel AI SDK)                                                       | `>=5.0.0 <8.0.0`                                                   | 5.0.0, 6.0.0, 7.0.0 and the latest of each |
| `@langchain/core`                                                          | `>=1.2.14 <2.0.0`                                                  | 1.2.14 and latest 1.x                      |
| `@anthropic-ai/claude-agent-sdk`                                           | `>=0.3.142 <0.4.0`                                                 | 0.3.142 and latest 0.3.x                   |
| `@openai/agents`                                                           | `>=0.20.0 <0.21.0`                                                 | 0.20.0 and latest 0.20.x                   |
| `@modelcontextprotocol/sdk` (MCP servers)                                  | `>=1.31.0 <2.0.0`                                                  | 1.31.0 and latest 1.x                      |
| `@modelcontextprotocol/server` (MCP servers)                               | `>=2.0.0 <3.0.0`                                                   | 2.0.0 and latest 2.x                       |
| `@opentelemetry/api` (tracing)                                             | `^1.9.0`                                                           | 1.9.0 and latest 1.x                       |
| `@opentelemetry/sdk-trace-base`, `@opentelemetry/sdk-trace-node` (tracing) | `^2.0.0`                                                           | 2.0.0 and latest 2.x                       |
| `@ai-sdk/otel` (Vercel AI SDK tracing)                                     | `^1.0.0`                                                           | 1.0.0 and latest 1.x                       |
| `@rudderstack/rudder-sdk-node`                                             | `>=3.0.16` (optional peer; any client with `track(message)` works) | 3.0.16                                     |

The Python SDK, [`rudderstack-ai`](https://github.com/rudderlabs/ai-sdk-python), sends the same events: both run the shared fixtures in [`spec/fixtures/`](spec/fixtures).

## Upgrading to AI events spec v0.4

Events carry `specVersion` `0.4.0`. The server schema and conformance fixture are now `ai-events-v0.4.schema.json` and `conformance-v0.4.json`. The client schema remains `ai-client-events-v0.2.schema.json`, following the v0.3 release precedent. The migration checker accepts both 0.3.0 and 0.4.0 captures.

- **One-shot and client events (SDK-5989)**: opt into `oneShot` for interactions without a thread. Client events cover prompts, suggestions, feedback, exports, conversation and agent controls, limits and declared tools on web and mobile.
- **Server fields (SDK-5990)**: blocked answers, denied tools, confidence, credits, per-call timing and purpose, fallback and BYOK flags, agent versions, variants, MCP result sizes, compaction and `context_limit` errors.
- **Sampling (SDK-5992)**: `sampleRates` controls each event; kept events carry `sample_rate`. Events of one interaction share a stable draw. Answers are unsampled by default.
- **Pause/resume (SDK-5991)**: paused and final answer segments share an interaction ID, including after JSON restore. Final answers carry pause counts and total paused time. Optional `ai_task_started` fires once per new background run.

## Upgrading to 0.7.0

No API was removed.

- **RudderStack client**: install `@rudderstack/rudder-sdk-node` 3.0.16 or later before upgrading; npm reports `ERESOLVE` against an older one.
- **`app_error`**: an answer that fails in your own code after a successful model call has `error_type: app_error`, not `api_error`. An error from a model call, or one that carries a provider signal (HTTP status, provider error code or provider error class), keeps its type. Update queries that count `api_error` as all failures.
- **Usage on failed streams**: a streamed call that fails partway keeps the tokens it already reported and still counts in `llm_call_count` (unpriced). A Claude Agent SDK run that ends without a result counts the calls its assistant messages reported.

## Upgrading from 0.4.0 to 0.5.0

No API was removed. Events follow spec v0.3 (`context.wrapperLibrary.specVersion` `0.3.0`): that release used `ai-events-v0.3.schema.json` (previously `ai-events-v0.2.schema.json`) and `conformance-v0.3.json`; the current [schema](spec/ai-events-v0.4.schema.json) and [conformance fixture](spec/fixtures/conformance-v0.4.json) are v0.4. New fields are optional (`surface`, `attachment_count`, `attachment_types`, `pause_reason`, `service_tier`, `server_tool_call_count`, `server_tool_cost_usd`, `cache_write_1h_tokens`, `client_disconnected`, `trigger_event_id`), and so are the new events (`ai_interaction_scored`, the `mcp_*` events). What changes in your data:

- **`incomplete` status**: an answer whose last call was cut off at the output-token limit (`finish_reason` `length`, or Anthropic's and the Claude Agent SDK's `max_tokens`) is `response_status: incomplete` with `error_type: length`; a filtered one (`content_filter`, also the Vercel AI SDK's `content-filter`) is `error`. Both keep their cost. A run stopped at its turn or budget cap (Claude Agent SDK `max_turns`, `max_budget_usd`; OpenAI Agents SDK `MaxTurnsExceededError`, now `max_turns`) is `incomplete`, no longer `error`.
- **OpenAI Agents SDK token limit**: a run cut off at the output-token limit (Responses `incomplete` with `max_output_tokens`, Chat Completions `finish_reason: length`) is `incomplete` with `error_type: length`, and the call keeps its usage; before, a Chat Completions run reported `success` and a Responses run an `api_error` without the call.
- **`paused` answers** carry `pause_reason` (`other` when unknown; LangGraph `interrupt()` is `human_input`), and three more cases end `paused`: OpenAI Agents SDK `interruptions` and a Vercel AI SDK tool-approval request (`approval`), a Claude Agent SDK tool deferred by a hook (`deferred_tool`).
- **`trace_id` from spans is opt-in.** In 0.4.0 the tracing span processor set it automatically from the first span started inside the interaction; now `trace_id` is sent only when you pass one (`traceId`, `setTraceId()`) or register the processor with `linkTraceId: true` (`registerTracing({ linkTraceId: true })`, and likewise `createSpanProcessor` and the Vercel AI SDK variants). A value you pass always wins.
- **`rudderStackMcpToolMeta()`** sends `com.rudderstack/trace_id` when the interaction has a `trace_id`, and `traceparent` only with `linkTraceId: true` and an active span in that trace (before: `traceparent` whenever an OpenTelemetry span was active). By default neither is sent.
- **Google Gen AI provider labels**: `wrapGoogleGenAI` events send `provider` `gcp.gemini` (Gemini API) and `gcp.vertex_ai` (Vertex AI) instead of `google` and `google.vertex`, the labels every other integration already sent. Update queries and dashboards that filter on the old values.
- **Gemini API and Vertex AI prices are separate.** `google` stays an alias of `gcp.gemini` and `google.vertex` of `gcp.vertex_ai`, but a `google` price no longer prices Vertex AI calls: register it again with `provider: 'gcp.vertex_ai'` ([Cloud model IDs and pricing](#cloud-model-ids-and-pricing)).
- **Claude Agent SDK reasoning tokens**: `modelUsage` `thinkingTokens` is sent as `reasoning_tokens` / `total_reasoning_tokens` when the CLI records it (absent otherwise, never estimated).
- **LangChain with Gemini**: thinking tokens LangChain.js leaves out of `output_tokens` (but not out of `total_tokens`) are now counted as output and `reasoning_tokens`, and priced. Gemini finish reasons are mapped as for Google Gen AI: `MAX_TOKENS` is `length` (an `incomplete` answer), `SAFETY` and the other blocked reasons `content_filter` (an `error`); before, both answers were `success`.
- **Event size**: properties are kept within 30,000 bytes. An oversized event drops captured text, then `tool_breakdown` and `usage_breakdown` entries from the end (before: sent whole, and rejected by RudderStack over 32 KiB); a declared tool event drops its `properties()` output.
- **Declared tool event names** starting with `mcp_` are rejected, like `ai_`.
- **Classifier outcomes**: the default list adds `escalated` (`resolved`, `partial`, `unresolved`, `escalated`, `unsupported`, `unclear`).
- **`flush()`** waits at most 10 seconds for pending classifications, evaluations and all RudderStack clients together and resolves `false` when a client flush timed out, not only a classification.

## Upgrading from 0.2.0

No API was removed. Behaviour changes:

- Captured text (`captureContent: true`) is masked by default; `redact: false` restores 0.2.0 behaviour.
- A registered price matches the exact model or the model plus a version suffix (`gpt-4o` prices `gpt-4o-2024-08-06`), never another model of the family (`gpt-4o` no longer prices `gpt-4o-mini`): register each model you use.
- A provider stream returned from `aiInteraction` keeps the interaction open until it is read, instead of being cancelled.
- A missing RudderStack client or a throwing `track()` now logs one warning.
- Internals exported in 0.2.0 still work but are deprecated and will be removed in 1.0: `resolveInteractionForCall`, `isCaptureContentEnabled`, `Interaction.interactionId` / `bound` / `useAdapterAnalytics` / `noteOutcome` / `markFirstToken` / `setPrimaryModel` / `onBeforeEnd`, `normaliseUsage`, the `IntegrationPreset` type and the tracing helpers (`asCount`, `asString`, `spanToTrackMessage`, `summarizeGenAi`, the attribute-name constants, `VERCEL_AI_SDK_PRESET`, `summarizeVercelAISDK`, `vercelAISDKIdentity`).

## Known limitations

- OpenAI background responses (`background: true`, not streamed) pass through untracked: they are only queued, and polling with `responses.retrieve` is not intercepted. `Stream.tee()` bypasses tracking; a call consumed only through `.asResponse()` is not recorded.
- A cancelled stream from a provider that reports usage only at the end (OpenAI Chat Completions, the Vercel AI SDK) keeps 0 tokens.
- Claude Agent SDK call counts come from streamed assistant messages; a resumed run without `usageBaseline` can undercount subagent output tokens.
- Google Gen AI automatic function calling without streaming reports only the last request's usage, so the call is unpriced.
- MCP: only servers are tracked (not MCP clients; an agent's MCP calls are reported by its own integration), on `@modelcontextprotocol/sdk` 1.x and `@modelcontextprotocol/server` 2.x (2026-07-28 on 2.x only); `serveStdio` passes no auth info, so `identify` receives `undefined`; windows and counters are in memory per server name, per process ([details](docs/mcp.md#limits)).
- Not supported: embeddings (`embedContent` and other non-chat methods pass through untracked; spec v0.4 has no embedding event); Bedrock commands other than Converse and callback-style `send()`; legacy v1.1 (`RudderEncrypt:`) cookies; outbound `_meta` for hosted MCP tools (OpenAI `hostedMcpTool`, the Anthropic MCP connector), whose calls the provider makes.
- Node.js only: Mastra (a Node.js framework), the Google ADK TypeScript plugin (Python ADK uses its native OTel spans with `product_events` instead), the Vercel AI SDK integration (and with it the Vercel AI Gateway and the `@rudderstack/ai/tracing/vercel-ai-sdk` span processor), `withAiContext` for Fetch-style handlers. Python only: the LiteLLM SDK integration (Node.js covers LiteLLM through its proxy), `aflush()`, `propagate()` (Node.js carries context through `AsyncLocalStorage`), the Django and Flask middleware, MCP servers on the `mcp` package.

## Captured serializers

Captured content honors `toJSON(key)`, including class serializers, once per value in each report. A later report of the same object is serialized again. Call events, wrapper spans, tool events, sizes and rule-returned properties reuse detached output from that report. Raw bytes in the serializer output are stripped; text the serializer returns follows the existing masking and capture controls. Native buffers and byte views bypass app serializers, and serializers on `Object.prototype` are ignored. A serializer failure, including a throwing getter in its returned value or re-entry while it runs, produces JSON `null`; its fields are never walked, the event is still sent, and the failure never reaches the app. Non-nullable event fields such as `input_messages`, `output_text` and `output_tool_calls` are omitted when their root serializer fails. A failed custom-property root leaves the declared event intact. MCP results are captured only after a successful write; a failed write captures no result content or rule properties. Handler duration and completion timestamps are measured when the handler completes. Callbacks, rules and error classification keep their original inputs, as do request controls, application results and stream chunks. Pending tool calls keep the application's own argument objects until their result settles, so rules always receive them. Classifier/evaluator text follows the captured projection. Manual span attributes are captured at End; span context is captured at start even with content capture off. A serializer cannot pause or end its own interaction while capture runs. Known limit: a `toJSON` getter that ends its own interaction while the SDK reads the property is not guarded, and that call's report is lost.

App serializers that an app serializer calls itself are outside the SDK's serializer count. Each request captures its content when it is handed to the provider; response content is captured when the response arrives or the stream ends. Known limit: JSON restore drops deferred call content (a pre-existing gap tracked separately); in-process resume retains it. Pause snapshots omit call content and raw tool arguments/results; deferred rule outcomes contain only detached properties and sizes. OpenTelemetry JS accepts primitives and homogeneous primitive arrays, so its attribute/export paths retain base byte stripping without dispatching app serializers.

## Contributing

See [CONTRIBUTING.md](CONTRIBUTING.md) and [RELEASING.md](RELEASING.md). Report security issues as described in [SECURITY.md](SECURITY.md).

## License

[MIT](LICENSE.md)

Credits retries preserve the newest retained call usage and metadata when a hook re-enters and matches a twin. The published credits belong to that same usage and metadata. Snapshot outcome hints prefer canonical keys even when their value is null; legacy aliases are read only if the canonical key is absent.

Callbacks may re-enter tracking. Queued event delivery claims the event before invoking the client. A capture callback that enriches a twin invalidates its earlier credit price, so the published credits still match the final usage and metadata. Credits hooks must remain side-effect free and idempotent because pricing may retry.
