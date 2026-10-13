# Concerns

> Technical debt, TODOs, FIXMEs, security concerns, architectural issues.
> Append-only. Top signal, not exhaustive.

## Delivery and lifecycle risks

<!-- SDK-5579 -->

- The real `@rudderstack/rudder-sdk-node` 3.0.14 client invokes async `flush()` from `track()` without observing its rejection; network errors include `config.auth.username` and can crash/log secrets unless guarded (`src/core/emit.ts::guardFlush`).
- Framework callbacks and provider streams have different completion ordering; changes around `src/internal/intercept.ts` and `src/langchain/index.ts` risk ending or splitting interactions early.
- Process-global state is necessary for dual-package safety but raises concurrency and test-isolation risk (`src/core/state.ts::state`).
- Tracing and wrapper product events can report the same call; deduplication behavior in `src/core/interaction.ts::recordCall` is high fan-in.
- Live-provider semantics drift independently of deterministic conformance fixtures, so audit evidence must stay opt-in while CI remains scripted.

## Marker and dependency notes

<!-- SDK-5579 -->

- No task-relevant TODO/FIXME/HACK cluster was identified during the Phase 0 transport audit.
- Provider/framework dependencies are fast-moving and broad peer ranges can expose behavioral changes without source changes (`package.json::peerDependencies`).
