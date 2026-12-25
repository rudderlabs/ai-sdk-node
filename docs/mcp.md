# MCP servers

`@rudderstack/ai/mcp` tracks an MCP server built on either line of the MCP TypeScript SDK, [`@modelcontextprotocol/sdk`](https://www.npmjs.com/package/@modelcontextprotocol/sdk) 1.x or [`@modelcontextprotocol/server`](https://www.npmjs.com/package/@modelcontextprotocol/server) 2.x: which AI clients call it, which tools they call, whether calls succeed, and for which customer. The agents are the users. By default, server events do not carry tool argument values, results, resource contents, prompt text or elicitation answers. See the opt-in resolver under [Events](#events).

- [Setup](#setup)
- [SDK lines](#sdk-lines)
- [Options](#options)
- [Exports](#exports)
- [Events](#events)
- [Protocol revisions](#protocol-revisions)
- [Identity](#identity)
- [Auth providers](#auth-providers)
- [Joining the calling agent](#joining-the-calling-agent)
- [Agent-reported context](#agent-reported-context)
- [Declared tool events](events.md#declared-tool-events)
- [Server feedback: submit_feedback](#server-feedback-submit_feedback)
- [Unmet demand: request_capability](#unmet-demand-request_capability)
- [MCP Events (experimental)](#mcp-events-experimental)
- [Limits](#limits)

## Setup

Call `wrapMcpServer` once, before `connect()`. It works with `McpServer` and with the low-level `Server` of both SDK lines, over stdio, Streamable HTTP and the deprecated HTTP+SSE transport (1.x), and returns the same server.

```ts
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import Analytics from '@rudderstack/rudder-sdk-node';
import { wrapMcpServer } from '@rudderstack/ai/mcp';

const analytics = new Analytics(WRITE_KEY, { dataPlaneUrl: DATA_PLANE_URL });
const server = new McpServer({ name: 'workspace-mcp', version: '1.4.0' });
server.registerTool('list_destinations', { inputSchema }, listDestinations);
server.registerTool('create_audience', { inputSchema }, createAudience);

wrapMcpServer(server, {
  analytics,
  identify: (auth) => ({
    userId: auth?.extra?.sub as string,
    accountId: auth?.extra?.workspace_id as string,
  }),
  eventRules: { tools: { create_audience: 'audience_created' } },
  requestContext: { intents: ['debug_delivery', 'build_audience'] },
});

await server.connect(transport);
```

A server already connected is tracked from the next message. Wrapping a server again replaces its options and keeps its state.

On 2.x, `createMcpHandler` (Streamable HTTP) and `serveStdio` build servers from a factory: wrap each server the factory returns, with the same options. The same factory serves both protocol revisions.

```ts
import { McpServer, createMcpHandler } from '@modelcontextprotocol/server';
import { wrapMcpServer } from '@rudderstack/ai/mcp';

function buildServer(): McpServer {
  const server = new McpServer({ name: 'workspace-mcp', version: '1.4.0' });
  server.registerTool('create_audience', { inputSchema }, createAudience);
  return wrapMcpServer(server, { analytics, identify, eventRules });
}

const handler = createMcpHandler(buildServer); // one server per HTTP request
// handler.fetch(request, { authInfo }) from your HTTP framework
```

**State is in memory, per server name, per process.** The `mcp_client_seen` window, the call counters (`call_index`, `retry_count`, `ms_since_previous_call`) and what the server learned (tool schemas, resource names, pending `input_required` elicitations, subscription expiries) belong to the server name, not to the instance you wrapped. A server built per request or per connection (stateless HTTP, every server `createMcpHandler` or `serveStdio` builds) keeps reporting `mcp_client_seen` once per client per window and keeps counting. Give each distinct server in a process a unique name: two servers with the same name share this state. Each replica, and each restart, keeps its own: a deployment of several processes sees one `mcp_client_seen` per client per process per window. An `inactivity` session lives in one process: behind several replicas without sticky routing, or after a restart, one conversation can carry several `mcp_session_id`s, just as each process reports its own `mcp_client_seen`. A `client_conversation` ID is the same hash everywhere and does not split. Flush the RudderStack client when the process stops (`await analytics.flush()` on `SIGTERM`, and on stdin `end` for a stdio server).

## SDK lines

Both SDK lines use the same tracking options, defaults, events and properties. Both are optional peer dependencies: `@modelcontextprotocol/sdk` `>=1.32.0 <2.0.0` and `@modelcontextprotocol/server` `>=2.0.0 <3.0.0`; install the one your server uses.

| SDK line                           | Servers                                                                     | Protocol revisions served                                                                                                  | `transport` detected                                                                                                                                   |
| ---------------------------------- | --------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `@modelcontextprotocol/sdk` 1.x    | `McpServer`, `Server`                                                       | 2025-06-18 (and the other 2025 revisions it negotiates, up to 2025-11-25)                                                  | `stdio`, `streamable_http` (`StreamableHTTPServerTransport`, `WebStandardStreamableHTTPServerTransport`, `@hono/mcp` `StreamableHTTPTransport`), `sse` |
| `@modelcontextprotocol/server` 2.x | `McpServer`, `Server`, from `connect()`, `createMcpHandler` or `serveStdio` | 2025-06-18 (and 2025-11-25), and 2026-07-28: stateless, over Streamable HTTP (`createMcpHandler`) and stdio (`serveStdio`) | `stdio`, `streamable_http` (`WebStandardStreamableHTTPServerTransport`, `NodeStreamableHTTPServerTransport`, per request)                              |

Tracking is independent of how handlers are registered. The differences are in the transports: 2.x passes the HTTP request as a web `Request`, `serveStdio` puts a channel in front of its stdio transport, and a 2026-07-28 HTTP request has its own transport, whose stream the client closes to cancel the call.

## Options

| Option               | Default                         | What it does                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                            |
| -------------------- | ------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `analytics`          | `configure({ analytics })`      | The RudderStack client. Without one, events are dropped with a one-time warning.                                                                                                                                                                                                                                                                                                                                                                                                                                                        |
| `identify`           | none                            | `(authInfo, ctx) => ({ userId, anonymousId, accountId, oauthClientId, tokenScopes, authMethod, country })`, called once per request; tool context is in the second argument; may be async.                                                                                                                                                                                                                                                                                                                                              |
| `resolveClient`      | none                            | Fallback `(ctx) => ({ name, version })` when the request and connection provide no client details.                                                                                                                                                                                                                                                                                                                                                                                                                                      |
| `clientInfoFallback` | User-Agent                      | `(ctx) => ({ name, version })` only after every earlier source, including `resolveClient` and remembered clients, provides no name or version. Errors are swallowed. Without a result, HTTP requests fall back to the User-Agent.                                                                                                                                                                                                                                                                                                       |
| `classifyToolError`  | none                            | `(toolName, result) => errorType` for tool error results; accepts only MCP error categories.                                                                                                                                                                                                                                                                                                                                                                                                                                            |
| `resolveToolName`    | none                            | `(toolName, args) => name`. For a server whose run tools take the real tool's name as an argument: called once per `tools/call` of a registered tool, with a copy of the call's arguments as sent (without the injected `request_context`). Must be synchronous. The result is sent as `resolved_tool_name`; throws, promises and empty or non-string results send nothing.                                                                                                                                                             |
| `eventRules`         | none                            | Declared tool events, the same rules as `configure({ eventRules })`. Names starting with `ai_` or `mcp_` throw.                                                                                                                                                                                                                                                                                                                                                                                                                         |
| `requestContext`     | off                             | `true` or `{ intents, userSentiment }` enables the injected `request_context` argument (`userSentiment` defaults to `true` when enabled; no `intents`, no `intent`); `false` or omitted keeps it off.                                                                                                                                                                                                                                                                                                                                   |
| `clientSeenWindowMs` | 24 hours                        | Window in which a server name reports a (account, client, OAuth client, user) once by `mcp_client_seen`; also the remembered client TTL (0 disables remembering). Not a non-negative number: throws `TypeError`.                                                                                                                                                                                                                                                                                                                        |
| `captureContent`     | `configure({ captureContent })` | Sends `call_reason`, `capability_detail` and `error_message` (per kind: `{ callReason, feedbackText, errorMessage }`, see [Content capture](privacy.md#capture-policy)), masked and capped at 200 characters, and withheld when they still match a built-in rule, before or after the cut, with `redact: false` too; text over 32,000 code points is withheld unscanned ([fixture](../spec/fixtures/mcp-agent-text-v0.1.json)). `true` or `default: true` also sends an elicitation's `requested_fields` ([Elicitation](#elicitation)). |
| `feedbackRequests`   | off                             | `{ capabilities?: [...] }` adds `submit_feedback`; `other` is always added. Non-array capabilities or enabling both options throws `TypeError`.                                                                                                                                                                                                                                                                                                                                                                                         |
| `capabilityRequests` | off                             | `{ capabilities: ['bulk_export', ...] }` adds the deprecated `request_capability` tool (use `feedbackRequests`); `other` is always added. `capabilities` not an array: throws `TypeError`.                                                                                                                                                                                                                                                                                                                                              |
| `mcpEvents`          | off                             | Enables the experimental [MCP Events](#mcp-events-experimental) helpers.                                                                                                                                                                                                                                                                                                                                                                                                                                                                |

`wrapMcpServer` throws `TypeError` when given neither an `McpServer` nor a low-level `Server`. After that, tracking never throws into the server: a failure inside the integration is logged with `RUDDERSTACK_AI_DEBUG=1` and the message passes through unchanged.

## Exports

`@rudderstack/ai/mcp` exports:

| Export                                                                                      | What it is                                                                                                    |
| ------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------- |
| `wrapMcpServer(server, options?)`                                                           | Tracks the server; returns it. [Setup](#setup), [Options](#options).                                          |
| `trackMcpEventSubscription(server, change)`                                                 | Experimental: records `mcp_event_subscription_changed`. [MCP Events](#mcp-events-experimental).               |
| `wrapMcpEventSender(server, sender)`                                                        | Experimental: wraps a webhook sender to record `mcp_event_delivered`. [MCP Events](#mcp-events-experimental). |
| `WrapMcpServerOptions`, `McpRequestContextOptions`, `McpCapabilityRequestOptions`           | Option types.                                                                                                 |
| `McpAuthInfo`, `McpIdentity`                                                                | What `identify` receives and returns.                                                                         |
| `McpSubscriptionChange`, `McpEventDelivery`, `McpEventDeliveryOutcome`, `McpEventsIdentity` | MCP Events helper types.                                                                                      |
| `McpServerLike`, `McpHighLevelServerLike`, `McpLowLevelServerLike`, `McpTransportLike`      | The server and transport shapes accepted, so the package needs neither SDK line at type level.                |

## Error messages: observing the final response

With `captureContent`, a failed `mcp_tool_called`, `mcp_resource_read` or `mcp_prompt_used` can carry `error_message` from the final JSON-RPC response: an error's `message` (never `data`), or text content from an `isError` tool result, masked and capped at 200 characters ([fixture](../spec/fixtures/mcp-error-message-v0.1.json)). `wrapMcpServer` observes the transport automatically on SDK 1.x and 2.x: stdio, Streamable HTTP JSON and SSE (stateful and stateless), legacy SSE where supported, and in-memory.

The failed event and later request events, including declared tool events, wait for the final response's `transport.send()` to succeed. Transport acceptance does not guarantee that bytes reached the client. Rejection, a synchronous throw, transport close without a successful send outcome or no resolution within 10 seconds releases the events without `error_message`. A late resolution cannot add it. Responses pass through unchanged and send errors still propagate to the caller. A held event records a copy of the response's data properties, taken when it is sent. For a response the SDK can't copy without running app code, it reads the fields at the original capture point, and still adds `error_message` only after a successful write.

## Events

Every event is a track call with `context.wrapperLibrary.integration: "mcp"`, the `userId` / `anonymousId` from `identify` (`anonymousId: ai_system` when it returns neither) and `server_name`. The events of a request also carry, when known, `account_id`, `mcp_session_id` and its `mcp_session_id_source` ([Session ID](#session-id)), `client_name`, `client_version`, `oauth_client_id`, `auth_method`, `protocol_version`, `interaction_id` and `trace_id`; `mcp_client_seen` carries no `interaction_id` or `trace_id`, and the MCP Events events only `account_id` and what you pass. Schemas: [`spec/ai-events-v0.4.schema.json`](../spec/ai-events-v0.4.schema.json).

| Event                            | When                                                                                                                             | Main properties                                                                                                                                                                                                                                                                                                                                                                                                                                      |
| -------------------------------- | -------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `mcp_client_seen`                | At successful `initialize`, or the first request in the window that succeeds (a probe a stateful server rejects is not reported) | `client_name`, `client_title`, `client_version`, `client_capabilities`, `protocol_version`, `transport`, `oauth_client_id`, `auth_method`, `token_scopes`, `country`                                                                                                                                                                                                                                                                                 |
| `mcp_tool_called`                | A `tools/call` completes, fails or is cancelled                                                                                  | `request_id`, `tool_name`, `tool_status`, `error_type`, `error_message`, `is_error_result`, `duration_ms`, `time_to_cancel_ms`, `argument_keys`, `invalid_arguments`, `retry_count`, `call_index`, `ms_since_previous_call`, `progress_requested`, `result_size_bytes`, `result_tokens_estimate`, `result_content_types`, `result_paginated`, `intent`, `user_sentiment`, `call_reason`, `caller_model`, `caller_model_source`, `resolved_tool_name` |
| `mcp_elicitation_completed`      | The client answered (or failed to answer) a question the server asked                                                            | `elicitation_action`, `tool_name`, `request_id`, `duration_ms`, `error_type`, opt-in `requested_fields`                                                                                                                                                                                                                                                                                                                                              |
| `mcp_resource_read`              | A `resources/read` completes or fails                                                                                            | `request_id`, `resource_name` (the registered name or URI template, never the URI), `tool_status`, `error_type`, `error_message`, `duration_ms`, `result_size_bytes`                                                                                                                                                                                                                                                                                 |
| `mcp_prompt_used`                | A `prompts/get` completes or fails                                                                                               | `request_id`, `prompt_name`, `tool_status`, `error_type`, `error_message`, `duration_ms`, `result_size_bytes`                                                                                                                                                                                                                                                                                                                                        |
| Declared tool events             | A call of a tool with a rule, after its `mcp_tool_called`                                                                        | `tool_name`, `tool_status` (`success` or `error`) and the rule's properties                                                                                                                                                                                                                                                                                                                                                                          |
| `mcp_feedback_submitted`         | The agent called `submit_feedback` (opt-in)                                                                                      | `feedback_category`, optional `feedback_tool_name`, `capability` for feature requests, `feedback_text` with capture on                                                                                                                                                                                                                                                                                                                               |
| `mcp_capability_requested`       | The agent called `request_capability` (opt-in)                                                                                   | `capability`, `capability_detail`                                                                                                                                                                                                                                                                                                                                                                                                                    |
| `mcp_event_subscription_changed` | You record an MCP Events subscription change (experimental)                                                                      | `subscription_action`, `subscription_id`, `event_name`, `argument_keys`, `delivery_mode`, `ttl_ms`, `resumed_from_cursor`, `history_truncated`, `failure_reason`, `mcp_session_id`, `client_name`                                                                                                                                                                                                                                                    |
| `mcp_event_delivered`            | A wrapped sender finishes one delivery (experimental)                                                                            | `subscription_id`, `event_name`, `event_id`, `delivery_status`, `http_status`, `attempt_count`, `delivery_latency_ms`, `payload_size_bytes`                                                                                                                                                                                                                                                                                                          |

How the `mcp_tool_called` signals are derived:

- **`tool_status` and `error_type`**: a result with `isError: true` is `error` with `is_error_result: true` (`McpServer` turns a thrown handler error into one); its `error_type` comes first from `classifyToolError(toolName, result)` if it returns `rate_limit`, `timeout`, `cancelled`, `denied`, `auth_error`, `invalid_request`, `connection_error` or `api_error`. Otherwise a numeric `result._meta["com.rudderstack/http_status"]`, `structuredContent.status` or `structuredContent.statusCode` maps 401 to `auth_error`, 403 to `denied`, 408/504 to `timeout`, 429 to `rate_limit`, other 4xx to `invalid_request`, and 5xx to `api_error`. Without a mapped status, schema-invalid arguments give `invalid_request`, else `api_error`. Classifier errors are swallowed; error text is sent only as the opt-in `error_message`. A JSON-RPC error maps by code, as in the Python and Go SDKs: parse error, invalid request, method not found, invalid params, header mismatch (-32020), missing client capability (-32021) and unsupported protocol version (-32022) are `invalid_request`; request timeout (-32001) `timeout`; connection closed (-32000) `connection_error`; URL elicitation required (-32042) `auth_error`; others `api_error`. A `notifications/cancelled` from the client, or on 2026-07-28 over HTTP the client closing the request's stream, is `cancelled` with `time_to_cancel_ms` instead of `duration_ms`.
- **`invalid_arguments`**: on a failed call, the names of the arguments that fail the tool's input schema one level deep (missing required, wrong `type`, not in `enum`, not `const`, unexpected when `additionalProperties: false`). Needs the schema from a `tools/list` this process answered.
- **`call_index`, `ms_since_previous_call` and `retry_count`**: counted per session, else per valid caller-sent `interaction_id`, else per derived `mcp_session_id`; a client's `Mcp-Session-Id` header scopes them in this process even when `mcp_session_id` is not sent for it. `call_index` starts at 0 and counts reported calls with no gaps: a 2026-07-28 `input_required` leg sends no `mcp_tool_called`, and the retry carrying `inputResponses` keeps that leg's `call_index` and `ms_since_previous_call` (and has no `retry_count`); `ms_since_previous_call` is the gap since the previous call in the scope ended; `retry_count` counts earlier calls of the same tool with the same arguments (a SHA-256 hash of their canonical JSON, kept in memory: the latest 1,000 per scope). Without any of these scopes (a minted `interaction_id` and no derived session) the three are left out.
- **`caller_model`**: the model calling the tool, as the client asserts it in the request's `_meta`. Only `model` is read, from `_meta["io.modelcontextprotocol/aiInvocation"]` (SEP-2817, draft) and then `_meta["x-codex-turn-metadata"]` (Codex CLI); nothing else in `_meta` or in those objects is read. The first key whose `model` is a non-blank string wins. After trimming Unicode White_Space, keep at most 64 characters matching `^([A-Za-z0-9][A-Za-z0-9_-]*/)?[A-Za-z0-9][A-Za-z0-9._:+-]*(@[0-9]+)?$` (at most one optional `provider/` segment, with no dots or colons in the provider). Otherwise, or for ASCII case-insensitive `arn:` prefixes or endings `.gguf`, `.ggml`, `.bin`, `.safetensors`, `.onnx`, `.pt`, `.pth`, `.ckpt`, `.tflite`, `.mlmodel`, `.mlpackage`, or when the built-in masking rules would change the value (an SSN, an `sk-` key or an IP also fits the pattern), send `unknown`, never cut or fall through to a later key. Multi-segment IDs such as `accounts/fireworks/models/x` and LiteLLM's `openrouter/anthropic/x` lose their name as `unknown`, the privacy-safe direction. Known gap: an extensionless one-slash relative path such as `models/demo` is indistinguishable from provider/model and is kept. `caller_model_source` is `client_metadata`. Both are absent when the client sends no model; the value is unverified ([fixture](../spec/fixtures/mcp-caller-model-v0.1.json)).
- **`resolved_tool_name`**: set only when `resolveToolName` is configured and returns a non-empty string for a registered tool. Sent as written when the whole string matches `^[A-Za-z0-9_./-]{1,128}$` (no trimming) and the built-in masking rules leave it unchanged, otherwise `unknown`. The SDK reads argument values only for `retry_count` and `invalid_arguments`, and sends none on its own: only the name your callback returns. `tool_name`, `retry_count`, `argument_keys`, `invalid_arguments` and declared tool events still use the registered tool; group by `resolved_tool_name` and fall back to `tool_name` ([fixture](../spec/fixtures/mcp-resolved-tool-name-v0.1.json)).
- **Result**: `result_size_bytes` is the UTF-8 size of the result's JSON, `result_tokens_estimate` that size divided by 4 (rounded down), `result_content_types` the content block types plus `structured` for `structuredContent`, `result_paginated` whether the result or its `structuredContent` carries a `nextCursor` (or `next_cursor`).

Every core MCP event carries `server_version` when the server info provides it. If initially unknown, the wrapper learns it from the successful initialize response's `result.serverInfo.version`, including it on `mcp_client_seen` and later events; it is omitted while unknown.

Client details come from the current `initialize` request's `params.clientInfo`, then per-call `_meta["io.modelcontextprotocol/clientInfo"]` (on every request type), then connection/session state. These work without a session. A source whose name and version are both left out under the rules in [Joining the calling agent](#joining-the-calling-agent) is skipped, as a blank one is. When none provides a name or version, `resolveClient?: (ctx) => ({ name, version }) | undefined` receives the same context as the second argument of `identify`; errors are swallowed. If it provides no name or version, request events use the client name and version remembered from the latest successful `initialize` for the same account, OAuth client id and user identity (`userId`, else `anonymousId`), per server name, per process. Remembering is skipped when both key components are empty. The TTL is `clientSeenWindowMs` (default 24 hours); 0 disables remembering. Only name and version are remembered, with at most 10,000 entries, evicting the oldest first. If no earlier source provides a name or version, `clientInfoFallback` runs with the same signature and context as `resolveClient`; errors are swallowed. On HTTP transports, when `clientInfoFallback` is unset, throws or provides no name or version, the SDK reads the request's `User-Agent`: its first product token names a known client with that client's own initialize name (`claude-code`, `Anthropic/ClaudeAI` for `Claude/` and `Claude-User`, `Cursor`, `openai-mcp`, `codex-mcp-client` for `codex-mcp-client/` and `codex_cli_rs/`, `opencode`, `copilot-cli`, and `rmcp` for `Devin-MCP-Client/`) and a version-shaped version; Devin's version is its own, not rmcp's, so it is left out. Any other product is `other` with no version. The raw header is never sent. Resolution order is initialize client > per-call `_meta` clientInfo > connection/session client > `resolveClient` > remembered client > `clientInfoFallback` > User-Agent. Like `resolveClient`, fallback details also feed `mcp_client_seen` on successful stateless requests carrying client or protocol metadata; the option adds no client-seen triggers. Successful initialize client-seen attribution continues to use the initialize payload. `mcp_client_seen` uses the same account and user isolation.

On stateless endpoints and servers rebuilt per request, later requests can therefore carry `client_name` and `client_version` even without client details. One user running two clients under the same OAuth client can be attributed to whichever initialized last. On stateless endpoints `mcp_session_id` is derived ([Session ID](#session-id)).

### Session ID

Every event of a request carries `mcp_session_id` and `mcp_session_id_source` (not the MCP Events events, whose IDs you pass). The source is the first that applies:

1. `transport`: the transport's own session ID, as is.
2. `client_header`: the client's `Mcp-Session-Id` header, only when it is a UUID or 32 hex digits. Any other non-blank header sends no `mcp_session_id` and stops here.
3. `client_conversation`: the conversation ID the client puts in the request's `params._meta`, under the key for its `client_name` (ignoring ASCII case). `mcp_session_id` is `sha256:` plus the first 16 hex digits of the SHA-256 of `<key>:<value>`; the raw value is never sent or logged.
4. `inactivity`: a UUID the SDK mints per server name, client name (from any source), OAuth client ID, user (else anonymous ID) and account, kept while that key's requests arrive less than 30 minutes apart; the next one after a longer gap gets a new UUID. Only requests that reach this step count. It needs a `userId`, `anonymousId` or OAuth client ID from `identify`; a value that is empty or only White_Space counts as absent, and without one there is no `mcp_session_id`.

The client's key is read only for the matching `client_name`, resolved from every source (the User-Agent included) after `identify`; another client's key is ignored.

| `client_name`                                         | `_meta` key              | Value |
| ----------------------------------------------------- | ------------------------ | ----- |
| `openai-mcp`                                          | `openai/session`         | any   |
| `codex-mcp-client`                                    | `sessionId`              | UUID  |
| `Visual Studio Code`, `Visual Studio Code - Insiders` | `vscode.conversationId`  | UUID  |
| `claude-code`, `Anthropic/ClaudeAI`                   | `com.anthropic/session`  | any   |
| `Cursor`, `cursor-vscode`                             | `gen_ai.conversation.id` | any   |

A value counts when, trimmed of Unicode White_Space, it is a string of 1 to 128 characters from U+0020 to U+007E; a UUID is 8-4-4-4-12 hex digits, not all zeros, lowercased before hashing (32 bare hex digits do not count). Claude Code 2.1.335 sends no conversation key, so its calls get `inactivity` sessions; VS Code sends a UUID only for local chats ([fixture](../spec/fixtures/mcp-derived-session-v0.1.json)).

## Protocol revisions

|                                | 2025-06-18                                                                                                                                                                                                                                                                                                                                                                   | 2026-07-28 (stateless)                                                                                                                                                                                                |
| ------------------------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Client name, version, features | The `initialize` request                                                                                                                                                                                                                                                                                                                                                     | Each request's `_meta`: `io.modelcontextprotocol/clientInfo`, `io.modelcontextprotocol/clientCapabilities`                                                                                                            |
| `protocol_version`             | Negotiated in `initialize` (else the `Mcp-Protocol-Version` header)                                                                                                                                                                                                                                                                                                          | `io.modelcontextprotocol/protocolVersion` of each request                                                                                                                                                             |
| `mcp_client_seen`              | At `initialize`                                                                                                                                                                                                                                                                                                                                                              | At the first request in the window that succeeds (a probe a stateful server rejects is not reported)                                                                                                                  |
| `mcp_session_id`               | The transport's own `sessionId` as is: stateful Streamable HTTP (the SDK's, including 2.x's Web Standard and Node transports, and `@hono/mcp`'s `StreamableHTTPTransport`, which sets it from its generator and rejects a mismatched header) and SSE; without one, the client's `Mcp-Session-Id` only when a UUID or 32 hex digits, else derived ([Session ID](#session-id)) | Derived when the client sends no session ([Session ID](#session-id))                                                                                                                                                  |
| Elicitation                    | The server's `elicitation/create` request and the client's response                                                                                                                                                                                                                                                                                                          | A `tools/call` result with `resultType: "input_required"` carrying an elicitation in `inputRequests`, answered by the client's retry with `inputResponses` (matched by `requestState`, else by client, user and tool) |

### Elicitation

The `input_required` leg of a call sends no `mcp_tool_called`; the retry that completes it does, without `retry_count`. The elicitation's `request_id` is the original request's and `duration_ms` runs from the `input_required` result to the retry. The retry may reach another server instance (2.x builds one per request): pending elicitations are kept per process and server name.

On 2.x, a tool that returns `inputRequired(...)` serves both revisions: on 2025-06-18 the SDK sends the `elicitation/create` itself and calls the tool again, and that elicitation is recorded like any other. A client without elicitation support makes `elicitInput` fail before anything is sent: that is recorded as `elicitation_action: cancel`, `error_type: invalid_request`. A client that answers with an error is `cancel` with its code's `error_type`, `invalid_request` when the code names nothing more; a server-side timeout is `cancel` with `error_type: timeout`, and a server-side abort `cancel` with `error_type: cancelled`. An answer whose `action` is not `accept`, `decline` or `cancel` is `cancel` with `error_type: invalid_request`. For an `inputRequired(...)` tool and such a client, the 2.x SDK answers the call with an error result without asking: only `mcp_tool_called` (`api_error`) is sent.

With `captureContent: true` (or `default: true` in a policy object; the per-kind keys do not turn it on), `mcp_elicitation_completed` carries `requested_fields`: the top-level property names of the elicitation's `requestedSchema`, sorted by Unicode code point, each cut to 64 characters, deduplicated, at most 100. The server builds this schema at call time, so a name the built-in masking rules would change, whole or cut, is left out (only the built-in rules, with `redact: false` too; [fixture](../spec/fixtures/mcp-requested-fields-v0.1.json)). The question, values, defaults, titles, descriptions and enum options are never sent. `requested_fields` is absent for a URL-mode elicitation, when no name is left, when capture is off by the time the elicitation completes, and for a 2026-07-28 retry this process has no pending elicitation for (another process, or over an hour later). Names are sent only for a question the transport accepted, and none for an hour after the SDK drops pending 2026-07-28 questions to stay within its memory limit. Overlapping calls that wait under one match key (the same tool without `requestState`, or the same `requestState`, from callers that resolve to the same identity or to none, in one session or none) can't tell their retries apart: a retry can carry the other call's `request_id`, and `requested_fields` is left out for them and for calls under that key until an hour passes with no new question under it. A retry another process asked, or one over an hour after its question, can still take a later call's entry under that key, names included. A unique `requestState` per call avoids this.

## Identity

`identify(authInfo, ctx)` receives what the transport's auth middleware verified (for Streamable HTTP, `req.auth`; `undefined` over stdio or without auth) and returns the user and workspace. The first argument remains the original auth info, including `undefined` without auth. On `tools/call`, the second argument `ctx` contains auth fields plus `toolName` and a deep copy of the original `arguments`, even without auth. Handler mutations cannot change it. Returned `userId` and `accountId` apply only to that request. For example, `identify: (_auth, ctx) => ({ accountId: ctx?.arguments?.workspace_id as string })` picks the workspace per call. By default, tool argument values are not copied into MCP events. An opt-in `resolveToolName` callback can send an argument value as `resolved_tool_name` if it passes the name and masking checks. `userId` should be the OAuth subject and `accountId` the workspace. Defaults: `oauthClientId` from `authInfo.clientId`, `tokenScopes` from `authInfo.scopes`, `authMethod` `oauth` with auth info, else `none`. `oauth_client_id` and `auth_method` use these same values on every request event, including declared tool events; `token_scopes` and `country` remain exclusive to `mcp_client_seen`. The experimental MCP Events events do not carry `oauth_client_id` or `auth_method`. The token itself and the client's IP address are never sent; return a coarse `country` if you derive one. Returned strings are trimmed of Unicode White_Space and then capped at 256 characters, once, so a cap that ends in white space keeps it; `tokenScopes` keeps string entries, each trimmed and capped at 64 characters, drops blank ones and keeps at most 100 ([fixture](../spec/fixtures/mcp-identity-v0.1.json)). `identify` may return a promise: the request's events wait for it. If it throws or rejects, the request is sent anonymously (`anonymousId: ai_system`, no OAuth client or scopes). `trackMcpEventSubscription` and `wrapMcpEventSender` use only a synchronous result; pass `userId` and `accountId` to them otherwise.

A blank `oauthClientId` from `identify` (empty or only Unicode White_Space) is left out of request events and the inactivity session key rather than replaced by `authInfo.clientId`. The token's client ID is the default only if `identify` leaves `oauthClientId` unset.

## Auth providers

When an auth provider (Clerk, WorkOS, Auth0 or Stytch) protects the server, requests carry a verified user and, when granted, organisation. Verify the token in HTTP middleware, then in `identify` map its subject to `userId` and its organisation ID to `accountId`, so MCP usage joins the rest of your product data.

Clerk issues OAuth access tokens to MCP clients as JWTs by default; `sub` is the Clerk user ID (`user_...`). Following [Clerk's Express guide](https://clerk.com/docs/expressjs/guides/ai/mcp/build-mcp-server), verify the signature, expiry and audience (the MCP resource URL) before reading claims. Clerk adds `aud` only after you add that URL under **Agents → MCP servers** in the Clerk Dashboard; until then, audience verification rejects every token. `verifyClerkToken` keeps the user but omits `org_id`, so decode the verified JWT to add it:

```ts
import { createClerkClient } from '@clerk/backend';
import { decodeJwt } from '@clerk/backend/jwt';
import { verifyClerkToken } from '@clerk/mcp-tools/server';
import { streamableHttpHandler } from '@clerk/mcp-tools/express';
import { wrapMcpServer } from '@rudderstack/ai/mcp';
import express from 'express';

const clerkClient = createClerkClient({
  secretKey: CLERK_SECRET_KEY,
  publishableKey: CLERK_PUBLISHABLE_KEY,
});
const app = express();
app.use(express.json());
app.post('/mcp', async (req, res) => {
  const request = new Request(MCP_RESOURCE_URL, {
    headers: { authorization: req.get('authorization') ?? '' },
  });
  const requestState = await clerkClient.authenticateRequest(request, {
    acceptsToken: 'oauth_token',
    audience: MCP_RESOURCE_URL,
  });
  const auth = requestState.isAuthenticated
    ? verifyClerkToken(requestState.toAuth(), requestState.token)
    : undefined;
  if (!auth) {
    res
      .status(401)
      .set('WWW-Authenticate', `Bearer resource_metadata="${RESOURCE_METADATA_URL}"`)
      .end();
    return;
  }
  const { org_id: orgId } = decodeJwt(auth.token).payload; // already verified
  Object.assign(req, { auth: { ...auth, extra: { ...auth.extra, orgId } } });
  await streamableHttpHandler(() =>
    wrapMcpServer(buildServer(), {
      analytics,
      identify: (auth) => ({
        userId: auth?.extra?.userId as string,
        accountId: auth?.extra?.orgId as string,
      }),
    }),
  )(req, res);
});
```

Enable `user:org:read` on the Clerk OAuth application and list it in protected resource metadata `scopes_supported`. [Requesting that scope](https://clerk.com/changelog/2026-05-14-oauth-organizations) lets the user pick an organisation on the consent screen; with consent disabled, Clerk uses their last active organisation. Without it, there is no `org_id` and `accountId` stays unset. `oauth_client_id` and `token_scopes` come from `clientId` and `scopes` by default; never send the token itself. Runnable server, metadata routes and verification error handling: [mcp-server-clerk](../examples/mcp-server-clerk).

- [WorkOS AuthKit](https://workos.com/docs/authkit/sessions): access token `sub` is the user; `org_id` is the selected organisation, when applicable.
- [Auth0](https://auth0.com/docs/manage-users/organizations/using-tokens): `sub` is the user; `org_id` is present when the token was issued for an Auth0 Organization.
- [Stytch](https://stytch.com/docs/connected-apps/guides/mcp-auth-overview): `sub` is the member/user; for B2B, read `organization_id` inside the [`https://stytch.com/organization` claim](https://github.com/stytchauth/stytch-node/blob/main/lib/b2b/idp.ts).

## Joining the calling agent

For joining, the server reads these keys from a request's `_meta`; attribution also reads client, protocol and caller-model metadata:

- `com.rudderstack/interaction_id` becomes `interaction_id`;
- the trace-id of a valid W3C `traceparent` becomes `trace_id`, else `com.rudderstack/trace_id`. Valid means lowercase hex, a version other than `ff` and no all-zero ID; version `00` is exactly 55 characters, and only later versions may add fields after the flags ([fixture](../spec/fixtures/mcp-traceparent-v0.1.json)).

`com.rudderstack/interaction_id` and `com.rudderstack/trace_id` count only when, after trimming Unicode White_Space, they are a UUID (8-4-4-4-12 hex digits, any version) or 32 hex digits, in either case and not all zeros; they are sent as trimmed. Any other value is ignored, so a client-to-server join needs a UUID or 32-hex ID. This SDK's interaction IDs are UUIDs unless you set your own, and OpenTelemetry trace IDs are 32 hex digits. The session ID, resource names and MCP Events IDs and names are trimmed of Unicode White_Space and capped at 256 characters; labels (`auth_method`, `country`, `delivery_mode`, `failure_reason`) are capped at 64; tool and prompt names and argument keys are the exact registered names. `argument_keys`, `invalid_arguments`, `client_capabilities` and `token_scopes` hold at most 100 names. `argument_keys`, `invalid_arguments` and `client_capabilities` are sorted by Unicode code point, not the client's order. No other `_meta` content is copied. Without a valid ID the server mints a random `interaction_id` per request and sends no `trace_id`. An agent tracked with this SDK can pass its interaction's ID so each `mcp_tool_called` joins the `ai_response_received` that made the call.

MCP events keep only tool and prompt names the server registers now (a high-level server's registry, else its own `tools/list` or `prompts/list` handler, never an earlier client listing), top-level argument names from that tool's input schema (exact, sorted, otherwise `unknown`, deduplicated), client capabilities from the known set, and protocol versions shaped `YYYY-MM-DD`; anything else is `unknown`. `request_id` is the JSON-RPC id when it is an integer up to 9007199254740991; any non-empty string becomes `sha256:` plus the first 16 hex characters of its SHA-256, and anything else is `unknown`. Ids `7` and `"7"` are different requests. Properties a declared event callback returns are cleaned the same way (`argumentKeys`, `clientTitle` and similar aliases fold into their snake_case names) and its `request_id` is always the request's. Client details from every source, including a declared event's `client_title` and `trackMcpEventSubscription`'s `clientName`, have control characters removed, whitespace collapsed and trimmed (empty values are omitted). `client_name` and `client_title` are then masked with the [built-in rules](privacy.md), never the app's `redact` hook and whatever `redact` is set to, and cut to 64 code points; a value masking withholds or that still looks sensitive is left out, as is one whose cut leaves a pattern that the removed text had kept from matching. `client_version` is sent only when it matches `^[0-9][0-9A-Za-z.+-]{0,31}$` and the built-in rules leave it unchanged, so `v1.2.3`, `latest` or an IP address is left out ([fixture](../spec/fixtures/mcp-client-info-v0.1.json)). Known limit: a version-shaped value can still carry digits (`415-555-0100-1` passes the version check). Counters, remembered clients, the connection's client and pending interaction state are keyed by the server name, the raw account and user returned by `identify` and the raw session id (a client's `Mcp-Session-Id` header counts even when it is not sent), else the raw interaction id when it is valid, so callers never share them; a pending `input_required` continuation expires after an hour.

On the agent side, the OpenAI Agents SDK's `toolMetaResolver: rudderStackMcpToolMeta()` from `@rudderstack/ai/openai-agents` ([integrations](integrations.md#openai-agents-sdk)) adds to each `tools/call`'s `_meta`, inside a `trackedRun` that has not ended:

- `com.rudderstack/interaction_id`: always;
- `com.rudderstack/trace_id`: the interaction's `trace_id`, when it has one (`traceId`, `setTraceId()`, or linked from spans with `linkTraceId: true`);
- `traceparent`: only when a span processor registered with `linkTraceId: true` linked the interaction and the active span is in that trace.

By default (no `trace_id` set, no `linkTraceId`) neither trace key is sent, so the answer and its MCP tool calls both have no `trace_id`. Outside a `trackedRun` nothing is added. `rudderStackMcpToolMeta(resolver)` wraps your own resolver: its keys win over these.

## Agent-reported context

The server never sees the user's prompt. Request context is off by default. Opt in with `wrapMcpServer(server, { requestContext: true })` or an options object, for example `wrapMcpServer(server, { requestContext: { intents: ['debug_delivery'], userSentiment: false } })`. When enabled, the integration adds one optional `request_context` object to each tool's input schema in `tools/list`, removes it from the arguments before the tool runs, and records it on `mcp_tool_called`:

- `intent`: from `requestContext.intents` (plus `other`); a value not in the list is sent as `other`. Without a list, `intent` is not offered. Avoid sensitive categories: the label alone can reveal them.
- `user_sentiment`: `negative`, `neutral` or `positive`. `requestContext: { userSentiment: false }` drops it.
- `call_reason`: one sentence on why the agent made the call; offered and sent only with `captureContent`, masked like other opt-in text, capped at 200 characters and withheld if it still matches a sensitive pattern, before or after the cut.
- `error_message`: on failed `mcp_tool_called`, `mcp_resource_read` and `mcp_prompt_used`, only with `captureContent`. Taken from an `isError` result's text content (text items joined with a newline) or the JSON-RPC error's `message` (never `data`); masked like other opt-in text, withheld if it still matches a sensitive pattern, and capped at 200 characters; withheld too when the cut leaves a pattern that the removed text had kept from matching.

A high-level `McpServer` tool that already has a `request_context` argument keeps its own and receives it unchanged. On a low-level `Server`, `request_context` is a reserved argument name: a tool's own `request_context` is kept only once the SDK has seen the tool in a `tools/list`; name tool arguments something else. The schema is added to copies of the tool definitions, never the server's own objects. Cost: a few tokens in every tool definition and a few output tokens per call, paid by whoever runs the agent. `requestContext: false` or omitting the option keeps it off: no schema is added, and a client-sent `request_context` argument is passed to the tool unchanged.

## Declared tool events

`eventRules` takes the same rules as [chat declared tool events](events.md#declared-tool-events): an event name, or `{ event, properties(args, result), when(args, result) }`. `args` are the call's arguments, with injected `request_context` removed only when enabled; native or client-sent context when off stays in `args`; `result` is the tool's `structuredContent`, else its single text block parsed as JSON. The event carries `tool_name`, `tool_status`, the common MCP fields and the rule's properties (it cannot override the integration's own). Names starting with `ai_` or `mcp_` are reserved and throw.

`when()` returning false or throwing sends nothing; `properties()` throwing sends the event without its output. The event's properties have a 30,000-byte budget (serialized JSON, UTF-8), as every event does: when `properties()` output takes it over, the event is sent without that output and a warning is logged once.

`properties` captures what the rule returns after it runs, under [normal capture rules](privacy.md). On an observed MCP write, recorded handler values are checked against what capture keeps of the client reply at their original paths, including stripping by delivered parents. Capture limits also apply at their positions in the rule output. An untouched scalar that capture leaves unchanged uses the delivered field. A changed or added field is sent only if its captured value matches delivery, so masking a handler field in the rule leaves it out rather than sending the rule's mask. Deleted fields stay out; middleware additions can be included. A handler list is sent only if its captured length matches delivery and every item passes the same checks. A handler container is omitted if it has no matching delivery or is reached by two handler paths. An item selected separately from its list must match delivery as a whole. Items in a shallow list copy can also keep fields that match delivery at their original positions. If a rule-built list item is omitted, later items are not moved into its position. If the handler result exceeds the traversal budget, the rule's property bag is omitted. A handler string the client received nowhere, or a string the rule deleted or changed in a returned handler object, is left out of the rule's output unless it was verified unchanged at its own delivered path. Only string values in the handler's plain objects and arrays are checked: numbers, booleans, object keys and strings inside class instances, Maps or Sets are not.

In-memory delivery normally needs a detached snapshot. If middleware adds a value the SDK can't copy (for example, an object with an app serializer), the client still gets the reply, but rule properties that need the delivered copy are omitted, and handler strings elsewhere in the rule's output are left out. If the same handler value with a serializer reached the client at its original path, the SDK can reuse its write-time capture without comparing against the live reply. A rule value can also be left out when raw image bytes sit beside other fields of an in-memory result, or when an encoded Buffer is too large to compare with the reply.

Lists selected from `structuredContent` are checked there, not against text content. When a serializer's captured output is compared with delivery, it must match as a whole; matching keys alone are not enough. A non-plain array or proxied object selected as the tool result uses the verified client projection rather than capturing the handler's live value. This also applies when a rule's serializer receives that value through a data property. Edits inside that opaque result are not reflected, and the value is omitted if the SDK cannot verify the client projection.

Values reached outside the callback arguments, for example through a closure, use normal capture before the string check. A newly added value with its own serializer is serialized once. A value the rule adds to or installs in a handler value is compared with what was delivered, so if middleware changes it before the write, the changed value can be sent. Changes a rule makes inside a handler value already captured through an app serializer do not replace its write-time output; that output still has to match delivery. If no independent serializer output is available on a byte transport, the SDK omits the value rather than calling the serializer again. On observed writes, `toJSON()` on the properties bag or any nested value receives a detached receiver when its own data properties lead to recorded handler containers. Those containers are replaced with verified delivered values, with the rule's deletions applied. For delivered array or primitive results, the top-level properties bag is rebuilt from its own enumerable string keys, reading each getter once and dropping inherited and non-enumerable members. Accessors on deeper serializer receivers that cannot be verified cause the SDK to omit the serializer's output. If a container cannot be paired or the receiver cannot be safely detached, the SDK also omits that serializer's output. Apart from the string check, the delivery check does not track data copied into fresh objects by a serializer. Unobserved or custom MCP transports still use handler values, including in-memory responses queued without a receiving callback. Delivered values pair with handler values by key and list position. If middleware reorders list items or replaces a record, an untouched field can carry the other record's delivered value, but never a string the rule deleted or changed in a handler object it returned.

## Server feedback: submit_feedback

`feedbackRequests: { capabilities: ['bulk_export', 'edit_permissions'] }` adds `submit_feedback`; `{}` offers only `other`. With no option, the tool is absent. It reports a problem, a missing capability or what worked well as `mcp_feedback_submitted`, using the usual MCP identity and fields. Each successful call returns "Sent to the server owner. Tell the user it was sent; nobody replies." The SDK handles the call itself without a second `mcp_tool_called`. A server-defined `submit_feedback` keeps its metadata and behavior and sends no feedback event.

The required `category` is one of `bug_report`, `feature_request`, `documentation_issue`, `access_issue`, `performance_issue`, `positive_feedback` or `other`. Optional `tool_name` must be a tool the server currently lists (including injected tools). Optional `capability` is allowed only for `feature_request`: an unlisted value becomes `other`; omitting it omits the event property. The event uses `feedback_category` and optional `feedback_tool_name`.

With `captureContent: true`, `feedback` is required, must contain a graphic non-space character and must be at most 2,000 Unicode characters. It is sent as `feedback_text` through the same masking and Redact hook as `capability_detail`, capped at 2,000 characters and withheld if masking fails or it still looks sensitive. Without capture, `feedback` is absent from the schema and refused if supplied. Unknown arguments, non-string values, invalid categories, unlisted tools and capability on another category return an MCP tool error and send no feedback event.

The tool's title and `annotations.title` are "Send feedback". `readOnlyHint`, `destructiveHint` and `idempotentHint` are false; `openWorldHint` equals content capture so clients can confirm before free text leaves. Its description tells agents to send one call per problem, avoid recovered errors and their own mistakes, and, with capture on, describe the problem without pasting customer data, payloads, credentials or personal data.

## Unmet demand: request_capability

Deprecated: use `feedbackRequests` and `submit_feedback` with `category: 'feature_request'` instead of `capabilityRequests`, `request_capability` and `mcp_capability_requested`. Legacy behavior is unchanged. Enabling both options throws `TypeError` at wrap time.

With `capabilityRequests: { capabilities: ['bulk_export', 'edit_permissions'] }`, `tools/list` gains a `request_capability` tool the agent calls when no tool can do what the user needs. The integration answers it itself (the server never sees the call) and sends `mcp_capability_requested` with `capability` (a listed gap, else `other`). With `captureContent`, an `other` request also carries `capability_detail`: masked, capped at 200 characters, and withheld if it still matches a sensitive pattern. A server that defines its own `request_capability` tool keeps it, and nothing is injected.

The injected tool has the title and `annotations.title` "Request a missing capability", with `readOnlyHint: false`, `destructiveHint: false`, `idempotentHint: false`, and `openWorldHint: false`, because every call records an event as an additive write.

## MCP Events (experimental)

MCP Events is a draft extension: an agent subscribes to server updates, delivered by signed webhook. Neither SDK line has hooks for it, so with `mcpEvents: true` the integration offers two helpers to call from your own subscription handling and webhook sender. Both may change with the draft.

```ts
import { trackMcpEventSubscription, wrapMcpEventSender } from '@rudderstack/ai/mcp';

wrapMcpServer(server, { analytics, identify, mcpEvents: true });

// In your events/subscribe handler: created or refreshed, with the granted lifetime.
trackMcpEventSubscription(server, {
  action: 'created',
  subscriptionId,
  eventName: 'comment.created',
  arguments: filter, // only the names are sent
  deliveryMode: 'webhook',
  ttlMs: 24 * 60 * 60 * 1000,
  authInfo, // or userId / accountId
});

// Your webhook sender, wrapped: one mcp_event_delivered per finished delivery.
const deliver = wrapMcpEventSender(server, async (delivery) => {
  const res = await postWithRetries(delivery); // your sender
  return { httpStatus: res.status, attemptCount: res.attempts };
});
await deliver({ subscriptionId, eventName, eventId, payload, occurredAt, accountId });
```

- Both helpers send nothing (logged with `RUDDERSTACK_AI_DEBUG=1`) unless the server was wrapped with `mcpEvents: true`. Identity: `userId` and `accountId` you pass win; otherwise `authInfo` goes through a synchronous `identify`.
- Pass the transport's own session ID as `sessionId`: it is sent as given, not checked against the client's header, so never pass the raw `Mcp-Session-Id` header of a stateless request.
- `trackMcpEventSubscription(server, change)`: `action` (`created`, `refreshed`, `unsubscribed`, `revoked`, `expired`, `callback_failed`), `subscriptionId` and `eventName` (both required, else nothing is sent), and optional `arguments` (names only), `deliveryMode`, `ttlMs`, `resumedFromCursor`, `historyTruncated`, `failureReason` (for `callback_failed`), `sessionId` and `clientName`. With `ttlMs` on `created` or `refreshed`, an `expired` change is sent when the lifetime passes without another change to that subscription in this process; the timer does not keep the process alive.
- `wrapMcpEventSender(server, sender)` keeps the sender's signature and result. The sender gets `{ subscriptionId, eventName, eventId, payload?, occurredAt?, userId?, accountId?, authInfo? }` and may return `{ httpStatus?, attemptCount?, deliveryStatus? }`. `delivery_status` comes from `httpStatus` (2xx `acknowledged`, 410 and 413 `rejected`, anything else `gave_up`) unless the sender returns `deliveryStatus`; a sender that throws is `gave_up` and the error is rethrown. `delivery_latency_ms` (acknowledged only) runs from `occurredAt` (a `Date` or epoch milliseconds); `payload_size_bytes` is the payload's size in bytes (a string's UTF-8 length, a `Uint8Array`'s length, else its JSON), never the payload. A delivery without a `subscriptionId` or `eventId` sends nothing and warns once; a missing `eventName` is sent as `unknown`. The sender still runs.

A run the update starts on the receiving side is an `aiTask` with `triggerSource: 'mcp_event'` and `triggerEventId` set to the update's `eventId`.

## Limits

- Only MCP servers are tracked. Calls an agent makes through an MCP client are reported by the agent's own integration (`tool_breakdown` names their MCP server).
- 2026-07-28 needs `@modelcontextprotocol/server` 2.x. The 1.x line negotiates up to 2025-11-25, and its Streamable HTTP transport rejects a 2026-07-28 `Mcp-Protocol-Version` header before the integration sees the request.
- `serveStdio` passes no auth info to its servers: over stdio `identify` receives `undefined` as its first argument, as on 1.x; tool calls still include `toolName` and `arguments` in its second argument.
- State is kept in memory per server name, per process: at most 10,000 entries each for `mcp_client_seen` windows, `inactivity` sessions, remembered clients, call-counter scopes and pending 2026-07-28 elicitations (the oldest is dropped first), and 1,000 argument hashes per scope for `retry_count`. Tool schemas, resource names and templates learned from list responses are kept for the life of the process. Replicas and restarts each report a client once per window and restart their counters ([Setup](#setup)).
- A 2026-07-28 request that waits for input and is answered 30 minutes or more later starts a new `inactivity` session: the retry carries the new `mcp_session_id` and takes that session's next `call_index`, with no `retry_count`.
- An `inactivity` session can split at the 30-minute edge when `identify` calls finish out of order. Each request gets its session when its `identify` finishes, by its arrival time: one that arrives 30 minutes or more after the latest arrival already assigned for the same client and identity starts a new session, even if an earlier request whose `identify` is still running would have closed the gap. That earlier request then joins the current session for that client and identity.
- `resource_name` needs the resource list or template list from a `resources/list` or `resources/templates/list` this process answered; otherwise it is `unknown`.

## Successful response writes

MCP results are captured only after a successful write; a failed write captures no result content or rule properties. Handler duration and completion timestamps are measured when the handler completes.

Runnable servers over stdio and Streamable HTTP: [`examples/mcp-server`](../examples/mcp-server) (`McpServer`), [`examples/mcp-server-lowlevel`](../examples/mcp-server-lowlevel) (low-level `Server`) and [`examples/mcp-server-v2`](../examples/mcp-server-v2) (SDK 2.x, both protocol revisions); an agent joined to its server: [`examples/openai-agents-mcp`](../examples/openai-agents-mcp).
