# LangChain.js / LangGraph.js example

Runs a LangGraph.js agent (model, `lookup_order` tool, model) with one `RudderStackCallbackHandler`. Every model call and tool run lands in one `ai_response_received`, labelled `support_agent` in `usage_breakdown`.

Events sent: `ai_user_prompt_created`, `ai_response_received`.

## Run

From the repository root, build the package once, then:

```sh
cd examples/langchain
cp .env.example .env    # fill in OPENAI_API_KEY, RUDDERSTACK_WRITE_KEY and RUDDERSTACK_DATA_PLANE_URL
npm start
```

Set `OPENAI_MODEL` to use another model (default `gpt-4.1-mini`).

## Test without keys

`npm run test:examples` from the repository root runs this example against the local mock LLM server and mock data plane, and checks every event against the spec. See [`../README.md`](../README.md).
