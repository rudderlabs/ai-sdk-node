# Claude Managed Agents

A Claude Managed Agents session on `claude-haiku-5-5` runs `echo hi` with the built-in bash
tool, calls a custom `get_weather` tool the app answers, then replies. `trackSessionEvents`
reads the session's event stream and reports the turn as one answer with both model requests
and both tools.

```sh
npm install --save-exact
cp .env.example .env
# Fill in Anthropic and RudderStack credentials.
npm start
```

Build the SDK at the repository root first (`npm run build`). The example creates an
environment and an agent on each run; set `MANAGED_ENVIRONMENT_ID` and `MANAGED_AGENT_ID` to
reuse ones you created before. Override the model with `ANTHROPIC_MODEL`. Content capture is
enabled here and disabled by default in the library. Replace the registered prices with the
rates you pay.

The session ID becomes `conversation_id`. See
[integration details](../../docs/integrations.md#claude-managed-agents) for pauses, caller-owned
interactions and what the stream does not report.

Replay: `npm run test:examples -- examples/claude-managed-agents/test/e2e.test.ts` at the root
replays `spec/fixtures/cassettes/claude-managed-agents-tools.json`, recorded live.
