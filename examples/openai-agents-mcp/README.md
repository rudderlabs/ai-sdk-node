# OpenAI Agents SDK calling an MCP server

An OpenAI Agents SDK agent (`trackedRun`) that uses the [`mcp-server`](../mcp-server) example as its MCP server, started over stdio (`MCPServerStdio`) and kept open for the whole run. It asks two questions; each is one RudderStack interaction.

`toolMetaResolver: rudderStackMcpToolMeta()` adds the interaction's `com.rudderstack/interaction_id` and, since the app passes one, its `com.rudderstack/trace_id` to each `tools/call` `_meta` (a W3C `traceparent` only with `linkTraceId: true`). The server reads them into `mcp_tool_called`, so every answer joins its tool call:

- `ai_response_received.interaction_id` = `mcp_tool_called.interaction_id`;
- `ai_response_received.trace_id` = `mcp_tool_called.trace_id`: each answer runs in its own span, passed as `traceId`.

The server process sends its own events (`mcp_client_seen`, `mcp_tool_called`) to the same source, as `user_42`.

## Run

From the repository root, build the package once, then:

```sh
cd examples/openai-agents-mcp
cp .env.example .env    # fill in OPENAI_API_KEY, RUDDERSTACK_WRITE_KEY and RUDDERSTACK_DATA_PLANE_URL
npm start
```

## Run it live

From the repository root, after `npm run build`:

```sh
OPENAI_API_KEY=<key> RUDDERSTACK_WRITE_KEY=<write key> RUDDERSTACK_DATA_PLANE_URL=<data plane URL> npm start -w examples/openai-agents-mcp
```

## Test against the mocks

From the repository root, after `npm run build`:

```sh
npx vitest run --config vitest.examples.config.ts examples/openai-agents-mcp/
```

Runs the agent against the mock LLM server (scripted Chat Completions: a `list_destinations` call, then the answer, per question) and the mock data plane, and checks that each `ai_response_received` has exactly one `mcp_tool_called` with the same `interaction_id` and `trace_id` (`test/expected.ts`). `npm run test:examples:live` runs it against OpenAI and the real data plane when `OPENAI_API_KEY`, `RUDDERSTACK_WRITE_KEY` and `RUDDERSTACK_DATA_PLANE_URL` are set, and prints `skipped, not set (...)` otherwise.

## Validate

In the source's **Live Events** view in RudderStack (or the test above), expect, as `user_42`, two each of `ai_user_prompt_created`, `ai_response_received` and `mcp_tool_called`, plus the server's `mcp_client_seen`:

- `ai_response_received`: `response_status: success`, `feature: workspace_assistant`, `llm_call_count: 2`, `tool_call_count: 1`, `tool_breakdown` with `list_destinations`.
- `mcp_tool_called`: `argument_keys: [workspace_id]`, `intent: debug_delivery`, `call_index: 0`, never the argument values.
- The join: each answer's `interaction_id` and `trace_id` equal those of exactly one `mcp_tool_called`.
