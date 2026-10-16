# Vercel AI SDK tracing example

A Vercel AI SDK v7 `generateText` call with a `lookup_order` tool, traced with `registerVercelAISDKTracing()` from `@rudderstack/ai/tracing/vercel-ai-sdk`. Each span (agent run, model call, tool call) becomes one `ai_otel_span` event in RudderStack, attributed to `runtimeContext.userId` / `sessionId`.

## Run

From the repository root, build the package once (`npm run build`), then:

```sh
cd examples/tracing-vercel-ai-sdk
cp .env.example .env    # fill in OPENAI_API_KEY or ANTHROPIC_API_KEY, RUDDERSTACK_WRITE_KEY and RUDDERSTACK_DATA_PLANE_URL
npm start
```

OpenAI is used when `OPENAI_API_KEY` is set (`OPENAI_MODEL`, default `gpt-5-mini`), Anthropic when only `ANTHROPIC_API_KEY` is (`ANTHROPIC_MODEL`, default `claude-sonnet-4-5`). `OPENAI_BASE_URL` / `ANTHROPIC_BASE_URL` point at another endpoint. Events show up in the source's Live Events view.

## Test without keys

From the repository root:

```sh
npx vitest run --config vitest.examples.config.ts examples/tracing-vercel-ai-sdk/
```

Runs the script against the mock LLM server's scripted OpenAI responses and the mock data plane (no cassette), and validates every event against `spec/ai-otel-span-v0.1.schema.json`.

## Validate

| Event          | When                                                    | Key properties to check                                                                                                                                                                                                           |
| -------------- | ------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `ai_otel_span` | Each AI SDK span ends: agent run, model call, tool call | `span_name` (`invoke_agent gpt-5-mini`, `chat gpt-5-mini`, `execute_tool lookup_order`), `trace_id`, `otlp`; `userId` = `user_123`, `anonymousId` = `session_456`, `context.wrapperLibrary.integration` = `tracing/vercel-ai-sdk` |

No live run: the example is not in the live tier (`scripts/run-tier.mjs`).

## Notes

- Only the runtime context keys listed in `telemetry.includeRuntimeContext` reach the spans.
- `tracing.shutdown()` exports pending spans and flushes the RudderStack client before the process exits.
- Only spans are sent: no product events (`ai_response_received` and the rest), since no `aiInteraction` or wrapper is used.
