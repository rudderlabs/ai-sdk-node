# Integrations

Setup, options and edge cases per integration. The rules every integration shares (one interaction per user turn, streams, flushing) are in the [README](integrations.md#interactions).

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
- **Streams.** Returning a `Response` with a body, a `ReadableStream`, an async generator, or a provider SDK stream (`openai.chat.completions.create({ stream: true })`, `anthropic.messages.stream()`) keeps the interaction open until the stream ends; provider streams are returned as is, still yours to read. Anything consumed after the callback returned in another way needs `interaction.bind(stream)`. A provider stream you stop reading early (`break`, an abort, or still open when the interaction ends) is recorded as a cancelled call with the tokens seen so far, unpriced; the SDK never closes your stream.
- **Calls outside an interaction** each send their own `ai_response_received` (`trigger: system` unless the context has an identity). A call that runs after its interaction ended logs a warning and becomes a separate answer whose `parent_interaction_id` is the ended one. Neither is classified.
- **Manual control**: `const interaction = startInteraction(options)`, then `interaction.run(fn)` (any number of times) and `interaction.end({ status?, errorType?, responseText?, extraProperties? })`. An invalid `status` logs a warning and the status is derived from the calls.
- **Per-interaction overrides**: `analytics`, `captureContent`, `toolBreakdown`, `classify`, `identityFromCookies`, `context` (merged into every event's context).
- **Failure isolation**: tracking never throws into your code. Provider errors are recorded and rethrown unchanged; the SDK never throws into your LLM call or `flush()`. Delivery errors belong to the RudderStack client: handle them with its `errorHandler` option (`new Analytics(key, { errorHandler })`), and an unhandled client error can still surface from the client's own timers.

Rules that apply to all of them, because breaking them produces wrong numbers:

- **One `aiInteraction` per user turn**, not per conversation or per process. Pass your chat or thread ID as `conversationId` so turns group into a conversation. A one-shot feature with no thread (a Generate button, a suggested fix) sets `oneShot: true`: without an explicit or context conversation ID, `conversation_id` is the interaction's ID. The default still mints a separate conversation ID.
- **Resending the history each turn is fine** (`useChat`, a LangGraph checkpointer, your own message array): each turn reports only the calls it made, and the resent messages count as that call's input tokens, as the provider bills them.
- **Streaming**: return the stream (or a streaming `Response`) from the `aiInteraction` callback, or pass it through `interaction.bind(stream)`. The interaction then ends when the stream does. A call that runs after its interaction ended is reported as a separate answer, with a warning.
- **One integration per call path**: a call reported twice with the same provider response ID counts once, but do not stack a LangChain handler on a wrapped client on purpose.
- **Serverless and workers**: `await flush()` before the handler returns ([details](configuration.md#flush-and-shutdown)).

## OpenAI

```ts
import OpenAI from 'openai';
import { wrapOpenAI } from '@rudderstack/ai/openai';

const openai = wrapOpenAI(new OpenAI(), { analytics, provider: 'openai', streamUsage: true });
```

Tracks `chat.completions.create`, `responses.create` and `beta.responses.create`, streaming or not, the helpers built on them (`chat.completions.parse()`, `.stream()`, `.runTools()`, `responses.parse()`, `.stream()`), and clients made with `.withOptions()`. `.withResponse()` keeps working. `wrapped.unwrapped` returns the original client. Peer: `openai` `>=7.0.0 <8.0.0`.

| Option        | Default                   | Meaning                                                                                                          |
| ------------- | ------------------------- | ---------------------------------------------------------------------------------------------------------------- |
| `analytics`   | none                      | Client for calls when no interaction or context names one                                                        |
| `provider`    | `openai`                  | Provider label for compatible endpoints (`openrouter`, `litellm`, `azure.ai.openai`, `vllm`, ...)                |
| `streamUsage` | every host, with fallback | Add `stream_options.include_usage` to streamed Chat Completions (the extra usage chunk is hidden from your code) |

- By default `stream_options` is sent to every host. A request the endpoint rejects (HTTP 400 or 422 naming the parameter, or with no error code) is sent once more as you wrote it, so a working call never breaks; once a host names the parameter, that client and its `withOptions()` copies stop adding it there. Other rejections (a content filter, a prompt too long) are not resent. `streamUsage: true` always adds it (no resend); `false` never does. Without usage, a streamed call has no tokens and no cost.
- `finish_reason` uses Chat Completions' terms on both APIs: a Responses output with only tool calls is `tool_calls`, `incomplete` at `max_output_tokens` is `length`, and a refusal (`message.refusal`, a Responses `refusal` part) is `refusal`; a streamed Chat Completions refusal keeps the wire's `stop`; Responses `incomplete` for `content_filter` is `content_filter`. When the answer's last call finished at `length` the answer is `response_status: incomplete` with `error_type: length`, and at `content_filter` it is `error` with `error_type: content_filter`, streamed or not, `parse()` or not; the call keeps its tokens and cost. A refusal is visible through `finish_reason` only and stays `success`.
- `service_tier` (Chat Completions and Responses) is sent as `service_tier`. Responses `web_search_call`, `file_search_call`, `code_interpreter_call` and `image_generation_call` items count as server tool calls by kind; function, custom, MCP and computer calls do not. Calls of the Responses `mcp` tool get no RudderStack `_meta` keys ([MCP joins](mcp.md#joining-the-calling-agent)): OpenAI's servers make them, not this process.
- In a chat app the Responses API's `previous_response_id` keeps history on OpenAI's side; nothing changes for tracking.
- Gateways: with `provider: 'openrouter'` or `'litellm'`, the call is reported under the served model's vendor prefix, OpenRouter's and the LiteLLM proxy's `usage.cost` (or the proxy's `x-litellm-response-cost` header) is its cost, and the LiteLLM proxy's `x-litellm-model-name` header is its served model. See [Gateways and routers](integrations.md#gateways-and-routers).
- Not tracked: non-streamed `background: true` responses (only queued; they pass through, and polling is not intercepted), `Stream.tee()`, and a call consumed only through `.asResponse()`. OpenAI tool results carry no error flag, so `tool_breakdown` has no `error_count` for OpenAI.

For streamed Chat Completions the wrapper requests usage (`stream_options.include_usage`) on every host, including OpenAI-compatible endpoints (Azure, Groq, OpenRouter, Ollama, vLLM). A request the host rejects (HTTP 400 or 422 naming the parameter, or with no error code) is sent once more without it, and once a host names it that client stops adding it there; `streamUsage: false` never adds it. Without usage, a streamed call has no token counts or cost.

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

`trackedRun(runner, agent, input, runOptions?, tracking?)` runs `runner.run` and reports the whole run, across handoffs, as one interaction; inside `aiInteraction` (or with `tracking.interaction`) it reports into that one instead. `trackedRunStreamed` does the same for `runner.run(..., { stream: true })`. If tracking cannot start, the run goes untracked with a warning. Peer: `@openai/agents` `>=0.20.0 <0.21.0`.

Models resolved by a custom provider whose class cannot be observed (for example, a plain-object provider) are first seen when called, so their calls are counted as before this fix. An `aisdk()` model behind such a provider may be counted from both its response and its span.

| `tracking` option | Default            | Meaning                                                                      |
| ----------------- | ------------------ | ---------------------------------------------------------------------------- |
| `analytics`       | none               | Client for runs when no interaction or context names one                     |
| `interaction`     | the active one     | Report into this interaction                                                 |
| `emitPrompt`      | `true`             | Send `ai_user_prompt_created` for interactions the helpers open              |
| `provider`        | `openai`           | Label for every model call, for OpenAI-compatible endpoints                  |
| `classify`        | `false`            | Classify interactions the helpers open                                       |
| `promptText`      | the `input` string | Prompt text (sent only with content capture on)                              |
| other             | -                  | Every `startInteraction` option (`userId`, `conversationId`, `feature`, ...) |

- **Model calls:** each model response is one call, attributed to the agent that made it (`agent_name` in `usage_breakdown`), with the agent's configured model name (the runner's when the agent names none; the provider's when the model is an object), input, output, reasoning (when the provider reports them) and cached tokens, and `finish_reason: stop` for a completed response. A response that `wrapOpenAI` already recorded (the same provider response ID) is counted once and gains the agent name.
- **Tools:** every tool the model requested is a tool call: function tools, hosted tools (`web_search`) and handoffs (`transfer_to_<agent>`). A local function tool also reports its duration and outcome; the Agents SDK's default failure output ("An error occurred while running the tool.") counts as a failure. Hosted tools and handoffs have no known outcome.
- **Agents used as tools:** the nested run's model calls are recorded from Agents SDK trace spans and attributed to the nested agent, with the model name the provider reported. This needs Agents SDK tracing (on by default; `tracingDisabled` or `OPENAI_AGENTS_DISABLE_TRACING` turn it off, and then only the top-level calls are counted). The nested run's own tools are not tracked. The helpers register a process-wide trace processor once and leave exporters alone; if you replace processors with `setTraceProcessors`, include `registerOpenAIAgentsTracing()`'s processor.
- **Failures:** a guardrail tripwire ends the run with `response_status: error` and `error_type: guardrail_trip`; `MaxTurnsExceededError` with `response_status: incomplete` and `error_type: max_turns`. A response cut off at the token limit (Responses `incomplete` at `max_output_tokens`, on which the Agents SDK raises `ModelBehaviorError`; Chat Completions `finish_reason: length`) is a call with `finish_reason: length` that keeps its usage, and the run ends `response_status: incomplete` with `error_type: length`. Recognising the raised case reads the response from Agents SDK trace spans, so it needs tracing on. A provider error fails the call in flight (attributed to the running agent) and the run; calls before it keep their usage (with tracing off, only when the Agents SDK raised the error).
- **Per-call content:** with `emitLlmCalls` and `captureContent`, a call's `input_messages` come from the model span, which carries the request only while Agents SDK sensitive trace data is on (the default); the Python SDK reads it from its `on_llm_start` hook and so also has it with sensitive data off. The JS Agents SDK has no model-call start hook to match (`agent_start` fires per agent turn, before the input filter, and the app must attach it to the runner), so with sensitive data off only `call_index`, `output_text` and `output_tool_calls` are sent.
- **Approvals:** a run that stops with `interruptions` (a tool with `needsApproval`) ends the answer `paused` with `pause_reason: approval`; resume it from `result.state` as a new run.
- **Billing fields:** each model response's `service_tier` and Responses hosted tools billed per call (`web_search`, `file_search`, `code_interpreter`, `image_generation`) are sent as `service_tier` and server tool calls.
- **MCP:** pass `toolMetaResolver: rudderStackMcpToolMeta()` to `MCPServerStdio`, `MCPServerStreamableHttp` or `MCPServerSSE` to add `com.rudderstack/interaction_id` to each `tools/call` `_meta` in a tracked run, plus `com.rudderstack/trace_id` when the interaction has a `trace_id` (the server keeps either only as a UUID or 32 hex digits), and the W3C `traceparent` only when a span processor with `linkTraceId: true` linked the interaction and the active OpenTelemetry span is in that trace. By default neither trace key is sent ([details](mcp.md#joining-the-calling-agent)). It takes your own resolver, whose keys win. Hosted MCP tools (`hostedMcpTool`) get no `_meta`: OpenAI's servers make those calls. A local MCP server's tool calls carry its name as `mcp_server` in `tool_breakdown`, read from the Agents SDK function span, so this needs tracing on.
- **Conversation:** tracking `conversationId`, then `runOptions.conversationId`, then the session's ID, then a generated ID.
- **Streaming:** the interaction ends when the run completes or fails, or when you stop consuming the stream (`cancelled`). Consume the returned result, `toStream()` or `toTextStream()`, or await `completed`; returned from `aiInteraction`, the outer interaction stays open until then.
- **Exports:** `trackedRun`, `trackedRunStreamed`, `rudderStackMcpToolMeta`, `registerOpenAIAgentsTracing` (idempotent; returns the process-wide `RudderStackAgentsTraceProcessor`) and the `OpenAIAgentsTrackingOptions` type.

One run is one interaction (`trackedRunStreamed` for streamed runs): every model call with the agent that made it (`agent_name` in `usage_breakdown`), function and hosted tools, handoffs, agents used as tools, guardrail trips (`error_type: guardrail_trip`) and failures. A run stopped at `maxTurns` or cut off at the output-token limit is `response_status: incomplete` (`error_type` `max_turns` or `length`, the call keeps its usage); a run waiting on a tool approval (`interruptions`) is `paused` with `pause_reason: approval`. A session's ID becomes `conversation_id`. Calls that `wrapOpenAI` also sees are counted once. For MCP servers, `toolMetaResolver: rudderStackMcpToolMeta()` sends the interaction's IDs in each `tools/call` `_meta` ([MCP servers](mcp.md#setup)). See [docs/integrations.md](integrations.md#openai-agents-sdk) for what needs Agents SDK tracing.

## Anthropic

```ts
import Anthropic from '@anthropic-ai/sdk';
import { wrapAnthropic } from '@rudderstack/ai/anthropic';

const anthropic = wrapAnthropic(new Anthropic(), { analytics });
```

Tracks `messages.create` (with or without `stream: true`), `beta.messages.create` and the helpers built on them: `messages.stream()`, `messages.parse()` and the beta tool runner. For `AnthropicBedrock` and `AnthropicVertex` pass `{ provider: 'aws.bedrock' }` or `{ provider: 'gcp.vertex_ai' }`. `wrapped.unwrapped` returns the original client. Peer: `@anthropic-ai/sdk` `>=0.100.0 <1.0.0`.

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

A registered Claude price also prices the Bedrock and Vertex model IDs: see [Cloud model IDs and pricing](configuration.md#cloud-model-ids-and-pricing).

## Amazon Bedrock

```ts
import { BedrockRuntimeClient, ConverseCommand } from '@aws-sdk/client-bedrock-runtime';
import { wrapBedrock } from '@rudderstack/ai/bedrock';

const bedrock = wrapBedrock(new BedrockRuntimeClient({ region: 'us-east-1' }), { analytics });
await bedrock.send(new ConverseCommand({ modelId, messages, toolConfig }));
```

Install `@aws-sdk/client-bedrock-runtime` (an optional peer, `>=3.779.0 <4.0.0`). Options are `analytics` (client for calls when no interaction or context names one), `callPurpose`, `fallbackUsed` and `byok`; the provider is always `aws.bedrock`. The wrapper proxies the AWS SDK v3 client's `send()` without modifying the client and tracks `ConverseCommand` and `ConverseStreamCommand`; the aggregated `BedrockRuntime` client's `converse()` and `converseStream()` are tracked through the same `send()`. Other commands pass through. `wrapped.unwrapped` returns the original client. Provider `aws.bedrock`, integration `bedrock`; `model` is the request `modelId` (Converse responses carry none) and `response_id` the AWS request ID (`$metadata.requestId`), for streams too. This is also the API Strands agents call.

- `input_tokens` = `inputTokens + cacheReadInputTokens + cacheWriteInputTokens` (AWS reports `inputTokens` without cache tokens); cache reads are also `cached_input_tokens` and cache writes `cache_write_tokens`. Streams report usage in the `metadata` event only.
- `finish_reason` from `stopReason`: `end_turn`, `stop_sequence` → `stop`; `tool_use` → `tool_calls`; `max_tokens` → `length`; `guardrail_intervened`, `content_filtered` → `content_filter`; anything else as sent. So `max_tokens` leaves the answer `incomplete` (`error_type: length`) and a guardrail or filter fails it (`error_type: content_filter`).
- Tool calls: every `toolUse` block; in a stream, `contentBlockStart.start.toolUse` plus the `toolUse.input` deltas of the same `contentBlockIndex`, parsed as JSON at the end. Tool outcomes: each `toolResult` block a later request in the same interaction sends back, `status: 'error'` a failure; its value is the single `json` block, the single `text` block (parsed when it is JSON), or the content as sent.
- Errors: the AWS SDK's `ThrottlingException` is `rate_limit`, `ValidationException` `invalid_request`, `AccessDeniedException` `auth_error`, and `$metadata.httpStatusCode` is used as the status. The SDK throws modelled stream exceptions from the stream iterator: that call fails with the mapped type and the tools seen so far count. A stream that ends without `messageStop` is an `api_error`. A call outside an interaction ends its answer with the error; inside `aiInteraction` the answer stays open (you may retry in it).
- A stream left early (`break`) or aborted with the `abortSignal` option of `send()` is a cancelled call: tokens kept, no cost.
- Not tracked: callback-style `send(command, callback)` and `send(command, options, callback)`.

The Python SDK wraps boto3's `converse` / `converse_stream`; there the stream is cancelled by closing it or stopping iteration.

Tracks `send()` of `ConverseCommand` and `ConverseStreamCommand`, and `converse()` / `converseStream()` of the aggregated `BedrockRuntime` client. Other commands and callback-style `send(command, callback)` pass through untracked. Provider `aws.bedrock`, integration `bedrock`, `model` the request `modelId`, `response_id` the AWS request ID.

- Usage: AWS `inputTokens` excludes cache reads and writes, so `input_tokens` = `inputTokens + cacheReadInputTokens + cacheWriteInputTokens`. For 30 + 10 read + 5 written input and 8 output tokens at 3 / 15 / 0.3 / 3.75 USD per million: `input_tokens` 45, cost `(30×3 + 10×0.3 + 5×3.75 + 8×15) / 1e6` = 0.00023175.
- `finish_reason` from `stopReason`: `end_turn` and `stop_sequence` → `stop`, `tool_use` → `tool_calls`, `max_tokens` → `length`, `guardrail_intervened` and `content_filtered` → `content_filter`; other values as sent.
- Tool calls from `toolUse` blocks (streamed ones by content block index); outcomes from the `toolResult` blocks (`status: 'error'` is a failure) a later request in the same interaction sends back.
- Errors: `ThrottlingException` is `rate_limit`, `ValidationException` `invalid_request`, `AccessDeniedException` `auth_error`, otherwise the HTTP status from `$metadata`. A stream that throws mid-way, or ends without `messageStop`, is a failed call; inside your own `aiInteraction` the answer stays open, so you can retry in it.
- A stream you stop early (`break`, or `abortSignal`) is a cancelled call: tokens kept, no cost.

The Python SDK wraps boto3's `converse` / `converse_stream` instead of `send()`.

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

Tracks `models.generateContent`, `models.generateContentStream` and the `sendMessage` / `sendMessageStream` of chats from `chats.create`, including parallel function calls and automatic function calling. Provider is `gcp.gemini` for the Gemini API and `gcp.vertex_ai` for a Vertex AI client (`vertexai: true`), the OpenTelemetry `gen_ai.provider.name` values every integration sends; pass `provider` to override it. The two are priced separately: register a price for each provider you call. Prices registered under the 0.4.0 labels still apply: `google` prices `gcp.gemini` calls and `google.vertex` prices `gcp.vertex_ai` calls. `wrapped.unwrapped` returns the original client. Peer: `@google/genai` `>=2.0.0 <3.0.0`.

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
- `embedContent` and every other method pass through untracked: AI events v0.4 has no embedding event.

Tracks `models.generateContent`, `models.generateContentStream` and the `sendMessage` / `sendMessageStream` of chats from `chats.create`, including parallel function calls and automatic function calling. Provider `gcp.gemini` for the Gemini API, `gcp.vertex_ai` for a Vertex AI client (`vertexai: true`); the `provider` option overrides it. The two are priced separately, so register each provider you call; prices registered under `google` and `google.vertex` (the labels before 0.5.0) still price `gcp.gemini` and `gcp.vertex_ai` calls.

- Thinking tokens (`thoughtsTokenCount`) are output tokens and `reasoning_tokens`; input + output equals Google's `totalTokenCount`.
- Automatic function calling without streaming returns only the last request's usage: the call counts every request but is left unpriced. A stream reports every request's usage.
- `embedContent` and every other method pass through untracked.

Details: [docs/integrations.md](integrations.md#google-gen-ai), example: [`examples/google-genai`](../examples/google-genai).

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

**In a chat app** (`useChat`): the client sends the chat `id` and the whole message history on every request. Open one `aiInteraction` per request with `conversationId: id`, and return the streamed `Response` (see the [README](integrations.md#vercel-ai-sdk)). With Express, the response is piped after your handler returns, so bind the stream:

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
- Vercel AI Gateway (`gateway('openai/gpt-4o')`, Node.js only): `providerMetadata.gateway.cost` (a decimal string) is the call's cost, ahead of registered prices, streamed or not; `routing.finalProvider` is the provider that served it (`bedrock` → `aws.bedrock`), else the model's vendor prefix. `model` is the served model and `requested_model` the gateway model ID when they differ.
- Tracing the AI SDK with OpenTelemetry instead (or as well): [docs/tracing.md](tracing.md#vercel-ai-sdk-v7).

Every step of the tool loop lands in the one answer. With Express, pass `interaction.bind(...)` the UI message stream before piping it. A client that disconnects mid-stream produces `response_status: cancelled`. A step that ends on a tool-approval request ends the answer `paused` (`pause_reason: approval`) unless a later call in the interaction answers it.

## LangChain and LangGraph

```ts
import { RudderStackCallbackHandler } from '@rudderstack/ai/langchain';

const handler = new RudderStackCallbackHandler({ agentName: 'support_agent' });
```

Works with any chat model, chain, agent or LangGraph.js graph, for every provider LangChain supports. Peer: `@langchain/core` `>=1.2.14 <2.0.0`. Pass the handler in the `invoke` / `stream` config, not the model constructor: a constructor handler never sees the agent's run, so each model call would become its own answer (it logs a warning).

| Option       | Default | Meaning                                                                    |
| ------------ | ------- | -------------------------------------------------------------------------- |
| `analytics`  | none    | Client for runs when no interaction or context names one                   |
| `agentName`  | none    | Default `agent_name` in `usage_breakdown`                                  |
| `emitPrompt` | `true`  | Send `ai_user_prompt_created` for interactions the handler opens           |
| `trigger`    | `user`  | Trigger of interactions the handler opens (`system` for background agents) |

**Inside `aiInteraction`** (recommended) every model call reports into it, and wrapped clients called inside the run join the same answer. For LangGraph with a checkpointer, pass the `thread_id` as `conversationId`. Agent attribution prefers `agent_name`/`lc_agent_name` metadata, then an `agent:<name>` tag, an inherited parent agent, the handler's `agentName`, and finally the top-level run name. That last fallback labels LangGraph/Deep Agents roots without relabeling their child runs.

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

Pass the handler in the `invoke` / `stream` config, not the model constructor (it warns). Without `aiInteraction`, each top-level run opens its own interaction with identity from run `metadata` (`user_id`, `conversation_id`, else LangGraph's `thread_id`, ...), and is not classified. A graph stopped at `interrupt()` ends its answer as `response_status: paused`; pass the same `interaction_id` metadata to the resume so it reports the same turn ([example](../examples/langgraph-checkpoint)).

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

The optional peer is `@mastra/core >=1.82.0 <2.0.0`. The tested minimum is 1.82.0,
paired with `@mastra/observability` 1.23.1 and the AI SDK v7 Anthropic provider
4.0.89. The exporter implements the core interface directly; it has no runtime
dependency on `@mastra/observability`.

Each root `AGENT_RUN` or `WORKFLOW_RUN` opens one interaction on span start and
emits exactly one `ai_response_received` on span end. Each model request records
one call, with model/provider, input/output tokens, cache reads/writes (including
one-hour writes), reasoning tokens when reported, finish reason, and time to
first token. A `MODEL_STEP` is one call, except when Mastra sends more than one request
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
inference nor generation usage is counted again. Register your rates with
`registerPrice` / `registerPrices` to compute cost through the shared pricing core.

Nested agents, including Mastra's built-in agent tools and agents inside workflows,
contribute calls to the root answer with their own `agent_name` in `usage_breakdown`.
They do not emit a second answer or repeat aggregated usage. Tools record measured
duration, success/failure and agent attribution in `tool_breakdown` when enabled;
nested tools include `parent_tool`, and MCP tools include `mcp_server`. An independent
run started after an ended interaction links to it with `parent_interaction_id`.

**Context:** real Agent tests with Mastra's event bus confirm that AsyncLocalStorage
survives to the exporter. At root start the exporter captures the active
`aiInteraction`, then associates subsequent events by Mastra trace ID. It reports
into that interaction and leaves its ending to the caller. Await generation or
consume `agent.stream(...).fullStream` inside the interaction callback; for a stream
consumed later, return `interaction.bind(result.fullStream)`. If context is unavailable,
pass `interaction` explicitly to the exporter (use an exporter per request).
Without either, the exporter opens the root interaction itself. Explicit options
win over `span.metadata` identity and `AgentRunAttributes.conversationId`;
`sessionId` is forwarded as `context.sessionId`. `client` (or `analytics`) falls back
behind the active interaction's client, matching the other adapters.

The exporter accepts the same interaction/product options as `startInteraction`,
plus `client`, `interaction`, `sessionId`, and an `agentName` fallback. Prompt and
answer capture is off by default; `captureContent` and global masking/redaction
rules apply through the shared core. Per-call text requires both `captureContent`
and `emitLlmCalls`. Tool arguments/results are passed only to declared tool rules,
which apply the same capture and redaction policy as the other adapters.

Errors map through the core classifier; provider errors retain their category,
and aborted runs are cancelled. Drain Mastra's observability bus (`observability.flush()`)
before calling `exporter.flush()` or `shutdown()`. `flush()` sends what is queued and
leaves runs in flight open, so it is safe in a server handling concurrent requests.
`shutdown()` also ends unfinished interactions the exporter owns as cancelled and
ignores later exports. Borrowed interactions remain caller-owned.

Mastra spans do **not** emit `ai_otel_span`, including with `emitSpans` enabled.
Mastra span export under `emitSpans` belongs to the SDK-6799 follow-up.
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

**Context:** real Runner tests confirm AsyncLocalStorage survives into the plugin's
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
to `content_filter`. Register your rates with `registerPrice` to compute cost.
Failed model calls are unpriced and use the core error classifier. Run and agent
errors fail the one answer without emitting raw error messages.

Tools include name, duration, success/failure and `agent_name` in `tool_breakdown`
when enabled. ADK calls the after-tool hook after its tool-error hook too; the
plugin deduplicates those notifications. `transfer_to_agent` and parallel
sub-agents contribute their own model calls within the parent interaction.

An agent run through `AgentTool` counts in the same answer too: its model calls,
tokens and cost, and its tools under its own `agent_name` with the AgentTool as
`parent_tool`. Nested AgentTools work the same way. A failed child run marks its
AgentTool call failed in `tool_breakdown`; the answer's status follows the parent
run, as for any failed tool. ADK runs the child in a new Runner without the parent's
plugins, so the plugin has two side effects:

- The first time an AgentTool runs, the plugin appends one `beforeAgentCallback` to
  the AgentTool's agent and its sub-agents, after their own callbacks (ADK can start
  a later AgentTool run at the sub-agent that answered last). All plugin instances
  share it. It registers the calling plugin on the child's Runner when the run
  belongs to a tracked turn, and does nothing otherwise.
- ADK logs `Plugin 'rudderstack' registered.` at INFO level once per AgentTool call.

This relies on two ADK internals that ADK's TypeScript types mark private:
AgentTool's `agent` field, and the tool context that AgentTool's Runner holds in its
`ForwardingArtifactService`, which matches a child run to the exact AgentTool call.
If a later ADK hides either, child runs go uncounted again; the AgentTool call itself
is still recorded. They also go uncounted when the agent's `beforeAgentCallback`
array is frozen.

`captureContent` is off by default. Opting in uses the shared masking and redaction
pipeline for prompt, answer and per-call messages. Per-call content also requires
`emitLlmCalls`. Tool arguments/results are passed to the core's tool-rule pipeline,
which controls content capture and masking just as for other adapters.
All plugin callbacks return `undefined` and contain tracking failures with `safe()`;
they do not replace ADK events or results.

The plugin never emits `ai_otel_span`, even with `emitSpans` enabled. ADK span export
under `emitSpans` belongs to SDK-6799. This integration is **Node.js only**: ADK also
has Python and Go SDKs. In Python, ADK's native OTel spans with `product_events`
give the same answer ([guide](https://github.com/rudderlabs/ai-sdk-python/blob/main/docs/tracing.md#google-adk));
ADK Go's spans don't map cleanly yet. See the [runnable example](../examples/google-adk).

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

`trackedQuery` is a drop-in for `query()` and keeps its control methods (`interrupt()`, `setPermissionMode()`, ...). Cost, tokens and models come from the SDK's result messages, including the SDK's own cost. Peer: `@anthropic-ai/claude-agent-sdk` `>=0.3.142 <0.4.0`.

The second argument takes every `startInteraction` option (`userId`, `conversationId`, `feature`, `classify`, ...) plus `analytics` (client when no interaction or context names one), `interaction` (report into this one instead of the active one), `usageBaseline` (below), `onUsageSnapshot`, `agentName`, `primary` and `requireInteraction` (default `false`).

Pass `agentName` to `trackedQuery` or `trackMessages` to label a run, for example `trackMessages(query(params), { agentName: 'router' })`. Runs named `router`, `main` and `summarizer` inside one interaction produce separate `usage_breakdown` entries with `agent_name`, tokens and cost. Claude subagent names take precedence; calls and tools without a derived subagent name use the run's name. Omitting the option preserves unnamed main-loop groups. An untracked stream with `requireInteraction: true` ignores it.

Pass `primary: true` to `trackedQuery` or `trackMessages` to use that run's main model (the served model of its main-loop calls) for `primary_model` and `primary_provider`. For router (haiku) → main (sonnet, primary) → summarizer (haiku), the primary model stays sonnet. The option works with `agentName`; if several runs are marked, the last started marked run that records a successful call wins, regardless of result or cleanup order. It defaults to `false`, preserving the last-successful-call rule. A marked run that records no successful call leaves that rule in place; a successful result stays primary even if a later consumer or stream error occurs. An untracked stream ignores it.

**Without an outer interaction each run opens its own interaction, one per turn.** `requireInteraction: true` requires a current or explicitly supplied interaction; otherwise it warns once and passes the stream through untracked. End your interaction only after consuming the tracked stream fully, or pass an explicit status (`interaction.end({ status: 'success' })`); ending early without a status records an empty `cancelled` answer.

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

Without a baseline the turn reports the main loop's tokens from the result's per-turn usage and subagents' from their messages, priced with your registered prices, and no SDK cost; models that appear only in the SDK's totals (its internal calls) are left out. A subagent's calls and tools are attributed to the `subagent_type` of the `Task` / `Agent` call that launched it (else the message's own `subagent_type`), and its tools carry that call's name as `parent_tool`. Each model's tokens and cost add up to `modelUsage`; how they are split between agents: [multi-agent](integrations.md#multi-agent).

- **Your own `query()` loop**: `trackMessages(query(...), options)` passes the messages through and tracks them (`resumed: true` for a stream continuing a session this process has not seen and no baseline is known). `recordClaudeResult(result, options)` maps a single `result` message into the given, active or a new interaction (no prompt event) and returns the `ai_response_received` properties when it ends it; besides the tracking options it takes `end` (default `true`), `callsByModel` (API calls per `modelUsage` key; default `num_turns` for the most expensive model, 1 for the others) and `resumed`.
- Status: error results map to `error_type` `max_turns`, `max_budget_usd`, `during_execution`, `max_structured_output_retries`, or `no_result` when the CLI exits without a result; `max_turns` and `max_budget_usd` leave the answer `incomplete`. A successful result whose `stop_reason` is `max_tokens` is `incomplete` with `error_type: length`. A failed final API call (`is_error` on a `success` result) maps by `api_error_status`: 429 `rate_limit`, 401/403 `auth_error`, 400/422 `invalid_request`, 408/504 `timeout`, else `api_error`. An aborted turn (`terminal_reason: aborted...`, or the `abortController` fired) is `cancelled`. A turn ended by a deferred tool call (`terminal_reason: tool_deferred`) is `paused` with `pause_reason: deferred_tool`. The main loop's call carries the result's `stop_reason` as `finish_reason`. The main loop's calls carry the result's `service_tier`, server tool calls and 1-hour cache writes, shared across every deployed ID they ran under; subagent calls do not (only `result.usage` reports them). With `emitLlmCalls`, `ai_llm_response_received` is per model and turn, not per API call. MCP tool names are `mcp__<server>__<tool>`. Consumer-injected cancellation (`AbortError` in Node, `CancelledError` in Python) through `throw` / `athrow` reports `cancelled`; other injected exceptions report `app_error`. Provider iteration failures retain provider classification, and the original exception is re-raised unchanged.
- Outbound MCP calls get no RudderStack `_meta` keys: the CLI process makes them and the SDK has no hook to add request `_meta`.

**Without an outer interaction, each run opens its own interaction (one per turn).** The interaction is taken when the stream is first read. Set `requireInteraction: true` on `trackedQuery` or `trackMessages` to warn once and pass the stream through untracked when no interaction is current or explicitly supplied. Default: `false`. End an outer interaction only after the tracked stream is fully consumed, or pass an explicit status to `interaction.end({ status })`; ending early without a status records an empty `cancelled` answer.

Pass `agentName` to `trackedQuery` or `trackMessages` to label a run, for example `trackMessages(query(params), { agentName: 'router' })`. Runs named `router`, `main` and `summarizer` inside one interaction produce separate `usage_breakdown` entries with `agent_name`, tokens and cost. Claude subagent names take precedence; calls and tools without a derived subagent name use the run's name. Omitting the option preserves unnamed main-loop groups. An untracked stream with `requireInteraction: true` ignores it.

Pass `primary: true` to `trackedQuery` or `trackMessages` to use that run's main model (the served model of its main-loop calls) for `primary_model` and `primary_provider`. For router (haiku) → main (sonnet, primary) → summarizer (haiku), the primary model stays sonnet. The option works with `agentName`; if several runs are marked, the last started marked run that records a successful call wins, regardless of result or cleanup order. It defaults to `false`, preserving the last-successful-call rule. A marked run that records no successful call leaves that rule in place; a successful result stays primary even if a later consumer or stream error occurs. An untracked stream ignores it.

`onUsageSnapshot` is called exactly once at stream close, after unfinished-turn cleanup, with the latest fresh result snapshot (the same value `usageSnapshot(result)` returns), or `null` when the run ends without a result, or its last result is cancelled or empty; an error result that reports usage is still a valid baseline. A run that throws or has an unfinished later turn also delivers `null`. Each accepted streaming-input prompt needs a result: the snapshot stays stale until no accepted prompts remain unanswered, even before any user message or assistant output. Save on a value and delete your persisted baseline on `null`. It also runs for an untracked stream with `requireInteraction`. Async callbacks are accepted and run without delaying stream close. Callback failures are reported through `onError` as `user_callback`, without breaking the stream. `usageSnapshot(result)` still works independently.

`trackedQuery` is a drop-in for `query()`. A session resumed or continued (`resume`, `continue`) in another process restores its cumulative usage, so store `usageSnapshot(result)` with the session ID and pass it as `usageBaseline` next turn; without it the turn reports its own tokens, priced with your registered prices, and no SDK cost. Turns it opens are not classified unless you pass `classify: true` or wrap the turn in `aiInteraction`. A turn stopped at `maxTurns` or `maxBudgetUsd`, or cut off at `max_tokens`, is `response_status: incomplete`; a tool deferred by a `PreToolUse` hook ends it `paused` (`pause_reason: deferred_tool`).

Internal Claude CLI bookkeeping calls that appear only in `ResultMessage.modelUsage` are excluded when the tracked message stream proves no assistant response and no subagent used that model. A standalone `recordClaudeResult()` has no stream to distinguish them, so it maps every reported row.

## Request middleware

`@rudderstack/ai/middleware` opens an `aiContext` per request from the RudderStack JavaScript SDK (v3) cookies, so every interaction, wrapped call and `trackAction` in it takes the browser's `anonymousId`, `context.sessionId` and a fallback `userId`. No framework imports, no options.

```ts
import { aiContextMiddleware, withAiContext } from '@rudderstack/ai/middleware';

app.use(aiContextMiddleware()); // Express, Connect
export const POST = withAiContext(async (request: Request) => handle(request)); // Fetch-style handlers
```

A response closed before it finished (`aiContextMiddleware`) or an aborted `request.signal` (`withAiContext`) adds `client_disconnected: true` to the answer. Without middleware, pass `request` or `cookies` to `aiInteraction`, `startInteraction` or `aiContext`: see [Identity](configuration.md#identity-and-cookies).

When the browser runs the RudderStack JavaScript SDK (v3), its cookies give server-side AI events the browser's `anonymousId` and session, so they join the same user journey. Add the middleware (no framework dependency):

```ts
import { aiContextMiddleware, withAiContext } from '@rudderstack/ai/middleware';

app.use(aiContextMiddleware()); // Express, Connect
export const POST = withAiContext(async (request: Request) => handle(request)); // Next.js App Router
serve({ fetch: withAiContext(app.fetch) }); // Hono, or any Fetch-style handler
```

## Tracing only

No wrapper: OpenTelemetry spans from your instrumentation become the interaction's calls with `productEvents: true`.

```ts
import { configure, aiInteraction } from '@rudderstack/ai';
import { registerTracing } from '@rudderstack/ai/tracing';

configure({ analytics });
registerTracing({ productEvents: true });
```

Spans count only inside an open `aiInteraction`; spans outside one, or ending after it ended, produce no product events. A call seen both by a wrapper and by a span counts once. Which spans count: [docs/tracing.md](tracing.md#product-events-from-spans).

## Tool output failures

The one vendor output convention the wrappers read is top-level boolean `successful: false`. A function tool returning a plain object such as `{ "successful": false, "error": "backend down" }`, or a string containing that JSON object, counts as a failed call with `error_type: "api_error"` on its declared tool event and in `tool_breakdown`. This applies to OpenAI, Anthropic, Bedrock, Gemini, OpenAI Agents, Vercel AI SDK (including product events from tool spans), LangChain and Claude Agent SDK tool results.

String `"false"`, arrays, missing keys, true, nested `successful: false` and non-JSON strings retain their existing outcomes. Framework failure signals keep their existing categories and a call counts once. Returned content, duration and tool identity are preserved.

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
| `costUsd`                               | Cost the framework reported; wins over registered prices                                                                                 |
| `serviceTier`, `serverToolCalls`        | Provider service tier (normalised to `batch`, `flex`, `standard`, `fast` or `other`); hosted tools billed per call (`{ web_search: 2 }`) |
| `usageKnown`                            | Default `true`; `false` when tokens are unknown or partial: the call stays unpriced                                                      |
| `errorType`, `errorCount`               | Set for a failed call (unpriced unless `costUsd` is given); failed calls in an aggregate (default `callCount`)                           |
| `finishReason`                          | Provider finish reason; `length`, `max_tokens` and `content_filter` decide the answer's status ([above](#interactions))                  |
| `callCount`, `agentName`                | Calls this record stands for (default 1); `usage_breakdown` label                                                                        |
| `responseId`                            | Provider response ID; a repeated one (per provider) is counted once                                                                      |
| `startedAt`, `endedAt`                  | Epoch ms (`endedAt` defaults to now), to match a call that spans also report                                                             |
| `outputText`                            | The call's answer text, for a configured classifier                                                                                      |

`recordToolCall(count, calls?)` counts tool calls; each `ToolCall` takes `id` (a repeated one is merged), `name` (`mcp__server__tool` names are split), `mcpServer`, `parentTool`, `agentName`, `error`, `errorType`, `durationMs` (measured, never estimated) and `args` / `result` (for [declared tool events](events.md#declared-tool-events) only, never sent). `recordToolResult(id, { error, errorType, durationMs, result })` completes a recorded call by `id`.

Framework tracing is opt-in with `emitSpans`. LangChain follows `parentRunId`
(including retrievers), OpenAI Agents follows `parentId`, and Claude subagents
follow `parent_tool_use_id`. Wrapped model calls join integration model spans
instead of emitting duplicates. Vercel middleware observes model steps but cannot
observe local tool execution start/end; use manual `span()` for those tools.
Inputs, outputs, tool payloads and documents require `captureContent`.
See [tracing](tracing.md) for parent context, deduplication and observation limits.

Vercel AI SDK is Node-only. Python supports the other three framework integrations;
Go has no LangChain, OpenAI Agents SDK, Claude Agent SDK or Vercel integration.
LangGraph and Deep Agents are covered through LangChain in Node and Python.

The Express/Connect and Node HTTP request middleware is also Node-only.

`inputTokens` includes cached and cache-write tokens; see [`LlmCall`](integrations.md#other-frameworks) for every field. For frameworks with their own lifecycle hooks, `startInteraction(options)` creates an interaction without entering it: run the work in `interaction.run(fn)` and call `interaction.end()`.

## Gateways and routers

- **OpenRouter**: `wrapOpenAI(new OpenAI({ baseURL: 'https://openrouter.ai/api/v1' }), { provider: 'openrouter' })`. Its `usage.cost` is the call's cost.
- **LiteLLM proxy**: `wrapOpenAI(new OpenAI({ baseURL: 'http://localhost:4000/v1' }), { provider: 'litellm' })`. The served deployment comes from the `x-litellm-model-name` header (the body's `model` is the alias you asked for), the cost from `x-litellm-response-cost`, or from `usage.cost` in a stream. Node.js reaches LiteLLM through its proxy only; the Python SDK also instruments the LiteLLM SDK.
- **Vercel AI Gateway** (Node.js only): `rudderstackMiddleware` on a `gateway(...)` model ([Vercel AI SDK](integrations.md#vercel-ai-sdk)) reads `providerMetadata.gateway`: `cost` is the call's cost and `routing.finalProvider` the provider that served it.

A gateway's call is reported under the served model's vendor (`openai/gpt-4o` → `openai`, full name in `model`). When a router or fallback served another model than the one asked for, `requested_model` (on `usage_breakdown` entries and `ai_llm_response_received`) holds the requested one; a dated version of the same model is not another model. Cost: the provider's or gateway's reported cost, then your registered price (which also matches the name after the vendor prefix: `gpt-4o` prices `openai/gpt-4o-2024-08-06`), otherwise none.

## Compatibility

| Package                                                                    | Supported                                                          | Tested in CI                               |
| -------------------------------------------------------------------------- | ------------------------------------------------------------------ | ------------------------------------------ |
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

The Python SDK, [`rudderstack-ai`](https://github.com/rudderlabs/ai-sdk-python), sends the same events: both run the shared fixtures in [`spec/fixtures/`](../spec/fixtures).

## Cross-SDK differences

- Node.js only: Mastra (a Node.js framework), the Google ADK TypeScript plugin (Python ADK uses its native OTel spans with `product_events` instead), the Vercel AI SDK integration (and with it the Vercel AI Gateway and the `@rudderstack/ai/tracing/vercel-ai-sdk` span processor), `withAiContext` for Fetch-style handlers. Python only: the LiteLLM SDK integration (Node.js covers LiteLLM through its proxy), `aflush()`, `propagate()` (Node.js carries context through `AsyncLocalStorage`), the Django and Flask middleware, MCP servers on the `mcp` package.

## Multi-agent

`usage_breakdown` has one entry per agent, provider and model, and `tool_breakdown` one per agent, MCP server, tool and parent tool, so the same model or tool used by several agents stays apart. Agents are named by:

- LangChain.js / LangGraph.js: `agent_name` / `lc_agent_name` run metadata (Deep Agents subagents set it), an `agent:<name>` tag, the parent run's agent, the handler's `agentName`, else the root run's name (a LangGraph graph or Deep Agents agent). A tool run inside another tool run (a Deep Agents subagent inside `task`) has that tool as `parent_tool` in `tool_breakdown`.
- Claude Agent SDK: a subagent's calls and tools take the `subagent_type` of the `Task` / `Agent` call that launched it, and its tools carry that call's name as `parent_tool`; calls and tools without a derived subagent name use the run's `agentName`, when supplied. Each model's tokens and cost still add up to the SDK's `modelUsage`: a subagent's answer, which is not streamed, counts from its tool result's usage; when the streamed messages still fall short, the main loop keeps the result's own usage and the subagents share the rest, and a model's cost is split between its agents by Claude's price ratios.
- Vercel AI SDK middleware, `recordCall` and `recordToolCall`: the `agentName` you pass.

Every `usage_breakdown` entry has `cache_write_tokens` (summed in `total_cache_write_tokens`) and `error_count` (failed calls, retries included). Nested `aiTask`s report separately; roll a run tree up by `parent_interaction_id` ([query](events.md#nested-task-rollups)).
