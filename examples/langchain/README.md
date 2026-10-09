# LangChain.js / LangGraph.js example

Runs a LangGraph.js agent (model, `lookup_order` tool, model) with one `RudderStackCallbackHandler`. Every model call and tool run lands in one `ai_response_received`, labelled `support_agent` in `usage_breakdown`.

Events sent: `ai_user_prompt_created`, `ai_response_received`.

## Run

From the repository root, build the package once, then:

```sh
cd examples/langchain
cp .env.example .env    # fill in ANTHROPIC_API_KEY (or OPENAI_API_KEY), RUDDERSTACK_WRITE_KEY and RUDDERSTACK_DATA_PLANE_URL
npm start
```

Set `OPENAI_MODEL` to use another model (default `gpt-4.1-mini`).

## What the example shows besides tracking

- **Identity:** it passes `userId` and an `anonymousId`. The `anonymousId` is a placeholder; in your app forward the one your browser SDK generated (`rudderanalytics.getAnonymousId()`) so AI events join the same user journey.
- **Content capture is on** (`captureContent: true`), so events carry `prompt_text` and `response_text`. The library default is off; review for PII before enabling it in production.
- **Errors:** a failing provider call (for example a 429 `insufficient_quota`) still produces `ai_response_received` with `response_status: error` and `error_type: rate_limit`; the script prints one line, flushes the RudderStack client and exits with code 1.
- **Provider:** `LLM_PROVIDER=anthropic|openai` (defaults to `anthropic` when `ANTHROPIC_API_KEY` is set); set the matching API key and optionally `ANTHROPIC_MODEL` / `OPENAI_MODEL`.

## Test without keys

`npm run test:examples` from the repository root runs this example against the local mock LLM server and mock data plane, and checks every event against the spec. See [`../README.md`](../README.md).
