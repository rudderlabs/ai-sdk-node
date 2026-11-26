# Examples

Small npm workspaces that use `@rudderstack/ai` from this repository as an app would use the published package. Each example has its own README and `test/e2e.test.ts`.

| Example                                                            | Shows                                                                              |
| ------------------------------------------------------------------ | ---------------------------------------------------------------------------------- |
| [`openai`](openai)                                                 | `wrapOpenAI`, a streamed answer, `trackAction` feedback                            |
| [`openai-responses`](openai-responses)                             | Responses API streaming, function calls, reasoning tokens and incomplete answers.  |
| [`azure-openai`](azure-openai)                                     | Azure deployments and streamed usage through `wrapOpenAI`.                         |
| [`openrouter`](openrouter)                                         | OpenRouter routing and gateway-reported cost through `wrapOpenAI`.                 |
| [`litellm-proxy`](litellm-proxy)                                   | A LiteLLM fallback reported as one call with the served deployment and cost.       |
| [`google-genai`](google-genai)                                     | Gemini function calling and streaming through `wrapGoogleGenAI`.                   |
| [`google-adk`](google-adk)                                         | A Gemini Runner tool loop through `RudderStackAdkPlugin`.                          |
| [`openai-agents`](openai-agents)                                   | Agent handoffs and tools through `trackedRun`.                                     |
| [`anthropic`](anthropic)                                           | `wrapAnthropic` with `messages.stream()`, `registerPrice`                          |
| [`anthropic-thinking-cache`](anthropic-thinking-cache)             | Extended thinking and a one-hour prompt cache with separate prices.                |
| [`anthropic-cloud`](anthropic-cloud)                               | Bedrock and Vertex AI clients through `wrapAnthropic`.                             |
| [`provider-retries`](provider-retries)                             | An Anthropic 429 retry counted and priced as one call.                             |
| [`bedrock-converse`](bedrock-converse)                             | `wrapBedrock`: a Converse tool call, then the streamed answer                      |
| [`vercel-ai-sdk`](vercel-ai-sdk)                                   | `rudderstackMiddleware`, a multi-step tool loop                                    |
| [`mastra`](mastra)                                                 | `RudderStackExporter`, an Anthropic Mastra agent and a tool loop                   |
| [`langchain`](langchain)                                           | `RudderStackCallbackHandler` on a LangGraph.js agent                               |
| [`langgraph-checkpoint`](langgraph-checkpoint)                     | A LangGraph graph that pauses and resumes from a file checkpoint.                  |
| [`deep-agents`](deep-agents)                                       | Deep Agents delegation across Claude and Gemini with per-agent usage and cost.     |
| [`claude-agent-sdk`](claude-agent-sdk)                             | A Claude agent calling a local MCP server through `trackedQuery`.                  |
| [`claude-agent-sdk-subagents`](claude-agent-sdk-subagents)         | A Claude subagent through `trackedQuery` with usage and MCP tool attribution.      |
| [`background-agent`](background-agent)                             | A scheduled `aiTask` with a chained sub-task and automatic flush.                  |
| [`approval-loop`](approval-loop)                                   | A task that pauses twice for approval and resumes from saved JSON.                 |
| [`lambda-handler`](lambda-handler)                                 | A Lambda handler that flushes response and classification events before returning. |
| [`cookieless-bot`](cookieless-bot)                                 | A Slack mention and daily digest with explicit identity and no cookies.            |
| [`manual-interaction`](manual-interaction)                         | Manual interaction tracking around a plain `fetch` client.                         |
| [`scores-evaluator`](scores-evaluator)                             | Code checks, an LLM judge and human review through `trackScore`.                   |
| [`cost-estimation`](cost-estimation)                               | Registered prices and `estimateCost` for a what-if comparison.                     |
| [`mcp-server`](mcp-server)                                         | An MCP server tracked over stdio and Streamable HTTP.                              |
| [`mcp-server-clerk`](mcp-server-clerk)                             | A Clerk-protected MCP server with verified user and organisation identity.         |
| [`mcp-server-lowlevel`](mcp-server-lowlevel)                       | A low-level MCP server tracked over stdio and Streamable HTTP.                     |
| [`mcp-server-v2`](mcp-server-v2)                                   | An MCP 2.x server with protocol revisions and elicitation.                         |
| [`openai-agents-mcp`](openai-agents-mcp)                           | An agent and MCP server joined by interaction and trace IDs.                       |
| [`streaming-failures`](streaming-failures)                         | A user-aborted stream and a provider error with partial usage.                     |
| [`record-call`](record-call)                                       | A plain Mistral `fetch` call reported with `recordCall`.                           |
| [`express-middleware`](express-middleware)                         | Browser cookie identity on an Express route through `aiContextMiddleware`.         |
| [`chat-app`](chat-app)                                             | A Hono chat app with browser cookie identity, feedback and optional tracing.       |
| [`tracing-openai-instrumentation`](tracing-openai-instrumentation) | OpenAI instrumentation spans exported through `registerTracing`.                   |
| [`tracing-vercel-ai-sdk`](tracing-vercel-ai-sdk)                   | AI SDK agent, model and tool spans through `registerVercelAISDKTracing`.           |
| [`tracing-express-chat`](tracing-express-chat)                     | An Express chat endpoint traced per request and flushed on `SIGTERM`.              |
| [`tracing-nextjs`](tracing-nextjs)                                 | A Next.js route with tracing joined to product events and `waitUntil(flush())`.    |

