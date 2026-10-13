# OpenAI + OpenTelemetry instrumentation example

The official `openai` client instrumented by `@opentelemetry/instrumentation-openai`, exported to RudderStack with `@rudderstack/ai/tracing`. The `user.id` / `session.id` set on the request span are copied to the OpenAI span and become the event's `userId` / `anonymousId`.

`@opentelemetry/instrumentation-openai` 0.21 supports `openai` `>=4.19.0 <7`, so this example pins `openai` 6.x. The instrumentation patches `require('openai')`: register it first, then load the client with `createRequire` (a static ESM `import` would bypass the patch).

## Run

From the repository root:

```bash
npm ci
npm run build
cd examples/tracing-openai-instrumentation
cp .env.example .env    # then fill it in
npm start
```

## Test without keys

`npm run test:examples` (repo root) runs this example against a local mock OpenAI server and a mock RudderStack data plane.
