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

## SDK-7022 — Telling a never-sent Mastra request from a failed one

<!-- session: 2026-11-25 -->

- Classifying an inference error as "never sent" with the core's provider-signal check (`classifyError(...) === 'app_error'`) dropped real attempts. Mastra reports a mid-stream provider error (an Anthropic SSE `error` event) on the inference span as a plain `Error` with message `[object Object]` and no status. `src/mastra/index.ts::UNSENT` instead matches the AI SDK's request-building error names (`AI_UnsupportedFunctionalityError`, `AI_InvalidPromptError`, …). Mastra's `UnsupportedFileHandler` retries within the same step after one of those, without sending anything.
- Feeding a promoted attempt's first-token time into the answer's TTFT made it about 3 s early on 1.85+ when the failed request streamed only `message_start`: Mastra stamps an inference's `timeToFirstTokenMs` on its first `response-metadata`/`raw` chunk, not the first text, so the answer's TTFT stays the last request's.
