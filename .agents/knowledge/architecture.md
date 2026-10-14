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
