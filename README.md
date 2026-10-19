# @rudderstack/ai

Standard AI product events for Node.js backends. Each answer your AI feature gives becomes a small set of RudderStack track events (prompt, answer with totals, feedback), sent through the RudderStack Node.js client you already use and following the [AI events spec v0.3](spec/ai-events-v0.3.schema.json).

## How it fits

```
your app ─ provider wrapper / framework handler ─ aiInteraction() ─ your RudderStack client ─ RudderStack ─ warehouse, destinations
```

One answer is one `ai_response_received`, however many model calls it took, reported by provider wrappers and framework integrations, for product analytics: usage, cost, intent, outcome, feedback. This is not an observability tool: it complements Langfuse, LangSmith or your APM by putting AI usage next to the rest of your customer data. It is private by default: no prompt or answer text is sent unless you turn content capture on, and captured text is masked.

## Install

```sh
npm install --save-exact @rudderstack/ai @rudderstack/rudder-sdk-node
```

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

| Integration                                         | Import                             | Tracks                                                                |
| --------------------------------------------------- | ---------------------------------- | --------------------------------------------------------------------- |
| [OpenAI](#openai)                                   | `@rudderstack/ai/openai`           | Chat Completions, Responses, their helpers; streaming or not          |
| [OpenAI Agents SDK](#openai-agents-sdk)             | `@rudderstack/ai/openai-agents`    | Agent runs, model turns, tools and handoffs; streaming or not         |
| [Google Gen AI](docs/integrations.md#google-gen-ai) | `@rudderstack/ai/google-genai`     | Gemini API and Vertex generateContent, chats, tools, and streaming    |
| [Anthropic](#anthropic)                             | `@rudderstack/ai/anthropic`        | Messages (also Bedrock and Vertex clients), helpers, beta tool runner |
| [Amazon Bedrock](#amazon-bedrock)                   | `@rudderstack/ai/bedrock`          | Converse and ConverseStream, including tools and cache usage          |
| [Vercel AI SDK](#vercel-ai-sdk)                     | `@rudderstack/ai/vercel-ai-sdk`    | Every model call and tool-loop step of a wrapped model                |
| [LangChain and LangGraph](#langchain-and-langgraph) | `@rudderstack/ai/langchain`        | Every chat model call and tool run in a chain, agent or graph         |
| [Claude Agent SDK](#claude-agent-sdk)               | `@rudderstack/ai/claude-agent-sdk` | Each turn of `query()`, with the SDK's own cost                       |
| [MCP servers](#mcp-servers)                         | `@rudderstack/ai/mcp`              | Clients, tool calls, elicitations, resources and prompts of a server  |
| [Other frameworks](#other-frameworks)               | `@rudderstack/ai`                  | Calls you report with `interaction.recordCall()`                      |

Rules that apply to all of them, because breaking them produces wrong numbers:

- **One `aiInteraction` per user turn**, not per conversation or per process. Pass your chat or thread ID as `conversationId` so turns group into a conversation.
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

One run is one interaction (`trackedRunStreamed` for streamed runs): every model call with the agent that made it (`agent_name` in `usage_breakdown`), function and hosted tools, handoffs, agents used as tools, guardrail trips (`error_type: guardrail_trip`) and failures. A session's ID becomes `conversation_id`. Calls that `wrapOpenAI` also sees are counted once. See [docs/integrations.md](docs/integrations.md#openai-agents-sdk) for what needs Agents SDK tracing.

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

### Amazon Bedrock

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

Every step of the tool loop lands in the one answer. With Express, pass `interaction.bind(...)` the UI message stream before piping it. A client that disconnects mid-stream produces `response_status: cancelled`.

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
  { userId, conversationId: sessionId, usageBaseline: saved.baseline },
)) {
  if (message.type === 'result') saved.baseline = usageSnapshot(message); // store with the session
}
```

`trackedQuery` is a drop-in for `query()`. A session resumed or continued (`resume`, `continue`) in another process restores its cumulative usage, so store `usageSnapshot(result)` with the session ID and pass it as `usageBaseline` next turn; without it the turn reports its own tokens, priced with your registered prices, and no SDK cost. Turns it opens are not classified unless you pass `classify: true` or wrap the turn in `aiInteraction`.

Internal Claude CLI bookkeeping calls that appear only in `ResultMessage.modelUsage` are excluded when the tracked message stream proves no assistant response and no subagent used that model. A standalone `recordClaudeResult()` has no stream to distinguish them, so it maps every reported row.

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

`inputTokens` includes cached and cache-write tokens; see [`LlmCall`](docs/integrations.md#other-frameworks) for every field.

### Gateways and routers

- **OpenRouter**: `wrapOpenAI(new OpenAI({ baseURL: 'https://openrouter.ai/api/v1' }), { provider: 'openrouter' })`. Its `usage.cost` is the call's cost.
- **LiteLLM proxy**: `wrapOpenAI(new OpenAI({ baseURL: 'http://localhost:4000/v1' }), { provider: 'litellm' })`. The served deployment comes from the `x-litellm-model-name` header (the body's `model` is the alias you asked for), the cost from `x-litellm-response-cost`, or from `usage.cost` in a stream. Node.js reaches LiteLLM through its proxy only; the Python SDK also instruments the LiteLLM SDK.
- **Vercel AI Gateway** (Node.js only): `rudderstackMiddleware` on a `gateway(...)` model reads `providerMetadata.gateway`: `cost` is the call's cost and `routing.finalProvider` the provider that served it.

A gateway's call is reported under the served model's vendor (`openai/gpt-4o` → `openai`, full name in `model`). When a router or fallback served another model than the one asked for, `requested_model` (on `usage_breakdown` entries and `ai_llm_response_received`) holds the requested one; a dated version of the same model is not another model. Cost: the provider's or gateway's reported cost, then your registered price (which also matches the name after the vendor prefix: `gpt-4o` prices `openai/gpt-4o-2024-08-06`), otherwise none.

### Cloud model IDs and pricing

Register the base model once; cloud model IDs find it:

- Amazon Bedrock (provider `aws.bedrock`, from `wrapBedrock` or `wrapAnthropic(client, { provider: 'aws.bedrock' })`): `anthropic.claude-sonnet-4-5-20250929-v1:0`, inference profiles `us.`, `us-gov.`, `eu.`, `apac.`, `jp.`, `au.` and `global.` in front of it, and other vendors (`amazon.nova-pro-v1:0` → `nova-pro`). The profile, then the vendor prefix, is dropped; a price registered for the full ID still wins.
- Vertex AI: `claude-sonnet-4-5@20250929` → `claude-sonnet-4-5` (an `@revision` is a version suffix).
- Gemini: the Gemini API (`gcp.gemini`) and Vertex AI (`gcp.vertex_ai`) are priced separately, so register each provider you call. `google` and `google.vertex` are accepted aliases: a price for `google` prices `gcp.gemini` calls, one for `google.vertex` prices `gcp.vertex_ai` calls. A price with no provider prices every provider.
- Azure OpenAI deployment names are your own, so map them explicitly. Calls keep the deployment name; only the price lookup uses the base model.

```ts
const openai = wrapOpenAI(new AzureOpenAI({ deployment: 'support-prod' }), {
  provider: 'azure.ai.openai',
});
configure({ azureDeploymentModels: { 'support-prod': 'gpt-4o' } });
```

Never guessed: an Azure deployment without a mapping, a profile or vendor prefix on any provider but `aws.bedrock`, and another model of the family (`anthropic.claude-sonnet-4-5-mini-v1:0` is not `claude-sonnet-4-5`).

## Identity

Every event needs `userId` or `anonymousId`. Pass them to `aiInteraction`, or set them once per request with `aiContext({ userId, accountId, ... }, fn)`; nested contexts inherit. Runs with neither use `anonymousId: 'ai_system'`.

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

- **Events**: `mcp_client_seen` (once per client, OAuth client and user per 24 hours), `mcp_tool_called` (status, error type, duration, argument names, invalid arguments, retries, result size), `mcp_elicitation_completed`, `mcp_resource_read`, `mcp_prompt_used` and your declared tool events. Never arguments, results, resource contents, prompt text or elicitation answers.
- **Both SDK lines, both protocol revisions**: 1.x serves 2025-06-18 (client details from `initialize`, `Mcp-Session-Id` as `mcp_session_id`); 2.x serves 2025-06-18 and the stateless 2026-07-28 (client details from each request's `_meta`, elicitation by `input_required` and the client's retry). Same options and events on both. Transport (`stdio`, `streamable_http`, `sse`) is detected.
- **Joins**: `com.rudderstack/interaction_id` and the W3C `traceparent` (else `com.rudderstack/trace_id`) in a request's `_meta` become `interaction_id` and `trace_id`, so a call joins the agent's answer that made it. An OpenAI Agents SDK client sends them with `rudderStackMcpToolMeta()`: `trace_id` only when the interaction has one, `traceparent` only with `linkTraceId: true` ([details](docs/mcp.md#joining-the-calling-agent)).
- **Why it was called**: an optional `request_context` argument (`intent` from your list, `user_sentiment`) is added to each tool's schema and removed before the tool runs; `requestContext: false` turns it off.
- **State is in memory, per server name, per process**: the `mcp_client_seen` window and the call counters survive servers rebuilt per request; give each distinct server a unique name. Replicas and restarts each emit their own `mcp_client_seen` and restart their counters.
- **Opt-in**: `capabilityRequests` adds a `request_capability` tool for unmet demand (`mcp_capability_requested`); `mcpEvents: true` enables the experimental MCP Events helpers.

Options, every event and both protocol revisions: [docs/mcp.md](docs/mcp.md). Runnable servers over stdio and Streamable HTTP: [`examples/mcp-server`](examples/mcp-server) (`McpServer`), [`examples/mcp-server-lowlevel`](examples/mcp-server-lowlevel) (low-level `Server`) and [`examples/mcp-server-v2`](examples/mcp-server-v2) (SDK 2.x, both protocol revisions); an agent joined to its server: [`examples/openai-agents-mcp`](examples/openai-agents-mcp).

## Product signals

### Feedback

`trackAction({ userId, interactionId, conversationId, actionType, actionDetails })` sends `ai_user_action` ([quick start](#quick-start)). `actionType` is one of `feedback_given`, `feedback_retracted`, `copied_response`, `shared`, `reported`, `regenerated`, `accepted`, `rejected`, `edited` (the user kept, discarded or changed an AI suggestion or artifact) and `clicked_through` (with `card_kind` and `target_type` in `actionDetails`). Send `feedback_retracted` with the same `feedback_type` when a user takes feedback back: the latest event per `interaction_id` is the final state. `interactionId` and `conversationId` are required (else the event is dropped with a warning); `action_details.feedback_text` is content, sent only with content capture on. When the browser sends its own copy of these events (`source: "client"`), `configure({ serverFeedback: false })` turns the server copy off; see [browser client events](docs/client-events.md).

### Scores

`trackScore({ interactionId, conversationId, evaluationName, scoreValue, scoreLabel, evaluator })` sends `ai_interaction_scored` for a score from elsewhere (a human review, an offline judge); `evaluator` is `model`, `code` or `human`. To score every successful answer as it happens, pass your own function: `configure({ evaluator: async (turn) => ({ evaluationName: 'groundedness', scoreValue, evaluator: 'model' }) })`. It runs after the answer is out and never blocks it. Details: [docs/events.md](docs/events.md#ai_interaction_scored).

### Intent classification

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

Calls outside any interaction, and interactions an integration opened on its own (a LangChain run or `trackedQuery` turn outside `aiInteraction`), are never classified: wrap the request in `aiInteraction` to get labels, or pass `classify: true` to `trackedQuery`. `aiInteraction({ classify: false })` skips one. `intent` is `other` and `outcome` is `unclear` when the label is not in your lists, so both values are always possible, even with your own `intents` and `outcomes`. An interaction with neither prompt nor answer text is skipped with a warning: classification needs prompt or answer text (`promptText`, or `captureContent` for the answer). Input, limits, cost and privacy: [docs/events.md](docs/events.md#ai_interaction_classified).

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

Each call sends one track event with `tool_name`, `tool_call_id`, `tool_status`, the interaction's IDs and whatever `properties()` returns; tool arguments and results are never sent otherwise. Names starting with `ai_` or `mcp_` are reserved. Details: [docs/events.md](docs/events.md#declared-tool-events).

### Tool breakdown

`configure({ toolBreakdown: true })` adds multi-agent-safe `tool_breakdown` entries to `ai_response_received`: agent and MCP identity, call/error counts by fixed category, and partial/max measured durations where observable. Nested tool durations are inclusive ([details](docs/events.md#tool-breakdown)).

### Multi-agent

`usage_breakdown` has one entry per agent, provider and model, and `tool_breakdown` one per agent, MCP server, tool and parent tool, so the same model or tool used by several agents stays apart. Agents are named by:

- LangChain.js / LangGraph.js: `agent_name` / `lc_agent_name` run metadata (Deep Agents subagents set it), an `agent:<name>` tag, the parent run's agent, the handler's `agentName`, else the root run's name (a LangGraph graph or Deep Agents agent). A tool run inside another tool run (a Deep Agents subagent inside `task`) has that tool as `parent_tool` in `tool_breakdown`.
- Claude Agent SDK: a subagent's calls and tools take the `subagent_type` of the `Task` / `Agent` call that launched it, and its tools carry that call's name as `parent_tool`; main-loop calls have no `agent_name`. Each model's tokens and cost still add up to the SDK's `modelUsage`: a subagent's answer, which is not streamed, counts from its tool result's usage; when the streamed messages still fall short, the main loop keeps the result's own usage and the subagents share the rest, and a model's cost is split between its agents by Claude's price ratios.
- Vercel AI SDK middleware, `recordCall` and `recordToolCall`: the `agentName` you pass.

Every `usage_breakdown` entry has `cache_write_tokens` (summed in `total_cache_write_tokens`) and `error_count` (failed calls, retries included). Nested `aiTask`s report separately; roll a run tree up by `parent_interaction_id` ([query](docs/events.md#nested-task-rollups)).

## Privacy

Sent by default: IDs, models, token counts, latency, cost, status, tool names. Never sent by default: prompt, answer and feedback text, tool arguments and results, traits.

`configure({ captureContent: true })` (or per interaction) adds `prompt_text` (from `promptText`), `response_text` and `action_details.feedback_text`. Captured text, and the classifier's `intent_summary` are masked before they leave the process:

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
- `redact: false` turns masking off; `redact: true` restores the built-ins only. Both SDKs share the patterns ([`spec/fixtures/redaction-v0.1.json`](spec/fixtures/redaction-v0.1.json)).
- Keep personal data in RudderStack `identify` calls, not in AI events: the `userId` on every event joins it to that profile.

## Serverless and workers

The RudderStack client batches in the background. Before a script, queue worker or serverless handler exits:

```ts
const done = await flush(); // false if a classification or a client flush did not finish in time
```

`flush()` waits for pending classifications (bounded by the classifier timeout), then flushes every RudderStack client the SDK has used: `configure()`'s and those given to interactions, contexts, wrappers and handlers. It waits at most 10 seconds for the clients, so a data plane that never answers cannot hang the handler. A top-level `aiTask` does it for you, with the same limit.

## Events

| Event                       | When                                                                        |
| --------------------------- | --------------------------------------------------------------------------- |
| `ai_user_prompt_created`    | A user-triggered interaction starts (sent when its first model call starts) |
| `ai_response_received`      | The interaction ends: status, models, tokens, cost, latency, tool counts    |
| `ai_user_action`            | `trackAction`: feedback, copy, share, report, regenerate                    |
| `ai_interaction_classified` | After a classified answer, with `intent` and `outcome`                      |
| `ai_interaction_scored`     | One per score: from your `evaluator`, or `trackScore`                       |
| `ai_llm_response_received`  | One per model call, only with `emitLlmCalls: true`                          |
| Your declared tool events   | One per call of a tool listed in `eventRules`                               |

Sample payloads, every property, error types and `context.wrapperLibrary`: [docs/events.md](docs/events.md). Schema: [`spec/ai-events-v0.3.schema.json`](spec/ai-events-v0.3.schema.json); tracking plan: [`spec/rudderstack-catalog/`](spec/rudderstack-catalog).

## Configuration

`configure()` changes only the keys you pass.

| Option                  | Default | Meaning                                                                                      |
| ----------------------- | ------- | -------------------------------------------------------------------------------------------- |
| `analytics`             | none    | Default RudderStack client (anything with `track(message)`)                                  |
| `prices`                | none    | Model prices in USD per million tokens; no prices ship with the package                      |
| `azureDeploymentModels` | none    | Azure OpenAI deployment name → base model, for [pricing](#cloud-model-ids-and-pricing) only  |
| `captureContent`        | `false` | Send prompt, answer and feedback text (masked)                                               |
| `redact`                | `true`  | Masking: `true`, `false`, or a `(text) => string` hook run after the built-ins               |
| `identityFromCookies`   | `true`  | Read identity from RudderStack JavaScript SDK cookies of a `request` / `cookies` input       |
| `toolBreakdown`         | `false` | Add `tool_breakdown` to `ai_response_received`                                               |
| `emitLlmCalls`          | `false` | Also send `ai_llm_response_received` per model call                                          |
| `eventRules`            | none    | Declared tool events                                                                         |
| `classifier`            | none    | Intent classification: `{ client, model, intents, ... }` or `{ classify, ... }`; `null`: off |
| `evaluator`             | none    | Your scoring function, run after each successful answer; `null`: off                         |
| `serverFeedback`        | `true`  | `false`: `trackAction` sends nothing (the browser sends `ai_user_action`)                    |

Per-interaction overrides, client precedence, cost rules, warehouse column types and the API reference: [docs/configuration.md](docs/configuration.md).

## Advanced: OpenTelemetry export

To send each AI span from your OpenTelemetry instrumentation to RudderStack as well, or to build product events from spans instead of wrapping clients, see [docs/tracing.md](docs/tracing.md). The span events join `ai_response_received` on `interaction_id`; `trace_id` is set from the spans only when you register the processor with `linkTraceId: true` ([the join](docs/tracing.md#the-join)).

## Troubleshooting

| Symptom                                    | Cause and fix                                                                                                                                                                                |
| ------------------------------------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| No events, warning `no RudderStack client` | No client anywhere: call `configure({ analytics })`.                                                                                                                                         |
| Events missing from a Lambda or script     | The process exited before the client sent its batch: `await flush()`.                                                                                                                        |
| One answer split into many                 | Calls ran outside `aiInteraction`, a stream was read after it ended, or a LangChain handler is on the model constructor. Wrap each user turn; return or `bind` streams.                      |
| No `total_cost_usd`                        | The provider/gateway reported no cost and a model is not priced (see [Cost](docs/configuration.md#cost)), a call failed or was cancelled, or a streamed OpenAI-compatible call had no usage. |
| No `ai_interaction_classified`             | No classifier, an interaction the SDK opened itself, an answer that failed, or a classifier error (logged once).                                                                             |
| Cost column is an integer in the warehouse | The first loaded value was `0`: see [warehouse column types](docs/configuration.md#warehouse-column-types).                                                                                  |

Set `RUDDERSTACK_AI_DEBUG=1` (any non-empty value turns it on; it is read on every log call) to log everything tracking drops or ignores with `console.debug`, prefixed `[rudderstack-ai]`: errors by type only, never event payloads or captured text. Warnings (`console.warn`, same prefix) are logged once each without it. Tracking never throws into your code.

## Compatibility

| Package                                                                    | Supported                         | Tested in CI                               |
| -------------------------------------------------------------------------- | --------------------------------- | ------------------------------------------ |
| Node.js                                                                    | `>=24`                            | 24, 26                                     |
| `openai`                                                                   | `>=7.0.0 <8.0.0`                  | 7.0.0 and latest 7.x                       |
| `@anthropic-ai/sdk`                                                        | `>=0.100.0 <1.0.0`                | 0.100.0 and latest                         |
| `@aws-sdk/client-bedrock-runtime`                                          | `>=3.779.0 <4.0.0`                | 3.779.0 and latest 3.x                     |
| `@google/genai`                                                            | `>=2.0.0 <3.0.0`                  | 2.0.0 and latest 2.x                       |
| `ai` (Vercel AI SDK)                                                       | `>=5.0.0 <8.0.0`                  | 5.0.0, 6.0.0, 7.0.0 and the latest of each |
| `@langchain/core`                                                          | `>=1.2.14 <2.0.0`                 | 1.2.14 and latest 1.x                      |
| `@anthropic-ai/claude-agent-sdk`                                           | `>=0.3.142 <0.4.0`                | 0.3.142 and latest 0.3.x                   |
| `@openai/agents`                                                           | `>=0.20.0 <0.21.0`                | 0.20.0 and latest 0.20.x                   |
| `@modelcontextprotocol/sdk` (MCP servers)                                  | `>=1.31.0 <2.0.0`                 | 1.31.0 and latest 1.x                      |
| `@modelcontextprotocol/server` (MCP servers)                               | `>=2.0.0 <3.0.0`                  | 2.0.0 and latest 2.x                       |
| `@opentelemetry/api` (tracing)                                             | `^1.9.0`                          | 1.9.0 and latest 1.x                       |
| `@opentelemetry/sdk-trace-base`, `@opentelemetry/sdk-trace-node` (tracing) | `^2.0.0`                          | 2.0.0 and latest 2.x                       |
| `@ai-sdk/otel` (Vercel AI SDK tracing)                                     | `^1.0.0`                          | 1.0.0 and latest 1.x                       |
| `@rudderstack/rudder-sdk-node`                                             | any version with `track(message)` | 3.x                                        |

The Python SDK, [`rudderstack-ai`](https://github.com/rudderlabs/ai-sdk-python), sends the same events: both run the shared fixtures in [`spec/fixtures/`](spec/fixtures).

## Upgrading from 0.4.0 to 0.5.0

Events follow spec v0.3 (`context.wrapperLibrary.specVersion` `0.3.0`); every new field is optional. Behaviour changes:

- An answer whose last call was cut off at the output-token limit (`finish_reason` `length`, or Anthropic's and the Claude Agent SDK's `max_tokens`) is `response_status: incomplete` with `error_type: length`; a filtered one (`content_filter`) is `error`. A run stopped at its turn or budget cap is `incomplete` (`max_turns`, `max_budget_usd`), no longer `error`.
- `paused` answers carry `pause_reason`.
- `trace_id` from spans is opt-in. In 0.4.0 the tracing span processor set it automatically from the first span started inside the interaction; now `trace_id` is sent only when you pass one (`traceId`, `setTraceId()`) or register the processor with `linkTraceId: true` (`registerTracing({ linkTraceId: true })`, and likewise `createSpanProcessor` and the Vercel AI SDK variants). A value you pass always wins.
- Declared tool event names starting with `mcp_` are rejected, like `ai_`.
- `wrapGoogleGenAI` events now send `provider` `gcp.gemini` (Gemini API) and `gcp.vertex_ai` (Vertex AI) instead of `google` and `google.vertex`, the labels every other integration already sent. Update queries and dashboards that filter on the old values; prices registered under `google` / `google.vertex` still apply.
- Gemini API and Vertex AI prices are now separate. If your Vertex AI calls relied on a price registered for `google`, also register it with `provider: 'gcp.vertex_ai'` ([Cloud model IDs and pricing](#cloud-model-ids-and-pricing)).
- OpenAI Agents SDK: a run cut off at the output-token limit (Responses `incomplete` with `max_output_tokens`, Chat Completions `finish_reason: length`) is `response_status: incomplete` with `error_type: length`, and the call keeps its usage; before, a Chat Completions run reported `success` and a Responses run an `api_error` without the call.
- `rudderStackMcpToolMeta()` sends `com.rudderstack/trace_id` when the interaction has a `trace_id`, and `traceparent` only with `linkTraceId: true` (before: whenever an OpenTelemetry span was active).
- A declared tool event whose `properties()` output takes it over the 30,000-byte budget is sent without that output.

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
- Mastra is not covered. MCP: only servers are tracked (not MCP clients), on `@modelcontextprotocol/sdk` 1.x and `@modelcontextprotocol/server` 2.x (2026-07-28 on 2.x only); windows and counters are in memory per server name, per process ([details](docs/mcp.md#limits)).
- Node only: the Vercel AI SDK integration (and with it the Vercel AI Gateway) and `withAiContext`. Python only: the LiteLLM SDK integration (Node.js covers LiteLLM through its proxy), `aflush()`, the Django and Flask middleware.

## Contributing

See [CONTRIBUTING.md](CONTRIBUTING.md) and [RELEASING.md](RELEASING.md). Report security issues as described in [SECURITY.md](SECURITY.md).

## License

[MIT](LICENSE.md)
