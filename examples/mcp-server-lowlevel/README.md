# MCP server: low-level `Server`

A low-level MCP `Server` from `@modelcontextprotocol/sdk` 1.x (handlers keyed by request schema, tools as plain JSON Schema) tracked with `wrapMcpServer`, over stdio or Streamable HTTP. The handlers see raw requests; the tracking is the same as for `McpServer`.

- **stdio** (`npm start`): the local user (`MCP_LOCAL_USER_ID`, default `user_42`) and workspace `workspace_acme`.
- **Streamable HTTP** (`npm run start:http`): stateful, one server and transport per session, on http://127.0.0.1:3007/mcp. No auth in this example; [`mcp-server`](../mcp-server) shows OAuth identity.

Events for a session that calls `get_delivery_status`, calls `replay_failed_events` (refused with a JSON-RPC invalid-params error), reads `deliveries://dst_1` and gets the `triage_failure` prompt:

- `mcp_client_seen`: client name, title and version, transport;
- `mcp_tool_called` per call: `success` with `intent` from the injected `request_context`, and `error` with `error_type: invalid_request` for the protocol error; `interaction_id` and `trace_id` from `_meta`;
- `mcp_resource_read` with `resource_name: deliveries://{destination_id}` (the template, never the URI);
- `mcp_prompt_used` with `prompt_name: triage_failure`.

Arguments, URIs, results and prompt text are never sent. All options: [docs/mcp.md](../../docs/mcp.md).

Request context is off by default. This example opts in explicitly with `requestContext: { intents: ['debug_delivery'] }` so the agent can report why it called a tool. `requestContext: true` also enables it, without an intent list.

## Run

From the repository root, build the package once, then:

```sh
cd examples/mcp-server-lowlevel
cp .env.example .env    # fill in RUDDERSTACK_WRITE_KEY and RUDDERSTACK_DATA_PLANE_URL
npm start               # stdio: add it to an MCP client as `node --env-file=.env src/index.ts`
npm run start:http      # Streamable HTTP on http://127.0.0.1:3007/mcp
```

## Run it live

`npm run demo` (`src/demo.ts`) plays the agent: one session over stdio, one over Streamable HTTP, so the events land in your RudderStack source. From the repository root, after `npm run build`:

```sh
RUDDERSTACK_WRITE_KEY=<write key> RUDDERSTACK_DATA_PLANE_URL=<data plane URL> npm run demo -w examples/mcp-server-lowlevel
```

## Test against the mocks

From the repository root, after `npm run build`:

```sh
npx vitest run --config vitest.examples.config.ts examples/mcp-server-lowlevel/
```

Runs `npm run demo` against the mock data plane and checks every event against the spec schema and field by field (`test/expected.ts`). `npm run test:examples:live` (the nightly `Live examples` workflow) runs `npm run demo` against the real data plane when `RUDDERSTACK_WRITE_KEY` and `RUDDERSTACK_DATA_PLANE_URL` are set, and prints `skipped, not set (...)` otherwise.

## Validate

After `npm run demo`, in the source's **Live Events** view in RudderStack (or the test above), expect per session (stdio, then Streamable HTTP), as `user_42` in `workspace_acme`:

- one `mcp_client_seen` with client name, title, version and `transport`;
- `mcp_tool_called` for `get_delivery_status` (`tool_status: success`, `intent` from `request_context`) and for `replay_failed_events` (`tool_status: error`, `error_type: invalid_request`), each with `interaction_id` and `trace_id`;
- `mcp_resource_read` with `resource_name: deliveries://{destination_id}`;
- `mcp_prompt_used` with `prompt_name: triage_failure`.

No event carries arguments, URIs, results or prompt text.
