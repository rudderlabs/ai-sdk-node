# Entry points

> Key entry-point files: read these first to orient in this repo.
> Append-only.

## First reads

<!-- SDK-5579 -->

- `README.md` — supported integrations, setup, lifecycle, and product event concepts.
- `src/index.ts` — root public API and core type exports.
- `src/core/interaction.ts::Interaction` — interaction lifecycle, totals, event construction, streams, and tools.
- `src/core/emit.ts::emit` — analytics transport boundary and client registration.
- `src/internal/intercept.ts` — shared provider method/stream interception.
- `test/conformance.test.ts` — shared spec fixture driver and cross-SDK behavior contract.
