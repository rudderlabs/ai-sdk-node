# Migration

When you move an app's own AI events to this SDK, record what the app sends and check it. In the harness or test that drives the app, make the recorder the app's own RudderStack client, wherever the app builds it and before `configure()` runs, so legacy calls are recorded too:

```ts
import { configure } from '@rudderstack/ai';
import { Recorder } from '@rudderstack/ai/testing';

// instead of new Analytics(writeKey, options): every track, identify, page, screen, group and alias
// call is appended to the file as one JSON line
const analytics = new Recorder('events.jsonl');
configure({ analytics });
```

The recorder creates the file in the current folder, where it's easy to commit by accident: record outside the repo (for example in a temp folder) or add the capture file to `.gitignore`.

Then drive the app and check the capture, or compare a capture with the AI events switched off (`before.jsonl`) with one switched on, for the PR description:

```sh
npx @rudderstack/ai check events.jsonl --expect-legacy chatTurnCompleted --feature support_bot --expect-joins
npx @rudderstack/ai what-changes before.jsonl after.jsonl
```

`check` validates every AI event against the spec schema this package emits and the client-event schema, and checks legacy events, client and server copies of each turn, identity, content capture and MCP events. Useful flags (`--help` lists them all; repeat list flags once per value):

| Flag                                                                                                                                  | Checks                                                                                                                                     |
| ------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------ |
| `--expect-legacy <event>` / `--absent <event>`                                                                                        | A legacy event is still sent / is no longer sent (its switch is off)                                                                       |
| `--no-ai-events`                                                                                                                      | Captured with the AI events switch off: no AI event may appear                                                                             |
| `--feature <value>`, `--surface <value>`, `--user-id <id>`, `--mcp-user-id <id>` or `--mcp-anonymous`                                 | Allowed `feature` and `surface` values, the `userId` on the user's turns and server feedback, the identity on every MCP event              |
| `--expect-joins`, `--client-surface <[feature:]surface>`, `--client-opt-out <copy>`, `--feedback-endpoint <[[feature:]surface:]type>` | Every browser copy joins its server event, feedback per action type and count (only for those surfaces; opted-out copies must not be sent) |
| `--failed-interaction <id>`                                                                                                           | A turn the app failed and caught reports the failure                                                                                       |
| `--capture-content`                                                                                                                   | The plan captures prompt and response text (else any text sent fails)                                                                      |

Exit code 0: pass, 1: a check failed, 2: bad usage or an unreadable file. `what-changes` prints an event table and a redacted before/after pair per changed event (IDs, emails and traits redacted; review the rest before sharing). Both commands work on any capture, with or without an agent skill; the Python (`python -m rudderstack.ai.check`) and Go (`aicheck`) SDKs ship the same command, which prints the same lines.

## Upgrading to AI events spec v0.4

Events carry `specVersion` `0.4.0`. The server schema and conformance fixture are now `ai-events-v0.4.schema.json` and `conformance-v0.4.json`. The client schema remains `ai-client-events-v0.2.schema.json`, following the v0.3 release precedent. The migration checker accepts both 0.3.0 and 0.4.0 captures.

- **One-shot and client events**: opt into `oneShot` for interactions without a thread. Client events cover prompts, suggestions, feedback, exports, conversation and agent controls, limits and declared tools on web and mobile.
- **Server fields**: blocked answers, denied tools, confidence, credits, per-call timing and purpose, fallback and BYOK flags, agent versions, variants, MCP result sizes, compaction and `context_limit` errors.
- **Sampling**: `sampleRates` controls each event; kept events carry `sample_rate`. Events of one interaction share a stable draw. Answers are unsampled by default.
- **Pause/resume**: paused and final answer segments share an interaction ID, including after JSON restore. Final answers carry pause counts and total paused time. Optional `ai_task_started` fires once per new background run.

## Upgrading to 0.7.0

No API was removed.

- **RudderStack client**: install `@rudderstack/rudder-sdk-node` 3.0.16 or later before upgrading; npm reports `ERESOLVE` against an older one.
- **`app_error`**: an answer that fails in your own code after a successful model call has `error_type: app_error`, not `api_error`. An error from a model call, or one that carries a provider signal (HTTP status, provider error code or provider error class), keeps its type. Update queries that count `api_error` as all failures.
- **Usage on failed streams**: a streamed call that fails partway keeps the tokens it already reported and still counts in `llm_call_count` (unpriced). A Claude Agent SDK run that ends without a result counts the calls its assistant messages reported.

## Upgrading from 0.4.0 to 0.5.0

No API was removed. Events follow spec v0.3 (`context.wrapperLibrary.specVersion` `0.3.0`): that release used `ai-events-v0.3.schema.json` (previously `ai-events-v0.2.schema.json`) and `conformance-v0.3.json`; the current [schema](../spec/ai-events-v0.4.schema.json) and [conformance fixture](../spec/fixtures/conformance-v0.4.json) are v0.4. New fields are optional (`surface`, `attachment_count`, `attachment_types`, `pause_reason`, `service_tier`, `server_tool_call_count`, `server_tool_cost_usd`, `cache_write_1h_tokens`, `client_disconnected`, `trigger_event_id`), and so are the new events (`ai_interaction_scored`, the `mcp_*` events). What changes in your data:

- **`incomplete` status**: an answer whose last call was cut off at the output-token limit (`finish_reason` `length`, or Anthropic's and the Claude Agent SDK's `max_tokens`) is `response_status: incomplete` with `error_type: length`; a filtered one (`content_filter`, also the Vercel AI SDK's `content-filter`) is `error`. Both keep their cost. A run stopped at its turn or budget cap (Claude Agent SDK `max_turns`, `max_budget_usd`; OpenAI Agents SDK `MaxTurnsExceededError`, now `max_turns`) is `incomplete`, no longer `error`.
- **OpenAI Agents SDK token limit**: a run cut off at the output-token limit (Responses `incomplete` with `max_output_tokens`, Chat Completions `finish_reason: length`) is `incomplete` with `error_type: length`, and the call keeps its usage; before, a Chat Completions run reported `success` and a Responses run an `api_error` without the call.
- **`paused` answers** carry `pause_reason` (`other` when unknown; LangGraph `interrupt()` is `human_input`), and three more cases end `paused`: OpenAI Agents SDK `interruptions` and a Vercel AI SDK tool-approval request (`approval`), a Claude Agent SDK tool deferred by a hook (`deferred_tool`).
- **`trace_id` from spans is opt-in.** In 0.4.0 the tracing span processor set it automatically from the first span started inside the interaction; now `trace_id` is sent only when you pass one (`traceId`, `setTraceId()`) or register the processor with `linkTraceId: true` (`registerTracing({ linkTraceId: true })`, and likewise `createSpanProcessor` and the Vercel AI SDK variants). A value you pass always wins.
- **`rudderStackMcpToolMeta()`** sends `com.rudderstack/trace_id` when the interaction has a `trace_id`, and `traceparent` only with `linkTraceId: true` and an active span in that trace (before: `traceparent` whenever an OpenTelemetry span was active). By default neither is sent.
- **Google Gen AI provider labels**: `wrapGoogleGenAI` events send `provider` `gcp.gemini` (Gemini API) and `gcp.vertex_ai` (Vertex AI) instead of `google` and `google.vertex`, the labels every other integration already sent. Update queries and dashboards that filter on the old values.
- **Gemini API and Vertex AI prices are separate.** `google` stays an alias of `gcp.gemini` and `google.vertex` of `gcp.vertex_ai`, but a `google` price no longer prices Vertex AI calls: register it again with `provider: 'gcp.vertex_ai'` ([Cloud model IDs and pricing](configuration.md#cloud-model-ids)).
- **Claude Agent SDK reasoning tokens**: `modelUsage` `thinkingTokens` is sent as `reasoning_tokens` / `total_reasoning_tokens` when the CLI records it (absent otherwise, never estimated).
- **LangChain with Gemini**: thinking tokens LangChain.js leaves out of `output_tokens` (but not out of `total_tokens`) are now counted as output and `reasoning_tokens`, and priced. Gemini finish reasons are mapped as for Google Gen AI: `MAX_TOKENS` is `length` (an `incomplete` answer), `SAFETY` and the other blocked reasons `content_filter` (an `error`); before, both answers were `success`.
- **Event size**: properties are kept within 30,000 bytes. An oversized event drops captured text, then `tool_breakdown` and `usage_breakdown` entries from the end (before: sent whole, and rejected by RudderStack over 32 KiB); a declared tool event drops its `properties()` output.
- **Declared tool event names** starting with `mcp_` are rejected, like `ai_`.
- **Classifier outcomes**: the default list adds `escalated` (`resolved`, `partial`, `unresolved`, `escalated`, `unsupported`, `unclear`).
- **`flush()`** waits at most 10 seconds for pending classifications, evaluations and all RudderStack clients together and resolves `false` when a client flush timed out, not only a classification.

## Upgrading from 0.2.0

No API was removed. Behaviour changes:

- Captured text (`captureContent: true`) is masked by default; `redact: false` restores 0.2.0 behaviour.
- A registered price matches the exact model or the model plus a version suffix (`gpt-4o` prices `gpt-4o-2024-08-06`), never another model of the family (`gpt-4o` no longer prices `gpt-4o-mini`): register each model you use.
- A provider stream returned from `aiInteraction` keeps the interaction open until it is read, instead of being cancelled.
- A missing RudderStack client or a throwing `track()` now logs one warning.
- Internals exported in 0.2.0 still work but are deprecated and will be removed in 1.0: `resolveInteractionForCall`, `isCaptureContentEnabled`, `Interaction.interactionId` / `bound` / `useAdapterAnalytics` / `noteOutcome` / `markFirstToken` / `setPrimaryModel` / `onBeforeEnd`, `normaliseUsage`, the `IntegrationPreset` type and the tracing helpers (`asCount`, `asString`, `spanToTrackMessage`, `summarizeGenAi`, the attribute-name constants, `VERCEL_AI_SDK_PRESET`, `summarizeVercelAISDK`, `vercelAISDKIdentity`).

### Tracing changes from 0.2.0

- With `captureContent: true`, content inside exported spans is masked by default; `redact: false` restores 0.2.0 behaviour.
- The span processor adds `user.id`, `rudderstack.anonymous_id` and the other AI-context attributes to AI spans only, and spans inside `aiTask` never take the requesting person's identity.
- With `productEvents`, span-built events now go to the tracing setup's client (`registerTracing({ analytics })`), not only `configure()`'s.
