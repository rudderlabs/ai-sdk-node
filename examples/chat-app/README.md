# Chat app example

A small full-stack chat app: the browser and the server both send to RudderStack, and the server-side AI events land on the same profile as the browser events.

- **Backend** (`src/server.ts`, Hono): the Vercel AI SDK with an Anthropic model, wrapped with `rudderstackMiddleware`, plus a tiny `lookup_order` tool. `withAiContext(app.fetch)` (from `@rudderstack/ai/middleware`) reads the browser SDK's cookies on every request, so each AI event carries the browser's `anonymousId` and `context.sessionId`.
  - `GET /config`: the browser SDK settings (a write key is public by design): `RUDDERSTACK_JS_WRITE_KEY` (a JavaScript source's key; the browser SDK rejects a server source's key) falling back to `RUDDERSTACK_WRITE_KEY`, the data plane URL, and `RUDDERSTACK_CONFIG_URL` as the SDK's `configUrl` when set.
  - `POST /api/chat` `{ message, conversation_id? }`: streams the answer as plain text. The `x-interaction-id` and `x-conversation-id` response headers name the answer. A failing model call is shown in the chat as `[The model provider failed: ...]`.
  - `POST /api/feedback` `{ interaction_id, conversation_id, helpful }`: sends `ai_user_action` (thumbs) from the server; answers 204.
  - Serves the page from `public/`, flushes the RudderStack client on `SIGTERM`/`SIGINT`.
- **Frontend** (`public/index.html`, `public/app.js`, no build step): loads the RudderStack JavaScript SDK v3 from the CDN, identifies a demo user (`demo_user_1`) and sends `x-user-id` (a stand-in for your signed-in user) with every request; the SDK's cookies go along on their own. Each answer gets thumbs up/down buttons that send its interaction ID back. If the browser SDK cannot load (blocked, offline or a bad key), the page still works after a few seconds, without browser identity.

Content capture is on (`captureContent: true`), so events carry `prompt_text` and `response_text`, masked by the built-in patterns; the library default is off, review for PII before enabling it in production. A tool rule turns each `lookup_order` call into an `order_looked_up` event, and the classifier labels each answer with the app's own Anthropic key. The page and the HTTP contract match the Python SDK's chat app.

## Run

From the repository root, build the package once, then:

```sh
cd examples/chat-app
cp .env.example .env    # fill in ANTHROPIC_API_KEY, RUDDERSTACK_WRITE_KEY and RUDDERSTACK_DATA_PLANE_URL
npm start
```

Open http://localhost:3000 and ask "Where is my order 1234?". Set `ANTHROPIC_MODEL` (default `claude-haiku-4-5`) or `PORT` (default `3000`) as needed.

## Events to expect

In the browser: `identify` (`demo_user_1`) and `page` from the JavaScript SDK. From the server, per answer, with the same `userId`, `anonymousId` and `context.sessionId`:

- `ai_user_prompt_created` (`prompt_text`), then `ai_response_received` with `llm_call_count: 2` and `tool_call_count: 1` for an order question (the tool loop), tokens, `total_cost_usd` (the app registers a `claude-haiku-4-5` price), `response_text` and `context.wrapperLibrary.integration: vercel-ai-sdk`.
- `order_looked_up` (`tool_name`, `tool_status`, `order_id`) for each `lookup_order` call, before the answer event.
- `ai_interaction_classified` shortly after the answer: `intent` (`order_status`, `refund_request`, `product_question` or `other`), `outcome`, a masked one-sentence `intent_summary`, `classifier_model` and `classifier_cost_usd`. The classifier's own call is not counted in the answer.
- `ai_user_action` (`feedback_given`, `feedback_value: true|false`) when you click a thumb.
- A provider failure (for example a 429) gives `ai_response_received` with `response_status: error` and `error_type: rate_limit`.

## Tracing (optional)

Set `RUDDERSTACK_TRACING=1` to also send the AI SDK's OpenTelemetry spans as `ai_otel_span` events. The server then loads `@rudderstack/ai/tracing/vercel-ai-sdk` and calls `registerVercelAISDKTracing()`, which uses the client and `captureContent` given to `configure()`; without the flag no OpenTelemetry code is loaded. Every span of an answer carries that answer's `interaction_id` and `conversation_id` and the same `userId` / `anonymousId`, and the answer's `ai_response_received.trace_id` is the spans' `trace_id`, so the two join in the warehouse. Pending spans are flushed on `SIGTERM`/`SIGINT`.

## Test without keys

`npm run test:examples` from the repository root starts this server against the local mock LLM server and mock data plane, drives the HTTP API and checks every event against the spec, once more with `RUDDERSTACK_TRACING=1` to check the span events and the join. See [`../README.md`](../README.md).
