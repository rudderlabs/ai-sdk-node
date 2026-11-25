# Architecture

> Component layout, internal relationships, data flow.
> Append-only. Agent-authored sections may optionally carry an HTML-comment tag
> identifying the writer/PR/run; human-authored sections are conventionally left untouched.

## Analytics delivery boundary

<!-- SDK-5579 -->

- `src/core/interaction.ts::Interaction` builds product events and delegates transport to `src/core/emit.ts::emit`; adapters record calls rather than sending directly.
- `src/core/emit.ts::rememberClient` is the shared registration boundary used by product events and tracing, allowing `src/core/task.ts::flush` to flush every client seen by the SDK.
- `src/tracing/exporter.ts::RudderStackSpanExporter` maps OpenTelemetry spans to track messages but shares core client registration and rejection handling with product events.
- Analytics delivery is best effort: application results/errors remain authoritative, while track and flush failures are contained at the transport boundary.

## SDK-5586 — Gateway and router attribution

- Shared gateway conformance reuses fixture `call` steps with an optional `provider`, allowing OpenAI-compatible OpenRouter and LiteLLM paths to share scenarios across Node and Python; Vercel AI Gateway is intentionally Node-only and covered outside the shared fixture dialect.
- Node LiteLLM support wraps its OpenAI-compatible proxy and records only the final observable response, served model, and `x-litellm-response-cost`; direct `litellm.completion`/`acompletion` instrumentation belongs to Python, and hidden proxy fallback attempts are not synthesized.
- `src/core/provider-normalization.ts` infers a real vendor from a slash-prefixed served model only when the reported provider canonicalizes to `gateway`, `openrouter`, or `litellm`; hosted providers such as Azure and Bedrock retain their reported attribution, while the full model name remains emitted.

## SDK-6929 — Wrapped APIPromises share the SDK's cached parse

<!-- session: 2026-11-16 -->

- The SDKs' own `APIPromise._thenUnwrap` parses the response body again, and openai 7.x replaces `_thenUnwrap` per instance (`node_modules/openai/src/client.ts::responsePromise`) with a closure over the original parse function, so overriding a promise's `parseResponse` changes nothing. When anything else awaits the original promise (`@opentelemetry/instrumentation-openai` does), a second derivation throws `Body is unusable` into the app's call. `src/internal/intercept.ts::thenUnwrap` is instead a Proxy view over the original that awaits it once (its cached parse) plus `responsePromise`, applies the transform, and delegates `withResponse()`/`asResponse()`; `withResponseIds` copies `_request_id`/`_workspace_id` onto a transform's new object, as the SDK's `_thenUnwrap` would. Never derive a wrapped call's result with the SDK's `_thenUnwrap`.
- `@opentelemetry/instrumentation-openai` 0.21 registers only for openai `<7`, outside this package's peer range, so `test/openai-otel-instrumentation.test.ts` applies its module patch to openai 7 by hand. Its metric histograms exist only after `setMeterProvider` (which `registerInstrumentations` calls); without it, streamed chunks with usage throw inside the instrumentation's iterator.

## SDK-7022 — Mastra model requests: steps, inferences and attempts

<!-- session: 2026-11-25 -->

- `src/mastra/index.ts::RudderStackExporter` counts one call per model request. A `MODEL_STEP` is one call; its last `MODEL_INFERENCE` decorates that call. Since @mastra/core 1.85.0, Mastra keeps a processor retry (its default `stream-error-retry-processor`) inside the same step as another inference: `ModelSpanTracker.failInference` in @mastra/observability ends the failed one. Up to 1.84, each retry got its own step, which ended with finishReason `retry` and no error info. Fallback-model attempts and requests a queued signal interrupts (`interruptInference`, finishReason `interrupted`) share a step on every version.
- The exporter builds an earlier attempt's call when a failed or interrupted inference ends (`node.attempt`). It promotes that call into the step's `attempts` when a new inference span ID first appears under the step (`step.inferenceId`), and `#record` emits attempts before the step's own call. Replayed or late events of an earlier inference are ignored by span ID. Comparing node objects doesn't work, because `nodeOf` recreates them on every event.
- What Mastra puts on the spans: `failInference`/`interruptInference` set no usage. A step's usage duplicates its last inference's. `timeToFirstTokenMs` is stamped on the first `response-metadata`/`raw` chunk, not the first text, so a failed attempt's first-token time is not the app's first token (the answer's TTFT stays the last request's). `getGatewayCostContext` drops the gateway total when any step lacks a cost. Retries from `maxRetries` (agent, call or model list entry) happen inside one inference span and are invisible. `createDurableAgent` ends an interrupted request's step instead of keeping it as an attempt.
