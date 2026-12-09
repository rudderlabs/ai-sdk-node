# Stack

> Dependencies, frameworks, tooling.
> Append-only.

## Runtime and quality gates

<!-- SDK-5579 -->

- TypeScript ESM package targeting Node >=24 (`package.json`, `tsconfig.json`), built as ESM and CJS with tsdown 0.23.0.
- Core provider/framework peers include OpenAI 5.x–7.x, Anthropic 0.x/1.x, AI SDK 7.x, LangChain 1.x, Claude Agent SDK 0.3.x, and OpenTelemetry 1.x/2.x (`package.json::peerDependencies`).
- Tests use Vitest 5; lint uses ESLint 10 with typescript-eslint; formatting uses Prettier 3.
- Full gates are `npm run format:check`, `npm run lint`, `npm run typecheck`, `npm test`, `npm run build`, and `npm run check:package`.
