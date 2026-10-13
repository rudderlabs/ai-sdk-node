# Vercel AI SDK example

A Vercel AI SDK v7 `generateText` call with a tool, traced with `@rudderstack/ai/tracing/vercel-ai-sdk`. Each span (`invoke_agent`, `step n`, `chat`, `execute_tool`) becomes one `ai_otel_span` track event in RudderStack, attributed to `runtimeContext.userId` / `sessionId`.

## Run

From the repository root:

```bash
npm ci
npm run build
cd examples/tracing-vercel-ai-sdk
cp .env.example .env    # then fill it in
npm start
```

Set `OPENAI_API_KEY` (or only `ANTHROPIC_API_KEY` to use Anthropic), `RUDDERSTACK_WRITE_KEY` and `RUDDERSTACK_DATA_PLANE_URL`. Events show up in the source's Live Events view.

## Test without keys

`npm run test:examples` (repo root) runs this example against a local mock LLM server and a mock RudderStack data plane, then validates every event against `spec/ai-otel-span-v0.1.schema.json`.
