# MCP server with Clerk

An Express MCP server protected by Clerk OAuth, tracked with `wrapMcpServer` over Streamable HTTP. Each request gets a fresh server and transport. The tools return demo data and make no Clerk API calls.

HTTP middleware verifies the access token's signature, expiry and audience with `authenticateRequest`. `verifyClerkToken` supplies `extra.userId`, `clientId` and `scopes` but omits `org_id`; `decodeJwt` reads that claim only after verification and adds `extra.orgId`. `identify` maps these to `userId` and `accountId`. OAuth client and scopes are tracked by default. The token, tool arguments and results are never sent.

The two tools are `list_destinations` and `create_audience`; the latter also sends `audience_created`. The example opts into `request_context` and `submit_feedback`, as [mcp-server](../mcp-server) does. Recipe: [Auth providers](../../docs/mcp.md#auth-providers). Authentication follows [Clerk's Express guide](https://clerk.com/docs/expressjs/guides/ai/mcp/build-mcp-server).

## Run

A live run needs a Clerk development instance. In the Clerk Dashboard:

1. Enable Organizations and create an organisation for your test user.
2. Configure an OAuth application with dynamic client registration enabled. Enable `profile`, `email` and `user:org:read` for MCP clients.
3. Add your MCP resource URL (`http://localhost:3006/mcp` locally) under **Agents → MCP servers**, and enable audience claims. Use that exact URL in `.env` and in your MCP client.

The server advertises `user:org:read` in `/.well-known/oauth-protected-resource/mcp`. The client must request it: the consent screen lets the user select an organisation. If consent is disabled, Clerk uses the user's last active organisation. Without that scope, the token has no `org_id` and events have no `account_id`.

From the repository root:

```sh
npm ci
npm run build
cd examples/mcp-server-clerk
cp .env.example .env    # fill in Clerk and RudderStack keys
npm start              # http://localhost:3006/mcp
```

`CLERK_API_URL` optionally overrides the Clerk backend API URL. `PORT` defaults to `3006`; if you change the port, update `MCP_RESOURCE_URL` and your Clerk configuration too. Discovery routes are public; `/mcp` POST requires a verified OAuth access token and returns a `401` with a `WWW-Authenticate` challenge otherwise.

## Run it live

[Connect an MCP client](https://clerk.com/docs/expressjs/guides/ai/mcp/connect-mcp-client) to `http://localhost:3006/mcp`. Complete Clerk sign-in and consent, requesting `profile email user:org:read`. List the tools, call `list_destinations` with `{ "workspace_id": "ws_demo" }` and `create_audience` with `{ "name": "Churn risk", "type": "computed" }`, then call `submit_feedback` with `{ "category": "feature_request", "capability": "bulk_export" }`.

Stop the server with Ctrl-C to flush analytics. It also flushes on `SIGTERM`.

## Test against the mocks

From the repository root, after `npm run build`:

```sh
npx vitest run --config vitest.examples.config.ts examples/mcp-server-clerk/
```

No Clerk account is needed. The tests generate an RSA key and OAuth JWTs, serve `/v1/jwks` on a local mock Clerk backend, and start the example as a real process. The real Clerk verifier checks the signatures and claims; a real MCP client calls the tools. The testkit mock data plane checks event schemas, user and organisation identity, and omission of tokens and tool content. Tests also cover tokens without organisation context and `401` responses for missing, tampered, expired, premature, wrong-audience and wrong-type tokens.

## Validate

In the RudderStack source's **Live Events** view (or the mock test), expect:

- `mcp_client_seen` with `transport: streamable_http`, the client name, `auth_method: oauth`, `oauth_client_id` and `token_scopes`;
- `mcp_tool_called` for both tools, with `tool_status: success` and argument names;
- `audience_created` with `audience_type: computed`;
- `mcp_feedback_submitted` with `capability: bulk_export`.

Every event has `userId` equal to the Clerk user ID (`sub`), and `properties.account_id` equal to `org_id` when the token carries it. No event carries the access token, tool arguments or results.
