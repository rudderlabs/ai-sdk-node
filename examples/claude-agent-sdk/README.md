# Claude Agent SDK example

Runs a Claude agent with a custom `lookup_order` MCP tool through `trackedQuery`, a drop-in for `query()`. Cost and tokens come from the SDK's own result message, so no prices are needed. The agent gets only that tool (`tools: []`, no built-in Claude Code tools), a short system prompt and no local settings (`settingSources: []`), which keeps a run to a few thousand input tokens.

Events sent: `ai_user_prompt_created`, `ai_response_received`.

## Run

From the repository root, build the package once, then:

```sh
cd examples/claude-agent-sdk
cp .env.example .env    # fill in ANTHROPIC_API_KEY, RUDDERSTACK_WRITE_KEY and RUDDERSTACK_DATA_PLANE_URL
npm start
```

Set `ANTHROPIC_MODEL` to use another model (default `claude-haiku-4-5`).

## What the example shows besides tracking

- **Identity:** it passes `userId` and an `anonymousId`. The `anonymousId` is a placeholder; in your app forward the one your browser SDK generated (`rudderanalytics.getAnonymousId()`) so AI events join the same user journey.
- **Content capture is on** (`captureContent: true`), so events carry `prompt_text` and `response_text`. The library default is off; review for PII before enabling it in production.
- **Errors:** a failing provider call (for example a 429 `insufficient_quota`) still produces `ai_response_received` with `response_status: error` and `error_type: rate_limit`; the script prints one line, flushes the RudderStack client and exits with code 1.

## Test without keys

`npm run test:examples` from the repository root runs this example against the local mock LLM server and mock data plane, and checks every event against the spec. See [`../README.md`](../README.md).
