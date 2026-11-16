# Mistakes

> Post-mortem entries from observed failures: CI failures, reverts on prior PRs,
> prod incidents. Accrues over time — bootstrap leaves this empty.
> Append-only. Agent-authored sections may optionally carry an HTML-comment tag
> (e.g., `<!-- pr:<id> -->`) identifying the writer/PR/run; human-authored
> sections are conventionally left untouched by automated runs.

## SDK-5586 — Native Node source-mode imports

- Local-model CI tiers execute `scripts/run-tier.mjs` with Node 24 TypeScript type stripping, so dependencies reached from those scripts must be resolvable directly from `src/`, not only by Vitest or the bundled build.
- `src/core/provider-normalization.ts` caused `ERR_MODULE_NOT_FOUND` when its source imported `./pricing.js`, because no `src/core/pricing.js` exists. Keep source-mode helper dependencies self-contained or use imports native Node can resolve, and preserve a subprocess regression that imports the TypeScript module with Node directly.

## SDK-6928 — Public types built from stripped @internal members

<!-- session: 2026-11-16 -->

- `tsconfig.json` sets `stripInternal`, so an `@internal` member exists in `src/` but not in `dist/*.d.ts`. 0.14.0 published `ToolResult = Pick<ToolCall, ... | 'outputFailure' | ...>` while `ToolCall.outputFailure` was `@internal`: it type-checked in the repo, but in apps the picked key became a required `any`, so every `recordToolResult` call had to pass it. Never `Pick`, index or otherwise reference an `@internal` member from a public type; give the public type its own `@internal` member instead (as `src/core/interaction.ts::ToolResult` now does).
- `npm run check:types` (`scripts/check-types.mjs`, run after `npm run build` in CI's package job) type-checks `test/types/consumer.mts` and `consumer.cts`, which load every entry point, against `dist/*.d.mts` and `dist/*.d.cts` with `skipLibCheck: false`. It reports diagnostics only for files outside `node_modules`, because some peers' own declarations (Mastra, Google ADK, OpenAI Agents) fail lib checks. Add new entry points to both consumers.
