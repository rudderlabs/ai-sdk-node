# Claude Agent SDK with an MCP server

A Claude agent calls a `lookup_order` tool on a real local MCP server (`src/mcp-server.ts`, stdio or Streamable HTTP) through `trackedQuery`, a drop-in for `query()`. Cost and tokens come from the SDK's result message, and `tool_breakdown` attributes the tool to `mcp_server: "orders"`. The agent gets only that tool (`tools: []`), a short system prompt and no local settings (`settingSources: []`), which keeps a run to a few thousand input tokens.

## Run

From the repository root, build the package once (`npm run build`), then:

```sh
cd examples/claude-agent-sdk
cp .env.example .env    # ANTHROPIC_API_KEY, RUDDERSTACK_WRITE_KEY, RUDDERSTACK_DATA_PLANE_URL
npm start
```

- stdio is the default: the Claude Agent SDK starts `src/mcp-server.ts` itself.
- Streamable HTTP: start the server with `node src/mcp-server.ts http`, which prints `MCP_HTTP_URL=http://127.0.0.1:<port>/mcp`, then in another terminal run `MCP_TRANSPORT=http MCP_HTTP_URL=<that URL> npm start`.
- `ANTHROPIC_MODEL` overrides the model (default `claude-haiku-4-5`); `ANTHROPIC_BASE_URL` another endpoint.

## Test without keys

From the repository root:

```sh
npx vitest run --config vitest.examples.config.ts examples/claude-agent-sdk/
```

Replays `spec/fixtures/cassettes/examples/node-claude-agent-sdk-mcp.json`, a recording of a real run, through the mock LLM server and mock data plane, once per transport, with the real MCP server and client; a second test checks a provider error.

## Validate

| Event                    | When                                         | Key properties to check                                                                                                                                                                                                                        |
| ------------------------ | -------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `ai_user_prompt_created` | The query starts                             | `prompt_text`; `userId` `user_42` and the placeholder `anonymousId`                                                                                                                                                                            |
| `ai_response_received`   | The agent's result message                   | `response_status` = `success`, `primary_provider` = `anthropic`, `llm_call_count` = 2, `tool_call_count` = 1, `tool_breakdown` = `[{ tool_name: "lookup_order", mcp_server: "orders", call_count: 1 }]`, `total_cost_usd` > 0, `response_text` |
| `ai_response_received`   | Provider error (test: a 400 for a bad model) | `response_status` = `error`, `error_type` = `invalid_request`; the script exits 1                                                                                                                                                              |

Every event carries `context.wrapperLibrary.integration` = `claude-agent-sdk`.

Live, through the recording proxy, with every event checked against the recording (stdio only):

```sh
npm run test:examples:live -- claude-agent-sdk
```

## Notes

- Identity: the example passes `userId` and an `anonymousId`. The `anonymousId` is a placeholder; in your app forward the one your browser SDK generated (`rudderanalytics.getAnonymousId()`).
- Content capture is on (`captureContent: true`), so events carry `prompt_text` and `response_text`. The library default is off; review for PII before enabling it in production.
- OpenAI Responses' built-in MCP tool also accepts an HTTP `server_url`, but the hosted API, not the local client, connects to it, so it cannot reach a loopback-only server like this one.
