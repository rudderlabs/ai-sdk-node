# MCP server

An MCP server (`McpServer` from `@modelcontextprotocol/sdk`) tracked with `wrapMcpServer`, over stdio or Streamable HTTP. Its tools stay untouched.

- **stdio** (`npm start`): the way a desktop or IDE client runs a local server. There is no OAuth, so `identify` returns the local user (`MCP_LOCAL_USER_ID`).
- **Streamable HTTP** (`npm run start:http`): a remote server with one session per client. A demo bearer check (`MCP_DEMO_TOKEN`) stands in for your OAuth middleware and sets `req.auth`; `identify` maps the OAuth subject to `userId` and the workspace claim to `accountId`.

Events sent for an agent that lists the tools, calls `list_destinations` and `create_audience`, then asks for a missing capability:

- `mcp_client_seen`: client name and version, transport, auth method, OAuth client and scopes;
- `mcp_tool_called` per call: status, duration, argument names, result size, `intent` and `user_sentiment` from the injected `request_context`, and `interaction_id` / `trace_id` when the agent sends them in `_meta`;
- `audience_created`, a declared tool event with `audience_type`;
- `mcp_capability_requested` from the injected `request_capability` tool.

Tool arguments and results are never sent. All options: [docs/mcp.md](../../docs/mcp.md).

Request context is off by default. This example opts in explicitly with `requestContext: { intents: ['debug_delivery', 'build_audience'] }` so the agent can report why it called a tool. `requestContext: true` also enables it, without an intent list.

## Run

From the repository root, build the package once, then:

```sh
cd examples/mcp-server
cp .env.example .env    # fill in RUDDERSTACK_WRITE_KEY, RUDDERSTACK_DATA_PLANE_URL and MCP_DEMO_TOKEN
npm start               # stdio: add it to an MCP client as `node --env-file=.env src/index.ts`
npm run start:http      # Streamable HTTP on http://127.0.0.1:3005/mcp, Authorization: Bearer <MCP_DEMO_TOKEN>
```

## Run it live

`npm run demo` (`src/demo.ts`) plays the agent: it starts the server over stdio, then over Streamable HTTP, and makes the calls above on each, so the events land in your RudderStack source. From the repository root, after `npm run build`:

```sh
RUDDERSTACK_WRITE_KEY=<write key> RUDDERSTACK_DATA_PLANE_URL=<data plane URL> npm run demo -w examples/mcp-server
```

## Test against the mocks

From the repository root, after `npm run build`:

```sh
npx vitest run --config vitest.examples.config.ts examples/mcp-server/
```

Starts the server both ways as a real process: over stdio through the SDK's `StdioClientTransport`, and over Streamable HTTP with a bearer token. A real MCP client plays the agent, and the test checks the events the mock data plane receives against the spec schema. It also runs `npm run demo` against the mock data plane and checks every event field by field (`test/expected.ts`). `npm run test:examples:live` (the nightly `Live examples` workflow) runs `npm run demo` against the real data plane when `RUDDERSTACK_WRITE_KEY` and `RUDDERSTACK_DATA_PLANE_URL` are set, and prints `skipped, not set (...)` otherwise.

## Validate

After `npm run demo`, in the source's **Live Events** view in RudderStack (or the test above), expect per transport (stdio, then Streamable HTTP):

- one `mcp_client_seen` with the client name and version and `transport`; over HTTP also the auth method, OAuth client and scopes;
- `mcp_tool_called` for `list_destinations` and `create_audience`, with `tool_status`, `duration_ms`, `argument_keys`, `intent` and `user_sentiment`, and `interaction_id` / `trace_id` when the agent sent them;
- `audience_created` with `audience_type`;
- `mcp_capability_requested` from the injected `request_capability` tool.

`userId` is `MCP_LOCAL_USER_ID` over stdio and the OAuth subject over HTTP. No event carries tool arguments or results.
