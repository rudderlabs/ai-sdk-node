# Google ADK

A real ADK `InMemoryRunner` uses Gemini to call `lookup_order` and stream its answer.
The plugin reports one interaction per turn, including all model requests and tools.

```sh
npm install --save-exact
cp .env.example .env
# Fill in Gemini and RudderStack credentials.
npm start
```

Build the SDK at the repository root first (`npm run build`). The default is
`gemini-3.5-flash-lite`, the cheapest current Gemini Flash model used by the repository's
Google Gen AI example. Override it with `GEMINI_MODEL`; set `GEMINI_BASE_URL` to route
through a proxy. The example maps `GEMINI_API_KEY` to ADK's `GOOGLE_GENAI_API_KEY` in
memory. Content capture is enabled here and disabled by default in the library.
Replace the registered prices with the rates you pay.

The Runner user ID becomes `userId`, and the session ID becomes `conversation_id`.
See [integration details](../../docs/integrations.md#google-adk) for caller-owned
interactions, streaming and sub-agents.

`npm start -- agent-tool` moves the lookup into an `orders` agent that the support
agent runs through `AgentTool`. The orders agent's model calls and tool count in the
support agent's one answer.

Replay: `npm run test:examples -- examples/google-adk/test/e2e.test.ts` at the root.
Record through the proxy: `node scripts/run-tier.mjs live google-adk` (or
`google-adk-agent-tool`) using the environment's `GEMINI_API_KEY` and a local mock
RudderStack data plane.
