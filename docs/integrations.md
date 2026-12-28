# Integrations

Setup, options and edge cases per integration. See [Interactions](#interactions) for the shared lifecycle rules.

- [Interactions](#interactions)
- [OpenAI](#openai)
- [OpenAI Agents SDK](#openai-agents-sdk)
- [Anthropic](#anthropic)
- [Amazon Bedrock](#amazon-bedrock)
- [Google Gen AI](#google-gen-ai)
- [Vercel AI SDK](integrations.md#vercel-ai-sdk)
- [LangChain and LangGraph](#langchain-and-langgraph)
- [Mastra](#mastra)
- [Google ADK](#google-adk)
- [Claude Agent SDK](#claude-agent-sdk)
- [Request middleware](#request-middleware)
- [Tracing only](#tracing-only)
- [Tool output failures](#tool-output-failures)
- [Using Composio](#using-composio)
- [Other frameworks](#other-frameworks)

## Interactions

Embeddings are unsupported. `embedContent` and other non-chat methods pass through untracked; spec v0.4 has no embedding event.

When a model request forces exactly one named tool, matching response calls without a tool result returned before the final End count as structured output, not tool calls: they are excluded from `tool_call_count`, `tool_breakdown` and unknown-outcome declared tool events; model calls and tokens still count. This covers OpenAI Chat and Responses named function choices, Anthropic named tool choices, Bedrock Converse named tool choices, Gemini `ANY` with one allowed function name, and Vercel middleware's named tool choice, without library markers. A tool result or an already emitted tool event keeps the call real. Pause does not exclude candidates: their pending state survives JSON snapshots, and a result after resume keeps them real. Native OpenAI `response_format` / `json_schema` has no tool calls and is unchanged. Model spans apply the same rule when `gen_ai.request.tool_choice`, `gen_ai.request.toolChoice`, `ai.prompt.toolChoice` or JSON `llm.invocation_parameters` exposes the choice and message attributes expose tool identities; later input tool results or execution spans keep the tool real. Spans without that request choice retain existing accounting. Each exclusion logs the name, call ID and `structured output: forced tool with no result` through `RUDDERSTACK_AI_DEBUG`; the recording-based check command has no exclusion-reason field, so the debug log is the inspection path.

An interaction is one user-visible answer: one `ai_user_prompt_created` for a user turn unless disabled, and `ai_response_received` for each paused or final segment, however many model calls, tools or agents it took.

```ts
import { aiInteraction } from '@rudderstack/ai';

const interactionId = await aiInteraction(
  {
    userId,
    conversationId,
    feature: 'support_bot',
    intent: 'refund_request', // when known up front
    inputMethod: 'text',
    promptText: question, // sent only with content capture on
  },
  async (interaction) => {
    // ...model calls through any integration...
    interaction.setIntent('refund_request'); // before the first model call: lands on both events
    interaction.setOutcome('resolved'); // any time before the end
    interaction.setTraceId(traceId); // link to Langfuse, LangSmith or OpenTelemetry
    return interaction.id; // give it to your client for feedback events
  },
);
```

- **Status: the last call decides.** If the final model call failed, `ai_response_received` has `response_status: error` (or `timeout` / `cancelled`) and that call's `error_type`, even after earlier successful calls and even when your code caught the error. A failed call followed by a successful retry is a success. An error thrown out of `aiInteraction` always fails the answer.
- **Cut off or filtered.** When the last call's `finish_reason` is `length` (or `max_tokens`, Anthropic's term), the answer is `response_status: incomplete` with `error_type: length`; at `content_filter` it is `error` with `error_type: content_filter`. The call keeps its tokens and cost. The rule reads the recorded `finish_reason`, so it applies to `recordCall` too; each integration below says how it maps its provider's values.
- **`primary_model`** names the last successful call (else the last attempted one).
- **The prompt event** is held until the first model call starts (it carries the integration's name), with its original timestamp. An intent set before that lands on both events; later, only on `ai_response_received`.
- **Streams.** Returning a `Response` with a body, a `ReadableStream`, an async generator, or a provider SDK stream (`openai.chat.completions.create({ stream: true })`, `anthropic.messages.stream()`) keeps the interaction open until the stream ends; provider streams are returned as is, still yours to read. Anything consumed after the callback returned in another way needs `interaction.bind(stream)`. A provider stream you stop reading early (`break`, an abort, or still open when the interaction ends) is recorded as a cancelled call with the tokens seen so far, unpriced; the SDK never closes your stream. See [OpenAI cancellation and usage](#openai) for streams that report usage only at the end.
- **Calls outside an interaction** each send their own `ai_response_received` (`trigger: system` unless the context has an identity). A call that runs after its interaction ended logs a warning and becomes a separate answer whose `parent_interaction_id` is the ended one. Neither is classified.
- **Manual control**: `const interaction = startInteraction(options)`, then `interaction.run(fn)` (any number of times) and `interaction.end({ status?, errorType?, responseText?, extraProperties? })`. An invalid `status` logs a warning and the status is derived from the calls.
- **Explicit IDs where context is lost**: `joinInteraction({ interactionId, parentSpanId? }, fn)` runs `fn` in the interaction open in this process under that ID, for code that runs outside its async context (a callback library, an in-process job queue). Wrapper calls, `span()` and integrations in `fn` report into it, and it wins over any current interaction. A framework run (LangChain, OpenAI Agents) started in `fn` counts for the joined interaction even when its parent run belongs to another one, and only there; its span keeps its framework parent and trace. Work of an OpenAI Agents run that is already tracked (its own model calls, agents used as tools, and the provider calls its model execution makes through wrapped clients or that are seen as OpenTelemetry model-call spans) keeps counting for that run, under its client and `captureContent`; a provider call or a plain Agents run (`run()`, an untracked `Runner`) your own code starts in a tool or guardrail is not the run's, so inside `joinInteraction` it belongs to the joined interaction, under that interaction's client and `captureContent`, with its spans; an interaction your code activates inside that run (`aiInteraction`, `aiTask`, `interaction.run`), with or without a join around it, owns the work started in it, under its own `captureContent`, and a join inside that one wins over it. Either way each provider call is recorded once, by its owner, never by both the wrapper (or span processor) and the Agents integration. With `emitSpans`, `parentSpanId` (a `span()` handle's `spanId`, even of a span that already ended) parents the SDK spans started directly in `fn`, in the interaction's trace, ahead of the current SDK or OpenTelemetry parent. An unknown, paused or ended ID, or a malformed `parentSpanId`, logs a rate-limited console warning (a usage problem, so not `onError`, which reports SDK failures); `fn` then runs in the current context (or without the parent). It never throws, and `fn`'s result and errors pass through unchanged. `parentSpanId` is ignored with spans off. An interaction started by another, older copy of `@rudderstack/ai` loaded in the same process (one without `joinInteraction`) is joined through that copy's own `interaction.run`; if that copy offers no way to join it (or to parent spans), the same rate-limited warning applies and `fn` runs in the current context (or without the parent).
- **Per-interaction overrides**: `analytics`, `captureContent`, `toolBreakdown`, `classify`, `identityFromCookies`, `context` (merged into every event's context).
- **Failure isolation**: see [Errors](configuration.md#errors).

For accurate counts:

- **One `aiInteraction` per user turn**, not per conversation or per process. See [interaction options](configuration.md#interaction-options) for conversation IDs and `oneShot`.
- **Resending the history each turn is fine** (`useChat`, a LangGraph checkpointer, your own message array): each turn reports only the calls it made, and the resent messages count as that call's input tokens, as the provider bills them.
- **One integration per call path**: a call reported twice with the same provider response ID counts once, but do not stack a LangChain handler on a wrapped client on purpose.
- **Serverless and workers**: `await flush()` before the handler returns ([details](configuration.md#flush-and-shutdown)).

## OpenAI

```ts
import OpenAI from 'openai';
import { wrapOpenAI } from '@rudderstack/ai/openai';

const openai = wrapOpenAI(new OpenAI(), { analytics, provider: 'openai', streamUsage: true });
```

Tracks `chat.completions.create`, `responses.create` and `beta.responses.create` (`openai` 6.46.0 and later), streaming or not, the helpers built on them (`chat.completions.parse()`, `.stream()`, `.runTools()`, `responses.parse()`, `.stream()`), and clients made with `.withOptions()`. `.withResponse()` keeps working. `wrapped.unwrapped` returns the original client. Peer: see [Compatibility](#compatibility).

| Option        | Default                   | Meaning                                                                                                          |
| ------------- | ------------------------- | ---------------------------------------------------------------------------------------------------------------- |
| `analytics`   | none                      | Client for calls when no interaction or context names one                                                        |
| `provider`    | `openai`                  | Provider label for compatible endpoints (`openrouter`, `litellm`, `azure.ai.openai`, `vllm`, ...)                |
| `streamUsage` | every host, with fallback | Add `stream_options.include_usage` to streamed Chat Completions (the extra usage chunk is hidden from your code) |

- By default `stream_options` is sent to every host. A request the endpoint rejects (HTTP 400 or 422 naming the parameter, or with no error code) is sent once more as you wrote it, so a working call never breaks; once a host names the parameter, that client and its `withOptions()` copies stop adding it there. Other rejections (a content filter, a prompt too long) are not resent. `streamUsage: true` always adds it (no resend); `false` never does. Without usage, a streamed call has no tokens and no cost.
- `finish_reason` uses Chat Completions' terms on both APIs: a Responses output with only tool calls is `tool_calls`, `incomplete` at `max_output_tokens` is `length`, and a refusal (`message.refusal`, a Responses `refusal` part) is `refusal`; a streamed Chat Completions refusal keeps the wire's `stop`; Responses `incomplete` for `content_filter` is `content_filter`. When the answer's last call finished at `length` the answer is `response_status: incomplete` with `error_type: length`, and at `content_filter` it is `error` with `error_type: content_filter`, streamed or not, `parse()` or not; the call keeps its tokens and cost. A refusal is visible through `finish_reason` only and stays `success`.
- A cancelled OpenAI Chat Completions stream, which reports usage only at the end, keeps 0 tokens if stopped before its final usage chunk.
- `service_tier` (Chat Completions and Responses) is sent as `service_tier`. Responses `web_search_call`, `file_search_call`, `code_interpreter_call` and `image_generation_call` items count as server tool calls by kind; function, custom, MCP and computer calls do not. Calls of the Responses `mcp` tool get no RudderStack `_meta` keys ([MCP joins](mcp.md#joining-the-calling-agent)): OpenAI's servers make them, not this process.
- In a chat app the Responses API's `previous_response_id` keeps history on OpenAI's side; nothing changes for tracking.
  See [Gateways and routers](integrations.md#gateways-and-routers).
- Not tracked: non-streamed `background: true` responses (only queued; they pass through, and polling is not intercepted), `Stream.tee()`, and a call consumed only through `.asResponse()`. OpenAI tool results carry no error flag, so `tool_breakdown` has no `error_count` for OpenAI.

## OpenAI Agents SDK

```ts
import { Runner } from '@openai/agents';
import { trackedRun, trackedRunStreamed } from '@rudderstack/ai/openai-agents';

const runner = new Runner();
const result = await trackedRun(
  runner,
  triageAgent,
  question,
  { session },
  {
    userId,
    feature: 'support_agent',
  },
);

const stream = await trackedRunStreamed(runner, triageAgent, question, {}, { userId });
for await (const event of stream) render(event);
```

`trackedRun(runner, agent, input, runOptions?, tracking?)` runs `runner.run` and reports the whole run, across handoffs, as one interaction; inside `aiInteraction` (or with `tracking.interaction`) it reports into that one instead. `trackedRunStreamed` does the same for `runner.run(..., { stream: true })`. If tracking cannot start, the run goes untracked with a warning. Peer: `@openai/agents` (see [Compatibility](#compatibility)).

Models resolved by a custom provider whose class cannot be observed (for example, a plain-object provider) are first seen when called, so their calls are counted. An `aisdk()` model behind such a provider may be counted from both its response and its span.

| `tracking` option | Default            | Meaning                                                                      |
| ----------------- | ------------------ | ---------------------------------------------------------------------------- |
| `analytics`       | none               | Client for runs when no interaction or context names one                     |
| `interaction`     | the active one     | Report into this interaction                                                 |
| `emitPrompt`      | `true`             | Send `ai_user_prompt_created` for interactions the helpers open              |
| `provider`        | `openai`           | Label for every model call, for OpenAI-compatible endpoints                  |
| `classify`        | `false`            | Classify interactions the helpers open                                       |
| `promptText`      | the `input` string | Prompt text (sent only with content capture on)                              |
| other             | -                  | Every `startInteraction` option (`userId`, `conversationId`, `feature`, ...) |

- **Model calls:** each model response is one call, attributed to the agent that made it (`agent_name` in `usage_breakdown`), with the agent's configured model name (the runner's when the agent names none; the provider's when the model is an object), input, output, reasoning (when the provider reports them) and cached tokens, and `finish_reason: stop` for a completed response. A response that `wrapOpenAI` already recorded (the same provider response ID) is counted once and gains the agent name; that holds inside `joinInteraction` too, where a wrapped call made by the run's own model counts for the run. A call made under an interaction your code activates inside the run (in your own `Model`, a tool or a guardrail) counts only for that interaction, and a failed call a wrapped client recorded is not counted again from its span.
- **Tools:** every tool the model requested is a tool call: function tools, hosted tools (`web_search`) and handoffs (`transfer_to_<agent>`). A local function tool also reports its duration and outcome; the Agents SDK's default failure output ("An error occurred while running the tool.") counts as a failure. Hosted tools and handoffs have no known outcome.
- **Agents used as tools:** the nested run's model calls are recorded from Agents SDK trace spans and attributed to the nested agent, with the model name the provider reported. This needs Agents SDK tracing (on by default; `tracingDisabled` or `OPENAI_AGENTS_DISABLE_TRACING` turn it off, and then only the top-level calls are counted). The nested run's own tools are not tracked. A nested run started under an interaction your code activates inside the tracked run (`aiInteraction`, `aiTask` or `interaction.run` in a tool or guardrail, with or without `joinInteraction` around it), or a plain run your code starts inside `joinInteraction` there, counts for that interaction instead, under its `captureContent`, and with `emitSpans` its spans report there. The helpers register a process-wide trace processor once and leave exporters alone; if you replace processors with `setTraceProcessors`, include `registerOpenAIAgentsTracing()`'s processor.
- **Failures:** a guardrail tripwire ends the run with `response_status: error` and `error_type: guardrail_trip`; `MaxTurnsExceededError` with `response_status: incomplete` and `error_type: max_turns`. A response cut off at the token limit (Responses `incomplete` at `max_output_tokens`, on which the Agents SDK raises `ModelBehaviorError`; Chat Completions `finish_reason: length`) is a call with `finish_reason: length` that keeps its usage, and the run ends `response_status: incomplete` with `error_type: length`. Recognising the raised case reads the response from Agents SDK trace spans, so it needs tracing on. A provider error fails the call in flight (attributed to the running agent) and the run; calls before it keep their usage (with tracing off, only when the Agents SDK raised the error). From 0.22, a Chat Completions stream from `api.openai.com` that ends without a `finish_reason` raises `ModelBehaviorError`: the call fails with `error_type: api_error` and keeps the usage it reported, and the run ends `response_status: error` with `error_type: api_error`. A `wrapOpenAI` client has already recorded that call as the stream ended, so its event keeps the usage but has no `error_type`.
- **Per-call content:** with `emitLlmCalls` and `captureContent`, a call's `input_messages` come from the model span, which carries the request only while Agents SDK sensitive trace data is on (the default); the Python SDK reads it from its `on_llm_start` hook and so also has it with sensitive data off. The JS Agents SDK has no model-call start hook to match (`agent_start` fires per agent turn, before the input filter, and the app must attach it to the runner), so with sensitive data off only `call_index`, `output_text` and `output_tool_calls` are sent.
- **Approvals:** a run that stops with `interruptions` (a tool with `needsApproval`) ends the answer `paused` with `pause_reason: approval`; resume it from `result.state` as a new run.
- **Billing fields:** each model response's `service_tier` and Responses hosted tools billed per call (`web_search`, `file_search`, `code_interpreter`, `image_generation`) are sent as `service_tier` and server tool calls.
- **MCP:** pass `toolMetaResolver: rudderStackMcpToolMeta()` to `MCPServerStdio`, `MCPServerStreamableHttp` or `MCPServerSSE` to add `com.rudderstack/interaction_id` to each `tools/call` `_meta` in a tracked run, plus `com.rudderstack/trace_id` when the interaction has a `trace_id` (the server keeps either only as a UUID or 32 hex digits), and the W3C `traceparent` only when a span processor with `linkTraceId: true` linked the interaction and the active OpenTelemetry span is in that trace. By default neither trace key is sent ([details](mcp.md#joining-the-calling-agent)). It takes your own resolver, whose keys win. Hosted MCP tools (`hostedMcpTool`) get no `_meta`: OpenAI's servers make those calls. A local MCP server's tool calls carry its name as `mcp_server` in `tool_breakdown`, read from the Agents SDK function span, so this needs tracing on.
- **Conversation:** tracking `conversationId`, then `runOptions.conversationId`, then the session's ID, then a generated ID.
- **Streaming:** the interaction ends when the run completes or fails, or when you stop consuming the stream (`cancelled`). Consume the returned result, `toStream()` or `toTextStream()`, or await `completed`; returned from `aiInteraction`, the outer interaction stays open until then.
- **Exports:** `trackedRun`, `trackedRunStreamed`, `rudderStackMcpToolMeta`, `registerOpenAIAgentsTracing` (idempotent; returns the process-wide `RudderStackAgentsTraceProcessor`) and the `OpenAIAgentsTrackingOptions` type.

- **OpenAI Agents SDK:** the call's input comes from the Agents SDK trace span, which holds it only while sensitive trace data is on (the default), and `output_text` and `output_tool_calls` come from the response. Unlike Python, the JS Agents SDK cannot capture `input_messages` with sensitive trace data off. It has no model-call start hook. Apps can attach `agent_start` to the runner, but it fires per agent turn before the input filter.

## Anthropic

```ts
import Anthropic from '@anthropic-ai/sdk';
import { wrapAnthropic } from '@rudderstack/ai/anthropic';

const anthropic = wrapAnthropic(new Anthropic(), { analytics });
```

Tracks `messages.create` (with or without `stream: true`), `beta.messages.create` and the helpers built on them: `messages.stream()`, `messages.parse()` and the beta tool runner. For `AnthropicBedrock` and `AnthropicVertex` pass `{ provider: 'aws.bedrock' }` or `{ provider: 'gcp.vertex_ai' }`. `wrapped.unwrapped` returns the original client. Peer: `@anthropic-ai/sdk` (see [Compatibility](#compatibility)).

| Option      | Default     | Meaning                                                   |
| ----------- | ----------- | --------------------------------------------------------- |
| `analytics` | none        | Client for calls when no interaction or context names one |
| `provider`  | `anthropic` | Provider label (`aws.bedrock`, `gcp.vertex_ai`)           |

- `finish_reason` is Anthropic's `stop_reason` as sent (`end_turn`, `tool_use`, `max_tokens`, `refusal`, ...). `max_tokens` makes the answer `incomplete` with `error_type: length`; `refusal` stays `success`. A stream that ends without `message_stop` is a failed call (`api_error`) with the tokens seen so far.
- `input_tokens` includes cache reads and writes; 1-hour cache writes are sent as `cache_write_1h_tokens` and priced with `cacheWrite1hPerMtok` when registered. `usage.output_tokens_details.thinking_tokens`, when reported, is `reasoning_tokens`.
- `usage.service_tier` is sent as `service_tier` (`priority` as `other`; `speed: fast` as `fast`), and `usage.server_tool_use` counts (`web_search_requests`, `web_fetch_requests`, ...) as server tool calls by kind.
- Tool calls are the `tool_use`, `server_tool_use` and `mcp_tool_use` blocks; an `mcp_tool_use` block carries its `server_name` as the MCP server. Those MCP connector calls (`mcp_servers`) get no RudderStack `_meta` keys: Anthropic's servers make them, not this process.
- A tool's error status comes from the `tool_result` block (`is_error`) that a later request in the same interaction sends back: run the whole tool loop inside one `aiInteraction`.
- A registered base price also prices Bedrock (`us.anthropic.claude-sonnet-4-5-20250929-v1:0`) and Vertex (`claude-sonnet-4-5@20250929`) model IDs: see [Cloud model IDs](configuration.md#cloud-model-ids).

## Amazon Bedrock

```ts
import { BedrockRuntimeClient, ConverseCommand } from '@aws-sdk/client-bedrock-runtime';
import { wrapBedrock } from '@rudderstack/ai/bedrock';

const bedrock = wrapBedrock(new BedrockRuntimeClient({ region: 'us-east-1' }), { analytics });
await bedrock.send(new ConverseCommand({ modelId, messages, toolConfig }));
```

Install `@aws-sdk/client-bedrock-runtime` (an optional peer; see [Compatibility](#compatibility)). Options are `analytics` (client for calls when no interaction or context names one), `callPurpose`, `fallbackUsed` and `byok`; the provider is always `aws.bedrock`. The wrapper preserves the AWS SDK v3 client and tracks `send()` with `ConverseCommand` and `ConverseStreamCommand`, plus `BedrockRuntime.converse()` and `.converseStream()`. Other commands pass through. `wrapped.unwrapped` returns the original client. Provider `aws.bedrock`, integration `bedrock`; `model` is the request `modelId` (Converse responses carry none) and `response_id` the AWS request ID (`$metadata.requestId`), for streams too. This is also the API Strands agents call.

- Usage: AWS `inputTokens` excludes cache reads and writes, so `input_tokens` = `inputTokens + cacheReadInputTokens + cacheWriteInputTokens`. For 30 + 10 read + 5 written input and 8 output tokens at 3 / 15 / 0.3 / 3.75 USD per million: `input_tokens` 45, cost `(30×3 + 10×0.3 + 5×3.75 + 8×15) / 1e6` = 0.00023175.

- Cache reads are also `cached_input_tokens` and cache writes `cache_write_tokens`. Streams report usage in the `metadata` event only.
- `finish_reason` from `stopReason`: `end_turn`, `stop_sequence` → `stop`; `tool_use` → `tool_calls`; `max_tokens` → `length`; `guardrail_intervened`, `content_filtered` → `content_filter`; anything else as sent. So `max_tokens` leaves the answer `incomplete` (`error_type: length`) and a guardrail or filter fails it (`error_type: content_filter`).
- Tool calls: every `toolUse` block; in a stream, `contentBlockStart.start.toolUse` plus the `toolUse.input` deltas of the same `contentBlockIndex`, parsed as JSON at the end. Tool outcomes: each `toolResult` block a later request in the same interaction sends back, `status: 'error'` a failure; its value is the single `json` block, the single `text` block (parsed when it is JSON), or the content as sent.
- Errors: the AWS SDK's `ThrottlingException` is `rate_limit`, `ValidationException` `invalid_request`, `AccessDeniedException` `auth_error`, and `$metadata.httpStatusCode` is used as the status. The SDK throws modelled stream exceptions from the stream iterator: that call fails with the mapped type and the tools seen so far count. A stream that ends without `messageStop` is an `api_error`. A call outside an interaction ends its answer with the error; inside `aiInteraction` the answer stays open (you may retry in it).
- A stream left early (`break`) or aborted with the `abortSignal` option of `send()` is a cancelled call: tokens kept, no cost.
- Not tracked: callback-style `send(command, callback)` and `send(command, options, callback)`.

The Python SDK wraps boto3's `converse` / `converse_stream`; there the stream is cancelled by closing it or stopping iteration.

## Google Gen AI

```ts
import { GoogleGenAI } from '@google/genai';
import { wrapGoogleGenAI } from '@rudderstack/ai/google-genai';

const gemini = wrapGoogleGenAI(new GoogleGenAI({ apiKey: process.env.GEMINI_API_KEY }));
const vertex = wrapGoogleGenAI(
  new GoogleGenAI({
    vertexai: true,
    project: process.env.GOOGLE_CLOUD_PROJECT,
    location: 'us-central1',
  }),
);
```

Tracks `models.generateContent`, `models.generateContentStream` and the `sendMessage` / `sendMessageStream` of chats from `chats.create`, including parallel function calls and automatic function calling. Provider is `gcp.gemini` for the Gemini API and `gcp.vertex_ai` for a Vertex AI client (`vertexai: true`), the OpenTelemetry `gen_ai.provider.name` values every integration sends; pass `provider` to override it. The two are priced separately: register a price for each provider you call. Prices registered under the 0.4.0 labels still apply: `google` prices `gcp.gemini` calls and `google.vertex` prices `gcp.vertex_ai` calls. `wrapped.unwrapped` returns the original client. Peer: `@google/genai` (see [Compatibility](#compatibility)).

| Option      | Default                                               | Meaning                                                   |
| ----------- | ----------------------------------------------------- | --------------------------------------------------------- |
| `analytics` | none                                                  | Client for calls when no interaction or context names one |
| `provider`  | `gcp.gemini`, or `gcp.vertex_ai` for `vertexai: true` | Provider label                                            |

- Tokens: input is `promptTokenCount` (which already includes `cachedContentTokenCount`) plus `toolUsePromptTokenCount`; output is `candidatesTokenCount` plus `thoughtsTokenCount`, and `thoughtsTokenCount` is also `reasoning_tokens`. So input + output equals Google's `totalTokenCount`, and thinking tokens are priced once, at the output rate. `cachedContentTokenCount` is `cached_input_tokens`. Without `thoughtsTokenCount` there is no `reasoning_tokens`.
- Streamed `usageMetadata` is a running total: the last value wins, never a sum.
- Tool calls come from the response's `functionCall` parts: Gemini reports `finishReason: STOP` for them too. `finish_reason` uses the same values as Bedrock: `STOP` is `stop`, or `tool_calls` when the response calls a function; `MAX_TOKENS` is `length`; `SAFETY`, `RECITATION`, `BLOCKLIST`, `PROHIBITED_CONTENT`, `SPII` and the image safety reasons are `content_filter`, and so is a blocked prompt (`promptFeedback.blockReason`, a successful call with no candidates). Other values pass through as Google sends them.
- Automatic function calling (a `CallableTool` in `config.tools`) makes one request per round. Each counts in `llm_call_count` and its function calls in `tool_call_count`. Without streaming, Google returns only the last request's usage, so the call is reported with that usage and left unpriced; a stream reports every request's usage.
- A function response tells its outcome by Google's convention: an `error` key is a failed tool call. The Gemini API sends no function call `id`, so a response can only be tied to its call (for `tool_breakdown` errors) when the model sent one.
- Errors map by HTTP status: 429 `RESOURCE_EXHAUSTED` is `rate_limit`, 400 `INVALID_ARGUMENT` is `invalid_request`, 401 and 403 `PERMISSION_DENIED` are `auth_error`.
- Other methods, including `embedContent`, [pass through untracked](#interactions).

## Vercel AI SDK

```ts
import { wrapLanguageModel } from 'ai';
import { anthropic } from '@ai-sdk/anthropic';
import { rudderstackMiddleware } from '@rudderstack/ai/vercel-ai-sdk';

const model = wrapLanguageModel({
  model: anthropic('claude-haiku-4-5'),
  middleware: rudderstackMiddleware({ agentName: 'writer' }),
});
```

AI SDK v5, v6 and v7 (peer `ai` `>=5.0.0 <8.0.0`; the `@rudderstack/ai/tracing/vercel-ai-sdk` preset needs v7). Every model call through a wrapped model is reported, including each step of a tool loop and extra calls in the same interaction (a router, a classifier). Provider is the OpenTelemetry name of the AI SDK provider (`anthropic.messages` → `anthropic`).

| Option      | Default | Meaning                                                                      |
| ----------- | ------- | ---------------------------------------------------------------------------- |
| `analytics` | none    | Client for calls through this model when no interaction or context names one |
| `agentName` | none    | Label for this model's `usage_breakdown` entries (`planner`, `writer`)       |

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

**In a chat app** (`useChat`): the client sends the chat `id` and the whole message history on every request. Open one `aiInteraction` per request with `conversationId: id`, and return the streamed `Response` (see the example above). With Express, the response is piped after your handler returns, so bind the stream:

```ts
import { pipeUIMessageStreamToResponse, streamText, toUIMessageStream } from 'ai';
import { aiInteraction } from '@rudderstack/ai';

app.post('/api/chat', (req, res) =>
  aiInteraction({ userId: req.user.id, conversationId: req.body.id }, (interaction) => {
    const result = streamText({ model, messages });
    pipeUIMessageStreamToResponse({
      response: res,
      stream: interaction.bind(toUIMessageStream({ stream: result.stream })),
    });
  }),
);
```

- A client that disconnects produces `response_status: cancelled`; a cancelled stream keeps 0 tokens (the AI SDK reports usage at the end).
- Inside an interaction, an attempt the AI SDK retries successfully is not counted; outside one, each failed attempt is reported as it happens. A fallback model that sends the same call to another model counts the failed call and the one that answered.
- An `error` part mid-stream records a failed call; the tool calls it streamed before the error still count.
- A provider `tool-approval-request` (a provider-executed tool, such as an OpenAI MCP tool, waiting for approval) ends the answer `paused` with `pause_reason: approval`, unless a later call in the interaction answers. A client tool with `needsApproval` is not seen: the AI SDK asks for that approval after the model call, outside the middleware. `finish_reason` is the AI SDK's unified finish reason (`stop`, `length`, `tool-calls`, ...), except `content-filter`, sent as `content_filter`: it fails the answer (`error_type: content_filter`); `length` leaves it `incomplete`. A service tier in provider metadata (`providerMetadata.openai.serviceTier`) is sent as `service_tier`.
- Outbound MCP calls (`@ai-sdk/mcp`) get no RudderStack `_meta` keys: the middleware wraps the model, not the MCP client.
- Tokens: cache reads and writes are reported where the provider gives them; reasoning tokens are counted in the output tokens once. With AI SDK v5, Anthropic cache tokens come from its provider metadata.
- For Vercel AI Gateway cost, served-provider attribution and requested model IDs, see [Gateways and routers](#gateways-and-routers).
- Tracing the AI SDK with OpenTelemetry instead (or as well): [docs/tracing.md](tracing.md#vercel-ai-sdk-v7).

## LangChain and LangGraph

```ts
import { RudderStackCallbackHandler } from '@rudderstack/ai/langchain';

const handler = new RudderStackCallbackHandler({ agentName: 'support_agent' });
```

Works with any chat model, chain, agent or LangGraph.js graph, for every provider LangChain supports. Peer: `@langchain/core` (see [Compatibility](#compatibility)). Pass the handler in the `invoke` or `stream` config. A model-constructor handler misses the agent run, reports each model call as its own answer and logs a warning.

| Option       | Default | Meaning                                                                    |
| ------------ | ------- | -------------------------------------------------------------------------- |
| `analytics`  | none    | Client for runs when no interaction or context names one                   |
| `agentName`  | none    | Default `agent_name` in `usage_breakdown`                                  |
| `emitPrompt` | `true`  | Send `ai_user_prompt_created` for interactions the handler opens           |
| `trigger`    | `user`  | Trigger of interactions the handler opens (`system` for background agents) |

**Inside `aiInteraction`** (recommended) every model call reports into it, and wrapped clients called inside the run join the same answer. For LangGraph with a checkpointer, pass the `thread_id` as `conversationId`. Agent attribution prefers `agent_name`/`lc_agent_name` metadata, then an `agent:<name>` tag, an inherited parent agent, the handler's `agentName`, and finally the top-level run name. That last fallback labels LangGraph/Deep Agents roots without relabeling their child runs. A tool run inside another tool run (a Deep Agents subagent inside `task`) has that tool as `parent_tool` in `tool_breakdown`.

**Outside `aiInteraction`**, each top-level run opens its own interaction and reads identity from the run's `metadata`:

```ts
await graph.invoke(input, {
  callbacks: [handler],
  configurable: { thread_id: threadId }, // becomes conversation_id when metadata has none
  metadata: { user_id: 'user_42', feature: 'support', intent: 'refund_request' },
  tags: ['agent:support_agent'],
});
```

Metadata keys: `user_id`, `anonymous_id`, `conversation_id` (else LangGraph's `thread_id`), `interaction_id`, `feature`, `intent`, `trace_id`. `agent_name` comes from `agent_name` or `lc_agent_name` metadata, an `agent:<name>` tag, the handler's `agentName`, or the root run's name. These interactions are not classified, wrapped clients inside the run do not join them, and a LangGraph resume (`Command({ resume })`) sends no new prompt event.

A graph that stops at `interrupt()` ends its answer with `response_status: paused` and `pause_reason: human_input` (inside `aiInteraction` too, unless a later call answers it), so nothing is left open while it waits, even across processes. To report the resume as the same turn, pass the same `interaction_id` in the metadata of both runs, for example one derived from the `thread_id`; Send branches and subgraphs stay in that interaction. See [examples/langgraph-checkpoint](../examples/langgraph-checkpoint).

- **Stream cancellation**: LangChain does not tell callbacks when a consumer stops reading `model.stream()`. Inside `aiInteraction` the open call is recorded as cancelled when the interaction ends; an interaction the handler opened is ended as cancelled about 10 minutes later. A run aborted through its `signal` is recorded as cancelled. Either way the call keeps the tokens streamed so far (summed over chunks, as LangChain merges them), unpriced.
- **Retrievers**: a retriever run attaches like a chain run, so model calls a retriever makes (multi-query, self-query) join its answer, and a retriever invoked on its own owns one.
- Callbacks run inline (`awaitHandlers`), which tracking needs to keep the request context.
- `finish_reason` is the provider's as LangChain passes it (`finish_reason` or `stop_reason` in the response metadata, else the generation info's `finish_reason` / `finishReason`), and the provider is LangChain's `ls_provider` as an OpenTelemetry name. A Gemini model's (`gcp.gemini`, `gcp.vertex_ai`) reasons are mapped as for [Google Gen AI](#google-gen-ai): `STOP` `stop`, `MAX_TOKENS` `length` (an `incomplete` answer), the safety and other blocked reasons `content_filter` (an `error`).
- Outbound MCP calls (`@langchain/mcp-adapters`) get no RudderStack `_meta` keys: the handler only sees callbacks, not the MCP client's requests.

## Mastra

Install the Node-only Mastra packages and register the exporter with observability:

```sh
npm install --save-exact @rudderstack/ai@0.15.0 @mastra/core@1.82.0 @mastra/observability@1.23.1 @ai-sdk/anthropic@4.0.89
```

```ts
import { Agent } from '@mastra/core/agent';
import { Mastra } from '@mastra/core/mastra';
import { Observability } from '@mastra/observability';
import { createAnthropic } from '@ai-sdk/anthropic';
import { RudderStackExporter } from '@rudderstack/ai/mastra';

const exporter = new RudderStackExporter({ client, feature: 'support' });
const observability = new Observability({
  configs: { rudderstack: { serviceName: 'support', exporters: [exporter] } },
});
const mastra = new Mastra({
  agents: {
    support: new Agent({
      id: 'support',
      name: 'Support',
      instructions: 'Help the user.',
      model: createAnthropic()('claude-haiku-4-5'),
    }),
  },
  observability,
});
await mastra.getAgent('support').generate('Hello', {
  tracingOptions: { metadata: { userId: 'user_42', sessionId: 123, conversationId: 'chat_1' } },
});
await observability.flush();
```

The optional peer is `@mastra/core >=1.81.0 <2.0.0`. The tested minimum is 1.81.0 with `@mastra/observability` 1.23.0 and the AI SDK v7 Anthropic provider 4.0.106. The exporter has no runtime dependency on `@mastra/observability`.

Each root `AGENT_RUN` or `WORKFLOW_RUN` opens one interaction at span start and emits exactly one `ai_response_received` at span end. Each model request records one call with model, provider, input/output tokens, cache reads/writes (including one-hour writes), reported reasoning tokens, finish reason and time to first token. A `MODEL_STEP` is one call, except when Mastra sends more than one request
in it (a retry on 1.85 and later, a fallback model, or a request a queued signal
interrupts): each earlier request that failed or was interrupted is a call of its own,
with its model and error, and the step's usage and cost go to the last request. An
interrupted earlier request is `cancelled`, without a finish reason (a durable agent ends
the interrupted request's step instead, which then counts as Mastra reports it). A retry
Mastra makes before sending anything (it drops a file part the provider refuses) is not a
call. Retries from `maxRetries` (the agent's, a call's or a model list entry's) happen
inside one inference span, so they are not seen: each Mastra attempt counts once. Time to
first token comes from the request that answered, also when an earlier attempt streamed
text before failing. Up to 1.84, a retry gets its own step, ended with finish reason
`retry` but without the provider error, so that call is `api_error`; a retry that sent
nothing also counts there. Finish reasons use Mastra's AI SDK values (`stop`, `tool-calls`, `length`),
rather than the provider's raw reason. Inference spans supply provider timing and streaming state;
streaming flags control lifetime and TTFT, since v0.4 has no emitted streaming boolean.
generation spans provide defaults when inference spans are absent. Neither
inference nor generation usage is counted again. Cost comes from the shared pricing core:
your `registerPrice` / `registerPrices` rates, else the default prices.

Nested agents, including built-in agent tools and workflow agents, add calls to the root answer under their own `agent_name` in `usage_breakdown`. They emit no second answer or repeated usage. With `toolBreakdown` enabled, tools record measured duration, success/failure and agent attribution. Nested tools include `parent_tool`; MCP tools include `mcp_server`. Independent runs started after an interaction ends link to it with `parent_interaction_id`.

**Context:** At root start, the exporter captures the active `aiInteraction` and reports subsequent events by Mastra trace ID. The caller ends that interaction. Await generation or consume `agent.stream(...).fullStream` inside the interaction callback. For later consumption, return `interaction.bind(result.fullStream)`. Without context, pass `interaction` explicitly to an exporter per request.
Without either, the exporter opens the root interaction. Explicit options win over `span.metadata` identity and `AgentRunAttributes.conversationId`. `sessionId` becomes `context.sessionId`. The active interaction's client takes precedence over `client` or `analytics`, as in other adapters.

The exporter accepts `startInteraction` options plus `client`, `interaction`, `sessionId` and an `agentName` fallback. Prompt and answer capture defaults off. `captureContent` and global masking/redaction rules apply; per-call text also requires `emitLlmCalls`. Only declared tool rules receive tool arguments and results, under the shared capture and redaction policy.

Errors use the shared classifier. Provider errors retain their category; aborted runs are cancelled. Call `observability.flush()` before `exporter.flush()` or `shutdown()`. `flush()` sends queued events and keeps runs open, so concurrent requests are safe. `shutdown()` also cancels unfinished interactions it owns and ignores later exports. Borrowed interactions remain caller-owned.

Mastra spans do **not** emit `ai_otel_span`, including with `emitSpans` enabled.
See the [runnable example](../examples/mastra).

## Google ADK

Install the TypeScript ADK and register the plugin on a Runner (or InMemoryRunner):

```sh
npm install --save-exact @rudderstack/ai@0.15.0 @google/adk@2.5.0
```

```ts
import { Gemini, InMemorySessionService, LlmAgent, Runner } from '@google/adk';
import { RudderStackAdkPlugin } from '@rudderstack/ai/google-adk';

const appName = 'support';
const sessionService = new InMemorySessionService();
const agent = new LlmAgent({
  name: 'support',
  instruction: 'Help the user.',
  model: new Gemini({ model: 'gemini-3.5-flash-lite' }),
});
const runner = new Runner({
  agent,
  appName,
  sessionService,
  plugins: [new RudderStackAdkPlugin({ client, feature: 'support' })],
});
const session = await sessionService.createSession({ appName, userId: 'user_42' });
for await (const event of runner.runAsync({
  userId: session.userId,
  sessionId: session.id,
  newMessage: { role: 'user', parts: [{ text: 'Hello' }] },
})) {
  // Handle ADK's original events.
}
await client.flush();
```

The optional peer is `@google/adk >=2.5.0 <3.0.0`. The tested minimum is 2.5.0:
it supplies the run/agent error notifications and final SSE response lifecycle
used by this plugin. Development and example installations pin 2.5.0 exactly.
ADK reads `GOOGLE_GENAI_API_KEY`, `GOOGLE_API_KEY`, then `GEMINI_API_KEY`.

Each `runner.runAsync` turn opens one interaction in `beforeRunCallback` and ends
it in `afterRunCallback` or `onRunErrorCallback`. Runner `userId` supplies identity;
`sessionId` supplies `conversation_id`. Explicit plugin options override those
values. The prompt comes only from that turn's user message; system instructions
and conversation history are never used as the product prompt.

**Context:** AsyncLocalStorage survives into the plugin's
run and SSE model callbacks. The plugin captures an active `aiInteraction` at run
start, reports calls/tools into it and leaves ending to the caller. Consume the
iterator inside the interaction callback. Creating an iterator inside ALS and
consuming it later does not start the run there; pass `interaction` explicitly
when consuming outside ALS. Without either, the plugin owns the interaction.
An independent turn started after an ended interaction links to it with
`parent_interaction_id`; child agents inside a turn do not create another answer.

Model calls pair by invocation ID and the identity of ADK's shared request
`eventActions`, rather than fresh callback Context objects or agent names. This
keeps parallel sub-agents and concurrent runs on one plugin separate. With
`StreamingMode.SSE`, partial responses only supply first-token timing; the final
aggregated response records one request and its last usage, never a sum of running
totals. A request still streaming when `runAsync` is closed early is recorded
unpriced as cancelled, and so is the answer. A before-model callback that answers
from a cache makes no request and records no call.

Usage and finish reasons reuse the [Google Gen AI](#google-gen-ai) normalizers:
input is prompt plus tool-use prompt tokens (including cached input); output is
candidate plus thought tokens, with thoughts also reported as reasoning tokens.
Gemini's backend determines `gcp.gemini` or `gcp.vertex_ai`. `STOP` maps to `stop`
(or `tool_calls` for function calls), `MAX_TOKENS` to `length`, and blocked reasons
to `content_filter`. Cost comes from your `registerPrice` rates, else the default prices.
Failed model calls are unpriced and use the core error classifier. Run and agent
errors fail the one answer without emitting raw error messages. From ADK 2.7, a throw
in an agent's own `afterModelCallback` reaches no error callback
([google/adk-js#1730](https://github.com/google/adk-js/issues/1730)), so the model
call is recorded and the answer reports success.

Tools include name, duration, success/failure and `agent_name` in `tool_breakdown`
when enabled. Repeated ADK tool notifications count once. `transfer_to_agent` and parallel
sub-agents contribute their own model calls within the parent interaction.

An agent run through `AgentTool` counts in the same answer too: its model calls,
tokens and cost, and its tools under its own `agent_name` with the AgentTool as
`parent_tool`. Nested AgentTools work the same way. A failed child run marks its
AgentTool call failed in `tool_breakdown`; the answer's status follows the parent
run, as for any failed tool. The plugin has two AgentTool side effects:

- On an AgentTool's first run, the plugin appends one shared `beforeAgentCallback` after the agent's and sub-agents' own callbacks. This covers later runs starting at the last answering sub-agent. It tracks child runs only within a tracked turn.
- ADK logs `Plugin 'rudderstack' registered.` at INFO level once per AgentTool call.

Child tracking relies on ADK's private agent and tool-context APIs. If ADK hides either, child runs go uncounted; the AgentTool call is still recorded. Child runs also go uncounted when the agent's `beforeAgentCallback` array is frozen.

`captureContent` defaults off. Captured prompts, answers and per-call messages use shared masking and redaction. Per-call content also requires `emitLlmCalls`. Tool arguments and results follow the shared tool-rule capture and masking controls.
Plugin callbacks return `undefined`, contain tracking failures and preserve ADK events and results.

The plugin never emits `ai_otel_span`, even with `emitSpans` enabled.

This integration is **Node.js only**: ADK also
has Python and Go SDKs. In Python, ADK's native OTel spans with `product_events`
give the same answer ([guide](https://github.com/rudderlabs/ai-sdk-python/blob/main/docs/tracing.md#google-adk));
ADK Go `generate_content` model spans, including nested Anthropic calls, map through the [model-call rules](tracing.md#product-events-from-spans). Agent, workflow and step spans do not become product calls; use an explicit interaction to own the run's answer rather than ADK lifecycle spans. See the [runnable example](../examples/google-adk).

## Claude Agent SDK

With `emitLlmCalls` and `captureContent`, the adapter records each model group as one call per assistant message so every call event can carry `input_messages`, `output_text` and `output_tool_calls`: the event count and per-event tokens differ from `captureContent` off (one event per group), while totals, `llm_call_count` and `ai_response_received` stay the same. The CLI's default system prompt, CLAUDE.md, tool definitions and history from before the stream are not visible, so they are not in `input_messages`. See [docs/events.md](events.md#ai_llm_response_received).

Provider hints from model IDs and usage take precedence. When a short model alias has no hint, including an interrupted or zeroed result, `trackedQuery` reads `CLAUDE_CODE_USE_BEDROCK=1` or `CLAUDE_CODE_USE_VERTEX=1` from the query's `options.env`, falling back to `process.env` only when that option is absent. `trackMessages` and `recordClaudeResult` use `process.env`.

```ts
import { trackedQuery } from '@rudderstack/ai/claude-agent-sdk';

for await (const message of trackedQuery(
  { prompt, options },
  { userId, conversationId, feature: 'agent' },
)) {
  // the same messages query() yields
}
```

`trackedQuery` is a drop-in for `query()` and keeps its control methods (`interrupt()`, `setPermissionMode()`, ...). Cost, tokens and models come from the SDK's result messages, including the SDK's own cost. Peer: `@anthropic-ai/claude-agent-sdk` (see [Compatibility](#compatibility)).

The second argument takes every `startInteraction` option (`userId`, `conversationId`, `feature`, `classify`, ...) plus `analytics` (client when no interaction or context names one), `interaction` (report into this one instead of the active one), `usageBaseline` (below), `onUsageSnapshot`, `agentName`, `primary` and `requireInteraction` (default `false`).

Pass `agentName` to `trackedQuery` or `trackMessages` to label a run, for example `trackMessages(query(params), { agentName: 'router' })`. Runs named `router`, `main` and `summarizer` inside one interaction produce separate `usage_breakdown` entries with `agent_name`, tokens and cost. Claude subagent names take precedence; calls and tools without a derived subagent name use the run's name. Omitting the option preserves unnamed main-loop groups. An untracked stream with `requireInteraction: true` ignores it.

Pass `primary: true` to `trackedQuery` or `trackMessages` to use that run's main model (the served model of its main-loop calls) for `primary_model` and `primary_provider`. For router (haiku) → main (sonnet, primary) → summarizer (haiku), the primary model stays sonnet. The option works with `agentName`; if several runs are marked, the last started marked run that records a successful call wins, regardless of result or cleanup order. It defaults to `false`, preserving the last-successful-call rule. A marked run that records no successful call leaves that rule in place; a successful result stays primary even if a later consumer or stream error occurs. An untracked stream ignores it.

**Without an outer interaction each run opens its own interaction, one per turn.** The interaction is taken when the stream is first read. `requireInteraction: true` requires a current or explicitly supplied interaction; otherwise it warns once and passes the stream through untracked. End your interaction only after consuming the tracked stream fully, or pass an explicit status (`interaction.end({ status: 'success' })`); ending early without a status records an empty `cancelled` answer.

- **Inside `aiInteraction`** (or with `interaction`) it reports into that interaction. **Outside one** it owns one interaction per turn (per `result` message), all in one conversation: `conversationId`, else the `aiContext` conversation, else the conversation a resumed session already used in this process, else the resumed session ID, else one minted for the first turn. These turns are not classified unless you pass `classify: true`.
- **Streaming input** (an async iterable `prompt`): each user message starts its own answer; a turn no user message started (a background task's notification) has `trigger: system` and no prompt event.
- **One `query()` per turn with `resume` or `continue`**: the SDK restores the session's cumulative usage and cost from its transcript, so the first result also counts earlier turns. A session already seen in this process is handled for you. Across processes, store `usageSnapshot(result)` with the session ID and pass it as `usageBaseline`:

```ts
import { trackedQuery } from '@rudderstack/ai/claude-agent-sdk';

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
  // consume the stream fully
}
```

`onUsageSnapshot` is called exactly once at stream close, after unfinished-turn cleanup, with the latest fresh result snapshot (the same value `usageSnapshot(result)` returns), or `null` when the run ends without a result, or its last result is cancelled or empty; an error result that reports usage is still a valid baseline. A run that throws or has an unfinished later turn also delivers `null`. Each accepted streaming-input prompt needs a result: the snapshot stays stale until no accepted prompts remain unanswered, even before any user message or assistant output. Save on a value and delete your persisted baseline on `null`. It also runs for an untracked stream with `requireInteraction`. Async callbacks are accepted and run without delaying stream close. Callback failures are reported through `onError` as `user_callback`, without breaking the stream. `usageSnapshot(result)` still works independently.

Stream lifetime differs between SDKs: Node’s `query()` starts the SDK run and consumes streaming prompts when created, so closing a tracked stream before its first read closes the SDK run, cancels owned interactions (or hints cancellation to the outer interaction), and calls `onUsageSnapshot(null)` once. Python starts the run only on the first read, so a stream closed before its first read or never iterated records nothing and calls no `on_usage_snapshot` callback. A Node stream that is never read or closed retains tracking resources and calls no callback; always consume or close it.

For an unknown session without a baseline or resume flag, historical usage is detected when the main model's excess input plus cache tokens, after subtracting all same-model calls this turn, exceeds the first main call's input plus cache tokens: prior history carries another prompt/context, while a small title call fits this allowance ([shared threshold and cases](../spec/fixtures/claude-restored-usage-v0.1.json)).

Claude Agent SDK call counts come from streamed assistant messages; a resumed run without `usageBaseline` can undercount subagent output tokens. Save a baseline for complete deltas when subagent observations are incomplete.

Without a baseline the turn reports the main loop's tokens from the result's per-turn usage and subagents' from their messages, priced with your registered prices, else the default prices, and no SDK cost; models that appear only in the SDK's totals (its internal calls) are left out. The message's own `subagent_type` is a fallback. See [Attribution](#attribution) for subagent usage and cost.

### Attribution

Internal Claude CLI bookkeeping calls that appear only in `ResultMessage.modelUsage` are excluded when the tracked message stream proves no assistant response and no subagent used that model. A standalone `recordClaudeResult()` has no stream to distinguish them, so it maps every reported row.

A subagent's calls and tools take the `subagent_type` of the `Task` / `Agent` call that launched it, and its tools carry that call's name as `parent_tool`. Calls and tools without a derived subagent name use the run's `agentName`, when supplied.

A subagent's answer, which is not streamed, counts from its tool result's usage. With a known baseline, each model's tokens and cost add up to the SDK's `modelUsage` delta. When streamed messages fall short, the main loop keeps the result's own usage and the subagents share the rest. A model's cost is split between its agents by Claude's price ratios. See the [no-baseline limitation](#claude-agent-sdk).

- **Your own `query()` loop**: `trackMessages(query(...), options)` passes the messages through and tracks them (`resumed: true` for a stream continuing a session this process has not seen and no baseline is known). `recordClaudeResult(result, options)` maps a single `result` message into the given, active or a new interaction (no prompt event) and returns the `ai_response_received` properties when it ends it; besides the tracking options it takes `end` (default `true`), `callsByModel` (API calls per `modelUsage` key; default `num_turns` for the most expensive model, 1 for the others) and `resumed`.
- Status: error results map to `error_type` `max_turns`, `max_budget_usd`, `during_execution`, `max_structured_output_retries`, or `no_result` when the CLI exits without a result; `max_turns` and `max_budget_usd` leave the answer `incomplete`. A successful result whose `stop_reason` is `max_tokens` is `incomplete` with `error_type: length`. A failed final API call (`is_error` on a `success` result) maps by `api_error_status`: 429 `rate_limit`, 401/403 `auth_error`, 400/422 `invalid_request`, 408/504 `timeout`, else `api_error`. An aborted turn (`terminal_reason: aborted...`, or the `abortController` fired) is `cancelled`. A turn ended by a deferred tool call (`terminal_reason: tool_deferred`) is `paused` with `pause_reason: deferred_tool`. The main loop's call carries the result's `stop_reason` as `finish_reason`. The main loop's calls carry the result's `service_tier`, server tool calls and 1-hour cache writes, shared across every deployed ID they ran under; subagent calls do not (only `result.usage` reports them). With `emitLlmCalls`, `ai_llm_response_received` is per model and turn, not per API call. MCP tool names are `mcp__<server>__<tool>`. Consumer-injected cancellation (`AbortError` in Node, `CancelledError` in Python) through `throw` / `athrow` reports `cancelled`; other injected exceptions report `app_error`. Provider iteration failures retain provider classification, and the original exception is re-raised unchanged.
- Outbound MCP calls get no RudderStack `_meta` keys: the CLI process makes them and the SDK has no hook to add request `_meta`.

## Request middleware

`@rudderstack/ai/middleware` opens an `aiContext` per request from the RudderStack JavaScript SDK (v3) cookies, so every interaction, wrapped call and `trackAction` in it takes the browser's `anonymousId`, `context.sessionId` and a fallback `userId`. No framework imports, no options.

```ts
import { aiContextMiddleware, withAiContext } from '@rudderstack/ai/middleware';

app.use(aiContextMiddleware()); // Express, Connect
export const POST = withAiContext(async (request: Request) => handle(request)); // Fetch-style handlers
serve({ fetch: withAiContext(app.fetch) }); // Hono, or any Fetch-style handler
```

A response closed before it finished (`aiContextMiddleware`) or an aborted `request.signal` (`withAiContext`) adds `client_disconnected: true` to the answer. Without middleware, pass `request` or `cookies` to `aiInteraction`, `startInteraction` or `aiContext`: see [Identity](configuration.md#identity-and-cookies).

## Tracing only

See [Product events from spans](tracing.md#product-events-from-spans).

## Tool output failures

See [Tool output failures](events.md#tool-output-failures).

## Using Composio

[Composio](https://docs.composio.dev) tools are ordinary framework tools, so the OpenAI Agents SDK, Vercel AI SDK and LangChain integrations record them with no extra setup. How they appear in `tool_breakdown` (turn it on with `toolBreakdown: true`) depends on how the agent gets them:

| Composio setup                                                     | `tool_breakdown` entries                                                                                                                                          |
| ------------------------------------------------------------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Session tools: `composio.create(userId)`, then `session.tools()`   | Composio's meta-tools (`COMPOSIO_SEARCH_TOOLS`, `COMPOSIO_MANAGE_CONNECTIONS`, `COMPOSIO_MULTI_EXECUTE_TOOL`). App tools run inside `COMPOSIO_MULTI_EXECUTE_TOOL` |
| Direct tools: `composio.tools.get(userId, { toolkits })`           | Each app tool under its own slug (`GITHUB_CREATE_ISSUE`)                                                                                                          |
| The session's MCP URL through the OpenAI Agents SDK `MCPServer...` | The meta-tools, with `mcp_server` set to the name you gave the server                                                                                             |

- To see which app tools ran, and which of them failed, give the agent direct tools. Inside `COMPOSIO_MULTI_EXECUTE_TOOL`, each app tool's result, failure included, is part of the meta-tool's output, which `tool_breakdown` does not read.
- A direct tool that fails (no connected account, an API error) counts as a failed call when the provider throws or returns top-level `successful: false`; see [Tool output failures](#tool-output-failures).
- Composio's MCP server sends no RudderStack MCP events, so there is nothing to join on the server side.

## Other frameworks

Report calls yourself with `interaction.recordCall(call)`; it returns `false` when the call was ignored (a repeated `responseId`, or the interaction already ended).

```ts
import { aiInteraction } from '@rudderstack/ai';

await aiInteraction({ userId, conversationId }, async (interaction) => {
  const startedAt = Date.now();
  const res = await myLlm.complete(prompt);
  interaction.recordCall({
    provider: 'mistral_ai',
    model: res.model,
    inputTokens: res.usage.in, // including cached and cache-write tokens
    outputTokens: res.usage.out,
    responseId: res.id,
    finishReason: 'stop',
    startedAt,
  });
  interaction.recordToolCall(1, [{ id: 'call_1', name: 'lookup_order', args: { orderId: 'A1' } }]);
  interaction.recordToolResult('call_1', {
    error: false,
    durationMs: 120,
    result: { status: 'shipped' },
  });
});
```

| `LlmCall` field                         | Meaning                                                                                                                                  |
| --------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------- |
| `provider`                              | OpenTelemetry `gen_ai.provider.name` value (`openai`, `anthropic`, `aws.bedrock`, ...)                                                   |
| `model`, `requestedModel`               | Model that served the call; the requested one, sent only when a router or fallback served another                                        |
| `inputTokens`, `outputTokens`           | `inputTokens` includes cached and cache-write tokens                                                                                     |
| `reasoningTokens`                       | Provider-reported reasoning/thinking tokens; a subset of `outputTokens`, omitted if unavailable                                          |
| `cachedInputTokens`, `cacheWriteTokens` | Subsets of `inputTokens`, priced at their own rates                                                                                      |
| `cacheWrite1hTokens`                    | Anthropic 1-hour cache writes, a subset of `cacheWriteTokens`                                                                            |
| `costUsd`                               | Cost the framework reported; wins over registered and default prices                                                                     |
| `serviceTier`, `serverToolCalls`        | Provider service tier (normalised to `batch`, `flex`, `standard`, `fast` or `other`); hosted tools billed per call (`{ web_search: 2 }`) |
| `usageKnown`                            | Default `true`; `false` when tokens are unknown or partial: the call stays unpriced                                                      |
| `errorType`, `errorCount`               | Set for a failed call (unpriced unless `costUsd` is given); failed calls in an aggregate (default `callCount`)                           |
| `finishReason`                          | Provider finish reason; `length`, `max_tokens` and `content_filter` decide the answer's status ([above](#interactions))                  |
| `callCount`, `agentName`                | Calls this record stands for (default 1); `usage_breakdown` label                                                                        |
| `responseId`                            | Provider response ID; a repeated one (per provider) is counted once                                                                      |
| `startedAt`, `endedAt`                  | Epoch ms (`endedAt` defaults to now), to match a call that spans also report                                                             |
| `outputText`                            | The call's answer text, for a configured classifier                                                                                      |

`recordToolCall(count, calls?)` counts tool calls; each `ToolCall` takes `id` (a repeated one is merged), `name` (`mcp__server__tool` names are split), `mcpServer`, `parentTool`, `agentName`, `error`, `errorType`, `durationMs` (measured, never estimated) and `args` / `result` (for [declared tool events](events.md#declared-tool-events) only, never sent). `recordToolResult(id, { error, errorType, durationMs, result })` completes a recorded call by `id`.

Framework spans and observation limits: [Tracing](tracing.md#framework-spans).

## Gateways and routers

- **OpenRouter**: `wrapOpenAI(new OpenAI({ baseURL: 'https://openrouter.ai/api/v1' }), { provider: 'openrouter' })`. Its `usage.cost` is the call's cost.
- **LiteLLM proxy**: `wrapOpenAI(new OpenAI({ baseURL: 'http://localhost:4000/v1' }), { provider: 'litellm' })`. The served deployment comes from the `x-litellm-model-name` header (the body's `model` is the alias you asked for), the cost from `x-litellm-response-cost`, or from `usage.cost` in a stream. Node.js reaches LiteLLM through its proxy only; the Python SDK also instruments the LiteLLM SDK.
- **Vercel AI Gateway** (Node.js only): `rudderstackMiddleware` on a `gateway(...)` model ([Vercel AI SDK](integrations.md#vercel-ai-sdk)) reads `providerMetadata.gateway`: `cost` (a decimal string) is the call's cost, ahead of registered prices, streamed or not; `routing.finalProvider` is the provider that served it (`bedrock` → `aws.bedrock`), else the model's vendor prefix.

Gateways and routers (`openrouter`, `litellm`, `gateway`) may serve another model than the one requested. `model` / `primary_model` keep the full served name (`openai/gpt-4o`) and the call is reported under its vendor prefix (`openai`; the shared table in `spec/fixtures/providers-v0.1.json` names aliases such as `mistralai` → `mistral`); a served model without a prefix keeps the gateway's name. `requested_model`, on `usage_breakdown` entries and `ai_llm_response_received`, holds the requested model when another one served the call (not for a dated version of it). See [Cost](configuration.md#cost) for price precedence.

## Compatibility

The adapter and tracing packages are optional peer dependencies. The lowest/latest peer matrix runs on main, release PRs and manual runs; ordinary PR unit tests use the pinned development versions.

| Package                                                                    | Supported                                                          | Tested in CI                                                    |
| -------------------------------------------------------------------------- | ------------------------------------------------------------------ | --------------------------------------------------------------- |
| Node.js                                                                    | `>=24`                                                             | 24, 26 on main, release PRs and manual runs; 26 on ordinary PRs |
| `openai`                                                                   | `>=5.0.0 <8.0.0`                                                   | 5.0.0 and latest 7.x                                            |
| `@anthropic-ai/sdk`                                                        | `>=0.91.1 <2.0.0`                                                  | 0.91.1 and latest 1.x                                           |
| `@aws-sdk/client-bedrock-runtime`                                          | `>=3.779.0 <4.0.0`                                                 | 3.779.0 and latest 3.x                                          |
| `@google/genai`                                                            | `>=1.41.0 <4.0.0`                                                  | 1.41.0 and latest 3.x                                           |
| `@google/adk`                                                              | `>=2.5.0 <3.0.0`                                                   | 2.5.0 and latest 2.x                                            |
| `ai` (Vercel AI SDK)                                                       | `>=5.0.0 <8.0.0`                                                   | 5.0.0, 6.0.0, 7.0.0 and the latest of each                      |
| `@langchain/core`                                                          | `>=1.1.28 <2.0.0`                                                  | 1.1.28 and latest 1.x                                           |
| `@anthropic-ai/claude-agent-sdk`                                           | `>=0.3.142 <0.4.0`                                                 | 0.3.142 and latest 0.3.x                                        |
| `@mastra/core`                                                             | `>=1.81.0 <2.0.0`                                                  | 1.81.0 and latest 1.x                                           |
| `@openai/agents`                                                           | `>=0.17.1 <0.26.0`                                                 | 0.17.1 and latest 0.25.x                                        |
| `@modelcontextprotocol/sdk` (MCP servers)                                  | `>=1.32.0 <2.0.0`                                                  | 1.32.0 and latest 1.x                                           |
| `@modelcontextprotocol/server` (MCP servers)                               | `>=2.0.0 <3.0.0`                                                   | 2.0.0 and latest 2.x                                            |
| `@opentelemetry/api` (tracing)                                             | `>=1.9.0 <2.0.0`                                                   | 1.9.0 and 1.9.1 (latest mode capped below 1.10.0)               |
| `@opentelemetry/sdk-trace-base`, `@opentelemetry/sdk-trace-node` (tracing) | `>=2.0.0 <3.0.0`                                                   | 2.0.0 and latest 2.x                                            |
| `@ai-sdk/otel` (Vercel AI SDK tracing)                                     | `>=1.0.0 <2.0.0`                                                   | 1.0.0 and latest 1.x                                            |
| `@rudderstack/rudder-sdk-node`                                             | `>=3.0.16 <4.0.0` (optional peer; any client with `track()` works) | 3.0.16                                                          |

`@openai/agents` 0.25 depends on `openai` 7.79.0 or later, 0.23.2 and 0.24 on 7.71.0 or later, 0.23.0 and 0.23.1 on 7.56.0 or later, and 0.22 on 7.45.1 or later. An app that passes its own `OpenAI` client to it (for example `new OpenAIProvider({ openAIClient })`) needs an `openai` at least that new, so npm installs one shared copy. With an older `openai`, npm installs a second copy for the Agents SDK, and TypeScript rejects the client with `TS2322`. Agents 0.17.1 to 0.21 accept `openai` 7.2.0 or later.

The Python SDK, [`rudderstack-ai`](https://github.com/rudderlabs/ai-sdk-python), sends the same events: both run the shared fixtures in [`spec/fixtures/`](../spec/fixtures).

## Cross-SDK differences

- Node.js only: Mastra (a Node.js framework), the Google ADK TypeScript plugin (Python ADK uses its native OTel spans with `product_events` instead), the Vercel AI SDK integration (and with it the Vercel AI Gateway and the `@rudderstack/ai/tracing/vercel-ai-sdk` span processor), `withAiContext` for Fetch-style handlers. Python only: the LiteLLM SDK integration (Node.js covers LiteLLM through its proxy), `aflush()`, `propagate()` (Node.js carries context through `AsyncLocalStorage`), the Django and Flask middleware, MCP servers on the `mcp` package.

Python supports LangChain, OpenAI Agents SDK and Claude Agent SDK;
Go has no LangChain, OpenAI Agents SDK, Claude Agent SDK or Vercel integration.
LangGraph and Deep Agents are covered through LangChain in Node and Python.

The Express/Connect and Node HTTP request middleware is also Node-only.

Runnable apps for every integration are in [`examples/`](../examples), including [LangGraph interrupt and resume](../examples/langgraph-checkpoint), [Deep Agents across Claude and Gemini](../examples/deep-agents), [Claude subagents](../examples/claude-agent-sdk-subagents), a [cookieless bot](../examples/cookieless-bot) and [stream failures](../examples/streaming-failures).

Go exception: with `emit_spans` off, a value's own `MarshalJSON` or `MarshalText` output is stripped as plain data; bytes that the marshaler encodes as ordinary text, including base64, can reach per-call content. This preserves the app's chosen serialized representation; spans on inspects native fields first.
