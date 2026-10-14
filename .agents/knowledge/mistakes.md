# Mistakes

> Post-mortem entries from observed failures: CI failures, reverts on prior PRs,
> prod incidents. Accrues over time — bootstrap leaves this empty.
> Append-only. Agent-authored sections may optionally carry an HTML-comment tag
> (e.g., `<!-- pr:<id> -->`) identifying the writer/PR/run; human-authored
> sections are conventionally left untouched by automated runs.

## SDK-5586 — Native Node source-mode imports

- Local-model CI tiers execute `scripts/run-tier.mjs` with Node 24 TypeScript type stripping, so dependencies reached from those scripts must be resolvable directly from `src/`, not only by Vitest or the bundled build.
- `src/core/provider-normalization.ts` caused `ERR_MODULE_NOT_FOUND` when its source imported `./pricing.js`, because no `src/core/pricing.js` exists. Keep source-mode helper dependencies self-contained or use imports native Node can resolve, and preserve a subprocess regression that imports the TypeScript module with Node directly.
