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

## Run

From the repository root, build the package once, then:

```sh
cd examples/mcp-server
cp .env.example .env    # fill in RUDDERSTACK_WRITE_KEY, RUDDERSTACK_DATA_PLANE_URL and MCP_DEMO_TOKEN
npm start               # stdio: add it to an MCP client as `node --env-file=.env src/index.ts`
npm run start:http      # Streamable HTTP on http://127.0.0.1:3005/mcp, Authorization: Bearer <MCP_DEMO_TOKEN>
```

## Test without keys

`npm run test:examples` starts the server both ways as a real process: over stdio through the SDK's `StdioClientTransport`, and over Streamable HTTP with a bearer token. A real MCP client plays the agent, and the test checks the events the mock data plane receives against the spec schema.
