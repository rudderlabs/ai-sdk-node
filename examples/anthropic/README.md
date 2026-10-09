# Anthropic example

Wraps an `@anthropic-ai/sdk` client with `wrapAnthropic` and streams an answer with `messages.stream()`. Registers a model price with `registerPrice`, so the response event carries `total_cost_usd`.

Events sent: `ai_user_prompt_created`, `ai_response_received`.

## Run

From the repository root, build the package once, then:

```sh
cd examples/anthropic
cp .env.example .env    # fill in ANTHROPIC_API_KEY, RUDDERSTACK_WRITE_KEY and RUDDERSTACK_DATA_PLANE_URL
npm start
```

Set `ANTHROPIC_MODEL` to use another model (default `claude-haiku-4-5`).

## Test without keys

`npm run test:examples` from the repository root runs this example against the local mock LLM server and mock data plane, and checks every event against the spec. See [`../README.md`](../README.md).
