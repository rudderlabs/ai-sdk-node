# MCP server on SDK 2.x

An MCP server on `@modelcontextprotocol/server` 2.x tracked with `wrapMcpServer`. The same factory serves protocol revisions 2025-06-18 (the `initialize` handshake) and 2026-07-28 (stateless: client details in each request's `_meta`).

- **stdio** (`npm start`): `serveStdio` pins one server per connection to the revision the client opens with. No auth: `identify` returns the local user (`MCP_LOCAL_USER_ID`).
- **Streamable HTTP** (`npm run start:http`): `createMcpHandler` builds a server per request, stateless, for both revisions. A demo bearer check (`MCP_DEMO_TOKEN`) stands in for your OAuth middleware and passes `authInfo`; `identify` maps the OAuth subject to `userId` and the workspace claim to `accountId`.

Each factory call wraps its server with the same options. State is per server name, per process, so the servers built per request share it: one `mcp_client_seen` per client per window, and `call_index` counts on across requests ([State](../../docs/mcp.md#setup)).

Events for an agent that calls `list_destinations`, `create_audience` and `delete_source`, which asks the user to confirm:

- `mcp_client_seen`: client name, title, version and capabilities, `protocol_version`, transport, auth;
- `mcp_tool_called` per call, with `intent` and `user_sentiment` from the injected `request_context`, and `interaction_id` / `trace_id` from `_meta`;
- `audience_created`, a declared tool event with `audience_type`;
- `mcp_elicitation_completed` for the confirmation: on 2026-07-28 an `input_required` result answered by the client's retry, on 2025-06-18 the SDK's `elicitation/create` (stdio only: a stateless 2025-06-18 server cannot send requests to the client).

Tool arguments, results and elicitation messages are never sent. All options: [docs/mcp.md](../../docs/mcp.md).

Request context is off by default. This example opts in explicitly with `requestContext: { intents: ['debug_delivery', 'build_audience', 'clean_up'] }` so the agent can report why it called a tool. `requestContext: true` also enables it, without an intent list.

## Run

From the repository root, build the package once, then:

```sh
cd examples/mcp-server-v2
cp .env.example .env    # fill in RUDDERSTACK_WRITE_KEY, RUDDERSTACK_DATA_PLANE_URL and MCP_DEMO_TOKEN
npm start               # stdio: add it to an MCP client as `node --env-file=.env src/index.ts`
npm run start:http      # Streamable HTTP on http://127.0.0.1:3006/mcp, Authorization: Bearer <MCP_DEMO_TOKEN>
```

## Run it live

`npm run demo` (`src/demo.ts`) plays the agent with a real 2.x client on both revisions: two stdio sessions, then two sessions against one long-running Streamable HTTP server. From the repository root, after `npm run build`:

```sh
RUDDERSTACK_WRITE_KEY=<write key> RUDDERSTACK_DATA_PLANE_URL=<data plane URL> npm run demo -w examples/mcp-server-v2
```

## Test against the mocks

From the repository root, after `npm run build`:

```sh
npx vitest run --config vitest.examples.config.ts examples/mcp-server-v2/
```

Runs `npm run demo` against the mock data plane and checks every event against the spec schema and field by field (`test/expected.ts`), including one `mcp_client_seen` per client per server process and `call_index` counting on across per-request servers. `npm run test:examples:live` (the nightly `Live examples` workflow) runs `npm run demo` against the real data plane when `RUDDERSTACK_WRITE_KEY` and `RUDDERSTACK_DATA_PLANE_URL` are set, and prints `skipped, not set (...)` otherwise.

## Validate

After `npm run demo`, in the source's **Live Events** view in RudderStack (or the test above), expect for each of the four sessions (stdio and Streamable HTTP, on 2025-06-18 and 2026-07-28):

- `mcp_client_seen` once per client per server process, with `protocol_version`, `transport` and client details;
- `mcp_tool_called` for `list_destinations`, `create_audience` and `delete_source`, with `intent`, `user_sentiment`, `interaction_id`, `trace_id` and a `call_index` that keeps counting across the per-request HTTP servers;
- `audience_created` with `audience_type`;
- `mcp_elicitation_completed` for the `delete_source` confirmation (not for stateless HTTP on 2025-06-18).

No event carries tool arguments, results or elicitation messages.
