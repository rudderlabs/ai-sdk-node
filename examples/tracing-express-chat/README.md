# Express chat example

An Express `POST /chat` endpoint that streams a Vercel AI SDK answer with a `lookup_order` tool, traced with `registerVercelAISDKTracing()`: the agent run, model calls and tool calls reach RudderStack as `ai_otel_span` events. The user ID comes from the `x-user-id` header and the session ID from the request body; both reach every span through `runtimeContext` and `telemetry.includeRuntimeContext`.

## Run

From the repository root, build the package once (`npm run build`), then:

```sh
cd examples/tracing-express-chat
cp .env.example .env    # fill in OPENAI_API_KEY or ANTHROPIC_API_KEY, RUDDERSTACK_WRITE_KEY and RUDDERSTACK_DATA_PLANE_URL
npm start               # prints "listening on 3000"
```

```sh
curl -N http://localhost:3000/chat \
  -H 'content-type: application/json' -H 'x-user-id: user_42' \
  -d '{"message": "Where is my order 98765?", "sessionId": "chat_7"}'
```

- OpenAI is used when `OPENAI_API_KEY` is set (`OPENAI_MODEL`, default `gpt-5-mini`), Anthropic when only `ANTHROPIC_API_KEY` is (`ANTHROPIC_MODEL`, default `claude-sonnet-4-5`). `OPENAI_BASE_URL` / `ANTHROPIC_BASE_URL` point at another endpoint.
- `PORT` overrides the port (default `3000`).

## Test without keys

From the repository root:

```sh
npx vitest run --config vitest.examples.config.ts examples/tracing-express-chat/
```

Starts the server against the mock LLM server's scripted OpenAI responses and the mock data plane (no cassette), sends one chat request, stops the server with `SIGTERM` and checks the flushed span events against the span schema.

## Validate

| Event          | When                                                              | Key properties to check                                                                                                                                                                                                                                              |
| -------------- | ----------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `ai_otel_span` | Each finished span of a request: agent run, model call, tool call | `span_name` (`invoke_agent gpt-5-mini`, `chat gpt-5-mini`, `execute_tool lookup_order`), `trace_id`, `session_id`, `otlp`; `userId` = the `x-user-id` header, `anonymousId` = the body's `sessionId`, `context.wrapperLibrary.integration` = `tracing/vercel-ai-sdk` |

No live run: the example is not in the live tier (`scripts/run-tier.mjs`).

## Notes

- `SIGTERM` / `SIGINT` call `tracing.shutdown()`, which flushes pending spans and RudderStack events before exit.
- A request without `message` answers 400; without `x-user-id` the user ID is `anonymous`, without `sessionId` the session is `session-<timestamp>`.
- Only spans are sent: there are no `ai_response_received` or other product events, since no `aiInteraction` or wrapper is used.
