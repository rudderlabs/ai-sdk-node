# Lambda handler

An AWS Lambda-style handler using the OpenAI Responses API. It awaits `flush()` before returning because a serverless runtime may freeze the process as soon as the invocation completes. That boundary delivers both `ai_response_received` and any asynchronous classification event.

```bash
cp .env.example .env
npm start
```

For deployment, configure the variables from `.env.example` in the function environment and select the exported `handler` function as the entry point. The direct invocation at the bottom is only for running the example locally.

## Test without keys

- `npm run test:examples` from the repository root replays `spec/fixtures/cassettes/examples/node-lambda-handler.json` (synthetic, written from the API reference) through a local mock LLM server and checks that the answer and its classification reach the mock data plane before the process exits, every field against the cassette.
- `npm run test:examples:live` (nightly, when `OPENAI_API_KEY` is set) runs it against the real API through the recording proxy and checks the events against that recording.
