# Claude Agent SDK MCP example

Runs a Claude agent with a `lookup_order` tool on a real local MCP server through `trackedQuery`, a drop-in for `query()`. The same server supports stdio and Streamable HTTP. Cost and tokens come from the SDK's result message, and the response event's `tool_breakdown` attributes the call to `mcp_server: "orders"`.

The agent gets only that tool (`tools: []`, no built-in Claude Code tools), a short system prompt and no local settings (`settingSources: []`), which keeps a run to a few thousand input tokens.

Events sent: `ai_user_prompt_created`, `ai_response_received`.

## Run over stdio

From the repository root, build the package once, then:

```sh
cd examples/claude-agent-sdk
cp .env.example .env    # fill in ANTHROPIC_API_KEY, RUDDERSTACK_WRITE_KEY and RUDDERSTACK_DATA_PLANE_URL
npm start
```

stdio is the default. The Claude Agent SDK starts `src/mcp-server.ts` itself.

## Run over Streamable HTTP

Start the local MCP server in one terminal. It prints the dynamically allocated URL:

```sh
cd examples/claude-agent-sdk
node src/mcp-server.ts http
# MCP_HTTP_URL=http://127.0.0.1:<port>/mcp
```

Then run the agent in another terminal, passing that exact URL:

```sh
MCP_TRANSPORT=http MCP_HTTP_URL=http://127.0.0.1:<port>/mcp npm start
```

Set `ANTHROPIC_MODEL` to use another model (default `claude-haiku-4-5`).
Note that the provider calls a localhost HTTP MCP server directly here. OpenAI Responses' built-in MCP tool accepts an HTTP `server_url` (and the installed OpenAI SDK already exposes it), but the hosted API—not the local Node client—connects to that URL. It therefore cannot reach a loopback-only server or provide this repository's no-external-network end-to-end test.

## What the example shows besides tracking

- **Identity:** it passes `userId` and an `anonymousId`. The `anonymousId` is a placeholder; in your app forward the one your browser SDK generated (`rudderanalytics.getAnonymousId()`) so AI events join the same user journey.
- **MCP attribution:** `toolBreakdown: true` emits `{ tool_name: "lookup_order", mcp_server: "orders", call_count: 1 }` for the tool call.
- **Content capture is on** (`captureContent: true`), so events carry `prompt_text` and `response_text`. The library default is off; review for PII before enabling it in production.
- **Errors:** a failing provider call (for example a 429 `insufficient_quota`) still produces `ai_response_received` with `response_status: error` and `error_type: rate_limit`; the script prints one line, flushes the RudderStack client and exits with code 1.

## Test without keys

- `npm run test:examples` from the repository root runs both transports against `spec/fixtures/cassettes/examples/node-claude-agent-sdk-mcp.json`, a recording of a real run, replayed through a local mock LLM server, with a mock data plane. Each test executes the real MCP SDK server and client and checks every event field against the recorded calls, including `mcp_server: "orders"` on the tool. No external network or API key is needed. See [`../README.md`](../README.md).
- `npm run test:examples:live` (nightly, when `ANTHROPIC_API_KEY` is set) runs it over stdio against the real API through the recording proxy and checks the events against that recording.
