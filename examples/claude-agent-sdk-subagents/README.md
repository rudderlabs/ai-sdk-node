# Claude Agent SDK subagents example

The main agent delegates an order lookup to a declared `researcher` subagent through the built-in `Agent` tool (formerly `Task`), and the subagent calls a custom `lookup_order` MCP tool. Messages of the subagent carry `parent_tool_use_id`, so the one `ai_response_received` attributes them:

- `usage_breakdown`: a row with `agent_name: "researcher"` for the subagent's calls, and a row without `agent_name` for the main loop.
- `tool_breakdown` (`toolBreakdown: true`): `lookup_order` with `agent_name: "researcher"`, `parent_tool: "Agent"` and `mcp_server: "orders"`; `Agent` itself belongs to the main loop.

Subagents run in the background by default, and their result then arrives in a later, system-triggered turn. The example sets `CLAUDE_CODE_DISABLE_BACKGROUND_TASKS=1` for the Claude Code process, so the whole delegation is one answer.

Events sent: `ai_user_prompt_created`, `ai_response_received`.

## Run

From the repository root, build the package once, then:

```sh
cd examples/claude-agent-sdk-subagents
cp .env.example .env    # fill in ANTHROPIC_API_KEY, RUDDERSTACK_WRITE_KEY and RUDDERSTACK_DATA_PLANE_URL
npm start
```

Set `ANTHROPIC_MODEL` to use another model (default `claude-haiku-4-5`; the subagent inherits it).

## Tests

- `npm run test:examples` replays `spec/fixtures/cassettes/examples/node-claude-agent-sdk-subagents.json`, a recording of a real run, through the mock LLM server and checks every event field against the recorded calls, including the subagent's row and its tool's `parent_tool`.
- `npm run test:examples:live` (nightly, when `ANTHROPIC_API_KEY` is set) runs it against the real API through the recording proxy and checks the events against that recording.
