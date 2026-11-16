# Contributing to @rudderstack/ai

Thanks for helping improve the SDK. By contributing you agree to the [RudderStack Contributor Agreement](https://forms.gle/845JRGVZaC6kPZy68).

## Setup

```sh
nvm use            # Node.js 24 (.nvmrc)
npm ci
npm run prepare    # installs the git hooks; .npmrc disables lifecycle scripts, so this is not automatic
```

## Layout

```
src/core/           accumulator (Interaction), context, pricing, trackAction, event emission
src/internal/       client proxy and stream wrapper shared by the provider wrappers
src/<integration>/  one entry point per integration (openai, openai-agents, anthropic, bedrock, google-genai, vercel-ai-sdk, langchain, claude-agent-sdk, claude-managed-agents, mcp, middleware)
src/tracing/        OpenTelemetry span exporter (@rudderstack/ai/tracing); vercel-ai-sdk/ is the /tracing/vercel-ai-sdk preset
src/testing/        recording client (@rudderstack/ai/testing) for the migration check
src/check/, cli.ts  migration check, the rudderstack-ai bin (npx @rudderstack/ai check); no package entry imports it
spec/               AI events spec v0.4, browser AI events v0.2 and ai_otel_span v0.1 JSON Schemas, RudderStack tracking-plan catalog (rudderstack-catalog/); shared with the other SDKs, not formatted
spec/fixtures/      cross-SDK fixtures (FIXTURE-FORMAT.md, CASSETTE-FORMAT.md) and provider cassettes (cassettes/)
testkit/            mock LLM server, mock RudderStack data plane, recording proxy and cassette checks, spec and OTLP validators, OTel Collector and LiteLLM configs (private workspace package)
test/               unit and conformance tests; test/tracing/ for the tracing entries
examples/           one example per integration, MCP servers, tracing-* examples and a full-stack chat app (npm workspaces), each with an e2e test
scripts/            example tiers (run-tier.mjs), peer-version installer, cookie fixture generator, npm pack check, branch cleanup
```

## Everyday commands

| Command                                                 | What it does                                                                                                                                   |
| ------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------- |
| `npm test`                                              | Unit tests                                                                                                                                     |
| `npm run test:coverage`                                 | Unit tests with coverage thresholds                                                                                                            |
| `npm run build`                                         | Dual ESM + CJS build with type declarations into `dist/`                                                                                       |
| `npm run test:examples`                                 | Runs every example as a real process against the mock LLM server and mock data plane (build first)                                             |
| `npm run test:examples:ollama` / `:litellm` / `:live`   | Runs examples through the recording proxy against Ollama, a LiteLLM proxy or the real APIs ([tiers](#example-tiers))                           |
| `npm run bench`                                         | Overhead benchmarks: per interaction, per stream chunk and per MCP call, with and without the SDK ([docs/performance.md](docs/performance.md)) |
| `npm run load`                                          | Load test: sustained interactions and MCP calls through the real RudderStack client to a local data plane (`LOAD_SECONDS`, `LOAD_RATE`)        |
| `npm run lint` / `npm run format` / `npm run typecheck` | ESLint, Prettier, `tsc --noEmit` (`lint:fix` and `format:check` also exist)                                                                    |
| `npm run check:package`                                 | Build, publint, are-the-types-wrong and `npm pack` contents check                                                                              |
| `npm run check:types`                                   | Type-checks an app using every entry point against the built `dist/` declarations, `skipLibCheck` off (build first)                            |
| `npm run check:security`                                | `npm audit` of the production dependencies (high and above)                                                                                    |
| `npm run peers:lowest` / `npm run peers:latest`         | Swap the provider packages to the lowest or latest version the peer ranges allow (then `npm test`; `npm ci` restores)                          |

## Testing rules

- Tests use the real provider SDKs and frameworks. Only the network is replaced: clients point at the local mock LLM server (`testkit/src/mock-llm-server.ts`), which speaks the OpenAI (Chat Completions and Responses), Anthropic, Gemini and Bedrock Converse HTTP APIs well enough for the SDKs, LangChain, the Vercel AI SDK and the real Claude Code binary. Extend the mock instead of stubbing an SDK.
- Every event emitted in a test is validated against the spec schema (see `test/helpers.ts`).
- Keep behaviour and payloads identical to the Python SDK (`rudderlabs/ai-sdk-python`): event and property names, integration tags, `context.wrapperLibrary`, error types and option semantics (camelCase here, snake_case there).
- Span events' `properties.otlp` can also be checked against a real OpenTelemetry Collector: `./testkit/otel-collector/start.sh` (Docker) prints `OTEL_COLLECTOR_URL` and `OTEL_COLLECTOR_OUTPUT`; export them and the collector tests run instead of being skipped.
- A new peer version range must pass the full suite at its lowest and latest versions. The `Peer dependencies` CI jobs run only on pushes to main and release PRs, so run `npm run peers:lowest` and `npm run peers:latest` with `npm test` before opening the PR.

## Shared spec and fixtures

This repository owns `spec/`. The Python and Go SDKs copy the files they use byte for byte, never edit them in place: change the schema or a fixture here first, then copy it there. `spec/` is excluded from Prettier so the copies stay identical.

| Fixture (`spec/fixtures/`)         | Node.js driver                                    | After an intended change                                                                                  |
| ---------------------------------- | ------------------------------------------------- | --------------------------------------------------------------------------------------------------------- |
| `conformance-v0.4.json`            | `test/conformance.test.ts`                        | `UPDATE_CONFORMANCE=1 npm test -- conformance` (or `UPDATE_CONFORMANCE=<name>,<name>` for some scenarios) |
| `mastra-v0.4.json`                 | `test/mastra.test.ts` (Node-only)                 | Edit adapter scenarios; run `npm test -- test/mastra.test.ts`                                             |
| `google-adk-v0.4.json` (Node-only) | `test/google-adk.test.ts`                         | Update the adapter fixture and real Runner assertions together; Python/Go drivers skip it.                |
| `claude-managed-agents-v0.1.json`  | `test/claude-managed-agents.test.ts`              | `UPDATE_FIXTURES=1 npx vitest run test/claude-managed-agents.test.ts`                                     |
| `tracing-conformance-v0.1.json`    | `test/tracing/conformance.test.ts`                | `UPDATE_FIXTURES=1 npx vitest run test/tracing/conformance`                                               |
| `tracing-product-events-v0.1.json` | `test/tracing/product-events-conformance.test.ts` | `UPDATE_FIXTURES=1 npx vitest run test/tracing/product-events-conformance`                                |
| `cookies-v3.json`                  | `test/cookies.test.ts`                            | `node scripts/generate-cookies-fixture.mjs`                                                               |
| `providers-v0.1.json`              | `test/providers.test.ts`                          | Edit by hand                                                                                              |
| `redaction-v0.1.json`              | `test/redact.test.ts`                             | Edit by hand                                                                                              |
| `sampling-v0.1.json`               | `test/sampling.test.ts`                           | Edit by hand                                                                                              |
| `cassette-conformance-v0.1.json`   | `test/cassette-conformance.test.ts`               | Edit by hand                                                                                              |
| `migration-check-v0.1.json`        | `test/check.test.ts`                              | Regenerate with the Python checker (`rudderlabs/ai-sdk-python`), then copy it and `migration-check/` here |

Formats and the rules every driver checks: `FIXTURE-FORMAT.md` (conformance scenarios, cookies), `CASSETTE-FORMAT.md` (cassettes, recording, scrubbing) and `MIGRATION-CHECK-FORMAT.md` (the migration check's captures and output rules). Review every regenerated diff before committing it.

### Example tiers

`npm run test:examples` runs every example against the mock LLM server and mock data plane; examples with a cassette replay their recorded traffic from `spec/fixtures/cassettes/examples/node-<example>.json` and check each event field against it. `scripts/run-tier.mjs` runs the same examples through the recording proxy (`testkit/src/cassettes.ts`) against a real model server:

- `npm run test:examples:ollama` and `npm run test:examples:litellm`: Ollama (`qwen3:1.7b`) and a LiteLLM proxy (`testkit/litellm/config.yaml`); both run in CI on every pull request.
- `npm run test:examples:live`: the real provider APIs, for each example whose keys are set; nightly in the `Live examples` workflow. It also sends the MCP examples to the real data plane when `RUDDERSTACK_WRITE_KEY` and `RUDDERSTACK_DATA_PLANE_URL` are set.

To record or refresh a cassette, run the live tier for that example (`node scripts/run-tier.mjs live <example>`) and copy the scrubbed recording from `artifacts/cassettes/examples/` to `spec/fixtures/cassettes/examples/` (same name), then to the Python SDK. Per-example coverage: [examples/README.md](examples/README.md#tests).

## Dependencies

Everything we install ourselves is pinned exactly (`save-exact=true` in `.npmrc`): devDependencies, example dependencies and GitHub Actions (by full commit SHA with a version comment). Provider libraries are optional peer dependencies declared as tested ranges. The published package has one runtime dependency, `@rudderstack/analytics-js-cookies`, pinned exactly.

## Tooling choices

- **tsdown** builds the dual ESM/CJS output and bundles declarations per entry point; it is the maintained successor to tsup on Rolldown.
- **TypeScript 6.0** rather than 7.0: typescript-eslint does not support TypeScript 7 yet.
- **Vitest** for tests: native TypeScript and ESM, fast, with V8 coverage.
- **ESLint flat config + typescript-eslint** (strict, type-checked) and **Prettier**, as in the team's SDK repos.
- **commitlint + husky + lint-staged** enforce Conventional Commits and format staged files, as in `rudder-sdk-js` and `rudder-sdk-node`.
- **publint** and **@arethetypeswrong/cli** catch packaging mistakes (exports, types per module format) before release.
- **release-please** (manifest mode) for versioning and changelogs, as in `rudder-sdk-node` and `rudder-sdk-python`.
- Examples run on Node's built-in TypeScript type stripping, so they need no build step or extra runner.

## Commits and pull requests

- [Conventional Commits](https://www.conventionalcommits.org/) are required (checked by commitlint locally and by the PR title check in CI); release-please builds the changelog from them. Use a scope for integration-specific changes, e.g. `fix(anthropic): ...`.
- Open pull requests against `main`; they are squash-merged, so the PR title becomes the commit message.
- Add or update tests with every change, and update the README when the public API changes. Public APIs need TSDoc.
