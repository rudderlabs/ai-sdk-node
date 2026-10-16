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
src/<integration>/  one entry point per integration (openai, anthropic, vercel-ai-sdk, langchain, claude-agent-sdk)
src/tracing/        OpenTelemetry span exporter (@rudderstack/ai/tracing); vercel-ai-sdk/ is the /tracing/vercel-ai-sdk preset
spec/               AI events spec v0.3 and ai_otel_span v0.1 JSON Schemas (byte copies shared with the Python SDK; not formatted)
spec/fixtures/      cross-SDK conformance scenarios shared with the Python SDK (see FIXTURE-FORMAT.md), plus tracing-conformance-v0.1.json
testkit/            mock LLM server, mock RudderStack data plane, spec and OTLP validators, OTel Collector client and config (testkit/otel-collector/) (private workspace package)
test/               unit tests; test/tracing/ for the tracing entries
examples/           one example per integration, tracing-* examples and a full-stack chat app (npm workspaces), each with an e2e test
scripts/            peer-version installer, npm pack check, branch cleanup
```

## Everyday commands

| Command                                                 | What it does                                                                                                          |
| ------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------- |
| `npm test`                                              | Unit tests                                                                                                            |
| `npm run test:coverage`                                 | Unit tests with coverage thresholds                                                                                   |
| `npm run build`                                         | Dual ESM + CJS build with type declarations into `dist/`                                                              |
| `npm run test:examples`                                 | Runs every example as a real process against the mock LLM server and mock data plane (build first)                    |
| `npm run lint` / `npm run format` / `npm run typecheck` | ESLint, Prettier, `tsc --noEmit`                                                                                      |
| `npm run check:package`                                 | Build, publint, are-the-types-wrong and `npm pack` contents check                                                     |
| `npm run peers:lowest` / `npm run peers:latest`         | Swap the provider packages to the lowest or latest version the peer ranges allow (then `npm test`; `npm ci` restores) |

## Testing rules

- Tests use the real provider SDKs and frameworks. Only the network is replaced: clients point at the local mock LLM server (`testkit/src/mock-llm-server.ts`), which speaks the OpenAI and Anthropic HTTP APIs well enough for the SDKs, LangChain, the Vercel AI SDK and the real Claude Code binary. Extend the mock instead of stubbing an SDK.
- Every event emitted in a test is validated against the spec schema (see `test/helpers.ts`).
- `spec/fixtures/conformance-v0.2.json` holds declarative scenarios both SDKs must pass (`test/conformance.test.ts` is the Node.js driver). When behaviour changes on purpose, update the expected events there (`UPDATE_CONFORMANCE=1 npm test -- conformance`, then review the diff) and in the Python SDK's copy.
- Keep behaviour and payloads identical to the Python SDK (`rudderlabs/ai-sdk-python`): event and property names, integration tags, `context.wrapperLibrary`, error types and option semantics (camelCase here, snake_case there).
- `spec/fixtures/tracing-conformance-v0.1.json` holds span inputs and the exact `ai_otel_span` message both SDKs must produce (`test/tracing/conformance.test.ts` generates and checks it). After an intended change, regenerate it with `UPDATE_FIXTURES=1 npx vitest run test/tracing/conformance`, review the diff and copy the file byte for byte to the Python SDK.
- Span events' `properties.otlp` can also be checked against a real OpenTelemetry Collector: `./testkit/otel-collector/start.sh` (Docker) prints `OTEL_COLLECTOR_URL` and `OTEL_COLLECTOR_OUTPUT`; export them and the collector tests run instead of being skipped.
- A new peer version range must pass the full suite at its lowest and latest versions (the `Peer dependencies` CI jobs).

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
