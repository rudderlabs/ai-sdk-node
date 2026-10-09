# Examples

Each example is a small npm workspace package that uses `@rudderstack/ai` from this repository, the way an app would use the published package.

| Example                                | Shows                                                                                                                                                                             | Keys it needs                                            |
| -------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------- |
| [`openai`](openai)                     | `wrapOpenAI`, a streamed answer, `trackAction` feedback                                                                                                                           | `OPENAI_API_KEY`                                         |
| [`anthropic`](anthropic)               | `wrapAnthropic` with `messages.stream()`, `registerPrice`                                                                                                                         | `ANTHROPIC_API_KEY`                                      |
| [`vercel-ai-sdk`](vercel-ai-sdk)       | `rudderstackMiddleware`, a multi-step tool loop                                                                                                                                   | `ANTHROPIC_API_KEY` or `OPENAI_API_KEY` (`LLM_PROVIDER`) |
| [`langchain`](langchain)               | `RudderStackCallbackHandler` on a LangGraph.js agent                                                                                                                              | `ANTHROPIC_API_KEY` or `OPENAI_API_KEY` (`LLM_PROVIDER`) |
| [`claude-agent-sdk`](claude-agent-sdk) | `trackedQuery` with a custom MCP tool                                                                                                                                             | `ANTHROPIC_API_KEY`                                      |
| [`chat-app`](chat-app)                 | Full stack: a Hono + Vercel AI SDK (Anthropic) chat backend with feedback, and a static page with the RudderStack JavaScript SDK whose anonymousId stitches browser and AI events | `ANTHROPIC_API_KEY`                                      |

Every example also needs `RUDDERSTACK_WRITE_KEY` and `RUDDERSTACK_DATA_PLANE_URL` (a RudderStack source's write key and your data plane URL).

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

Each test then checks the received events against `spec/ai-events-v0.2.schema.json`. The `Live examples` workflow runs the same examples against the real APIs when the repository has the keys configured.
