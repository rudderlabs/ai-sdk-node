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
