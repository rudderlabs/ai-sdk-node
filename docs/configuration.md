# Configuration

```ts
import { configure, registerPrice } from '@rudderstack/ai';

configure({
  analytics, // default RudderStack client
  prices: { 'gpt-4.1-mini': { inputPerMtok: 0.4, outputPerMtok: 1.6, cachedInputPerMtok: 0.1 } },
  captureContent: false, // true: send all agent and user text; or per kind, see Content capture
  emitSpans: false, // true: wrapper chat spans and the manual span() helper
  emitLlmCalls: false, // true: also send one ai_llm_response_received per model call
  emitTaskStarted: false, // true: also send ai_task_started when an aiTask run starts
  toolBreakdown: false, // true: add tool_breakdown (calls, failures, duration per tool) to the answer
  identityFromCookies: true, // false: ignore the browser SDK's cookies
  redact: true, // mask emails, phones, cards, IPs and keys in captured text; a function adds your own; false: off
  azureDeploymentModels: { 'support-prod': 'gpt-4o' }, // Azure OpenAI deployment -> base model, for pricing
  serverFeedback: true, // false: trackAction sends nothing (the browser sends its own ai_user_action)
  onError: (error, { kind, where }) => logger.warn({ kind, where }, 'rudderstack-ai'), // default: one console warning per kind
  sampleRates: { ai_llm_response_received: 0.1, mcp_tool_called: 0.05 }, // keep 10% and 5% of interactions' events
});
```

