# Conventions

> Coding conventions and naming schemes — things a linter can't catch.
> Append-only.

## Tests and public behavior

<!-- SDK-5579 -->

- Unit tests live under `test/` and use Vitest; production regressions are grouped near related behavior rather than mirroring every source file.
- Real dependency behavior can be tested locally when deterministic and credential-free, as in `test/unreachable-data-plane.test.ts`; live-provider tests remain opt-in.
- Client interfaces intentionally describe structural subsets so real RudderStack clients and lightweight fakes are both assignable (`src/core/types.ts::AnalyticsClient`, `src/tracing/types.ts::RudderStackClient`).
- Public event behavior is additionally checked through `test/conformance.test.ts` and schema validation helpers.

## SDK-5586 — Routed model event semantics

- Emit `requested_model` only when a non-empty requested model differs exactly from the served model. Include it on per-call events, usage breakdown entries, and the top-level answer for the selected primary call; include it in breakdown grouping so distinct fallback routes do not collapse.
- Product-event field additions must update both `spec/fixtures/conformance-v0.2.json` and `spec/fixtures/tracing-product-events-v0.1.json`; regenerate the tracing fixture with `UPDATE_FIXTURES=1 npm exec vitest run test/tracing/product-events-conformance.test.ts`, then rerun that test normally.

## SDK-7022 — Testing other Mastra versions

<!-- session: 2026-11-25 -->

- PR CI tests only the locked @mastra/core (1.82.0, `package.json` devDependencies). The 1.85+ paths run only in the "Peer dependencies (latest)" job, which runs on main and release PRs. Tests branch on the span shape with `test/mastra.test.ts::attemptsShareStep`, not on a version number.
- To run another version locally: `npm install --no-save --ignore-scripts --force @mastra/core@<v> @mastra/observability@<v>` in one command (installing one alone resets the other to the lockfile), then `npm ci` to restore. `setup()` in `test/helpers.ts` calls `clearPrices()`, so a replay after a second `setup()` has no registered prices.
