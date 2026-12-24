# Configuration

```ts
import { configure, registerPrice } from '@rudderstack/ai';

configure({
  analytics, // default RudderStack client
  prices: { 'gpt-4.1-mini': { inputPerMtok: 0.4, outputPerMtok: 1.6, cachedInputPerMtok: 0.1 } },
  captureContent: false, // true: send ordinary agent and user text; or per kind, see Content capture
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
| `captureContent`        | `false`               | Send agent and user text: `true` for ordinary content kinds, or an object per kind (see [Content capture](privacy.md#capture-policy)). Per interaction: `aiInteraction({ captureContent })`.                                                                                                                                                                                                                      |
| `emitLlmCalls`          | `false`               | Also emit `ai_llm_response_received` for every model call.                                                                                                                                                                                                                                                                                                                                                        |
| `emitSpans`             | `false`               | Emit one `ai_otel_span` per provider wrapper request and manual `span()` operation, independently of `emitLlmCalls`. Span content follows `captureContent`, including when product call events are off. Spans bypass product-event sampling. See [Tracing](tracing.md#sdk-wrapper-and-manual-spans).                                                                                                              |
| `emitTaskStarted`       | `false`               | Also emit [`ai_task_started`](events.md#ai_task_started) when an `aiTask` run starts (not when it resumes).                                                                                                                                                                                                                                                                                                       |
| `toolBreakdown`         | `false`               | Add [`tool_breakdown`](events.md#tool-breakdown) to `ai_response_received`. Per interaction: `aiInteraction({ toolBreakdown })`, `aiTask`.                                                                                                                                                                                                                                                                        |
| `identityFromCookies`   | `true`                | Read `anonymousId`, `context.sessionId` and a fallback `userId` from the RudderStack JavaScript SDK cookies of a `request` or `cookies` input. Per interaction: `aiInteraction({ identityFromCookies })`.                                                                                                                                                                                                         |
| `redact`                | `true`                | [Masking](privacy.md) of captured text: built-in patterns, plus your `(text) => string` hook when you pass one. `false` turns it off. Anything else throws a `TypeError`.                                                                                                                                                                                                                                         |
| `eventRules`            | none                  | [Declared tool events](events.md#declared-tool-events): `{ tools: { toolName: 'event_name' \| { event, properties, when } } }`.                                                                                                                                                                                                                                                                                   |
| `classifier`            | none                  | [Intent classification](events.md#ai_interaction_classified) with your own model client, `{ client, model, intents, outcomes?, intentSummary?, timeoutMs? }`, or your own function, `{ classify, intents?, outcomes?, timeoutMs? }`. Invalid options log a warning and leave classification off; `null` turns it off.                                                                                             |
| `evaluator`             | none                  | [Production evaluation](events.md#ai_interaction_scored): `(turn) => score \| score[] \| undefined` (sync or async), run after each successful answer; each score is sent as `ai_interaction_scored`. A non-function throws a `TypeError`; `null` turns it off.                                                                                                                                                   |
| `serverFeedback`        | `true`                | Send `ai_user_action` from `trackAction`. `false` when the browser sends its own copies (`source: "client"`) and you want no server copy.                                                                                                                                                                                                                                                                         |
| `onError`               | none                  | `(error, { kind, where }) => void`: told about every failure the SDK contained (see [Errors](#errors)). Called at most once per kind per minute; a hook that throws is ignored. A non-function throws a `TypeError`; `null` restores the default warnings.                                                                                                                                                        |
| `limits`                | see [Limits](#limits) | Memory limits, merged into the current ones; `null` restores the defaults. Each must be a positive integer, else a `TypeError`.                                                                                                                                                                                                                                                                                   |
| `flushOnExit`           | `true`                | When the event loop empties (`beforeExit`) and events were sent since the last flush, flush for at most 2 s first. No signal handlers: call `shutdown()` from your own SIGTERM handler.                                                                                                                                                                                                                           |
| `sampleRates`           | none                  | Share of each event to send, by event name, from 0 to 1 (see [Sampling](#sampling)). Replaces the previous rates; `null` clears them. A rate outside 0 to 1, or an empty event name, throws a `TypeError` and changes nothing.                                                                                                                                                                                    |

`configure` changes only the keys you pass. Invalid `eventRules`, `evaluator`, `azureDeploymentModels` or `redact` throw before anything changes. ESM and CommonJS builds in one process share settings.

**Which client is used:** `aiInteraction({ analytics })` or `aiContext({ analytics })`, then the client passed to the integration (`wrapOpenAI(client, { analytics })`, `rudderstackMiddleware({ analytics })`, `new RudderStackCallbackHandler({ analytics })`, `trackedQuery(params, { analytics })`), then `configure({ analytics })`.

**No client:** events with no RudderStack client anywhere are dropped, with one warning per process; so is a failing client's first `track()` error. Both warnings come back after `configure({ analytics })`.

## Sampling

`sampleRates` cuts the volume of high-frequency events, such as `ai_llm_response_received` and `mcp_tool_called`, at the source:

```ts
configure({ sampleRates: { ai_llm_response_received: 0.1, mcp_tool_called: 0.05 } });
```

- **What is kept.** An event with a rate below 1 is sent for that share of interactions. The draw is a hash of `interaction_id` (the same in the Node.js, Python and Go SDKs), so every sampled event of one interaction is kept or dropped together, and an interaction kept at a lower rate is also kept at every higher one. An event without an `interaction_id` (`mcp_client_seen` or an account-wide `ai_limit_reached`) is drawn at random.
- **The stamp.** A kept event carries `sample_rate` (`0.1`); weight each row by `1 / sample_rate` to estimate totals. Events without a rate below 1 carry none.
- **The default.** Events you do not list are all sent. Leave `ai_response_received` out: cost totals, answer counts and the client/server gap need every answer, and its `llm_call_count`, `tool_call_count` and token totals still count the calls whose own events were sampled out. You can list it; then every metric built on it is an estimate.
- **Scope.** It applies to the events the SDK sends through `track` (product, declared tool and MCP events). `ai_otel_span` events from [tracing](tracing.md) follow your OpenTelemetry sampler and the exporter's `filter`.

Sampling runs before the event reaches your RudderStack client, so it works with any client version. A `beforeEnqueue` hook on the client (requires `@rudderstack/rudder-sdk-node` 3.1.0 or later) still sees every event the SDK sends, `sample_rate` included, and stays the place for app-wide drop and edit rules. A hook that drops some of the sampled events itself makes `sample_rate` overstate what arrived: sample in `sampleRates`, not in the hook.

## Limits

The SDK keeps bounded memory however long the process runs. Each limit is set with `configure({ limits: { ... } })`; reaching one is reported as `limit_reached` ([Errors](#errors)).

| Limit                    | Default              | At the limit                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                            |
| ------------------------ | -------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `maxOpenInteractions`    | `10000`              | New interactions run untracked: your code runs as usual, they send nothing. Open ones keep their data. A paused run counts toward the cap while the interaction object is alive, and resuming that object always succeeds; once the app drops it and it is garbage-collected, its slot is released and a restore from its snapshot is admitted like a new interaction.                                                                                                                                                                                                                                                                                                                                                                  |
| `interactionTtlMs`       | `3600000` (one hour) | An active, unpaused interaction open longer than this (never ended) is sent as `response_status: incomplete` with `end_reason: ttl_expired`, checked as interactions start and end (no timer).                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          |
| `maxCallsPerInteraction` | `1000`               | Model calls and tool calls past it still count in the totals, `usage_breakdown` and `tool_breakdown`, and a tool call's outcome and measured duration still count in its `tool_breakdown` entry, whether they come with the call or later under its ID (the newest that many folded IDs of the segment are kept for this). Declared tool events are not sent past it. A tool call past it with an ID and no outcome is still kept, up to as many again, in case a pause waits on it: when carried through a pause, its later outcome matches, it counts once in the segment that runs it, and it can send its declared event, so at most twice that many tool calls are kept, identity only (name, ID, agent, MCP server, parent tool). |
| `maxMapEntries`          | `10000`              | Each integration map (MCP servers, sessions, scopes and argument hashes per server; OpenAI Agents spans and traces; Claude Agent SDK prompts and result bookkeeping; RudderStack clients for `flush()`; interaction IDs that recently ended, for spans that get their ID late) drops its oldest entries. A span that gets its interaction ID late is dropped if interactions with more than this many different IDs end while it is open.                                                                                                                                                                                                                                                                                               |

The RudderStack client queue defaults to 20,000 events, set with the client's `maxInternalQueueSize`. A burst faster than the client sends fills its queue, and the client drops what does not fit. The SDK reports each dropped event as `limit_reached` (see [Errors](#errors)); a client without `queue` and `maxInternalQueueSize` fields (a custom client) gets no report.

## Errors

`classifyError(error: unknown): ErrorType` (root export) classifies errors as the SDK's interaction error handling does. HTTP 429 and quota codes are `rate_limit`; 408/504 and timeout errors are `timeout`; rejected context windows (including response-body messages) are `context_limit`; provider failures with HTTP status, provider error code or provider SDK class are `api_error`; ordinary application failures are `app_error`. Authentication, invalid requests, connection errors, cancellation and framework caps keep their specific types. Retry/cause chains preserve the underlying provider type, including types already recorded by an adapter, inspecting up to 100 errors per chain. Shared cases: [classify-errors-v0.1.json](../spec/fixtures/classify-errors-v0.1.json).

Tracking never throws into your code: an SDK failure inside a wrapper, handler, stream or `end()` is contained, the provider's result or error reaches you unchanged, and when your own code failed your error is the one rethrown. Bad input (a non-string `model` in `recordCall`, a `surface` that cannot be serialized) drops that field, not the event.

Each contained failure is reported once per kind as a `console.warn` naming the step and the error's type, never its message. Pass `configure({ onError })` to route them to your own logger instead: it gets the error object and `{ kind, where }`, at most once per kind per minute. A `flush_failed` error is your RudderStack client's own, and its request `config` can hold the write key as the basic-auth username (`@rudderstack/rudder-sdk-node` redacts it from 3.0.18), so scrub it before logging.

| `kind`              | Meaning                                                                                                                                    |
| ------------------- | ------------------------------------------------------------------------------------------------------------------------------------------ |
| `internal`          | An SDK step failed (a bug, or a value it could not handle); tracking goes on                                                               |
| `user_callback`     | Your `redact`, `classifier`, `evaluator`, `eventRules` or `onUsageSnapshot` function threw or timed out                                    |
| `credits_unstable`  | Pricing changed during all three credits attempts; the call has no credits.                                                                |
| `pause_refused`     | Pause left the interaction unchanged. `reason` (`Reason` in Go) is `in_callback` or `pricing_in_flight`; pricing waits are bounded at 5 s. |
| `limit_reached`     | A memory limit refused or dropped data, or the RudderStack client's full queue dropped an event (`where` is `track`)                       |
| `redaction_timeout` | Shared with the other AI SDKs; never reported here, as masking in Node.js cannot time out (input is capped instead)                        |
| `flush_timeout`     | A flush or shutdown gave up waiting                                                                                                        |
| `flush_failed`      | Your RudderStack client's own `flush()` failed; the error passed is your client's, unchanged                                               |
| `client_outdated`   | The RudderStack client is older than the SDK supports                                                                                      |

Delivery errors belong to the RudderStack client: handle them with its `errorHandler` option (`new Analytics(key, { errorHandler })`), and an unhandled client error can still surface from the client's own timers.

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
| `interactionId`       | a UUID v4                          | Your own interaction ID; IDs you pass are sent unchanged.                                                                          |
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

With `oneShot: true` and no explicit or context `conversationId`, an interaction uses its `interaction_id` as `conversation_id`. The default still mints a separate conversation ID.

`resume` (a `PausedInteraction` snapshot from `interaction.pause()`) continues that paused run instead of starting one: see [Pauses and resumes](#pauses-and-resumes).

### Manual completion

`interaction.end()` (manual control) takes `status`, `errorType`, `pauseReason` (with `status: 'paused'`, default `other`), `blockReason` (with `status: 'blocked'`: `guardrail`, `policy`, `unsupported`, `skipped` or `other`, the default), `clientDisconnected`, `responseText` (sent as `response_text` only with content capture on) and `extraProperties` (custom properties for `ai_response_received`; SDK-owned names are ignored, including camelCase, PascalCase, hyphenated and space-separated variants).

`noteOutcome('error', 'app_error')` and `end({ status: 'error', errorType: 'app_error' })` preserve the current provider failure's status and error type (for example `timeout` or `rate_limit`). A later successful call clears that classification. Specific app error types and non-error statuses still override it. `interaction.acceptOutput()` stops the latest call's output-token cap (`length` / `max_tokens`) from counting as that provider failure.

See [custom properties](privacy.md#custom-properties).

### Read usage mid-turn

```ts
const { costUsd } = interaction.usage();
if (costUsd !== undefined && costUsd >= budgetUsd) stopTheAgent();
```

`usage()` returns the tokens, cost and per-model `breakdown` that `ai_response_received` would report now, without sending anything. After `end()` it returns the final numbers.

- `costUsd` is absent when a successful call has no price ([Cost](#cost)).
- Calls still running are not counted. The Claude Agent SDK adapter adds a run's calls only when the run finishes; the OpenAI Agents adapter does too when tracing is disabled.
- A pause starts the numbers again from zero, as it does for the event.
- To tell the agent's own calls from calls made inside tools, label them with `agentName` or `callPurpose`: each label gets its own `breakdown` entry.
- The event may drop `breakdown` entries to fit the size limit; `usage()` keeps them all.

## Pauses and resumes

A pending call in a pause snapshot keeps its `call_index` and `span_id`; restoring it does not replay a span.

A pending call whose call event is not sent yet also keeps its captured content (`input_messages`, `input_truncated`, `output_text`, `output_tool_calls`): the copy masked when the call was captured, sent with that event after a JSON restore when the restoring interaction captures call content (`llmCalls`), and never masked again. Pause snapshots omit all other call content and raw tool arguments/results; deferred rule outcomes contain only detached properties and sizes.

A run that waits for something outside it (an approval, a person's answer) pauses: `interaction.pause()` sends `ai_response_received` with `response_status: paused`, `pause_reason` and that segment's totals, and the next segment's totals start from zero. The run's final `ai_response_received` adds `pause_count` and `total_paused_ms`. Every event keeps the same `interaction_id`.

`total_paused_ms` is the time between each pause and its resume, or final end while paused. `latency_ms`, `time_to_first_token_ms` and the totals of every event cover only its own segment; paused time is excluded from segment latency. A run that pauses and never resumes or ends has no final answer: its last event is `paused`. Paused runs survive TTL expiration and shutdown.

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
- The snapshot also keeps the message context, as events send it: the `context` option (or the enclosing `aiContext`'s), and the session ID read from the RudderStack cookies. On restore, the restoring call's `context` (or its enclosing `aiContext`'s) wins per key and the snapshot fills only the keys it leaves unset; `context.sessionId` comes from the snapshot unless that context sets one. The restoring call's `context` object stays live (changes to it reach later events; the snapshot only fills keys it leaves unset). `library` is never taken from a snapshot and each event's `wrapperLibrary` names the restoring SDK, with an outer layer's `wrapperLibrary` from the context nested inside it. The resuming request's cookies are ignored. A context whose compact JSON is 32,768 bytes or more is left out: no event can carry it. A snapshot without these keys restores with the restoring call's context only.
- A tool call the pause waits on, such as one awaiting approval, counts in the segment that runs it. It waits when it has a tool-call ID, no outcome yet, and its agent made no model call after it (a tool without its own `agentName` belongs to the agent of the model call recorded before it). The paused answer leaves it out of `tool_call_count` and `tool_breakdown` and sends no declared tool event for it. When its execution or `recordToolResult()` is recorded after the resume, it counts once with its real outcome and its declared event is sent once; still unresolved at the final end, it counts there as `unknown`. A run that never resumes, or that ends while still paused, never counts it. Two costs: after a JSON restore, `eventRules` `when` and `properties` see the tool's arguments only if the execution record repeats them, because snapshots carry no arguments or results; and an app that only uses provider wrappers (it never records tool results) and pauses after tools ran but before the next model call sees those tools counted only in the resumed answer, or never if the run is not resumed.
- Keep the snapshot’s opaque `pause_token` when storing JSON. An in-process restore reattaches saved contexts only from that exact pause, even when another interaction reused its ID. A snapshot without a token (an older one, or one your storage stripped) restores under normal admission: it takes over no paused slot and reattaches no existing context.
- The paused registry holds the interaction weakly: keeping only its snapshot lets the interaction and its application context be collected, which releases its `maxOpenInteractions` slot. The token of a collected pause is kept in the original process, capped at `maxOpenInteractions` with the oldest evicted first, so a restore there can still continue contexts saved under that pause; the restore itself goes through normal admission. Restoring in another process does not release anything in the original process. While the app still holds the paused original after a restore, an OpenTelemetry span that names the ID from outside the interaction's context is dropped from product events, since both objects match it.
- `aiInteraction` and `aiTask` leave a paused run paused when `fn` returns (a thrown error still ends it). A paused run is not open: `limits.interactionTtlMs` and `shutdown()` never end it, and an abandoned one ends with its last `paused` event.
- `pause({ reason, responseText, extraProperties })`: `reason` defaults to `other`; `responseText` is sent as `response_text` only with content capture on. Pausing again before a resume sends nothing and returns the same snapshot; after the end it returns `undefined`. `interaction.paused` says whether it is paused.
- `end()` while paused ends the run: the wait counts as paused time, and the final segment has no calls. A tool call the pause still waits on never ran, so it is not counted and sends no event; one whose outcome was recorded while paused counts in the final segment.
- A call counted before a pause and reported again after the resume (a manual `recordCall`, a late span) is deduplicated only when both reports carry the same response ID; otherwise it counts again, so counting is not exactly-once across a pause.
- A tool call counted in a paused segment (for example as `unknown`) and reported again after the resume, with the same tool-call ID, counts once: the later record or `recordToolResult` adds no count and no declared event, and the event keeps the paused segment's outcome, as a late result already does. A repeated record still resumes a paused run. Snapshots carry these IDs in `counted_tool_ids`, newest `limits.maxCallsPerInteraction` kept; a repeat without a tool-call ID, or a call folded past that limit, still counts again.

Snapshot outcome hints prefer canonical keys even when their value is null; legacy aliases are read only if the canonical key is absent.

## Cost

Default list prices ship with the package, from [genai-prices](https://github.com/pydantic/genai-prices) (MIT; attribution in `THIRD-PARTY-NOTICES`). They refresh about monthly and ship in regular releases, so a model released since your version has none. They are list prices, so `cost_source: "default"` marks an estimate; register your own price to override a default, for example for a negotiated rate.

Default prices are on unless you set `configure({ defaultPrices: false })`. With them off, only reported costs and registered prices are used; `estimateCost` returns `undefined` if no registered price matches.

Reported costs can be wrong for you, for example when a provider bills above the list price a framework reports. Set `configure({ preferRegisteredPrices: true })` and a matching registered price replaces a reported cost, on successful and failed calls, when the call's token usage is known (`cost_source: "registered"`). Default prices never replace a reported cost. Off by default.

1. **Provider or gateway-reported cost** wins unless the registered-price override applies: OpenRouter `usage.cost`, Vercel AI Gateway `providerMetadata.gateway.cost`, LiteLLM proxy `x-litellm-response-cost`, and framework totals such as the Claude Agent SDK's.
2. Otherwise **your prices**: `registerPrice(model, { inputPerMtok, outputPerMtok, cachedInputPerMtok?, cacheWritePerMtok?, cacheWrite1hPerMtok?, provider?, tierMultipliers?, longContext?, serverToolPerCall? })`, `registerPrices({...})` or `configure({ prices })`, which all add to the same table (`clearPrices()` resets it). A registered name prices that exact model, the same model with a version suffix, or a vendor-prefixed served name (`gpt-4o` prices `gpt-4o-2024-08-06` and `openai/gpt-4o`). It never prices another model of the family: `gpt-4o` does not price `openai/gpt-4o-mini`, so register each model you use. The longest matching name wins; a price with `provider` only matches that provider and beats a generic price for the same model, whatever the registration order. Cache reads and writes fall back to the input price; Anthropic 1-hour cache writes use `cacheWrite1hPerMtok`, falling back to `cacheWritePerMtok`. Costs are rounded half-up to 8 decimals.
   - `tierMultipliers`: token-cost multiplier per [service tier](events.md#cost-detail), e.g. `{ batch: 0.5, flex: 0.5, fast: 2 }`; a tier without one costs 1×.
   - `longContext`: `{ thresholdTokens, inputPerMtok, outputPerMtok, cachedInputPerMtok?, cacheWritePerMtok?, cacheWrite1hPerMtok? }`. A call with more input tokens than `thresholdTokens` prices every token at these rates (cache rates fall back to its `inputPerMtok`); the tier multiplier still applies.
   - `serverToolPerCall`: USD per provider-hosted tool call by kind, e.g. `{ web_search: 0.01 }`, sent as `server_tool_cost_usd` and added to `cost_usd`. When a call used a kind without a fee, no fee is added.
   - `estimateCost(provider, model, input, output, cached?, cacheWrite?, cacheWrite1h?, { serviceTier?, serverToolCalls? })` prices one call the same way, from your prices, else the default prices.
3. Otherwise **the default prices**, matched by the same rules but only for their own provider (and its alias): a default `openai` price never prices the same model name from `groq`. Variant tags such as `:free` are not version suffixes: a tagged model needs an exact default key. A registered price beats a default one whatever the name lengths.
4. Otherwise **tokens only**: no `cost_usd`.

`cost_source` says which step priced a call: `reported`, `registered` or `default`, sent with `cost_usd` on call events and `usage_breakdown` entries, as `total_cost_source` with `total_cost_usd` and as `classifier_cost_source` with `classifier_cost_usd`. A sum takes the least certain source among its calls (`default`, then `registered`, then `reported`). `server_tool_cost_usd` is part of `cost_usd` and has no source of its own.

Default prices do not apply Vertex AI regional and multi-region surcharges (they use the global endpoint rates), Azure data-zone and regional premiums, or time-of-day discounts. Audio, image and other modality tokens are priced at text rates; fine-tuned IDs (`ft:...`) and mainly audio, image and realtime models have no default price. The batch multiplier applies only when the call reports the batch tier. A tier multiplier applies to every token rate, so default estimates are off where rates are discounted differently (e.g. OpenAI batch cache reads and some long-context tiers). Register your own price for any of these, or for negotiated discounts.

Usage available only as an aggregate (e.g. a Claude Agent SDK session resumed without a usage baseline) is priced as one call, so long-context rates can apply even if no individual call crossed the threshold.

Unknown costs are never sent: an unpriced, failed or cancelled call keeps its tokens but has no `cost_usd` and adds nothing to totals (a failed OpenAI Responses API response keeps its reported tokens). A failed call keeps a cost it reported or, with `preferRegisteredPrices`, the registered price that replaced it, and that cost counts in totals. `total_cost_usd` is the sum of the priced calls, sent only when every successful call was priced, so a partial total never understates spend. A real priced `0` is sent as `0`.

Token totals follow the spec: `input_tokens` includes cached and cache-write tokens for every provider (Anthropic and Claude Agent SDK counts are normalised), with cache reads also reported as `cached_input_tokens`.

### Credits

When a wrapper and a tracing span report the same call, their calculated credits are discarded. The credits hook prices the merged usage and metadata with the merged call's USD cost. Explicit credits from either report, including zero, take precedence over the hook. A wrapper call event already sent before its span arrives cannot be updated; the response breakdown and totals use the merged call.

`configure({ credits: (call) => credits })` prices each successful call in your own credits, beside USD. `call` has `provider`, `model`, `inputTokens`, `outputTokens`, `reasoningTokens`, `cachedInputTokens`, `cacheWriteTokens`, `serviceTier`, `costUsd` (when priced), `callCount`, `agentName`, `callPurpose`, `fallbackUsed` and `byok`; return a number >= 0, or `undefined` when the call has no credit price. Credits are sent as `credits` on `ai_llm_response_received` and `usage_breakdown` entries, and as `total_credits` on the answer, only when every successful call has credits (return `0` for a free call). Credits passed to `recordCall({ credits })` win over the hook. The hook is never asked about failed calls or calls with unknown usage; a cancelled call has no credits. A hook that throws or returns anything else leaves the call without credits (reported as `user_callback`, see [Errors](#errors)). `null` turns it off.

When `costUsd` is known, `call.costSource` tells you whether it is `reported`, `registered` or `default`. For example, return `undefined` for `default` if you don't want to convert list-price estimates to credits.

The credits hook must be side-effect free and idempotent. Each pricing episode allows up to three attempts. A twin report or enrichment that arrives while pricing is in flight shares the remaining attempts; a change after pricing settles starts a fresh episode. Only the result for the current input is used. If the input still needs pricing after three attempts, the SDK omits calculated credits and reports `credits_unstable` (with `where: credits`), distinct from a throwing hook's `user_callback`.

```ts
configure({ credits: (call) => (call.costUsd === undefined ? undefined : call.costUsd * 1000) });
```

See [Gateways and routers](integrations.md#gateways-and-routers) for served and requested models.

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

### Cloud model IDs

Claude models use the same family name in `primary_model`, `usage_breakdown.model` and per-call events across adapters: `global.anthropic.claude-haiku-4-5-20251001-v1:0` and `claude-haiku-4-5@20251001` become `claude-haiku-4-5`. Pricing and credits use each deployed ID with its own usage, even when a Claude Agent SDK usage alias covers several deployed IDs; returned provider messages keep those IDs. OpenAI and Gemini names keep their existing forms.

Version suffixes: `-2024-08-06`, `-20251001`, `-0613`, `-v2`, `:0`, `@20241022`, `-latest`. Register the base model once; cloud model IDs find it:

- Amazon Bedrock (provider `aws.bedrock`, from `wrapBedrock` or `wrapAnthropic(client, { provider: 'aws.bedrock' })`): `anthropic.claude-sonnet-4-5-20250929-v1:0`, inference profiles `us.`, `us-gov.`, `eu.`, `apac.`, `jp.`, `au.`, `in.` and `global.` in front of it, and other vendors (`amazon.nova-pro-v1:0` → `nova-pro`). The profile, then the vendor prefix, is dropped; a price registered for the full ID still wins.
- Vertex AI: `claude-sonnet-4-5@20250929` → `claude-sonnet-4-5` (an `@revision` is a version suffix).
- Gemini: the Gemini API (`gcp.gemini`) and Vertex AI (`gcp.vertex_ai`) are priced separately, so register each provider you call. `google` and `google.vertex` are accepted aliases: a price for `google` prices `gcp.gemini` calls, one for `google.vertex` prices `gcp.vertex_ai` calls. A price with no provider prices every provider.
- Azure OpenAI deployment names are your own, so map them explicitly. Calls keep the deployment name; only the price lookup uses the base model. An unmapped deployment is priced only when its name is itself a model name.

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

Each entry point also exports the TypeScript types of its options (`ConfigureOptions`, `StartInteractionOptions`, `InteractionUsage`, `TaskOptions`, `WrapOpenAIOptions`, ...). `@rudderstack/ai/package.json` is exported too.

`Interaction` members for application code: `id`, `conversationId`, `analytics`, `run(fn)`, `end(options)`, `usage()`, `pause(options)`, `resume()`, `bind(stream)`, `setIntent`, `setOutcome`, `setConfidence`, `setTraceId`, `recordCompaction`, `acceptOutput`, `emitPrompt` (with `emitPrompt: false`), `recordCall`, `recordToolCall`, `recordToolResult`. The identity and background options are readable as properties of the same name.

## Context

**`aiContext(values, fn)`** runs `fn` with request-wide defaults: `userId`, `anonymousId`, `conversationId`, `feature`, `accountId`, `onBehalfOf`, `surface`, `agentVersion`, `variant`, `analytics`, `context`, `request` and `cookies` (only the RudderStack cookies are kept). Nested contexts inherit what they do not set; `undefined`, `null` and `''` inherit too. `currentContext()` returns the active values, `currentInteraction()` the active interaction.

## Identity and cookies

Every event needs `userId` or `anonymousId`. Pass them to `aiInteraction`, or set them once per request with `aiContext({ userId, accountId, ... }, fn)`; nested contexts inherit. Runs with neither use `anonymousId: 'ai_system'`.

Without middleware, pass `request` (an `IncomingMessage`, a Fetch `Request`, anything with a `cookie` header) or `cookies` (a raw `Cookie` header or a name-to-value map, for queues and WebSockets) to `aiInteraction`, `startInteraction` or `aiContext`.

| Cookie            | Becomes             | Rule                                                                        |
| ----------------- | ------------------- | --------------------------------------------------------------------------- |
| `rl_anonymous_id` | `anonymousId`       | Unless set explicitly                                                       |
| `rl_session`      | `context.sessionId` | Session ID only; none once the session has expired                          |
| `rl_user_id`      | `userId`            | Fallback only: an explicit or context `userId` or `anonymousId` always wins |

- **Precedence**: interaction options, then `aiContext` values, then cookies. A `context.sessionId` you set wins too.
- **Not for authorization**: the client sends these cookies and can set them to any value, so they only attribute events. Authorize requests with your own authentication, never with a cookie identity.
- **`rl_user_id` after logout**: the cookie stays until the browser SDK's `reset()` runs. If you log users out server-side without calling `reset()`, the next person on that device is attributed to the previous user. Call `reset()` on logout, or pass `identityFromCookies: false` or an explicit `anonymousId` for signed-out requests.
- Only `rl_anonymous_id`, `rl_user_id` and `rl_session` are kept; unreadable cookies are skipped; legacy v1.1 (`RudderEncrypt:`) cookies are not supported. Opt out with `configure({ identityFromCookies: false })`.

## Background tasks

Use `aiTask` instead of `aiInteraction` for background LLM work, such as schedules, webhooks, Slack mentions, queue messages or other agents:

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

**`aiTask(taskName, options, fn)`** runs `fn` as one system-triggered interaction (`trigger: system`, no prompt event, not classified unless `classify: true`). It takes the interaction options except `taskName`, `trigger`, `request`, `cookies`, `identityFromCookies` and the prompt options, plus:

- `parentInteractionId`: defaults to the interaction it runs in, whose `conversation_id` it also keeps (and `trigger_source` becomes `agent` unless set); `null` opts out.
- `flush`: flush the RudderStack client when the task ends (after its classification). Default `true`, except for a task that chains to the interaction it runs in.

The task never inherits `conversationId` from an enclosing context. Errors from `fn` fail the answer and are rethrown unchanged.

- **The system is the actor**: task events have no `userId` (`anonymousId: 'ai_system'`) and never inherit the person of an enclosing interaction, context, cookie or parent span. Put the customer in `accountId` and the human the work is for in `onBehalfOf`. Always set a stable, scoped `conversationId` for bots and jobs; using only the shared `ai_system` identity can merge unrelated traffic ([cookieless bot example](../examples/cookieless-bot)).

See [Pauses and resumes](#pauses-and-resumes) and [`ai_task_started`](events.md#ai_task_started); [approval-loop example](../examples/approval-loop).

## Flush and shutdown

The RudderStack client batches in the background.

```ts
const done = await flush(); // false if it ran out of time (flush_timeout) or your client's flush failed (flush_failed)
```

**Serverless and scripts:** call `await flush()` from `@rudderstack/ai` before the process or handler exits. It waits for pending classifications and evaluations, then sends everything queued in every RudderStack client the SDK has used (the configured one and those given to interactions, contexts, integrations and tracing) until their queues are empty, calling the client's `flush()` again while events remain (older clients send one batch per call). All of it shares one deadline, `flush({ timeoutMs })`, default 10 seconds. It resolves to `false` when time ran out (reported as `flush_timeout`; the client keeps sending in the background), and never throws. It drains your client's queue, leaving nothing for a later `client.flush()`. If the client's flush fails, the SDK passes your client's error, unchanged, to `onError` as `flush_failed` (from `flush()`, `shutdown()`, `aiTask` and tracing `forceFlush()`, including an error that arrives after the deadline), so handle flush errors there. `flush()` and `shutdown()` then resolve `false`; `aiTask` keeps its own result and `forceFlush()` resolves `undefined`. A top-level `aiTask` flushes for you, waiting at most 2 seconds for its classification and flush together (`flush: { timeoutMs }` changes it; running out is reported as `flush_timeout`); a task that chains to the interaction it runs in (a sub-agent) does not, so it never waits on the network before returning (pass `flush: true` to change that).

- **Shutdown.** `shutdown({ timeoutMs })` stops queueing new classifications and evaluations, ends every active, unpaused interaction as `response_status: incomplete` with `end_reason: shutdown`, then flushes. It never closes your RudderStack client. The SDK installs no signal handlers, so call it from yours: `process.once('SIGTERM', async () => { await shutdown(); process.exit(0); })`.
- **Serverless.** AWS Lambda: `await flush()` before returning. Vercel: `waitUntil(flush())`. Cloud Run and containers: `shutdown()` on SIGTERM.

## Troubleshooting

| Symptom                                    | Cause and fix                                                                                                                                                                           |
| ------------------------------------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| No events, warning `no RudderStack client` | No client anywhere: call `configure({ analytics })`.                                                                                                                                    |
| Events missing from a Lambda or script     | The process exited before the client sent its batch: `await flush()`.                                                                                                                   |
| One answer split into many                 | Calls ran outside `aiInteraction`, a stream was read after it ended, or a LangChain handler is on the model constructor. Wrap each user turn; return or `bind` streams.                 |
| No `total_cost_usd`                        | The provider/gateway reported no cost and a model is not priced (see [Cost](configuration.md#cost)), a call failed or was cancelled, or a streamed OpenAI-compatible call had no usage. |
| No `ai_interaction_classified`             | No classifier, an interaction the SDK opened itself, an answer that failed, or a classifier error (logged once).                                                                        |
| Cost column is an integer in the warehouse | The first loaded value was `0`: see [warehouse column types](configuration.md#warehouse-column-types).                                                                                  |
| No `trace_id`                              | It is opt-in since 0.5.0: pass `traceId` / `setTraceId()`, or register the span processor with `linkTraceId: true`.                                                                     |
| Prompt event arrives late                  | It is held until the first model call starts, so it carries that call's integration; it keeps its original timestamp.                                                                   |
| Declared tool event without its properties | `properties()` threw, or its output took the event over the 30,000-byte budget (warning logged).                                                                                        |

An option value outside its list (a surface, confidence, status, pause or block reason, or action type) is named by its type only, never the value.

## Callback re-entry

`pause()` called from the same interaction's SDK callback returns `undefined` and reports `pause_refused` with `reason: in_callback` to `onError` (one warning without it). This includes credits/retries, analytics track, redactors, content getters/serializers, and event rules. The interaction is unchanged and credits are kept; pause never throws. `onError`, application/task code, and callbacks for other interactions may pause normally. See [pause refusal errors](#errors) for the wait bound.

Callbacks may re-enter tracking.

Calls accepted during finalization belong to the closing segment. Calls accepted during delivery belong to the next segment. Each accepted call is emitted and counted once.

Re-entry cannot send a tool's declared event twice. Application serialization hooks run outside interaction state publication.
