# Examples

Each example is a small npm workspace package that uses `@rudderstack/ai` from this repository, the way an app would use the published package.

| Example                                                            | Shows                                                                                                                                                                                                                                                                        | Keys it needs                                            |
| ------------------------------------------------------------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------- |
| [`openai`](openai)                                                 | `wrapOpenAI`, a streamed answer, `trackAction` feedback                                                                                                                                                                                                                      | `OPENAI_API_KEY`                                         |
| [`openrouter`](openrouter)                                         | OpenRouter through `wrapOpenAI`: the served vendor, `usage.cost`, the requested router model                                                                                                                                                                                 | `OPENROUTER_API_KEY`                                     |
| [`litellm-proxy`](litellm-proxy)                                   | The LiteLLM proxy through `wrapOpenAI`: a model group that falls back, reported as one call with the served deployment and the proxy's cost                                                                                                                                  | A LiteLLM proxy                                          |
| [`google-genai`](google-genai)                                     | `wrapGoogleGenAI`, Gemini chat function calling and a streamed answer                                                                                                                                                                                                        | `GEMINI_API_KEY`                                         |
| [`openai-agents`](openai-agents)                                   | `trackedRun`: a triage agent hands off to one of two specialists with tools; session as conversation; Responses or Chat Completions                                                                                                                                          | `OPENAI_API_KEY`                                         |
| [`anthropic`](anthropic)                                           | `wrapAnthropic` with `messages.stream()`, `registerPrice`                                                                                                                                                                                                                    | `ANTHROPIC_API_KEY`                                      |
| [`bedrock-converse`](bedrock-converse)                             | `wrapBedrock`: a Converse tool call, then the streamed answer                                                                                                                                                                                                                | AWS credentials and `AWS_REGION`                         |
| [`vercel-ai-sdk`](vercel-ai-sdk)                                   | `rudderstackMiddleware`, a multi-step tool loop                                                                                                                                                                                                                              | `ANTHROPIC_API_KEY` or `OPENAI_API_KEY` (`LLM_PROVIDER`) |
| [`langchain`](langchain)                                           | `RudderStackCallbackHandler` on a LangGraph.js agent                                                                                                                                                                                                                         | `ANTHROPIC_API_KEY` or `OPENAI_API_KEY` (`LLM_PROVIDER`) |
| [`claude-agent-sdk`](claude-agent-sdk)                             | `trackedQuery` with a custom MCP tool                                                                                                                                                                                                                                        | `ANTHROPIC_API_KEY`                                      |
| [`background-agent`](background-agent)                             | `aiTask`: a scheduled job for a customer account with a chained sub-task, no `userId`, automatic flush                                                                                                                                                                       | `ANTHROPIC_API_KEY`                                      |
| [`chat-app`](chat-app)                                             | Full stack: a Hono + Vercel AI SDK (Anthropic) chat backend with feedback, and a static page with the RudderStack JavaScript SDK whose cookies stitch browser and AI events (anonymousId and session); `RUDDERSTACK_TRACING=1` also sends its spans, joined to the AI events | `ANTHROPIC_API_KEY`                                      |
| [`tracing-openai-instrumentation`](tracing-openai-instrumentation) | `registerTracing` with `@opentelemetry/instrumentation-openai`: GenAI spans as `ai_otel_span` events                                                                                                                                                                         | `OPENAI_API_KEY`                                         |
| [`tracing-vercel-ai-sdk`](tracing-vercel-ai-sdk)                   | `registerVercelAISDKTracing`: every AI SDK step, model call and tool call as a span event                                                                                                                                                                                    | `OPENAI_API_KEY` or `ANTHROPIC_API_KEY`                  |
| [`tracing-express-chat`](tracing-express-chat)                     | An Express chat endpoint on the Vercel AI SDK, traced per request and flushed on `SIGTERM`                                                                                                                                                                                   | `OPENAI_API_KEY` or `ANTHROPIC_API_KEY`                  |
| [`tracing-nextjs`](tracing-nextjs)                                 | A Next.js route handler: `@vercel/otel` with RudderStack's span processor, `LegacyOpenTelemetry`, and spans joined to `aiInteraction`'s product events                                                                                                                       | `OPENAI_API_KEY` or `ANTHROPIC_API_KEY`                  |

Every example also needs `RUDDERSTACK_WRITE_KEY` and `RUDDERSTACK_DATA_PLANE_URL` (a RudderStack source's write key and your data plane URL).

Common to all examples:

- **Identity:** each sends `userId` and an `anonymousId` (except `background-agent`, whose events are the system's: `anonymousId: ai_system`, with the human in `on_behalf_of`). The simple examples use a placeholder (`3f2b8c1e-7a4d-4e9b-b6c5-0d1e2f3a4b5c`); in your app, read it from the browser SDK's cookies with `@rudderstack/ai/middleware`, as `chat-app` does.
- **Content capture is on** (`captureContent: true`), so events carry `prompt_text` and `response_text`. The library default is off; review for PII before enabling it in production.
- **Errors:** a failing provider call (for example a 429, which maps to `error_type: rate_limit`) still produces `ai_response_received` with `response_status: error`; the scripts print one line, flush the RudderStack client and exit with code 1, and `chat-app` shows the failure in the chat.
- **Provider:** `vercel-ai-sdk` and `langchain` use `LLM_PROVIDER=anthropic|openai` (default `anthropic` when `ANTHROPIC_API_KEY` is set). `chat-app` uses Anthropic; set `RUDDERSTACK_JS_WRITE_KEY` to a JavaScript source's key for its browser SDK (a server source's key is rejected), and optionally `RUDDERSTACK_CONFIG_URL`.

## Run one against the real APIs

From the repository root:

```sh
npm ci
npm run build                  # the examples import the built package
cd examples/openai
cp .env.example .env           # then fill in real values; .env is gitignored
npm start
```

`npm start` runs `node --env-file-if-exists=.env src/index.ts`; Node 24 runs the TypeScript directly.

## How CI runs them without keys

`npm run test:examples` (from the root, after `npm run build`) starts every example as a real child process with:

- `OPENAI_BASE_URL` / `ANTHROPIC_BASE_URL` pointing at a local mock LLM server (`testkit/src/mock-llm-server.ts`) that speaks the OpenAI and Anthropic HTTP APIs, so the real SDKs, frameworks and the Claude Code binary run unchanged;
- `RUDDERSTACK_DATA_PLANE_URL` pointing at a local mock data plane (`testkit/src/mock-data-plane.ts`) that receives the batches the real `@rudderstack/rudder-sdk-node` client sends.

`openai-agents` instead replays the cassettes in `spec/fixtures/cassettes/` (shared with the Python SDK; synthetic until recorded against the real API) and asserts the event fields against them. The Bedrock Converse example runs the real `BedrockRuntimeClient` against the same mock server, pointed there with `AWS_ENDPOINT_URL_BEDROCK_RUNTIME` and dummy credentials: it replays the synthetic cassette `spec/fixtures/cassettes/bedrock-converse.json` (JSON for Converse, AWS event-stream frames for ConverseStream), so CI needs no AWS account. Against Bedrock itself it runs only when AWS credentials and a region are set.

Each test then checks the received events against `spec/ai-events-v0.2.schema.json`, and span events (`ai_otel_span`) against `spec/ai-otel-span-v0.1.schema.json` plus a strict OTLP/JSON check. The manual `Live examples` workflow runs the command-line examples (not `chat-app`, a long-running server with a browser page) against the real APIs when the repository has the keys configured.