## Setup

Use Node 24 to run TypeScript directly. From the repository root:

```sh
npm ci
npm run build
cd examples/openai
cp .env.example .env
npm start
```

Choose an example directory in place of `openai`. Fill in its provider credentials in `.env`. Set `RUDDERSTACK_WRITE_KEY` to your RudderStack source's write key. Set `RUDDERSTACK_DATA_PLANE_URL` to your data plane URL. `.env` is gitignored.

`npm start` runs `node --env-file-if-exists=.env src/index.ts`. `chat-app`, `express-middleware` and `tracing-express-chat` use `src/server.ts`. Each README lists different commands and settings.

Content capture is off by default. With capture off, events carry no prompt or answer text. Examples that enable `captureContent: true` send `prompt_text` and `response_text`. Review for PII before enabling it in production. MCP servers send no text. MCP tool arguments and results are never sent.

The simple examples use the placeholder `anonymousId` `3f2b8c1e-7a4d-4e9b-b6c5-0d1e2f3a4b5c`. In your app, forward the browser SDK's `rudderanalytics.getAnonymousId()` to join the same user journey. `@rudderstack/ai/middleware` reads identity from the browser SDK's cookies, as `chat-app` and `express-middleware` show.

A failing provider call still produces `ai_response_received` with `response_status: error`. A 429 maps to `error_type: rate_limit`. Command-line scripts print one line, flush the RudderStack client and exit 1. `chat-app` shows the failure in the chat.

Scripts that call `analytics.flush()` print `RudderStack flush failed: …` and exit 1 when delivery fails. The SDK's `flush()` and `aiTask` never throw. Failed delivery through them shows the client's `[Rudder] error` lines.

## Tests

Run from the repository root after the build in [Setup](#setup):

```sh
npm run test:examples
```

`vitest.examples.config.ts` discovers `examples/*/test/**/*.test.ts`. Tests start real example processes against the mock LLM server and mock data plane. Provider base URLs point at `testkit/src/mock-llm-server.ts`. It speaks OpenAI Chat Completions and Responses, Anthropic, Gemini and Bedrock Converse. `RUDDERSTACK_DATA_PLANE_URL` points at `testkit/src/mock-data-plane.ts`. Real provider SDKs and the Claude Code binary run unchanged.

Mock tests use scripted replies. Cassette tests replay recorded traffic and derive expected tokens, models, status and tools from it. See [cassette format](../spec/fixtures/CASSETTE-FORMAT.md). Recordings live in `spec/fixtures/cassettes/examples/node-<example>.json`. Some examples use shared cassettes, listed in their READMEs. `synthetic: true` marks traffic written from provider documentation until a live run records it. Bedrock tests use dummy credentials and need no AWS account.

Tests check product events against `spec/ai-events-v0.4.schema.json`. Span events use `spec/ai-otel-span-v0.1.schema.json` and a strict OTLP/JSON check. MCP events are also checked field by field in `test/expected.ts`.

Each README keeps its exact test command. A trailing slash keeps `examples/openai/` from also matching `openai-agents`.

```sh
npm run test:examples:ollama
npm run test:examples:litellm
npm run test:examples:live
```

`scripts/run-tier.mjs` uses a recording proxy and checks events against recorded traffic. The Ollama tier runs `qwen3:1.7b` through the OpenAI API at `127.0.0.1:11434`. The LiteLLM tier uses `testkit/litellm/config.yaml` at `127.0.0.1:4000` and falls back to that local model. Both use the mock data plane. The Ollama tier runs `openai`, `vercel-ai-sdk`, `langchain` and `langgraph-checkpoint`. The LiteLLM tier runs `anthropic` and `litellm-proxy`. CI runs mock, cassette and both local tiers on every pull request.

Pass example names to select runs: `node scripts/run-tier.mjs ollama openai`.

The live tier runs examples whose provider keys are set. Missing keys produce `skipped, no key (...)`. Recordings go to `artifacts/cassettes/examples/node-<example>.json` under the committed cassette's name, so promotion is a copy. MCP live runs use the real data plane when RudderStack credentials are set. Missing credentials produce `skipped, not set (...)`.

The `Live examples` workflow runs nightly and on demand. Manual workflow runs also start the other command-line examples with `npm start` when their secrets are configured. Long-running servers run only in `npm run test:examples`. Each README lists its live commands and limits.
