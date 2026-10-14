# Patterns

> Recurring idioms specific to this repo (error handling, state management,
> retries, logging, DI, request lifecycle).
> Append-only. Every observed idiom includes a source anchor.

## Best-effort telemetry

<!-- SDK-5579 -->

- Tracking must not change host application behavior: synchronous failures are caught and asynchronous rejections are observed in `src/core/emit.ts::emit`.
- Flush supports callback-style and promise-style clients and settles once even when a client uses both in `src/core/task.ts::flushClient` and `src/tracing/exporter.ts::flushClient`.
- Analytics transport errors may contain credentials in nested request configuration; `src/core/debug.ts::debugError` logs only an error kind, never the original value.
- Process-wide mutable configuration and weak client/interaction registries live behind `src/core/state.ts::state`, keyed globally to survive dual package instances.
