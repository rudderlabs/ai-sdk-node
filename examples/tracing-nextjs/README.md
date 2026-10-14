# Next.js tracing example

A Next.js App Router route, `POST /api/chat`, that answers with the Vercel AI SDK (with an order-lookup tool) inside `aiInteraction`. `src/instrumentation.ts` sets up tracing the way apps with an AI observability vendor already do:

- `registerOTel` from `@vercel/otel` with `spanProcessors: ['auto', createVercelAISDKSpanProcessor({ analytics })]`: RudderStack's processor next to `@vercel/otel`'s defaults (add other vendors' processors to the same list);
- `registerTelemetry(new LegacyOpenTelemetry())`, as the AI SDK observability provider guides do.

Each answer produces `ai_user_prompt_created` and `ai_response_received` (through `rudderstackMiddleware`), an asynchronous `ai_interaction_classified`, plus one `ai_otel_span` per AI SDK span. The spans carry the interaction's `interaction_id`, user and conversation; `ai_response_received.trace_id` is their trace id.

## Run

From the repository root:

```bash
npm ci
npm run build
cd examples/tracing-nextjs
cp .env.example .env    # then fill it in
npm run dev             # or: npm run build && npm start
```

```bash
curl http://localhost:3000/api/chat \
  -H 'content-type: application/json' -H 'x-user-id: user_42' \
  -d '{"message": "Where is my order 98765?", "conversationId": "chat_7"}'
```

The route calls `waitUntil(flush())` from `@vercel/functions` after the answer is complete. This lets the response return immediately while Vercel keeps the invocation alive until RudderStack has finished the asynchronous classification and flushed all clients, so `ai_response_received` and `ai_interaction_classified` are not lost when the serverless handler returns. `@vercel/otel` separately flushes every tracing processor at the end of each Vercel request, preserving the joined span events. In local Next.js development, `waitUntil` has no runtime hook, so the normal client and span-processor timers still deliver events.

## Test without keys

`npm run test:examples` (repo root) starts `next dev` against a local mock LLM server and mock data plane, sends a chat request and validates the events and the join.