| Option                  | Default               | Meaning                                                                                                                                                                                                                                                                                                                                                                                                           |
| ----------------------- | --------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `analytics`             | none                  | Default RudderStack client. Anything with `track(message)` works; `null` clears it.                                                                                                                                                                                                                                                                                                                               |
| `prices`                | none                  | Model prices in USD per million tokens, keyed by model name (see [Cost](#cost)). Merged into the registered prices; `clearPrices()` empties the table.                                                                                                                                                                                                                                                            |
| `azureDeploymentModels` | none                  | Azure OpenAI deployment name to base model, used only to price calls with provider `azure.ai.openai` (see [Cloud model IDs](#cloud-model-ids)); events keep the deployment name. Replaces the previous mapping; `{}` or `undefined` clears it. Names and models are matched case-insensitively. A non-string or empty name or model throws a `TypeError` and changes nothing. `clearPrices()` leaves it in place. |
| `credits`               | none                  | Prices each successful call in your own credits (see [Credits](#credits)).                                                                                                                                                                                                                                                                                                                                        |
| `captureContent`        | `false`               | Send agent and user text: `true` for every kind, or an object per kind (see [Content capture](privacy.md#capture-policy)). Per interaction: `aiInteraction({ captureContent })`.                                                                                                                                                                                                                                           |
| `emitLlmCalls`          | `false`               | Also emit `ai_llm_response_received` for every model call.                                                                                                                                                                                                                                                                                                                                                        |
| `emitSpans`             | `false`               | Emit one `ai_otel_span` per provider wrapper request and manual `span()` operation, independently of `emitLlmCalls`. Span content follows `captureContent`, including when product call events are off. Spans bypass product-event sampling. See [Tracing](tracing.md#sdk-wrapper-and-manual-spans).                                                                                                              |
| `emitTaskStarted`       | `false`               | Also emit [`ai_task_started`](events.md#ai_task_started) when an `aiTask` run starts (not when it resumes).                                                                                                                                                                                                                                                                                                       |
| `toolBreakdown`         | `false`               | Add [`tool_breakdown`](events.md#tool-breakdown) to `ai_response_received`. Per interaction: `aiInteraction({ toolBreakdown })`, `aiTask`.                                                                                                                                                                                                                                                                        |
| `identityFromCookies`   | `true`                | Read `anonymousId`, `context.sessionId` and a fallback `userId` from the RudderStack JavaScript SDK cookies of a `request` or `cookies` input. Per interaction: `aiInteraction({ identityFromCookies })`.                                                                                                                                                                                                         |
| `redact`                | `true`                | [Masking](privacy.md) of captured text: built-in patterns, plus your `(text) => string` hook when you pass one. `false` turns it off. Anything else throws a `TypeError`.                                                                                                                                                                                                                               |
| `eventRules`            | none                  | [Declared tool events](events.md#declared-tool-events): `{ tools: { toolName: 'event_name' \| { event, properties, when } } }`.                                                                                                                                                                                                                                                                                   |
| `classifier`            | none                  | [Intent classification](events.md#ai_interaction_classified) with your own model client, `{ client, model, intents, outcomes?, intentSummary?, timeoutMs? }`, or your own function, `{ classify, intents?, outcomes?, timeoutMs? }`. Invalid options log a warning and leave classification off; `null` turns it off.                                                                                             |
| `evaluator`             | none                  | [Production evaluation](events.md#ai_interaction_scored): `(turn) => score \| score[] \| undefined` (sync or async), run after each successful answer; each score is sent as `ai_interaction_scored`. A non-function throws a `TypeError`; `null` turns it off.                                                                                                                                                   |
| `serverFeedback`        | `true`                | Send `ai_user_action` from `trackAction`. `false` when the browser sends its own copies (`source: "client"`) and you want no server copy.                                                                                                                                                                                                                                                                         |
| `onError`               | none                  | `(error, { kind, where }) => void`: told about every failure the SDK contained (see [Errors](#errors)). Called at most once per kind per minute; a hook that throws is ignored. A non-function throws a `TypeError`; `null` restores the default warnings.                                                                                                                                                        |
| `limits`                | see [Limits](#limits) | Memory limits, merged into the current ones; `null` restores the defaults. Each must be a positive integer, else a `TypeError`.                                                                                                                                                                                                                                                                                   |
| `flushOnExit`           | `true`                | When the event loop empties (`beforeExit`) and events were sent since the last flush, flush for at most 2 s first. No signal handlers: call `shutdown()` from your own SIGTERM handler.                                                                                                                                                                                                                           |
| `sampleRates`           | none                  | Share of each event to send, by event name, from 0 to 1 (see [Sampling](#sampling)). Replaces the previous rates; `null` clears them. A rate outside 0 to 1, or an empty event name, throws a `TypeError` and changes nothing.                                                                                                                                                                                    |

`configure` changes only the keys you pass. Invalid `eventRules`, `evaluator`, `azureDeploymentModels` or `redact` throw before anything changes. Settings live on `globalThis`, so the ESM and CommonJS builds loaded in one process share them.

**Which client is used:** `aiInteraction({ analytics })` or `aiContext({ analytics })`, then the client passed to the integration (`wrapOpenAI(client, { analytics })`, `rudderstackMiddleware({ analytics })`, `new RudderStackCallbackHandler({ analytics })`, `trackedQuery(params, { analytics })`), then `configure({ analytics })`.

**Serverless and scripts:** call `await flush()` from `@rudderstack/ai` before the process or handler exits. It waits for pending classifications and evaluations, then sends everything queued in every RudderStack client the SDK has used (the configured one and those given to interactions, contexts, integrations and tracing) until their queues are empty, calling the client's `flush()` again while events remain (older clients send one batch per call). All of it shares one deadline, `flush({ timeoutMs })`, default 10 seconds. It resolves to `false` when time ran out (reported as `flush_timeout`; the client keeps sending in the background), and never throws. Because it drains your client's queue, your own `client.flush()` afterwards has nothing left to fail on: when your client's flush fails, the SDK passes your client's error, unchanged, to `onError` as `flush_failed` (from `flush()`, `shutdown()`, `aiTask` and tracing `forceFlush()`, including an error that arrives after the deadline), so handle flush errors there. `flush()` and `shutdown()` then resolve `false`; `aiTask` keeps its own result and `forceFlush()` resolves `undefined`. `shutdown({ timeoutMs })` first ends every open interaction as `incomplete` with `end_reason: shutdown`; it never closes your client. A top-level `aiTask` flushes for you, waiting at most 2 seconds for its classification and flush together (`flush: { timeoutMs }` changes it; running out is reported as `flush_timeout`); a task that chains to the interaction it runs in (a sub-agent) does not, so it never waits on the network before returning (pass `flush: true` to change that).

**No client:** events with no RudderStack client anywhere are dropped, with one warning per process; so is a failing client's first `track()` error. Both warnings come back after `configure({ analytics })`.

## Content capture

See [Privacy](privacy.md#capture-policy).

## Privacy and masking

See [Privacy](privacy.md#custom-properties).

## Sampling

`sampleRates` cuts the volume of high-frequency events, such as `ai_llm_response_received` and `mcp_tool_called`, at the source:

```ts
configure({ sampleRates: { ai_llm_response_received: 0.1, mcp_tool_called: 0.05 } });
```

- **What is kept.** An event with a rate below 1 is sent for that share of interactions. The draw is a hash of `interaction_id` (the same in the Node.js, Python and Go SDKs), so every sampled event of one interaction is kept or dropped together, and an interaction kept at a lower rate is also kept at every higher one. An event without an `interaction_id` (`mcp_client_seen` or an account-wide `ai_limit_reached`) is drawn at random.
- **The stamp.** A kept event carries `sample_rate` (`0.1`); weight each row by `1 / sample_rate` to estimate totals. Events without a rate below 1 carry none.
- **The default.** Events you do not list are all sent. Leave `ai_response_received` out: cost totals, answer counts and the client/server gap need every answer, and its `llm_call_count`, `tool_call_count` and token totals still count the calls whose own events were sampled out. You can list it; then every metric built on it is an estimate.
- **Scope.** It applies to the events the SDK sends through `track` (product, declared tool and MCP events). `ai_otel_span` events from [tracing](tracing.md) follow your OpenTelemetry sampler and the exporter's `filter`.

Sampling runs before the event reaches your RudderStack client, so it works with any client version. A `beforeEnqueue` hook on the client (where your RudderStack SDK version has one) still sees every event the SDK sends, `sample_rate` included, and stays the place for app-wide drop and edit rules. A hook that drops some of the sampled events itself makes `sample_rate` overstate what arrived: sample in `sampleRates`, not in the hook.

## Limits

The SDK keeps bounded memory however long the process runs. Each limit is set with `configure({ limits: { ... } })`; reaching one is reported as `limit_reached` ([Errors](#errors)).

| Limit                    | Default              | At the limit                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                               |
| ------------------------ | -------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `maxOpenInteractions`    | `10000`              | New interactions run untracked: your code runs as usual, they send nothing. Open ones keep their data. Paused runs count toward the cap until they end; resuming one always succeeds.                                                                                                                                                                                                                                                                                                                                                                                      |
| `interactionTtlMs`       | `3600000` (one hour) | An interaction open longer than this (never ended) is sent as `response_status: incomplete` with `end_reason: ttl_expired`, checked as interactions start and end (no timer).                                                                                                                                                                                                                                                                                                                                                                                              |
| `maxCallsPerInteraction` | `1000`               | Model calls and tool calls past it still count in the totals, `usage_breakdown` and `tool_breakdown`, but tool outcomes and declared tool events are dropped, even if the outcome came with the call or a later outcome in the same segment matches a retained ID. A tool call past it with an ID and no outcome is still kept, up to as many again, in case a pause waits on it: when carried through a pause, its later outcome matches, it counts once in the segment that runs it, and it can send its declared event, so at most twice that many tool calls are kept. |
| `maxMapEntries`          | `10000`              | Each integration map (MCP servers, sessions, scopes and argument hashes per server; OpenAI Agents spans and traces; Claude Agent SDK prompts and result bookkeeping; RudderStack clients for `flush()`) drops its oldest entries.                                                                                                                                                                                                                                                                                                                                          |

## Errors

`classifyError(error: unknown): ErrorType` (root export) classifies errors as the SDK's interaction error handling does. HTTP 429 and quota codes are `rate_limit`; 408/504 and timeout errors are `timeout`; rejected context windows (including response-body messages) are `context_limit`; provider failures with HTTP status, provider error code or provider SDK class are `api_error`; ordinary application failures are `app_error`. Authentication, invalid requests, connection errors, cancellation and framework caps keep their specific types. Retry/cause chains preserve the underlying provider type, including types already recorded by an adapter, inspecting up to 100 errors per chain. Shared cases: [classify-errors-v0.1.json](../spec/fixtures/classify-errors-v0.1.json).

Tracking never throws into your code: an SDK failure inside a wrapper, handler, stream or `end()` is contained, the provider's result or error reaches you unchanged, and when your own code failed your error is the one rethrown. Bad input (a non-string `model` in `recordCall`, a `surface` that cannot be serialized) drops that field, not the event.

Each contained failure is reported once per kind as a `console.warn` naming the step and the error's type, never its message. Pass `configure({ onError })` to route them to your own logger instead: it gets the error object and `{ kind, where }`, at most once per kind per minute.

`pause()` called from the same interaction's SDK callback returns `undefined` and reports `pause_refused` with `reason: in_callback` to `onError` (one warning without it). This includes credits/retries, analytics track, redactors, content getters/serializers, and event rules. The interaction is unchanged and credits are kept; pause never throws. `onError`, application/task code, and callbacks for other interactions may pause normally. The shared pricing-wait bound is 5 s (`pricing_in_flight` on expiry); Node's synchronous pricing cannot reach that path.

| `kind`              | Meaning                                                                                                                                    |
| ------------------- | ------------------------------------------------------------------------------------------------------------------------------------------ |
| `internal`          | An SDK step failed (a bug, or a value it could not handle); tracking goes on                                                               |
| `user_callback`     | Your `redact`, `classifier`, `evaluator`, `eventRules` or `onUsageSnapshot` function threw or timed out                                    |
| `credits_unstable`  | Pricing changed during all three credits attempts; the call has no credits.                                                             |
| `pause_refused`     | Pause left the interaction unchanged. `reason` (`Reason` in Go) is `in_callback` or `pricing_in_flight`; pricing waits are bounded at 5 s. |
| `limit_reached`     | A memory limit refused or dropped data                                                                                                     |
| `redaction_timeout` | Shared with the other AI SDKs; never reported here, as masking in Node.js cannot time out (input is capped instead)                        |
| `flush_timeout`     | A flush or shutdown gave up waiting                                                                                                        |
| `flush_failed`      | Your RudderStack client's own `flush()` failed; the error passed is your client's, unchanged                                               |
| `client_outdated`   | The RudderStack client is older than the SDK supports                                                                                      |

## Debug logging

Set the environment variable `RUDDERSTACK_AI_DEBUG` to any non-empty value (`RUDDERSTACK_AI_DEBUG=1`) to log what tracking drops, skips or ignores with `console.debug`, prefixed `[rudderstack-ai]`. It is read on every log call, so it can be turned on in a running process. Errors are logged by type only (`TypeError`), never their message, event payloads or captured text, since they can hold credentials or personal data.

Debug output can name spans and tools and repeat messages the SDK itself wrote, so text your code puts into a span name, or into an SDK error it changes and rethrows, can appear there.

Warnings (a dropped event, an invalid option, a flush timeout) go to `console.warn` with the same prefix whether or not the variable is set; contained failures go to `onError` instead when you configure one ([Errors](#errors)). Process-wide ones (no client, a failing client, a flush timeout, a classifier failure, an invalid value) are logged once per process, with repeats at debug level; a full classification queue warns at most once a minute; per-call ones, such as a dropped `trackAction`, each time.

## Interaction options

`aiInteraction(options, fn)` and `startInteraction(options)` take these; every one is optional.

| Option                | Default                            | Meaning                                                                                                                            |
| --------------------- | ---------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------- |
| `userId`              | from `aiContext`, then cookies     | Your user ID.                                                                                                                      |
| `anonymousId`         | from `aiContext`, then cookies     | Anonymous ID when there is no user ID. With neither, events go out as `anonymousId: "ai_system"` (`SYSTEM_ANONYMOUS_ID`).          |
| `conversationId`      | from `aiContext`, else a UUID v4   | Thread or chat ID.                                                                                                                 |
| `interactionId`       | a UUID v4                          | Your own interaction ID.                                                                                                           |
| `feature`             | from `aiContext`                   | The AI feature, for example `support_bot`.                                                                                         |
| `surface`             | from `aiContext`                   | Where the user met the AI ([values](events.md#events)); an invalid value is dropped with a warning.                                |
| `intent`              | none                               | What the user wants, when known up front (also `interaction.setIntent()`).                                                         |
| `traceId`             | none                               | Sent as `trace_id` (also `interaction.setTraceId()`); see [trace_id](events.md#ai_response_received).                              |
| `trigger`             | `user`                             | `user` or `system`.                                                                                                                |
| `accountId`           | from `aiContext`                   | Customer, workspace or tenant (`account_id`).                                                                                      |
| `onBehalfOf`          | from `aiContext`                   | The human the work is for (`on_behalf_of`), not the actor.                                                                         |
| `triggerSource`       | none                               | Why the run started (`trigger_source`).                                                                                            |
| `triggerEventId`      | none                               | The update that started the run (`trigger_event_id`), for example an MCP Events `event_id`.                                        |
| `taskName`            | none                               | The job being run (`task_name`).                                                                                                   |
| `parentInteractionId` | none                               | The interaction that started this one (`parent_interaction_id`).                                                                   |
| `agentVersion`        | from `aiContext`                   | The agent or feature release that answers (`agent_version`).                                                                       |
| `variant`             | from `aiContext`                   | Experiment arm or rollout variant (`variant`).                                                                                     |
| `analytics`           | see [which client](#configuration) | RudderStack client for this interaction.                                                                                           |
| `captureContent`      | `configure`                        | Overrides `captureContent`.                                                                                                        |
| `toolBreakdown`       | `configure`                        | Overrides `toolBreakdown`.                                                                                                         |
| `classify`            | on for `user`, off for `system`    | Classify this interaction when a classifier is configured.                                                                         |
| `identityFromCookies` | `configure`                        | Overrides `identityFromCookies`.                                                                                                   |
| `context`             | from `aiContext`                   | Extra message context merged into every event.                                                                                     |
| `request`             | from `aiContext`                   | Incoming request whose RudderStack cookies supply `anonymousId`, `context.sessionId` and a fallback `userId`. Explicit values win. |
| `cookies`             | from `aiContext`                   | The same cookies as a `Cookie` header or a name-to-value map; wins over `request`.                                                 |
| `inputMethod`         | none                               | `input_method` on the prompt event (`text`, `voice`, `button`).                                                                    |
| `promptText`          | none                               | The prompt: sent as `prompt_text` only with content capture on; given to a classifier or evaluator.                                |
| `attachmentCount`     | none                               | `attachment_count`.                                                                                                                |
| `attachmentTypes`     | none                               | `attachment_types`: `image`, `audio`, `video`, `pdf`, else `file`.                                                                 |
| `emitPrompt`          | `true` for `user`                  | Send `ai_user_prompt_created`.                                                                                                     |

`resume` (a `PausedInteraction` snapshot from `interaction.pause()`) continues that paused run instead of starting one: see [Pauses and resumes](#pauses-and-resumes).

`interaction.end()` (manual control) takes `status`, `errorType`, `pauseReason` (with `status: 'paused'`, default `other`), `blockReason` (with `status: 'blocked'`: `guardrail`, `policy`, `unsupported`, `skipped` or `other`, the default), `clientDisconnected`, `responseText` (sent as `response_text` only with content capture on) and `extraProperties` (custom properties for `ai_response_received`; SDK-owned names are ignored, including camelCase, PascalCase, hyphenated and space-separated variants).

`noteOutcome('error', 'app_error')` and `end({ status: 'error', errorType: 'app_error' })` preserve the current provider failure's status and error type (for example `timeout` or `rate_limit`). A later successful call clears that classification. Specific app error types and non-error statuses still override it. `interaction.acceptOutput()` stops the latest call's output-token cap (`length` / `max_tokens`) from counting as that provider failure.

Custom content names such as `promptText`, `PromptText` and `prompt-text` follow the same capture rule as `prompt_text`; warnings name the original key once. Unrelated metadata such as `promptLength` and `cardKinds` is kept.

**`aiContext(values, fn)`** runs `fn` with request-wide defaults: `userId`, `anonymousId`, `conversationId`, `feature`, `accountId`, `onBehalfOf`, `surface`, `agentVersion`, `variant`, `analytics`, `context`, `request` and `cookies` (only the RudderStack cookies are kept). Nested contexts inherit what they do not set; `undefined`, `null` and `''` inherit too. `currentContext()` returns the active values, `currentInteraction()` the active interaction.

**`aiTask(taskName, options, fn)`** runs `fn` as one system-triggered interaction (`trigger: system`, no prompt event, not classified unless `classify: true`). It takes the interaction options except `taskName`, `trigger`, `request`, `cookies`, `identityFromCookies` and the prompt options, plus:

- `parentInteractionId`: defaults to the interaction it runs in, whose `conversation_id` it also keeps (and `trigger_source` becomes `agent` unless set); `null` opts out.
- `flush`: flush the RudderStack client when the task ends (after its classification). Default `true`, except for a task that chains to the interaction it runs in.

The task never inherits `userId`, `anonymousId`, `conversationId` or cookies from an enclosing context: put the person the work is for in `onBehalfOf`. Errors from `fn` fail the answer and are rethrown unchanged.

## Pauses and resumes

A run that waits for something outside it (an approval, a person's answer) pauses: `interaction.pause()` sends `ai_response_received` with `response_status: paused`, `pause_reason` and that segment's totals, and the next segment's totals start from zero. The run's final `ai_response_received` adds `pause_count` and `total_paused_ms`. Every event keeps the same `interaction_id`.

```ts
await aiTask(
  'refund-approval',
  { triggerSource: 'queue', resume: await db.loadRun(job.id) },
  async (task) => {
    await anthropic.messages.create(params);
    if (needsApproval) await db.saveRun(job.id, task.pause({ reason: 'approval' })); // JSON
  },
);
```

- `end({ status: 'paused', pauseReason: 'approval' })` also pauses and returns the emitted properties. Final ends are idempotent.
- In process, `interaction.resume()` continues the run; a model or tool call recorded while paused resumes it too.
- Across processes (a worker restart, a wait of days), store the `PausedInteraction` that `pause()` returns (plain JSON, keys as the event properties) with your own run state, and pass it as the `resume` option of `aiTask`, `aiInteraction` or `startInteraction`. Its IDs, identity, background fields, intent and trace ID win over the other options; no prompt event or `ai_task_started` is sent; the time until the resume counts as paused, by the wall clock. Nothing else is kept: calls before the pause are already sent, except tool calls the pause waits on.
- A tool call the pause waits on, such as one awaiting approval, counts in the segment that runs it. It waits when it has a tool-call ID, no outcome yet, and its agent made no model call after it (a tool without its own `agentName` belongs to the agent of the model call recorded before it). The paused answer leaves it out of `tool_call_count` and `tool_breakdown` and sends no declared tool event for it. When its execution or `recordToolResult()` is recorded after the resume, it counts once with its real outcome and its declared event is sent once; still unresolved at the final end, it counts there as `unknown`. A run that never resumes, or that ends while still paused, never counts it. Two costs: after a JSON restore, `eventRules` `when` and `properties` see the tool's arguments only if the execution record repeats them, because snapshots carry no arguments or results; and an app that only uses provider wrappers (it never records tool results) and pauses after tools ran but before the next model call sees those tools counted only in the resumed answer, or never if the run is not resumed.
- `aiInteraction` and `aiTask` leave a paused run paused when `fn` returns (a thrown error still ends it). A paused run is not open: `limits.interactionTtlMs` and `shutdown()` never end it, and an abandoned one ends with its last `paused` event.
- `pause({ reason, responseText, extraProperties })`: `reason` defaults to `other`; `responseText` is sent as `response_text` only with content capture on. Pausing again before a resume sends nothing and returns the same snapshot; after the end it returns `undefined`. `interaction.paused` says whether it is paused.
- `end()` while paused ends the run: the wait counts as paused time, and the final segment has no calls. A tool call the pause still waits on never ran, so it is not counted and sends no event; one whose outcome was recorded while paused counts in the final segment.
- A call counted before a pause and reported again after the resume (a manual `recordCall`, a late span) is deduplicated only when both reports carry the same response ID; otherwise it counts again, so counting is not exactly-once across a pause.
- Known limit: a span that starts while its interaction ID is ambiguous across live tenants, or unresolved, is dropped from product events; it is never resolved again at completion and never reaches another tenant.
- Known limit: a detached span (no interaction in its context) that names an interaction ID reused across tenants can reach the wrong tenant when an older copy of the SDK, loaded first in the same process, created both tenants' interactions. Give each tenant its own interaction IDs, or start such spans from the interaction's context.

Snapshot outcome hints prefer canonical keys even when their value is null; legacy aliases are read only if the canonical key is absent.

## Cost

No prices ship with the package: list prices change and many customers negotiate their own.

1. **Provider or gateway-reported cost** wins: OpenRouter `usage.cost`, Vercel AI Gateway `providerMetadata.gateway.cost`, LiteLLM proxy `x-litellm-response-cost`, and framework totals such as the Claude Agent SDK's.
2. Otherwise **your prices**: `registerPrice(model, { inputPerMtok, outputPerMtok, cachedInputPerMtok?, cacheWritePerMtok?, cacheWrite1hPerMtok?, provider?, tierMultipliers?, longContext?, serverToolPerCall? })`, `registerPrices({...})` or `configure({ prices })`, which all add to the same table (`clearPrices()` resets it). A registered name prices that exact model, the same model with a version suffix, or a vendor-prefixed served name (`gpt-4o` prices `gpt-4o-2024-08-06` and `openai/gpt-4o`). It never prices another model of the family: `gpt-4o` does not price `openai/gpt-4o-mini`, so register each model you use. The longest matching name wins; a price with `provider` only matches that provider and beats a generic price for the same model, whatever the registration order. Cache reads and writes fall back to the input price; Anthropic 1-hour cache writes use `cacheWrite1hPerMtok`, falling back to `cacheWritePerMtok`. Costs are rounded half-up to 8 decimals.
   - `tierMultipliers`: token-cost multiplier per [service tier](events.md#cost-detail), e.g. `{ batch: 0.5, flex: 0.5, fast: 2 }`; a tier without one costs 1×.
   - `longContext`: `{ thresholdTokens, inputPerMtok, outputPerMtok, cachedInputPerMtok?, cacheWritePerMtok?, cacheWrite1hPerMtok? }`. A call with more input tokens than `thresholdTokens` prices every token at these rates (cache rates fall back to its `inputPerMtok`); the tier multiplier still applies.
   - `serverToolPerCall`: USD per provider-hosted tool call by kind, e.g. `{ web_search: 0.01 }`, sent as `server_tool_cost_usd` and added to `cost_usd`. When a call used a kind without a fee, no fee is added.
   - `estimateCost(provider, model, input, output, cached?, cacheWrite?, cacheWrite1h?, { serviceTier?, serverToolCalls? })` prices one call the same way.
3. Otherwise **tokens only**: no `cost_usd`.

### Credits

`configure({ credits: (call) => credits })` prices each successful call in your own credits, beside USD. `call` has `provider`, `model`, `inputTokens`, `outputTokens`, `reasoningTokens`, `cachedInputTokens`, `cacheWriteTokens`, `serviceTier`, `costUsd` (when priced), `callCount`, `agentName`, `callPurpose`, `fallbackUsed` and `byok`; return a number >= 0, or `undefined` when the call has no credit price. Credits are sent as `credits` on `ai_llm_response_received` and `usage_breakdown` entries, and as `total_credits` on the answer, only when every successful call has credits (return `0` for a free call). Credits passed to `recordCall({ credits })` win over the hook. The hook is never asked about failed calls or calls with unknown usage; a cancelled call has no credits. A hook that throws or returns anything else leaves the call without credits (reported as `user_callback`, see [Errors](#errors)). `null` turns it off.

The credits hook must be side-effect free and idempotent: it can run more than once for one call if usage or pricing metadata changes while it runs, through re-entrant enrichment inside the hook or concurrent enrichment from another thread/goroutine. After 3 attempts, continued changes omit the call's credits and report `credits_unstable` through the error hook (with `where: credits`), distinct from a throwing hook's `user_callback`.

```ts
configure({ credits: (call) => (call.costUsd === undefined ? undefined : call.costUsd * 1000) });
```

### Cloud model IDs

- Provider `aws.bedrock`: the model ID is tried as is, then without an inference-profile prefix (`us.`, `us-gov.`, `eu.`, `apac.`, `jp.`, `au.`, `in.`, `global.`), then without the vendor prefix (`anthropic.`, `amazon.`, `meta.`, ...). `global.anthropic.claude-sonnet-4-5-20250929-v1:0` is priced by `claude-sonnet-4-5`, `amazon.nova-pro-v1:0` by `nova-pro`; on equal names the literal ID wins. Prefixes are dropped only from the start, and only for `aws.bedrock`.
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

### Cloud model IDs and pricing

Claude models use the same family name in `primary_model`, `usage_breakdown.model` and per-call events across adapters: `global.anthropic.claude-haiku-4-5-20251001-v1:0` and `claude-haiku-4-5@20251001` become `claude-haiku-4-5`. Pricing and credits use each deployed ID with its own usage, even when a Claude Agent SDK usage alias covers several deployed IDs; returned provider messages keep those IDs. OpenAI and Gemini names keep their existing forms.

No prices ship with the package. A registered name prices that exact model or the model plus a version suffix (`-2024-08-06`, `-20251001`, `-0613`, `-v2`, `:0`, `@20241022`, `-latest`), never another model of the family (`gpt-4o` does not price `gpt-4o-mini`); a router's vendor-prefixed name (`openai/gpt-4o`) matches the bare name on any provider. Register the base model once; cloud model IDs find it:

- Amazon Bedrock (provider `aws.bedrock`, from `wrapBedrock` or `wrapAnthropic(client, { provider: 'aws.bedrock' })`): `anthropic.claude-sonnet-4-5-20250929-v1:0`, inference profiles `us.`, `us-gov.`, `eu.`, `apac.`, `jp.`, `au.`, `in.` and `global.` in front of it, and other vendors (`amazon.nova-pro-v1:0` → `nova-pro`). The profile, then the vendor prefix, is dropped; a price registered for the full ID still wins.
- Vertex AI: `claude-sonnet-4-5@20250929` → `claude-sonnet-4-5` (an `@revision` is a version suffix).
- Gemini: the Gemini API (`gcp.gemini`) and Vertex AI (`gcp.vertex_ai`) are priced separately, so register each provider you call. `google` and `google.vertex` are accepted aliases: a price for `google` prices `gcp.gemini` calls, one for `google.vertex` prices `gcp.vertex_ai` calls. A price with no provider prices every provider.
- Azure OpenAI deployment names are your own, so map them explicitly. Calls keep the deployment name; only the price lookup uses the base model.

```ts
const openai = wrapOpenAI(new AzureOpenAI({ deployment: 'support-prod' }), {
  provider: 'azure.ai.openai',
});
configure({ azureDeploymentModels: { 'support-prod': 'gpt-4o' } });
```

Never guessed: an Azure deployment without a mapping, a Bedrock profile or `vendor.` prefix on any provider but `aws.bedrock`, and another model of the family (`anthropic.claude-sonnet-4-5-mini-v1:0` is not `claude-sonnet-4-5`). On equal names, a price for the call's provider beats one for its alias, which beats one with no provider. Tier multipliers, long-context rates and server-tool fees: [Cost](configuration.md#cost).

## API reference

Public names per entry point. Names marked deprecated in the type declarations are internal and will be removed in 1.0.

| Entry point                             | Exports                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 |
| --------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `@rudderstack/ai`                       | `configure`, `aiInteraction`, `startInteraction`, `Interaction`, `PausedInteraction`, `PauseOptions`, `aiContext`, `currentContext`, `currentInteraction`, `aiTask`, `flush`, `shutdown`, `RudderStackAiError`, `trackAction`, `trackScore`, `trackClassification`, `trackLimitReached`, `registerPrice`, `registerPrices`, `clearPrices`, `estimateCost`, `classifyError`, `errorTypeForError`, `statusForError`, `maskText`, `span`, `LIBRARY_NAME`, `SPEC_VERSION`, `SYSTEM_ANONYMOUS_ID`, `VERSION` |
| `@rudderstack/ai/openai`                | `wrapOpenAI`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                            |
| `@rudderstack/ai/anthropic`             | `wrapAnthropic`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         |
| `@rudderstack/ai/bedrock`               | `wrapBedrock`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                           |
| `@rudderstack/ai/google-adk`            | `RudderStackAdkPlugin`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  |
| `@rudderstack/ai/mastra`                | `RudderStackExporter`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| `@rudderstack/ai/google-genai`          | `wrapGoogleGenAI`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                       |
| `@rudderstack/ai/vercel-ai-sdk`         | `rudderstackMiddleware`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 |
| `@rudderstack/ai/langchain`             | `RudderStackCallbackHandler`                                                                                                                                                                                                                                                                                                                                                                                                                                                                            |
| `@rudderstack/ai/openai-agents`         | `trackedRun`, `trackedRunStreamed`, `registerOpenAIAgentsTracing`, `RudderStackAgentsTraceProcessor`, `rudderStackMcpToolMeta`                                                                                                                                                                                                                                                                                                                                                                          |
| `@rudderstack/ai/claude-agent-sdk`      | `trackedQuery`, `trackMessages` (options `onUsageSnapshot`, `requireInteraction`, `agentName`), `recordClaudeResult`, `usageSnapshot`                                                                                                                                                                                                                                                                                                                                                                   |
| `@rudderstack/ai/mcp`                   | `wrapMcpServer`, `trackMcpEventSubscription`, `wrapMcpEventSender`                                                                                                                                                                                                                                                                                                                                                                                                                                      |
| `@rudderstack/ai/middleware`            | `aiContextMiddleware`, `withAiContext`                                                                                                                                                                                                                                                                                                                                                                                                                                                                  |
| `@rudderstack/ai/tracing`               | `registerTracing`, `createSpanProcessor`, `RudderStackSpanExporter`, `isAiSpan`, `defaultIdentity`, `isContentAttribute`, `isContentEvent`, `IDENTITY_ATTRIBUTES`, `CONTENT_ATTRIBUTE_KEYS`, `CONTENT_ATTRIBUTE_PREFIXES`, `CONTENT_EVENT_NAMES`, `CONTENT_EVENT_NAME_PATTERN`, `ALWAYS_STRIPPED_ATTRIBUTE_PREFIXES`, `DEFAULT_EVENT_NAME`, `DEFAULT_MAX_EVENT_BYTES`, `SCHEMA_VERSION`, `SCOPED_CONTENT_ATTRIBUTE_KEYS`                                                                                |
| `@rudderstack/ai/tracing/vercel-ai-sdk` | `registerVercelAISDKTracing`, `createVercelAISDKSpanProcessor`, `RudderStackVercelAISDKExporter`                                                                                                                                                                                                                                                                                                                                                                                                        |

Each entry point also exports the TypeScript types of its options (`ConfigureOptions`, `StartInteractionOptions`, `TaskOptions`, `WrapOpenAIOptions`, ...). `@rudderstack/ai/package.json` is exported too.

`Interaction` members for application code: `id`, `conversationId`, `analytics`, `run(fn)`, `end(options)`, `pause(options)`, `resume()`, `bind(stream)`, `setIntent`, `setOutcome`, `setConfidence`, `setTraceId`, `recordCompaction`, `acceptOutput`, `emitPrompt` (with `emitPrompt: false`), `recordCall`, `recordToolCall`, `recordToolResult`. The identity and background options are readable as properties of the same name.

## Captured serializers

See [Privacy](privacy.md#captured-serializers).

## Identity and cookies

Every event needs `userId` or `anonymousId`. Pass them to `aiInteraction`, or set them once per request with `aiContext({ userId, accountId, ... }, fn)`; nested contexts inherit. Runs with neither use `anonymousId: 'ai_system'`.

### Request middleware

When the browser runs the RudderStack JavaScript SDK (v3), its cookies give server-side AI events the browser's `anonymousId` and session, so they join the same user journey. Add the middleware (no framework dependency):

```ts
import { aiContextMiddleware, withAiContext } from '@rudderstack/ai/middleware';

app.use(aiContextMiddleware()); // Express, Connect
export const POST = withAiContext(async (request: Request) => handle(request)); // Next.js App Router
serve({ fetch: withAiContext(app.fetch) }); // Hono, or any Fetch-style handler
```

Without middleware, pass `request` (an `IncomingMessage`, a Fetch `Request`, anything with a `cookie` header) or `cookies` (a raw `Cookie` header or a name-to-value map, for queues and WebSockets) to `aiInteraction`, `startInteraction` or `aiContext`.

| Cookie            | Becomes             | Rule                                                                        |
| ----------------- | ------------------- | --------------------------------------------------------------------------- |
| `rl_anonymous_id` | `anonymousId`       | Unless set explicitly                                                       |
| `rl_session`      | `context.sessionId` | Session ID only; none once the session has expired                          |
| `rl_user_id`      | `userId`            | Fallback only: an explicit or context `userId` or `anonymousId` always wins |

- **Precedence**: interaction options, then `aiContext` values, then cookies. A `context.sessionId` you set wins too.
- **`rl_user_id` after logout**: the cookie stays until the browser SDK's `reset()` runs. If you log users out server-side without calling `reset()`, the next person on that device is attributed to the previous user. Call `reset()` on logout, or pass `identityFromCookies: false` or an explicit `anonymousId` for signed-out requests.
- Only `rl_anonymous_id`, `rl_user_id` and `rl_session` are kept; unreadable cookies are skipped; legacy v1.1 (`RudderEncrypt:`) cookies are not supported. Opt out with `configure({ identityFromCookies: false })`.

Without middleware, pass `request` (an `IncomingMessage`, a Fetch `Request`, anything with a `cookie` header) or `cookies` (a raw `Cookie` header or a name-to-value map, for queues and WebSockets) to `aiInteraction`, `startInteraction` or `aiContext`.

| Cookie            | Becomes             | Rule                                                                        |
| ----------------- | ------------------- | --------------------------------------------------------------------------- |
| `rl_anonymous_id` | `anonymousId`       | Unless set explicitly                                                       |
| `rl_session`      | `context.sessionId` | Session ID only; none once the session has expired                          |
| `rl_user_id`      | `userId`            | Fallback only: an explicit or context `userId` or `anonymousId` always wins |

- **Precedence**: interaction options, then `aiContext` values, then cookies. A `context.sessionId` you set wins too.
- **`rl_user_id` after logout**: the cookie stays until the browser SDK's `reset()` runs. If you log users out server-side without calling `reset()`, the next person on that device is attributed to the previous user. Call `reset()` on logout, or pass `identityFromCookies: false` or an explicit `anonymousId` for signed-out requests.
- Only `rl_anonymous_id`, `rl_user_id` and `rl_session` are kept; unreadable cookies are skipped; legacy v1.1 (`RudderEncrypt:`) cookies are not supported. Opt out with `configure({ identityFromCookies: false })`.

## Background tasks

For LLM work with no user in front of it (a schedule, webhook, Slack mention, queue message or another agent) use `aiTask` instead of `aiInteraction`:

```ts
await aiContext({ accountId: job.workspaceId, onBehalfOf: job.createdBy }, () =>
  aiTask('alert-triage', { triggerSource: 'schedule' }, async () => {
    const verdict = await anthropic.messages.create({
      model: 'claude-haiku-4-5',
      max_tokens: 500,
      messages,
    });
    await aiTask('draft-status-update', {}, () => draftUpdate(verdict)); // a sub-agent, chained automatically
  }),
);
```

- **The system is the actor**: task events have no `userId` (`anonymousId: 'ai_system'`) and never inherit the person of an enclosing interaction, context, cookie or parent span. Put the customer in `accountId` and the human the work is for in `onBehalfOf`. Always set a stable, scoped `conversationId` for bots and jobs; using only the shared `ai_system` identity can merge unrelated traffic ([cookieless bot example](../examples/cookieless-bot)).
- **Chaining**: inside another interaction or task, `parent_interaction_id`, `conversation_id` and `trigger_source: agent` default from it. Pass `parentInteractionId` to link a run started elsewhere, or `null` for none.
- **Flush**: a top-level task flushes every client when it ends, so a cron script or Lambda can exit; a chained sub-agent does not (`flush: true` / `false` overrides).
- No prompt event, and no classification unless you pass `classify: true`.
- **Waiting for an approval or a person**: `task.pause({ reason: 'approval' })` sends a `paused` answer for the work so far and returns a JSON snapshot; pass it as `resume` to the `aiTask` that continues, in any process. The final answer carries `pause_count` and `total_paused_ms` ([Pauses and resumes](configuration.md#pauses-and-resumes), [example](../examples/approval-loop)).
- `configure({ emitTaskStarted: true })` also sends `ai_task_started` when a run starts, so runs in flight or abandoned show up.

`pause()` called from the same interaction's SDK callback returns `undefined` and reports `pause_refused` with `reason: in_callback` to `onError` (one warning without it). This includes credits/retries, analytics track, redactors, content getters/serializers, and event rules. The interaction is unchanged and credits are kept; pause never throws. `onError`, application/task code, and callbacks for other interactions may pause normally. The shared pricing-wait bound is 5 s (`pricing_in_flight` on expiry); Node's synchronous pricing cannot reach that path.

## Flush and shutdown

The RudderStack client batches in the background. Before a script, queue worker or serverless handler exits:

```ts
const done = await flush(); // false if it ran out of time (flush_timeout) or your client's flush failed (flush_failed)
```

`flush()` waits for pending classifications and evaluations, then sends everything queued in every RudderStack client the SDK has used (`configure()`'s and those given to interactions, contexts, wrappers, handlers and tracing) until their queues are empty, all within one `flush({ timeoutMs })` (default 10 s). A data plane that never answers cannot hang the handler. It never throws. Because it drains your client's queue, your own `client.flush()` afterwards has nothing left to fail on: when your client's flush fails, the SDK passes your client's error, unchanged, to `onError` as `flush_failed` (from `flush()`, `shutdown()`, `aiTask` and tracing `forceFlush()`, including an error that arrives after the deadline), so handle flush errors there. `flush()` and `shutdown()` then resolve `false`; `aiTask` keeps its own result and `forceFlush()` resolves `undefined` ([Errors](configuration.md#errors)). A top-level `aiTask` flushes for you, waiting at most 2 s (`aiTask(name, { flush: { timeoutMs } }, fn)` changes it, `flush: false` skips it).

- **Shutdown.** `shutdown({ timeoutMs })` stops queueing new classifications and evaluations, ends every open interaction as `response_status: incomplete` with `end_reason: shutdown`, then flushes. It never closes your RudderStack client. The SDK installs no signal handlers, so call it from yours: `process.once('SIGTERM', async () => { await shutdown(); process.exit(0); })`.
- **Process exit.** With `flushOnExit` (on by default), a process whose event loop empties (`beforeExit`) with events sent since the last flush flushes for at most 2 s first. `configure({ flushOnExit: false })` turns it off.
- **Serverless.** AWS Lambda: `await flush()` before returning. Vercel: `waitUntil(flush())`. Cloud Run and containers: `shutdown()` on SIGTERM.
- **Client.** Use `@rudderstack/rudder-sdk-node` 3.0.16 or later. Older versions slow down bursts of events (the SDK warns once, as `client_outdated`). For bursty servers, set `flushAt` to 100–200 so each request carries more events.

## Troubleshooting

| Symptom                                    | Cause and fix                                                                                                                                                                                |
| ------------------------------------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| No events, warning `no RudderStack client` | No client anywhere: call `configure({ analytics })`.                                                                                                                                         |
| Events missing from a Lambda or script     | The process exited before the client sent its batch: `await flush()`.                                                                                                                        |
| One answer split into many                 | Calls ran outside `aiInteraction`, a stream was read after it ended, or a LangChain handler is on the model constructor. Wrap each user turn; return or `bind` streams.                      |
| No `total_cost_usd`                        | The provider/gateway reported no cost and a model is not priced (see [Cost](configuration.md#cost)), a call failed or was cancelled, or a streamed OpenAI-compatible call had no usage. |
| No `ai_interaction_classified`             | No classifier, an interaction the SDK opened itself, an answer that failed, or a classifier error (logged once).                                                                             |
| Cost column is an integer in the warehouse | The first loaded value was `0`: see [warehouse column types](configuration.md#warehouse-column-types).                                                                                  |
| No `trace_id`                              | It is opt-in since 0.5.0: pass `traceId` / `setTraceId()`, or register the span processor with `linkTraceId: true`.                                                                          |
| Prompt event arrives late                  | It is held until the first model call starts, so it carries that call's integration; it keeps its original timestamp.                                                                        |
| Declared tool event without its properties | `properties()` threw, or its output took the event over the 30,000-byte budget (warning logged).                                                                                             |

Set `RUDDERSTACK_AI_DEBUG` to any non-empty value (read on every log call) to log everything tracking drops or ignores with `console.debug`, prefixed `[rudderstack-ai]`: errors by type only, never event payloads or captured text. Warnings (`console.warn`, same prefix) print without it, most once per process; an option value outside its list (a surface, confidence, status, pause or block reason, or action type) is named by its type only, never the value. Tracking never throws into your code: failures it contained go to `configure({ onError })` when set ([Errors](configuration.md#errors)).

## Credits

Credits retries preserve the newest retained call usage and metadata when a hook re-enters and matches a twin. The published credits belong to that same usage and metadata.

A capture callback that enriches a twin invalidates its earlier credit price, so the published credits still match the final usage and metadata.

## Callback re-entry

Callbacks may re-enter tracking. Queued event delivery claims the event before invoking the client.

Interaction state publication must finish before application code runs. Pausing keeps its
in-progress guard active through finalization, redaction, tool events and delivery. Calls
accepted during finalization belong to the closing segment; calls accepted during delivery
belong to the next segment. Each accepted call is emitted and counted once.

- Cap notices after call/tool publication.
- Prompt/response preparation outside state publication.
- `beforeEnd` hooks detached before invocation.
- Pending batch detached before `track`; flush callbacks outside interaction operations.
- Startup or outside publication: identity/trace/disconnect/error classification.
