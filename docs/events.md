# Events

Every event the SDK sends, with sample payloads. The JSON Schema is [`spec/ai-events-v0.4.schema.json`](../spec/ai-events-v0.4.schema.json) (shared byte for byte with the Python SDK); a RudderStack data catalog and tracking plan are in [`spec/rudderstack-catalog/`](../spec/rudderstack-catalog).

- [`ai_user_prompt_created`](#ai_user_prompt_created) and [`ai_response_received`](#ai_response_received): one pair per interaction.
- [`ai_user_action`](#ai_user_action): `trackAction`.
- [`ai_limit_reached`](#ai_limit_reached): `trackLimitReached`.
- [`ai_llm_response_received`](#ai_llm_response_received): one per model call, opt-in.
- [`ai_task_started`](#ai_task_started): one per `aiTask` run when it starts, opt-in.
- [`ai_interaction_classified`](#ai_interaction_classified) and [`ai_interaction_scored`](#ai_interaction_scored): opt-in.
- [Declared tool events](events.md#declared-tool-events): names you choose, opt-in.
- [MCP server events](#mcp-server-events) (`mcp_*`): `wrapMcpServer` from `@rudderstack/ai/mcp`.

All interaction and chat declared tool events carry `conversation_id`, `interaction_id` (`ai_limit_reached` may omit both) and, when set, `feature`, `surface`, `account_id`, `on_behalf_of`, `trigger_source`, `trigger_event_id`, `task_name`, `parent_interaction_id`, `agent_version` and `variant` (`ai_user_action`: `account_id`, `on_behalf_of`, `surface`, `agent_version` and `variant`; see [Background agents](configuration.md#background-tasks)). `agent_version` (the agent or feature release that answered: a prompt, config or code version) and `variant` (an experiment arm) come from `aiContext`, `aiInteraction` or `aiTask` options (`agentVersion`, `variant`), or the `trackAction`, `trackScore`, `trackClassification` and `trackLimitReached` options; the spec version travels in `context.wrapperLibrary.specVersion` (see below). An event kept by [sampling](configuration.md#sampling) also carries `sample_rate`, `ai_*` and `mcp_*` alike. See [interaction options](configuration.md#interaction-options) for generated IDs and `oneShot`. See the [schema](../spec/ai-events-v0.4.schema.json) for every field.

Every event's `properties` stay within 30,000 serialized bytes, leaving room for the rest of the message within the RudderStack client's 32 KiB limit. An event over that budget loses its captured text first (`response_text`, `prompt_text`, an elicitation's `requested_fields`, `action_details.feedback_text`), then `tool_breakdown` and `usage_breakdown` entries from the end, so its metrics still arrive. A [declared tool event](events.md#declared-tool-events) over it (on chat integrations or an MCP server) is sent without its `properties()` output. The budget covers the `mcp_*` events too. The whole message also stays 512 bytes under 32 KiB, since the RudderStack client logs a larger one with its payload (with a `beforeEnqueue` hook it checks its own copy, envelope fields added): when large IDs or `context` leave less room, `properties` are trimmed into what is left, then the app's `context` is left out (`context.wrapperLibrary` stays), and an event still over is dropped with a warning that names only the event (one that cannot be serialized at all, which the client would reject, is dropped with a warning saying so). The SDK serializes `context` once per event and sends that JSON, byte for byte what the client would have sent, so it sizes exactly what the client serializes, and a `toJSON` or getter in it runs once (again while the SDK finds a value with no JSON form); a `beforeEnqueue` hook (requires `@rudderstack/rudder-sdk-node` 3.1.0 or later) sees that JSON, not your objects. A value with no JSON form (a BigInt, a throwing `toJSON` or getter) loses only its nearest plain-object key (inside an array or class instance, the key that holds it); a context that still has none is left out, and so is a too-large `wrapperLibrary` set by an outer layer.

`surface` is where the user met the AI: `web`, `mobile`, `slack`, `teams`, `email`, `chatgpt_app`, `claude_app`, `ide`, `api` or `other`. The SDK cannot tell, so set it with `aiContext({ surface })`, `aiInteraction({ surface })`, `trackAction({ surface })`, `trackScore({ surface })` or `trackClassification({ surface })`; a value outside the list is dropped with a warning. The SDK never sends `source`: its events are the server copies (absent means `server`), and only the browser sends `source: "client"`.

## ai_user_prompt_created

The user asked something.

```json
{
  "event": "ai_user_prompt_created",
  "userId": "user_42",
  "properties": {
    "conversation_id": "8f1c2d3e-4b5a-4c6d-8e7f-9a0b1c2d3e4f",
    "interaction_id": "3b9e5d0a-7c2f-4e18-9a6b-2c4d6e8f0a1b",
    "feature": "support_bot",
    "surface": "web",
    "input_method": "text",
    "attachment_count": 1,
    "attachment_types": ["image"]
  }
}
```

`attachment_count` and `attachment_types` come from `aiInteraction({ attachmentCount, attachmentTypes })`: kinds are `image`, `audio`, `video`, `pdf`, or `file` for any other document (unknown kinds become `file`), each sent once. Never file names or content. `input_method` comes from `inputMethod`; `intent` is sent when set before the first model call (`aiInteraction({ intent })`, `interaction.setIntent()`); `prompt_text` (`promptText`) only with content capture on, [masked](privacy.md). `aiTask` sends no prompt event. The schema's `prompt_source`, `suggestion_id` and `prompt_length` are for [browser copies](client-events.md) only.

## ai_response_received

One per answer, with totals across every call.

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
    "total_cost_source": "registered",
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
        "cost_usd": 0.0001704,
        "cost_source": "registered"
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
        "cost_usd": 0.0007088,
        "cost_source": "registered"
      }
    ],
    "trace_id": "4bf92f3577b34da6a3ce929d0e0e4736"
  }
}
```

`trace_id` is sent only when you pass one (`aiInteraction({ traceId })`, `interaction.setTraceId()`) or opt in to taking it from spans with the [tracing span processor](tracing.md#the-join)'s `linkTraceId: true`. A value you pass always wins.

`provider` and `primary_provider` use OpenTelemetry `gen_ai.provider.name` values: `openai`, `anthropic`, `aws.bedrock` (Bedrock), `gcp.gemini` (Google Gen AI with the Gemini API) or `gcp.vertex_ai` (Google Gen AI with a Vertex AI client), `azure.ai.openai`, and so on. A `provider` option you pass to a wrapper is sent as given. Framework labels are normalised with the shared table in [`spec/fixtures/providers-v0.1.json`](../spec/fixtures/providers-v0.1.json) (`google_genai` → `gcp.gemini`, `bedrock` → `aws.bedrock`); gateway calls are reported under the served model's vendor (see [Cost](configuration.md#cost)).

`reasoning_tokens` (on call events and `usage_breakdown` entries) and `total_reasoning_tokens` are the reasoning or thinking tokens the provider reported: OpenAI `reasoning_tokens` (Chat Completions and Responses, and OpenAI-compatible gateways that send it), Gemini `thoughtsTokenCount`, Anthropic `output_tokens_details.thinking_tokens` (extended thinking), Claude Agent SDK `modelUsage.thinkingTokens`, and the Vercel AI SDK's and LangChain's reasoning counts. They are part of the output tokens, so totals and cost already include them. A reported `0` is sent; a provider that reports no separate count (Anthropic without `thinking_tokens`, Bedrock, a Claude Agent SDK CLI that does not record it) has no field: the SDK never estimates one. `total_reasoning_tokens` sums the calls that reported one.

`total_cache_write_tokens` is the sum of `cache_write_tokens` in `usage_breakdown`; each usage entry also has `error_count` (failed calls, retries included), and optional per-call events carry `cache_write_tokens`. `response_status` is `success`, `error`, `timeout`, `cancelled`, `paused` or `incomplete`. `paused`: the run stopped to wait for something outside it, and `pause_reason` says what: `approval` (OpenAI Agents SDK interruptions, a Vercel AI SDK tool-approval request), `human_input` (LangGraph `interrupt()`), `deferred_tool` (a Claude Agent SDK deferred tool), `auth_required` or `other` (the default); the resumed run reports the same `interaction_id` without a new prompt event, and a run can pause more than once ([Pauses](#pauses)). `incomplete`: the run stopped at a cap, named by `error_type`: `max_turns` (Claude Agent SDK, OpenAI Agents SDK), `max_budget_usd` (Claude Agent SDK) or `length` (the last answer was cut off at the output-token limit: Chat Completions `finish_reason: length`, Responses `incomplete_details.reason: max_output_tokens`, including when `chat.completions.parse()` throws on it, Anthropic and Claude Agent SDK `stop_reason: max_tokens`, Bedrock Converse `stopReason: max_tokens`, Gemini `MAX_TOKENS`). A last answer the provider filtered (`finish_reason: content_filter`) is an `error` with `error_type` `content_filter`. On failure `error_type` is otherwise one of `rate_limit`, `timeout`, `cancelled`, `auth_error`, `invalid_request`, `connection_error`, `api_error` (the provider or its API failed), `app_error` (the turn failed in the app's own code, with no model call failing: an error the SDK cannot tie to a provider), `guardrail_trip` (OpenAI Agents SDK) or the Claude Agent SDK's `during_execution`, `max_structured_output_retries` and `no_result` (the CLI exited without a result). `client_disconnected: true` is added when the SDK saw the client go away before the answer finished: a bound stream cancelled or abandoned early (`interaction.bind()`, a returned streaming `Response`), a request closed under `aiContextMiddleware()` / `withAiContext()`, or `end({ clientDisconnected: true })`. It is absent otherwise. `end_reason` is set only when the SDK ended an interaction itself, always with `response_status: incomplete`: `ttl_expired` when it stayed open longer than `limits.interactionTtlMs` (default one hour), `shutdown` when `shutdown()` found it still open. Calls recorded before keep their usage. An error from a retry or framework wrapper (the AI SDK's `RetryError`, an error with a `cause`) maps to the error behind it. Every HTTP 429 is `rate_limit`, including OpenAI `insufficient_quota` (exhausted credits), also when a stream reports it as an error event with that code. HTTP 408 and 504 are `timeout`. `tool_call_count` counts every tool the model invoked, including provider-hosted ones (Anthropic `server_tool_use` and `mcp_tool_use`, OpenAI Responses `web_search_call`, `file_search_call`, `code_interpreter_call`, `mcp_call` and other `*_call` items).

`blocked` is an answer the app declined on purpose, with `block_reason`: `guardrail` (a safety or moderation check), `policy` (a business rule: plan, permission, region), `unsupported` (outside what the AI does), `skipped` (the app chose not to answer, e.g. a duplicate prompt) or `other` (the default). Send it with `interaction.end({ status: 'blocked', blockReason })`; it is not a failure, so it has no `error_type`. A request over the model's context window is an `error` with `error_type` `context_limit` (OpenAI `context_length_exceeded`, Anthropic `prompt is too long`, Bedrock `Input is too long`, Gemini `exceeds the maximum number of tokens`, an OpenAI-compatible server's `maximum context length`). Set by the app: `outcome` (`interaction.setOutcome()`: `resolved`, `partial`, `unresolved`, `escalated`, `unsupported` or `unclear`; a hand-off to a person is `escalated` plus the hand-off tool's [declared tool event](events.md#declared-tool-events)), `confidence` (`interaction.setConfidence()`: `low`, `medium` or `high`; another value is dropped with a warning) and `compaction_count` (`interaction.recordCompaction(n = 1)`, each time the agent compacted its context; absent when it never did). `total_credits` is the answer in your own credits, from the [credits hook](configuration.md#credits), sent only when every successful call has credits.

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

`trigger_source` is free text; documented values are `schedule`, `webhook`, `slack`, `queue`, `agent`, `api`, `user` and `mcp_event` (an MCP Events update started the run; pass its `event_id` as `triggerEventId`, sent as `trigger_event_id`). These names are owned by the SDK: extra properties with them are ignored.

## Pauses

Summing every `ai_response_received` of an interaction counts each call once. See [Pauses and resumes](configuration.md#pauses-and-resumes).

```json
{ "response_status": "success", "pause_count": 2, "total_paused_ms": 86400412 }
```

## Cost detail

Each `usage_breakdown` entry is one agent, provider, model and service tier, and may add:

- `service_tier`: the tier that served the calls, as the provider reports it: `batch`, `flex`, `standard` (OpenAI `default` and `auto`), `fast` (OpenAI `priority`, Anthropic fast mode) or `other` (OpenAI `scale`, Anthropic Priority Tier, any unknown tier).
- `cache_write_1h_tokens`: the part of `cache_write_tokens` written with a 1-hour lifetime (Anthropic `ephemeral_1h_input_tokens`), when there was any.
- `server_tool_call_count` and `server_tool_cost_usd`: provider-hosted tool calls billed per call (Anthropic `server_tool_use`, OpenAI Responses `web_search_call`, `file_search_call`, `code_interpreter_call`, `image_generation_call`) and their fees, included in `cost_usd`. The fees are sent only when every kind used has a fee.

`cost_usd` and `total_cost_usd` apply each call's tier multiplier and long-context rates (see [Cost](configuration.md#cost)). Per-call events carry the same fields.

`cost_source` (`reported`, `registered` or `default`) is sent with every `cost_usd` and tells an estimate from the SDK's default list prices (`default`) from a cost the call reported or a price you registered. On an entry it is the least certain source among its calls; `total_cost_source` does the same for `total_cost_usd`.

## Tool breakdown

With `configure({ toolBreakdown: true })` (or `toolBreakdown` on one `aiInteraction` / `aiTask`), `ai_response_received` adds one entry per agent, MCP server, tool and parent-tool combination, so identically named tools from different agents do not collapse:

```json
"tool_breakdown": [
  { "agent_name": "planner", "tool_name": "search", "mcp_server": "github", "parent_tool": "Task", "call_count": 2, "error_count": 1, "error_types": { "denied": 1 }, "duration_ms": 840, "measured_count": 1, "max_duration_ms": 840 },
  { "agent_name": "writer", "tool_name": "search", "call_count": 3 }
]
```

- Built from the same de-duplicated tool calls as `tool_call_count`, so the `call_count`s always add up to it. A call without a name is `unknown`; flat `mcp__server__tool` names become `mcp_server: "server"` and `tool_name: "tool"` (a server the integration reports separately wins). Sorted by `agent_name`, `mcp_server`, `tool_name`, `parent_tool`.
- `agent_name` and `parent_tool` follow the same attribution as `usage_breakdown` ([LangChain attribution](integrations.md#langchain-and-langgraph), [Claude attribution](integrations.md#attribution)); `parent_tool` is the tool that launched a Claude Agent SDK subagent (`Task` / `Agent`).
- `error_count` counts known failures. `error_types` groups them into `rate_limit`, `timeout`, `cancelled`, `denied`, `auth_error`, `invalid_request`, `connection_error` or `api_error`; exception messages are never sent.
- `duration_ms` sums every measured execution, even when only some calls were measured. `measured_count` states the coverage and `max_duration_ms` is the largest measurement. Nested `parent_tool` durations are inclusive: child time is not subtracted.
- Names and aggregate metrics only: inputs and outputs are never sent. Off, nothing changes; `tool_breakdown` in extra properties is always ignored.

What each integration can observe:

| Integration                          | `error_count` from                                                                                          | `duration_ms` from                      |
| ------------------------------------ | ----------------------------------------------------------------------------------------------------------- | --------------------------------------- |
| OpenAI (Chat Completions, Responses) | not observed: tool results carry no error flag                                                              | not observed                            |
| Anthropic                            | `tool_result` blocks a later request of the same interaction sends back (`is_error`)                        | not observed                            |
| Vercel AI SDK middleware             | tool results in the next step's prompt (`error-text` / `error-json`), provider-executed results (`isError`) | not observed                            |
| LangChain.js / LangGraph.js          | `handleToolError`, or a returned `ToolMessage` with `status: "error"`                                       | tool start to end                       |
| Claude Agent SDK (`trackedQuery`)    | `tool_result` blocks (`is_error`)                                                                           | `tool_use` message to its `tool_result` |
| OpenAI Agents SDK (`trackedRun`)     | local function tools: the SDK's default failure output                                                      | local function tools: tool start to end |
| Tracing `productEvents`              | tool span status (`ERROR`)                                                                                  | tool span start to end                  |

Report your own tools with `interaction.recordToolCall(1, [{ id, name, error, durationMs }])`, or settle a call an integration already counted with `interaction.recordToolResult(id, { error, durationMs })`.

## Nested task rollups

Each `aiTask` sends its own `ai_response_received`; nothing is added into the parent's totals, so summing every event of a run tree counts each call once. A nested task sets `parent_interaction_id` to the interaction that started it (and keeps its `conversation_id`), so `interaction_id` and `parent_interaction_id` form the tree. Per-step totals for one run, in SQL over the `ai_response_received` table:

```sql
WITH RECURSIVE run_tree AS (
  SELECT interaction_id FROM ai_response_received WHERE interaction_id = '<root interaction_id>'
  UNION ALL
  SELECT r.interaction_id
  FROM ai_response_received r
  JOIN run_tree t ON r.parent_interaction_id = t.interaction_id
)
SELECT r.task_name,
       COUNT(*)              AS runs,
       SUM(r.total_tokens)   AS total_tokens,
       SUM(r.total_cost_usd) AS total_cost_usd
FROM ai_response_received r
JOIN run_tree t ON r.interaction_id = t.interaction_id
GROUP BY r.task_name;
```

Drop the `GROUP BY` for the whole run's total. `parent_tool` in `tool_breakdown` is nesting inside one interaction (a subagent's tools under the tool that launched it), not this cross-interaction tree.

## Declared tool events

Turn tool calls into product events, such as a memory saved, ticket created or PR opened. Map tool names to event names; no other app changes are needed:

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
- **SDK-owned properties.** `tool_name`, `tool_call_id` (the provider's ID; absent when there is none), `tool_status` (`success`, `error`, `denied` for a call refused before it ran, error type `denied`, or `unknown`), `tool_duration_ms` (only when measured), `mcp_server` (an MCP tool's server: `mcp__<server>__<tool>` names, the provider's MCP blocks, or `mcpServer` on `recordToolCall`), `result_size_bytes` (the UTF-8 size of the result the integration saw: a string as is, anything else as compact JSON; never the result itself), plus the interaction's IDs, `feature`, `trigger` and background fields (`account_id`, `on_behalf_of`, `trigger_source`, `task_name`, `parent_interaction_id`), `agent_name` when known, identity and `context`, as on the other AI events. They win over `properties()` output.
- **Your properties.** Only what `properties(args, result)` returns. What `properties()` returns is sent unmasked: pass free text, such as a user's comment, through [`maskText`](privacy.md#custom-properties) first. Tool arguments and results are never sent otherwise. `args` and `result` are what the integration saw (`undefined` when it saw nothing; JSON text is parsed). `when(args, result)` returning false, or throwing, skips the event. If `properties()` throws, the event is still sent, without your properties (`RUDDERSTACK_AI_DEBUG=1` logs why).
- **Rule edits.** Objects and lists reflect the rule's edits, subject to [capture limits](privacy.md#custom-properties). Deleting a field of a class instance without an app serializer is not reflected, because class instances keep their reported copy. A rule edit inside a value already captured through an app serializer does not replace the captured output. An argument field omitted for size or node budget at call start can be sent if the rule's deletions make it fit. A subtree cut at the depth limit stays omitted unless it is independently captured within the limit. With `recordToolCall`, arguments from an unnamed report are not retained for a rule that matches only after a later report supplies the name. On [observed MCP writes](mcp.md#declared-tool-events), an edited handler field is sent only when its captured value matches delivery; a rule mask that differs from delivery leaves the field out. A string the client received nowhere in the reply, or one the rule deleted or changed in a handler object it returned, is left out wherever the rule's output holds it.
- **Names.** Event names starting with `ai_` or `mcp_` are reserved: `configure` throws, and changes nothing. `eventRules` replaces earlier rules; `eventRules: null` removes them. Rule keys are tool names as the model calls them: Claude Agent SDK MCP tools are `mcp__<server>__<tool>`.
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
| OpenAI Agents SDK (`trackedRun`)     | the function tool's arguments                                   | the local function tool's output                                       | tool end                        |
| Tracing `productEvents` (tool spans) | `gen_ai.tool.call.arguments`, `input.value`, `ai.toolCall.args` | `gen_ai.tool.call.result`, `output.value`, `ai.toolCall.result`        | the tool span ends              |
| Manual                               | `recordToolCall(1, [{ id, name, args }])`                       | `recordToolResult(id, { error, result })`                              | the result, else the end        |

See [callback re-entry guarantees for tool rules](configuration.md#callback-re-entry).

## ai_interaction_classified

Opt-in. After each answer, your own model client labels the interaction with one of your intents and an outcome, sent as one `ai_interaction_classified` event. Nothing waits for it: the answer and its events go out first.

```ts
import Anthropic from '@anthropic-ai/sdk';

configure({
  analytics,
  classifier: {
    client: new Anthropic(), // or an OpenAI client: your key, your provider; wrapped clients are fine
    model: 'claude-haiku-4-5',
    intents: ['refund_request', 'order_status', 'bug_report'], // required
    outcomes: ['resolved', 'partial', 'unresolved', 'escalated', 'unsupported', 'unclear'], // optional, this default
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

- **Labels.** `intent` is one of your `intents`, or `other`; `outcome` is one of `outcomes`, or `unclear` for anything else. So `other` (intent) and `unclear` (outcome) are always possible values, even with your own lists: count them in dashboards and alerts. They use the same names as the app-set `intent` and `outcome` on the prompt and answer events, so queries can coalesce them (the app-set value wins). `classifier` is `model` or `custom` (your `classify`); `classifier_model` and `classifier_duration_ms` track the classifier itself.
- **Which interactions.** One classification per interaction you open (`aiInteraction`, `startInteraction`) that succeeded; errors and cancelled answers are skipped. Interactions an integration opens on its own are not classified: a wrapped call outside any interaction, a LangChain handler run outside one, a `trackedQuery` turn outside one. To get labels for those, wrap the request (or turn) in `aiInteraction`, or pass `classify: true` to `trackedQuery` / `recordClaudeResult`. Off inside `aiTask` (no person typed a prompt): turn it on per task with `aiTask(name, { classify: true }, fn)`; turn it off for one interaction with `aiInteraction({ classify: false })`. Every eligible interaction is classified (no sampling); use `classify` to decide yourself.
- **Input.** The prompt, the final answer, the names of the tools called (never their arguments or results), and the most recent earlier messages of the request, within a fixed 12,000-character budget that keeps the start and end of long text. The turn is fenced as untrusted data in the classifier prompt, which asks for JSON only, from closed lists, and never to copy names, IDs or values. `classify(turn)` gets the same `turn` (`prompt`, `answer`, `toolNames`, `history`, `intents`, `outcomes`, IDs).
- **Cost.** `classifier_cost_usd` is sent only when the classifier's model is priced (see [Cost](configuration.md#cost)), with `classifier_cost_source`. It is never added to the interaction's `total_cost_usd`, and the classifier's own call is never tracked: no AI events, no tokens or calls in any interaction, invisible to wrappers and to tracing `productEvents`.
- **Failures.** A timeout, an unparseable reply or a throwing `classify` sends no event; the first failure in a process logs a warning (`RUDDERSTACK_AI_DEBUG=1` logs every one); `ai_response_received` is the denominator. Up to 16 classifications run at once and up to 1,000 wait; beyond that, work is dropped with a warning (at most once a minute) rather than queued without bound. The classifier's model call runs with OpenTelemetry tracing suppressed, so no exporter records it.
- **Flushing.** `await flush()` waits for pending classifications, within the classifier timeout, then flushes the RudderStack clients. `aiTask` and the tracing processor's `forceFlush()` and `shutdown()` wait for them too.
- **Privacy.** By default only closed-list values leave, so the event cannot carry text from the turn. `intent_summary` is the one free-text field: opt-in, one sentence of at most 25 words, [masked](privacy.md), then capped at 280 characters, and withheld when it still matches a sensitive pattern; treat it as personal data, like `prompt_text`. Raw turns go only to your own provider, through your own client.

### Send your own classification

Use `trackClassification` when your app classifies turns in a separate pipeline. It works for any interaction ID, including errored, cancelled and finished interactions, without an open interaction or a configured classifier hook.

```ts
import { trackClassification } from '@rudderstack/ai';

trackClassification({
  interactionId,
  conversationId,
  intent: 'refund_request',
  outcome: 'resolved',
  intentSummary: 'Asked about a refund.',
  classifier: 'model', // default; use 'custom' for your own classification function
  classifierModel: 'post-turn-judge',
  classifierDurationMs: 640,
  classifierCostUsd: 0.00041,
  userId: 'user_42',
  trigger: 'user',
});
```

Identity, context, client selection, sampling and `flush()` follow `trackScore`: explicit options take precedence over `aiContext`, then the global client. `conversationId` can come from the context; `interactionId` and a non-empty `intent` are required, and `outcome` must be a string. Invalid required fields drop the event with a one-time warning; the call never throws. `classifier` defaults to `model`; an invalid value warns once and uses that default. Invalid duration or cost values are omitted with a one-time warning; durations are rounded to integer milliseconds. Classifier cost never changes the interaction's `total_cost_usd`.

Labels use the hook's normalization: unknown configured intents become `other`; without configured intents, the supplied intent is sent as given. Unknown outcomes become `unclear`, using configured outcomes or the hook's defaults `resolved`, `partial`, `unresolved`, `escalated`, `unsupported`, `unclear`. A supplied `intentSummary` uses the hook's masking, sensitive-pattern withholding and 280-character cap, including when content capture is off. Treat it as personal data. App-sent events carry the `manual` integration tag.

An interaction with neither prompt nor answer text is skipped with a warning: classification needs prompt or answer text (`promptText`, or `captureContent` for the answer).

## ai_interaction_scored

Opt-in. One event per score of an interaction: from your evaluator after each successful answer, or sent with `trackScore` for a score from elsewhere (a human review, an offline judge). Aligned with the OpenTelemetry `gen_ai.evaluation.result` event.

```ts
import { configure, trackScore } from '@rudderstack/ai';

configure({
  analytics,
  // Runs after the answer is out, never blocking it; return one score, several, or none.
  evaluator: async (turn) => ({
    evaluationName: 'groundedness',
    scoreValue: await judge(turn.prompt, turn.answer),
    evaluator: 'model',
  }),
});

trackScore({
  interactionId,
  conversationId,
  evaluationName: 'helpfulness',
  scoreLabel: 'pass',
  evaluator: 'human',
});
```

```json
{
  "event": "ai_interaction_scored",
  "userId": "user_42",
  "properties": {
    "conversation_id": "8f1c2d3e-4b5a-4c6d-8e7f-9a0b1c2d3e4f",
    "interaction_id": "3b9e5d0a-7c2f-4e18-9a6b-2c4d6e8f0a1b",
    "trigger": "user",
    "evaluation_name": "groundedness",
    "score_value": 0.82,
    "score_label": "pass",
    "evaluator": "model",
    "sampled": true
  }
}
```

- **Fields.** `evaluation_name`, `evaluator` (`model`, `code` or `human`) and at least one of `score_value` and `score_label`; `sampled` when you say so. A score missing any of these is dropped with a warning; `trackScore` also needs `interactionId` and `conversationId`, and never throws.
- **Evaluator.** Runs for every interaction that succeeded (user or system), after `ai_response_received`, with the same `turn` a classifier gets (`prompt`, `answer`, `toolNames`, `history`, IDs) and a 5-second timeout. It shares the classifier's queue and `flush()`; a throwing or timed-out evaluator sends nothing. Its own model calls are never tracked. Its scores carry the answer's `context.wrapperLibrary.integration`; `trackScore` scores carry `manual`.
- **Privacy.** `explanation` (why the score was given) is sent only with content capture on, [masked](privacy.md) and capped at 280 characters.

## ai_user_action

What the user did with the answer (`trackAction`).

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

`action_type` is `feedback_given`, `feedback_retracted`, `feedback_dismissed`, `copied_response`, `shared`, `exported`, `reported`, `regenerated`, `accepted`, `rejected`, `edited` or `reverted` (the user kept an AI suggestion or artifact unchanged, discarded it, kept it after changing it, or undid an accepted suggestion), or `clicked_through` with `action_details.card_kind` and `target_type` (never a URL). `exported` uses `action_details.destination`, a snake_case label such as `download`, `dashboard`, `agent` or `ide` (1-64 ASCII characters: a lowercase letter first, then lowercase letters, digits or underscores). `feedback_retracted`, sent with the same `feedback_type`, clears the feedback: the latest `feedback_given` or `feedback_retracted` per `interaction_id` is the final state. A non-standard `action_type` is sent with a warning.

- `trackAction` needs `interactionId` and a `conversationId` (its own or the enclosing `aiContext`'s); without them the event is dropped with a warning. It never throws.
- `action_details.feedback_type`, `feedback_text`, `card_kind` and `target_type` must be strings; a wrong-typed one is dropped with a warning. `feedback_text` is sent only with content capture on, [masked](privacy.md).
- `account_id`, `on_behalf_of` and `surface` come from the options or the enclosing `aiContext`; identity likewise, including its cookies.
- When the browser sends its own copies (`source: "client"`, see [Browser client events](client-events.md)), turn the server copy off with `configure({ serverFeedback: false })`: `trackAction` then sends nothing.

## ai_limit_reached

Sent by your code with `trackLimitReached` when a user or account hits a usage limit of your AI feature: credits, messages, tokens, a rate limit you enforce. Provider rate limits are not this event: they are `error_type: rate_limit` on the answer.

```json
{
  "event": "ai_limit_reached",
  "userId": "user_42",
  "properties": {
    "limit_type": "credits",
    "feature": "support_bot",
    "account_id": "workspace_acme"
  }
}
```

`limit_type` is required (without it the event is dropped with a warning). `interaction_id` and `conversation_id` are sent when you pass the interaction the limit stopped; `feature`, `surface`, `account_id`, `on_behalf_of`, `agent_version`, `variant` and identity come from the options or the enclosing `aiContext`.

## ai_task_started

Off by default (`configure({ emitTaskStarted: true })`). One per `aiTask` run, sent when it starts, before its model calls; never when a paused run resumes. A started run without an `ai_response_received` is still in flight or was abandoned.

```json
{
  "event": "ai_task_started",
  "anonymousId": "ai_system",
  "properties": {
    "conversation_id": "alert-triage:job_812",
    "interaction_id": "3b9e5d0a-7c2f-4e18-9a6b-2c4d6e8f0a1b",
    "task_name": "alert-triage",
    "trigger_source": "schedule",
    "account_id": "workspace_acme"
  }
}
```

It carries the task's IDs and background fields (`parent_interaction_id` when chained) and no `trigger`. Its `context.wrapperLibrary.integration` is `manual`: no model call has run yet.

## ai_llm_response_received

Only with `configure({ emitLlmCalls: true })`: one per recorded model call, sent as the call is recorded. A call reported twice (a repeated response ID, or the same call from a wrapper and a span) is sent once. When the other report arrives after the call's event was sent, totals and `usage_breakdown` merge it, but the sent event is not updated.

- Always: the interaction's IDs and background fields (as on every event), `provider` and `model` (`null` when unknown), `input_tokens`, `output_tokens`, `total_tokens`, `cached_input_tokens`, `cache_write_tokens`.
- When known: `agent_name`, `requested_model`, `reasoning_tokens`, `cache_write_1h_tokens`, `service_tier`, `server_tool_call_count`, `server_tool_cost_usd`, `cost_usd`, `cost_source`, `credits`, `response_id`, `finish_reason`, `error_type`.
- When the integration saw the call start: `latency_ms` (request to last byte) and, for a streamed call, `time_to_first_token_ms`. Provider wrappers, LangChain.js and tracing spans time their calls; other integrations send `latency_ms` when they know the start; `recordCall` takes `startedAt`, `endedAt` and `firstTokenAt` (epoch ms); with `startedAt` set and `firstTokenAt` within the call, a successful call's first token also sets the answer's `time_to_first_token_ms` (earliest wins).
- Set by the app, on `recordCall` or a provider wrapper's options (`wrapOpenAI(client, { callPurpose: 'summarize', byok: true })`, also `wrapAnthropic`, `wrapBedrock`, `wrapGoogleGenAI`; `recordCall` values win): `call_purpose` (what the call was for; `usage_breakdown` entries are grouped by it too), `fallback_used` (a fallback model or provider served it) and `byok` (it ran on your end customer's own provider key).

- `call_index`: the 1-based order of the call in its interaction, across pauses and resumes. A report with `callCount` n takes n places, so the next call starts n later; a call folded past `limits.maxCallsPerInteraction` keeps its own number. Always sent (it is not content). `span_id` joins a provider wrapper call to its `ai_otel_span` when `emitSpans` is on. Calls folded past `maxCallsPerInteraction` omit it. Google GenAI automatic function calling emits one chat span per request across all turns: only the final response report carries its ID; earlier reports omit it. The Node wrapper reports AFC turns together in that final call event. Framework integrations do not emit wrapper spans.
- With both `emitLlmCalls` and `captureContent` (opt-in, personal data): `input_messages` (everything sent on the call: system prompt, history, tool results, in the OpenTelemetry GenAI `[{ role, parts }]` shape), `input_truncated`, `output_text` and `output_tool_calls` (`[{ id?, name, arguments? }]`, `id` being the call's `tool_call_id`, JSON-string arguments parsed). Sent by every provider wrapper and framework integration and by tracing `productEvents` spans; with `recordCall` pass `inputMessages`, `outputText` and `outputToolCalls`. A failed or cut-off call still sends its input and the output that arrived; the schema has no flag for a cut-off output.
- Messages use roles `system`, `user`, `assistant` and `tool`; parts are `text`, `reasoning`, `tool_call` (`id`, `name`, `arguments`), `tool_call_response` (`id`, `response`), `uri` (`modality`, `uri` without its query string and fragment) and `blob` (`modality`, `mime_type`, never the bytes). Tool definitions are not sent.
- Masking is the same as `prompt_text` (built-ins, then your `redact` hook) on every string in messages and tool arguments. A string over 32,000 code points is shortened first (`input_truncated` true); if the hook fails or drops a string, the whole field (`input_messages` with `input_truncated`, `output_text` or `output_tool_calls`) is left out.
- Size: the event stays within 30,000 bytes. Over it, `output_text` and `output_tool_calls` that fit nowhere go first; then the oldest messages after the leading system messages are dropped (the last message always stays), then the longest string loses its tail; `input_truncated` is true. Calls folded past `maxCallsPerInteraction` send no content. See [captured values](privacy.md#captured-serializers) and [pause snapshots](configuration.md#pauses-and-resumes).

See [cross-SDK serializer limits](integrations.md#cross-sdk-differences).

- **Claude Agent SDK:** [per-call content and grouping](integrations.md#claude-agent-sdk).
- **OpenAI Agents SDK:** [input capture and tracing limits](integrations.md#openai-agents-sdk).

Totals belong on `ai_response_received`; don't add these to it.

## MCP server events

See [MCP server events](mcp.md#events) for event names, fields and signals, [options](mcp.md#options) for opt-ins and [declared tool events](mcp.md#declared-tool-events) for rules and the 30,000-byte properties budget. Use [feedbackRequests](mcp.md#unmet-demand-request_capability) instead of deprecated capability requests. [MCP Events helpers](mcp.md#mcp-events-experimental) are experimental.

## context.wrapperLibrary

Every event carries `context.wrapperLibrary` to identify its integration, alongside the RudderStack SDK's `context.library`:

```json
{
  "wrapperLibrary": {
    "name": "@rudderstack/ai",
    "version": "<package version>",
    "specVersion": "0.4.0",
    "integration": "openai"
  }
}
```

`integration` is the integration that recorded the interaction's first model call (`openai`, `openai-agents`, `anthropic`, `bedrock`, `google-adk`, `google-genai`, `vercel-ai-sdk`, `langchain`, `claude-agent-sdk`, `mastra`, or `tracing` / `tracing/vercel-ai-sdk` for [calls from spans](tracing.md#product-events-from-spans)), `mcp` for events from an MCP server wrapped with `wrapMcpServer`, or `manual` for `trackAction`, `trackScore`, `trackClassification` and interactions without calls. If your own context (`aiContext({ context })`, `aiInteraction({ context })`, `trackAction({ context })`) already has its own enumerable `wrapperLibrary`, it is nested inside ours as `wrapperLibrary.wrapperLibrary`. Because the prompt event carries the integration too, it is sent when the first model call is recorded (or when the interaction ends), with its original `timestamp`.

Client events for web and mobile SDKs, including additions since v0.4: [client-events.md](client-events.md).

## Tool output failures

The one vendor output convention the wrappers read is top-level boolean `successful: false`. A function tool returning a plain object such as `{ "successful": false, "error": "backend down" }`, or a string containing that JSON object, counts as a failed call with `error_type: "api_error"` on its declared tool event and in `tool_breakdown`. This applies to OpenAI, Anthropic, Bedrock, Gemini, OpenAI Agents, Vercel AI SDK (including product events from tool spans), LangChain and Claude Agent SDK tool results.

String `"false"`, arrays, missing keys, true, nested `successful: false` and non-JSON strings retain their existing outcomes. Framework failure signals keep their existing categories and a call counts once. Returned content, duration and tool identity are preserved.
