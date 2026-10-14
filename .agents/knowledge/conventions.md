# Conventions

> Coding conventions and naming schemes — things a linter can't catch.
> Append-only.

## Tests and public behavior

<!-- SDK-5579 -->

- Unit tests live under `test/` and use Vitest; production regressions are grouped near related behavior rather than mirroring every source file.
- Real dependency behavior can be tested locally when deterministic and credential-free, as in `test/unreachable-data-plane.test.ts`; live-provider tests remain opt-in.
- Client interfaces intentionally describe structural subsets so real RudderStack clients and lightweight fakes are both assignable (`src/core/types.ts::AnalyticsClient`, `src/tracing/types.ts::RudderStackClient`).
- Public event behavior is additionally checked through `test/conformance.test.ts` and schema validation helpers.
