# Deep Agents example

Runs a [Deep Agents](https://github.com/langchain-ai/deepagentsjs) agent (`deepagents` on npm) named `support_agent` with Claude: it plans with `write_todos`, delegates an order lookup to a `researcher` subagent through the `task` tool, and saves its answer with `write_file`. One `RudderStackCallbackHandler` reports every model call and tool run, the subagent's included, in one `ai_response_received`:

- `usage_breakdown` has one row per agent (`support_agent`, `researcher`) with its own calls and tokens.
- `tool_breakdown` (`toolBreakdown: true`) has one row per agent and tool; the subagent's `lookup_order` row carries `parent_tool: "task"`, the root tool call that ran it.

Events sent: `ai_user_prompt_created`, `ai_response_received`.

## Run

From the repository root, build the package once, then:

```sh
cd examples/deep-agents
cp .env.example .env    # fill in ANTHROPIC_API_KEY, RUDDERSTACK_WRITE_KEY and RUDDERSTACK_DATA_PLANE_URL
npm start
```

Set `ANTHROPIC_MODEL` to use another model (default `claude-haiku-4-5`).

## What the example shows besides tracking

- **Identity:** it passes `userId` and an `anonymousId`. The `anonymousId` is a placeholder; in your app forward the one your browser SDK generated (`rudderanalytics.getAnonymousId()`).
- **Content capture is on** (`captureContent: true`), so events carry `prompt_text` and `response_text`. The library default is off; review for PII before enabling it in production.
- **Agent names:** the root agent's `name` and each subagent's `name` reach the handler as `lc_agent_name` run metadata.
- **Plan tool:** Deep Agents.js adds the file and `task` tools itself; `write_todos` comes from LangChain's `todoListMiddleware()`.

## Test without keys

`npm run test:examples` from the repository root replays the run recorded from the real Anthropic API (`spec/fixtures/cassettes/examples/node-deep-agents.json`) through the local mock LLM server, and checks every event against the recorded calls, including the per-agent usage and the parent tool of the subagent's tools. `npm run test:examples:live` runs it against the real API when `ANTHROPIC_API_KEY` is set.
