# Claude Agent SDK subagents

The main agent delegates an order lookup to a declared `researcher` subagent through the built-in `Agent` tool (formerly `Task`), and the subagent calls a `lookup_order` tool on an in-process MCP server (`orders`). Subagent messages carry `parent_tool_use_id`, so the one `ai_response_received` attributes their usage and tools to `researcher`. The example sets `CLAUDE_CODE_DISABLE_BACKGROUND_TASKS=1` so the subagent runs in the foreground and the whole delegation is one answer.

## Run

From the repository root, build the package once (`npm run build`), then:

```sh
cd examples/claude-agent-sdk-subagents
cp .env.example .env    # ANTHROPIC_API_KEY, RUDDERSTACK_WRITE_KEY, RUDDERSTACK_DATA_PLANE_URL
npm start
```

- `ANTHROPIC_MODEL` overrides the model (default `claude-haiku-4-5`; the subagent inherits it); `ANTHROPIC_BASE_URL` another endpoint.

## Test without keys

From the repository root:

```sh
npx vitest run --config vitest.examples.config.ts examples/claude-agent-sdk-subagents/
```

Replays `spec/fixtures/cassettes/examples/node-claude-agent-sdk-subagents.json`, a recording of a real run, through the mock LLM server and mock data plane; a second test checks a provider error.

## Validate

| Event                    | When                                         | Key properties to check                                                                                                                                                                                                                                                                                                                               |
| ------------------------ | -------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `ai_user_prompt_created` | The query starts                             | `prompt_text`; `userId` `user_42` and the placeholder `anonymousId`                                                                                                                                                                                                                                                                                   |
| `ai_response_received`   | The main agent's final answer                | `primary_provider` = `anthropic`; `usage_breakdown`: a row with `agent_name` = `researcher` (its `call_count`, `input_tokens`, `output_tokens`) and one without `agent_name` for the main loop; `tool_breakdown`: `lookup_order` with `agent_name` = `researcher`, `parent_tool` = `Agent`, `mcp_server` = `orders`, and `Agent` without `agent_name` |
| `ai_response_received`   | Provider error (test: a 400 for a bad model) | `response_status` = `error`, `error_type` = `invalid_request`; the script exits 1                                                                                                                                                                                                                                                                     |

No live run: the example is not in the live tier (`scripts/run-tier.mjs`).

## Notes

- Content capture is on (`captureContent: true`), so events carry `prompt_text` and `response_text`. The library default is off; review for PII before enabling it in production.
