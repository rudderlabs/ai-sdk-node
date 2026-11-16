# OpenAI + OpenTelemetry instrumentation example

The official `openai` client instrumented by `@opentelemetry/instrumentation-openai`, exported to RudderStack with `registerTracing()` from `@rudderstack/ai/tracing`: one chat completion inside a request span becomes one `ai_otel_span` event. The `user.id` / `session.id` set on the request span are copied to the OpenAI span and become the event's `userId` / `anonymousId`.

## Run

From the repository root, build the package once (`npm run build`), then:

```sh
cd examples/tracing-openai-instrumentation
cp .env.example .env    # fill in OPENAI_API_KEY, RUDDERSTACK_WRITE_KEY and RUDDERSTACK_DATA_PLANE_URL
npm start
```

`OPENAI_MODEL` (default `gpt-5-mini`) and `OPENAI_BASE_URL` are optional.

`TRACING_SETUP=both` also wraps the client with `wrapOpenAI` and `configure({ emitSpans: true })`, inside `aiInteraction`: product events plus still one `ai_otel_span` for the call, the wrapper's, because the span processor drops the instrumentation span inside it ([one span per call](../../docs/tracing.md#one-span-per-call-with-the-span-processor)). An in-memory exporter beside RudderStack's processor represents the app's APM. At shutdown, `APM spans:` prints the original instrumentation span's name and IDs. The SDK span keeps its own span ID; both spans share the trace ID.

## Test without keys

From the repository root:

```sh
npx vitest run --config vitest.examples.config.ts examples/tracing-openai-instrumentation/
```

Runs the script against the mock LLM server's scripted OpenAI response and the mock data plane (no cassette), and checks the span event against the span schema. In `both` mode it also requires the APM to receive `chat gpt-5-mini`, exactly one SDK span to reach RudderStack, and distinct SDK and instrumentation span IDs.

## Validate

| Event          | When                                     | Key properties to check                                                                                                                                                                                                                                                        |
| -------------- | ---------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `ai_otel_span` | The chat completion span ends (only one) | `span_name` = `chat gpt-5-mini`, `span_kind` = `client`, `gen_ai.provider_name` = `openai`, `gen_ai.operation_name` = `chat`, `gen_ai.request_model`, `parent_span_id`; `userId` = `user_123`, `anonymousId` = `session_456`, `context.wrapperLibrary.integration` = `tracing` |

No live run: the example is not in the live tier (`scripts/run-tier.mjs`).

## Notes

- The request span has no `gen_ai.*` attributes, so only the OpenAI span is exported.
- `@opentelemetry/instrumentation-openai` 0.21 supports `openai` `>=4.19.0 <7`, so this example pins `openai` 6.x.
- The instrumentation patches `require('openai')`: register it first, then load the client with `createRequire` (a static ESM `import` would bypass the patch).
- `tracing.shutdown()` flushes the span and the RudderStack client before exit.
