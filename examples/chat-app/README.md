# Chat app example

A small full-stack chat app: a Hono backend (`src/server.ts`) runs the Vercel AI SDK with an Anthropic model wrapped in `rudderstackMiddleware`, plus a `lookup_order` tool, and a static page (`public/`) loads the RudderStack JavaScript SDK. `withAiContext(app.fetch)` reads the browser SDK's cookies on every request, so the server-side AI events carry the browser's `anonymousId` and `context.sessionId` and land on the same profile as the browser events.

## Run

From the repository root, build the package once (`npm run build`), then:

```sh
cd examples/chat-app
cp .env.example .env    # fill in ANTHROPIC_API_KEY, RUDDERSTACK_WRITE_KEY and RUDDERSTACK_DATA_PLANE_URL
npm start
```

Open http://localhost:3000 and ask "Where is my order 1234?".

- `ANTHROPIC_MODEL` (default `claude-haiku-4-5`), `ANTHROPIC_BASE_URL`, `PORT` (default `3000`).
- `RUDDERSTACK_JS_WRITE_KEY`: a JavaScript source's key for the browser SDK (it rejects a server source's key); falls back to `RUDDERSTACK_WRITE_KEY`. `RUDDERSTACK_CONFIG_URL` sets the browser SDK's `configUrl`.
- `RUDDERSTACK_TRACING=1`: also send the AI SDK's OpenTelemetry spans as `ai_otel_span` events (see Notes); with `linkTraceId: true`, `ai_response_received.trace_id` is the spans' `trace_id`.

## Test without keys

From the repository root:

```sh
npx vitest run --config vitest.examples.config.ts examples/chat-app/
```

Starts the server against the mock LLM server's scripted responses and the mock data plane (no cassette), drives the HTTP API with browser SDK cookies, and runs it again with `RUDDERSTACK_TRACING=1` and with a failing model (429).

## Validate

Every server event carries the same `userId` (`demo_user_1`), `anonymousId` and `context.sessionId` as the browser.

| Event                       | When                                         | Key properties to check                                                                                                                                                                                     |
| --------------------------- | -------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `identify`, `page`          | Page load (browser SDK)                      | `userId` = `demo_user_1`                                                                                                                                                                                    |
| `ai_user_prompt_created`    | `POST /api/chat`                             | `prompt_text`, `feature` = `chat`, `interaction_id` = the `x-interaction-id` header                                                                                                                         |
| `order_looked_up`           | Each `lookup_order` call, before the answer  | `tool_name` = `lookup_order`, `tool_status` = `success`, `order_id` = `1234`                                                                                                                                |
| `ai_response_received`      | The streamed answer ends                     | `response_status` = `success`, `llm_call_count` = 2, `tool_call_count` = 1, `primary_provider` = `anthropic`, `total_cost_usd` > 0, `response_text`, `context.wrapperLibrary.integration` = `vercel-ai-sdk` |
| `ai_response_received`      | The model call fails (for example a 429)     | `response_status` = `error`, `error_type` = `rate_limit`; the chat shows `[The model provider failed: ...]`                                                                                                 |
| `ai_interaction_classified` | Shortly after the answer                     | `intent` (`order_status`, `refund_request`, `product_question` or `other`), `outcome`, `intent_summary`, `classifier` = `model`, `classifier_model`, `classifier_cost_usd`                                  |
| `ai_user_action`            | A thumb click (`POST /api/feedback`)         | `action_type` = `feedback_given`, `action_details.feedback_type` = `thumbs`, `action_details.feedback_value` = `true` or `false`                                                                            |
| `ai_otel_span`              | Each span, with `RUDDERSTACK_TRACING=1` only | `span_name` (`invoke_agent claude-haiku-4-5`, `execute_tool lookup_order`), `trace_id` = the answer's `trace_id`, `interaction_id`, `conversation_id`                                                       |

No live run: the example is not in the live tier (`scripts/run-tier.mjs`).

## Notes

- Endpoints: `GET /config` (browser SDK settings; a write key is public by design), `POST /api/chat` `{ message, conversation_id? }` streams plain text with `x-interaction-id` and `x-conversation-id` headers, `POST /api/feedback` `{ interaction_id, conversation_id, helpful }` answers 204; static files from `public/`.
- The page identifies a demo user (`demo_user_1`) and sends `x-user-id` (a stand-in for your signed-in user) with every request; the SDK's cookies go along on their own. If the browser SDK cannot load (blocked, offline or a bad key), the page still works after a few seconds, without browser identity.
- Content capture is on (`captureContent: true`), so events carry `prompt_text` and `response_text`, masked by the built-in patterns. The library default is off: review for PII before enabling it in production.
- The classifier labels each answer with the app's own Anthropic key; its call is never counted in the answer. `intent_summary` is free text: masked, but treat it as personal data.
- With tracing, the server loads `@rudderstack/ai/tracing/vercel-ai-sdk` and calls `registerVercelAISDKTracing({ linkTraceId: true })`, which uses the client and `captureContent` given to `configure()`; without the flag no OpenTelemetry code is loaded.
- The RudderStack client is flushed on `SIGTERM`/`SIGINT`. The page and the HTTP contract match the Python SDK's chat app.
