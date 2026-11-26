# Mastra

An Anthropic support agent calls `lookup_order`. Mastra's observability bus sends its
model steps and tools to `RudderStackExporter`, which emits one answer event for the run.

[Setup](../README.md#setup).

Set `ANTHROPIC_API_KEY`.
The default model is `claude-haiku-4-5`; `ANTHROPIC_MODEL` and `ANTHROPIC_BASE_URL` override it.
Content capture is enabled in this example.
Prices are explicitly registered in the example; replace them with your own rates.

Identity comes from `tracingOptions.metadata`. Inside `aiInteraction`, the exporter
instead reports into that active interaction. Nested agent/workflow spans contribute
to the root answer with agent attribution. See [integration details](../../docs/integrations.md#mastra).

Replay verification: `npm run test:examples -- examples/mastra/test/e2e.test.ts` at the root.
Record through the proxy: `node scripts/run-tier.mjs live mastra` (uses the environment's
`ANTHROPIC_API_KEY`, with a local mock RudderStack data plane).
