# Next.js tracing example

A Next.js App Router route, `POST /api/chat`, that answers with the Vercel AI SDK (with a `lookup_order` tool) inside `aiInteraction`, with `rudderstackMiddleware` for the product events. `src/instrumentation.ts` sets up tracing the way apps with an AI observability vendor already do: `registerOTel` from `@vercel/otel` with `spanProcessors: ['auto', createVercelAISDKSpanProcessor({ analytics, linkTraceId: true })]` (add other vendors' processors to the same list), and `registerTelemetry(new LegacyOpenTelemetry())`, as the AI SDK observability provider guides do. The spans carry the interaction's `interaction_id`, user and conversation; with `linkTraceId: true`, `ai_response_received.trace_id` is their trace ID.

## Run

From the repository root, build the package once (`npm run build`), then:

```sh
cd examples/tracing-nextjs
cp .env.example .env    # fill in OPENAI_API_KEY or ANTHROPIC_API_KEY, RUDDERSTACK_WRITE_KEY and RUDDERSTACK_DATA_PLANE_URL
npm run dev             # or: npm run build, then npm start
```

```sh
curl http://localhost:3000/api/chat \
  -H 'content-type: application/json' -H 'x-user-id: user_42' \
  -d '{"message": "Where is my order 98765?", "conversationId": "chat_7"}'
```

OpenAI is used when `OPENAI_API_KEY` is set (`OPENAI_MODEL`, default `gpt-5-mini`), Anthropic when only `ANTHROPIC_API_KEY` is (`ANTHROPIC_MODEL`, default `claude-sonnet-4-5`). `OPENAI_BASE_URL` / `ANTHROPIC_BASE_URL` point at another endpoint.

## Test without keys

From the repository root:

```sh
npx vitest run --config vitest.examples.config.ts examples/tracing-nextjs/
```

Runs against the mock LLM server's scripted OpenAI responses and the mock data plane (no cassette): calls the route handler directly to check that `waitUntil(flush())` delivers the product events, then starts `next dev` and checks the span events and their join to `ai_response_received`.

## Validate

| Event                       | When                                     | Key properties to check                                                                                                                                                                                                                 |
| --------------------------- | ---------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `ai_user_prompt_created`    | `POST /api/chat`                         | `userId` = the `x-user-id` header, `conversation_id` = the body's `conversationId`, `feature` = `support_chat`                                                                                                                          |
| `ai_response_received`      | The answer is complete                   | `response_status` = `success`, `interaction_id`, `trace_id`, `conversation_id`                                                                                                                                                          |
| `ai_interaction_classified` | After the answer, flushed by `waitUntil` | `intent` = `order_status`, `outcome` = `resolved`, `classifier` = `custom`                                                                                                                                                              |
| `ai_otel_span`              | Each AI SDK span                         | `span_name` (`ai.generateText` once, `ai.generateText.doGenerate`, `ai.toolCall`; no `invoke_agent`), `trace_id` and `interaction_id` = the answer's, `conversation_id`, `context.wrapperLibrary.integration` = `tracing/vercel-ai-sdk` |

No live run: the example is not in the live tier (`scripts/run-tier.mjs`).

## Notes

- The route calls `waitUntil(flush())` from `@vercel/functions` after the answer is complete, so the response returns immediately while Vercel keeps the invocation alive until the asynchronous classification has finished and all clients are flushed; `ai_response_received` and `ai_interaction_classified` are not lost when the serverless handler returns. `@vercel/otel` separately flushes every tracing processor at the end of each Vercel request. In local `next dev`, `waitUntil` has no runtime hook, so the normal client and span-processor timers still deliver events.
- The classifier is a deterministic stand-in (`classify` always returns `order_status` / `resolved`); replace it with your own model or function.
- `register()` skips the Edge runtime: the tracing SDK needs Node.js APIs.
- A request without `message` answers 400.
