# Configuration

```ts
import { configure, registerPrice } from '@rudderstack/ai';

configure({
  analytics, // default RudderStack client
  prices: { 'gpt-4.1-mini': { inputPerMtok: 0.4, outputPerMtok: 1.6, cachedInputPerMtok: 0.1 } },
  captureContent: false, // true: send prompt_text, response_text and feedback_text
  emitLlmCalls: false, // true: also send one ai_llm_response_received per model call
  toolBreakdown: false, // true: add tool_breakdown (calls, failures, duration per tool) to the answer
  identityFromCookies: true, // false: ignore the browser SDK's cookies
  redact: true, // mask emails, phones, cards, IPs and keys in captured text; a function adds your own; false: off
  azureDeploymentModels: { 'support-prod': 'gpt-4o' }, // Azure OpenAI deployment -> base model, for pricing
  serverFeedback: true, // false: trackAction sends nothing (the browser sends its own ai_user_action)
});
```

| Option                  | Default | Meaning                                                                                                                                                                                                                                                                                                                                                                                                           |
| ----------------------- | ------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `analytics`             | none    | Default RudderStack client. Anything with `track(message)` works.                                                                                                                                                                                                                                                                                                                                                 |
| `prices`                | none    | Model prices in USD per million tokens, keyed by model name (see [Cost](#cost)). Merged into the registered prices; `clearPrices()` empties the table.                                                                                                                                                                                                                                                            |
| `azureDeploymentModels` | none    | Azure OpenAI deployment name to base model, used only to price calls with provider `azure.ai.openai` (see [Cloud model IDs](#cloud-model-ids)); events keep the deployment name. Replaces the previous mapping; `{}` or `undefined` clears it. Names and models are matched case-insensitively. A non-string or empty name or model throws a `TypeError` and changes nothing. `clearPrices()` leaves it in place. |
| `captureContent`        | `false` | Send prompt, answer and feedback text. Per interaction: `aiInteraction({ captureContent })`.                                                                                                                                                                                                                                                                                                                      |
| `emitLlmCalls`          | `false` | Also emit `ai_llm_response_received` for every model call.                                                                                                                                                                                                                                                                                                                                                        |
| `toolBreakdown`         | `false` | Add [`tool_breakdown`](events.md#tool-breakdown) to `ai_response_received`. Per interaction: `aiInteraction({ toolBreakdown })`, `aiTask`.                                                                                                                                                                                                                                                                        |
| `identityFromCookies`   | `true`  | Read `anonymousId`, `context.sessionId` and a fallback `userId` from the RudderStack JavaScript SDK cookies of a `request` or `cookies` input. Per interaction: `aiInteraction({ identityFromCookies })`.                                                                                                                                                                                                         |
| `redact`                | `true`  | [Masking](../README.md#privacy) of captured text: built-in patterns, plus your `(text) => string` hook when you pass one. `false` turns it off. Anything else throws a `TypeError`.                                                                                                                                                                                                                               |
| `eventRules`            | none    | [Declared tool events](events.md#declared-tool-events): `{ tools: { toolName: 'event_name' \| { event, properties, when } } }`.                                                                                                                                                                                                                                                                                   |
| `classifier`            | none    | [Intent classification](events.md#ai_interaction_classified) with your own model client, `{ client, model, intents, outcomes?, intentSummary?, timeoutMs? }`, or your own function, `{ classify, intents?, outcomes?, timeoutMs? }`. Invalid options log a warning and leave classification off; `null` turns it off.                                                                                             |
| `evaluator`             | none    | [Production evaluation](events.md#ai_interaction_scored): `(turn) => score \| score[] \| undefined` (sync or async), run after each successful answer; each score is sent as `ai_interaction_scored`. A non-function throws a `TypeError`; `null` turns it off.                                                                                                                                                   |
| `serverFeedback`        | `true`  | Send `ai_user_action` from `trackAction`. `false` when the browser sends its own copies (`source: "client"`) and you want no server copy.                                                                                                                                                                                                                                                                         |

`configure` changes only the keys you pass.

**Which client is used:** `aiInteraction({ analytics })` or `aiContext({ analytics })`, then the client passed to the integration (`wrapOpenAI(client, { analytics })`, `rudderstackMiddleware({ analytics })`, `new RudderStackCallbackHandler({ analytics })`, `trackedQuery(params, { analytics })`), then `configure({ analytics })`.

**Serverless and scripts:** call `await flush()` from `@rudderstack/ai` before the process or handler exits. It waits for pending classifications, then flushes every RudderStack client the SDK has used (the configured one and those given to interactions, contexts, integrations and tracing), and resolves to `false` when a classification was still running at its timeout. A top-level `aiTask` flushes for you; a task that chains to the interaction it runs in (a sub-agent) does not, so it never waits on the network before returning (pass `flush: true` to change that).

**No client:** events with no RudderStack client anywhere are dropped, with one warning per process; so is a failing client's first `track()` error.

## Cost

No prices ship with the package: list prices change and many customers negotiate their own.

1. **Provider or gateway-reported cost** wins: OpenRouter `usage.cost`, Vercel AI Gateway `providerMetadata.gateway.cost`, LiteLLM proxy `x-litellm-response-cost`, and framework totals such as the Claude Agent SDK's.
2. Otherwise **your prices**: `registerPrice(model, { inputPerMtok, outputPerMtok, cachedInputPerMtok?, cacheWritePerMtok?, cacheWrite1hPerMtok?, provider?, tierMultipliers?, longContext?, serverToolPerCall? })`, `registerPrices({...})` or `configure({ prices })`, which all add to the same table (`clearPrices()` resets it). A registered name prices that exact model, the same model with a version suffix, or a vendor-prefixed served name (`gpt-4o` prices `gpt-4o-2024-08-06` and `openai/gpt-4o`). It never prices another model of the family: `gpt-4o` does not price `openai/gpt-4o-mini`, so register each model you use. The longest matching name wins; a price with `provider` only matches that provider and beats a generic price for the same model, whatever the registration order. Cache reads and writes fall back to the input price; Anthropic 1-hour cache writes use `cacheWrite1hPerMtok`, falling back to `cacheWritePerMtok`. Costs are rounded half-up to 8 decimals.
   - `tierMultipliers`: token-cost multiplier per [service tier](events.md#cost-detail), e.g. `{ batch: 0.5, flex: 0.5, fast: 2 }`; a tier without one costs 1×.
   - `longContext`: `{ thresholdTokens, inputPerMtok, outputPerMtok, cachedInputPerMtok?, cacheWritePerMtok?, cacheWrite1hPerMtok? }`. A call with more input tokens than `thresholdTokens` prices every token at these rates (cache rates fall back to its `inputPerMtok`); the tier multiplier still applies.
   - `serverToolPerCall`: USD per provider-hosted tool call by kind, e.g. `{ web_search: 0.01 }`, sent as `server_tool_cost_usd` and added to `cost_usd`. When a call used a kind without a fee, no fee is added.
   - `estimateCost(provider, model, input, output, cached?, cacheWrite?, cacheWrite1h?, { serviceTier?, serverToolCalls? })` prices one call the same way.
3. Otherwise **tokens only**: no `cost_usd`.

### Cloud model IDs

- Provider `aws.bedrock`: the model ID is tried as is, then without an inference-profile prefix (`us.`, `us-gov.`, `eu.`, `apac.`, `jp.`, `au.`, `global.`), then without the vendor prefix (`anthropic.`, `amazon.`, `meta.`, ...). `global.anthropic.claude-sonnet-4-5-20250929-v1:0` is priced by `claude-sonnet-4-5`, `amazon.nova-pro-v1:0` by `nova-pro`; on equal names the literal ID wins. Prefixes are dropped only from the start, and only for `aws.bedrock`.
- Vertex AI: `claude-sonnet-4-5@20250929` matches `claude-sonnet-4-5`, as any `@<version>` suffix does.
- Azure OpenAI: deployment names are arbitrary, so nothing is inferred. Map them with `configure({ azureDeploymentModels: { 'support-prod': 'gpt-4o' } })`; an unmapped deployment is unpriced.

Family members are never matched: `anthropic.claude-sonnet-4-5-mini-v1:0` is not priced by `claude-sonnet-4-5`.

The SDK never sends a cost it doesn't know: an unpriced, failed or cancelled call keeps its tokens but has no `cost_usd` and adds nothing to totals (a failed OpenAI Responses API response keeps its reported tokens). `total_cost_usd` is the sum of the priced calls, sent only when every successful call was priced, so a partial total never understates spend. A real priced `0` is sent as `0`.

Token totals follow the spec: `input_tokens` includes cached and cache-write tokens for every provider (Anthropic and Claude Agent SDK counts are normalised), with cache reads also reported as `cached_input_tokens`.

Gateways and routers (`openrouter`, `litellm`, `gateway`) may serve another model than the one requested. `model` / `primary_model` keep the full served name (`openai/gpt-4o`) and the call is reported under its vendor prefix (`openai`; the shared table in `spec/fixtures/providers-v0.1.json` names aliases such as `mistralai` → `mistral`); a served model without a prefix keeps the gateway's name. `requested_model`, on `usage_breakdown` entries and `ai_llm_response_received`, holds the requested model when another one served the call (not for a dated version of it).

### Warehouse column types

RudderStack warehouse destinations create a column with the type of the first value they load, and never change it: a whole number such as `0` makes an integer column, and later decimal costs in it are truncated to whole numbers. That is why the SDK never sends a placeholder `0` for an unknown cost, but a real cost of `0` (a free model) arriving first still makes an integer column. A tracking plan does not change this: it validates events but does not set column types.

1. **Validate with the tracking plan.** [`spec/rudderstack-catalog/`](../spec/rudderstack-catalog) holds the AI events as a RudderStack data catalog and tracking plan, with costs typed as decimal `number`s: `rudder-cli validate -l spec/rudderstack-catalog`, then `rudder-cli apply -l spec/rudderstack-catalog`, and connect the tracking plan to your source.
2. **Fix a cost column that is already an integer** (`total_cost_usd`, `cost_usd` on `ai_llm_response_received`, and `classifier_cost_usd` on `ai_interaction_classified`), then let RudderStack pick up the schema change (it caches the warehouse schema for up to 12 hours). Costs already loaded into it lost their decimals; replay them from the source if you need them.

| Warehouse                       | Fix                                                                                                                                    |
| ------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------- |
| PostgreSQL                      | `ALTER TABLE ai_response_received ALTER COLUMN total_cost_usd TYPE double precision;`                                                  |
| BigQuery                        | `ALTER TABLE ai_response_received ALTER COLUMN total_cost_usd SET DATA TYPE NUMERIC;`                                                  |
| ClickHouse                      | `ALTER TABLE ai_response_received MODIFY COLUMN total_cost_usd Nullable(Float64);`                                                     |
| Snowflake, Redshift, Databricks | Types cannot change in place: add a `double precision` / `DOUBLE` column, copy the values, drop the old column and rename the new one. |

## API reference

Public names per entry point. Names marked deprecated in the type declarations are internal and will be removed in 1.0.

| Entry point                             | Exports                                                                                                                                                                                                                                                                                                                                         |
| --------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `@rudderstack/ai`                       | `configure`, `aiInteraction`, `startInteraction`, `Interaction`, `aiContext`, `currentContext`, `currentInteraction`, `aiTask`, `flush`, `trackAction`, `trackScore`, `registerPrice`, `registerPrices`, `clearPrices`, `estimateCost`, `errorTypeForError`, `statusForError`, `LIBRARY_NAME`, `SPEC_VERSION`, `SYSTEM_ANONYMOUS_ID`, `VERSION` |
| `@rudderstack/ai/openai`                | `wrapOpenAI`                                                                                                                                                                                                                                                                                                                                    |
| `@rudderstack/ai/anthropic`             | `wrapAnthropic`                                                                                                                                                                                                                                                                                                                                 |
| `@rudderstack/ai/bedrock`               | `wrapBedrock`                                                                                                                                                                                                                                                                                                                                   |
| `@rudderstack/ai/google-genai` | `wrapGoogleGenAI` |
| `@rudderstack/ai/vercel-ai-sdk`         | `rudderstackMiddleware`                                                                                                                                                                                                                                                                                                                         |
| `@rudderstack/ai/langchain`             | `RudderStackCallbackHandler`                                                                                                                                                                                                                                                                                                                    |
| `@rudderstack/ai/openai-agents` | `trackedRun`, `trackedRunStreamed`, `registerOpenAIAgentsTracing`, `RudderStackAgentsTraceProcessor`, `rudderStackMcpToolMeta` |
| `@rudderstack/ai/claude-agent-sdk`      | `trackedQuery`, `trackMessages`, `recordClaudeResult`, `usageSnapshot`                                                                                                                                                                                                                                                                          |
| `@rudderstack/ai/mcp` | `wrapMcpServer`, `trackMcpEventSubscription`, `wrapMcpEventSender` |
| `@rudderstack/ai/middleware`            | `aiContextMiddleware`, `withAiContext`                                                                                                                                                                                                                                                                                                          |
| `@rudderstack/ai/tracing`               | `registerTracing`, `createSpanProcessor`, `RudderStackSpanExporter`, `isAiSpan`, `defaultIdentity`, `CONTENT_ATTRIBUTE_KEYS`, `CONTENT_ATTRIBUTE_PREFIXES`, `CONTENT_EVENT_NAMES`, `CONTENT_EVENT_NAME_PATTERN`                                                                                                                                 |
| `@rudderstack/ai/tracing/vercel-ai-sdk` | `registerVercelAISDKTracing`, `createVercelAISDKSpanProcessor`, `RudderStackVercelAISDKExporter`                                                                                                                                                                                                                                                |

`Interaction` members for application code: `id`, `run(fn)`, `end(options)`, `bind(stream)`, `setIntent`, `setOutcome`, `setTraceId`, `recordCall`, `recordToolCall`, `recordToolResult`.
