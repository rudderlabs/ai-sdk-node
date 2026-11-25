# Tracing

`emitSpans` provides SDK wrapper and manual spans; `@rudderstack/ai/tracing` also provides an optional OpenTelemetry span exporter. Use it when you also want each model and tool span (latency per call, raw OTLP for an LLM observability tool), or when you would rather instrument with OpenTelemetry than wrap clients. Keep your normal OpenTelemetry instrumentation (official `gen_ai` instrumentations, OpenInference, OpenLLMetry, the Vercel AI SDK's `@ai-sdk/otel`); each finished AI span becomes one `ai_otel_span` track event, following [`spec/ai-otel-span-v0.1.schema.json`](../spec/ai-otel-span-v0.1.schema.json). `properties.otlp` is a complete OTLP/JSON `ExportTraceServiceRequest`, so a RudderStack destination can forward it verbatim to Langfuse, Braintrust or any OTLP `/v1/traces` endpoint.

|            | Product events (default)                                  | Tracing (`@rudderstack/ai/tracing`)                                |
| ---------- | --------------------------------------------------------- | ------------------------------------------------------------------ |
| Unit       | One `ai_response_received` per answer, however many calls | One `ai_otel_span` per OpenTelemetry AI span                       |
| Source     | Provider wrappers and framework integrations              | Your existing OpenTelemetry instrumentation                        |
| Use it for | Product analytics: usage, cost, intent, outcome, feedback | Debugging, per-call latency, forwarding to LLM observability tools |

Use both and they join on `interaction_id`, and on `trace_id` with `linkTraceId` ([the join](#the-join)).

## Choose a setup

| Setup                  | Turn on                                                          | You get                                                                                                            |
| ---------------------- | ---------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------ |
| Product only (default) | Wrappers or framework integrations inside `aiInteraction`        | `ai_response_received` and the other product events; no spans                                                      |
| Traces only            | Your OpenTelemetry instrumentation and `registerTracing()`       | One `ai_otel_span` per AI span; no product events unless you pass `productEvents: true`                            |
| Both                   | `configure({ emitSpans: true })` with your wrappers/integrations | Product events plus one `ai_otel_span` per model call, tool, retrieval and agent step; no OpenTelemetry SDK needed |

```ts
// Product only
configure({ analytics });
const openai = wrapOpenAI(new OpenAI());
await aiInteraction({ userId, conversationId }, () => openai.responses.create({ model, input }));

// Traces only: keep your instrumentation (OpenLLMetry, OpenInference, @opentelemetry/instrumentation-openai, ...)
const tracing = registerTracing({ analytics });

// Both: one flag on the product setup
configure({ analytics, emitSpans: true });
const openai = wrapOpenAI(new OpenAI());
await aiInteraction({ userId, conversationId }, () => openai.responses.create({ model, input }));
```

Already exporting OpenTelemetry spans and adding `emitSpans`? Keep the processor: each model call is still sent once ([one span per call](#one-span-per-call-with-the-span-processor)). Examples: [`openai`](../examples/openai) (product only; `EMIT_SPANS=1` adds spans) and [`tracing-openai-instrumentation`](../examples/tracing-openai-instrumentation) (traces only; `TRACING_SETUP=both` adds the wrapper with `emitSpans`, still one span per call). In `both` mode the instrumentation example also registers an in-memory APM exporter and prints the original instrumentation span's name and IDs at shutdown. The SDK span keeps its own span ID and shares the instrumentation span's trace ID.

Install the pinned OpenTelemetry peers (`@opentelemetry/api` `1.9.1`, `@opentelemetry/sdk-trace-base` and `-node` `2.12.0`):

```sh
npm install --save-exact @opentelemetry/api@1.9.1 @opentelemetry/sdk-trace-base@2.12.0 @opentelemetry/sdk-trace-node@2.12.0
npm install --save-exact ai@7.0.154 @ai-sdk/otel@1.0.154   # Vercel AI SDK v7 preset
```

## SDK wrapper and manual spans

`configure({ emitSpans: true })` emits one `ai_otel_span` per logical request through the OpenAI, Anthropic, Bedrock and Google GenAI provider wrappers. It defaults to false and is independent of `emitLlmCalls`. No OpenTelemetry SDK installation is needed. Each chat span starts at request entry, covers SDK retries and stream-usage fallback, and ends once when the invocation settles, independently of product-call admission, including failed, aborted and broken streams. An unread stream finishes when its request signal is cancelled or its interaction ends. A stream response that arrives after its interaction ended finishes as unread/cancelled too. At the latest, `flush()` or `shutdown()` finishes every still-pending wrapper span exactly once as unread/cancelled, using the same error status as an unread stream inside an interaction. Request cancellation finishes the span even while the provider decoder is blocked; the SDK does not read or close the provider stream. Spans bypass product-event sampling and still emit for calls beyond the retention limit. With `emitSpans`, retained provider call events carry the matching `span_id`, including delayed events and events restored from pause snapshots; overflow aggregates omit it.

`asResponse()` finishes only the wrapper span, preserving the unread response body; it records HTTP status without parsed usage or content. `withResponse()` parses and observes the returned data, including streams. Rewrapping a client emits one invocation span on these paths too. Callback reports and internal fallback resends cannot claim that span. New manual or wrapper spans never inherit an ended ambient interaction: they capture the current context, identity and analytics client, without its trace, parent or interaction ID. This also applies to callbacks that run after the interaction ends.

The main entry exports `span()` for tool, retrieval and agent operations:

```ts
import { configure, span } from '@rudderstack/ai';

configure({ analytics, emitSpans: true });
const result = await span(
  {
    name: 'lookup_order',
    operation: 'execute_tool',
    attributes: { 'gen_ai.tool.name': 'lookup_order' },
  },
  async (handle) => {
    handle.setAttributes({ 'app.order_found': true });
    return lookupOrder();
  },
);
```

Operations are `execute_tool`, `retrieval` and `invoke_agent`. Synchronous callbacks return synchronously; promises end after settlement. Errors are recorded and rethrown unchanged. Handles expose readonly `traceId` and `spanId`, `setAttributes()` and idempotent `end()`. With `emitSpans` off, the callback receives a no-op handle (empty IDs). Span setup, capture, normalisation and completion failures use the SDK’s `onError`/warning path and drop or degrade the span; provider work and manual callbacks still run. Standalone manual spans capture identity and track context from the start context; without identity they use the product-event fallback, `anonymousId: "ai_system"`. Ending a span under another context preserves its captured identity.

Manual and wrapper spans nest under the nearest active SDK span through async context. With no SDK parent, a valid active OpenTelemetry context is used if the optional API is available. Otherwise, spans share a random nonzero W3C trace within the interaction, persisted across JSON pause/resume. There is no interaction root span. These internal W3C IDs are independent of the application's `traceId` and `linkTraceId` settings.

All SDK spans keep `context.wrapperLibrary.integration: "tracing"` and schema v0.1. The OTLP attribute `rudderstack.span_source` is `wrapper`, `manual` or `integration`. Chat spans include GenAI provider, request/response model, tokens, finish reasons and error status. Content follows `captureContent`: input/output messages work even with `emitLlmCalls` off, are masked and share the exporter's sensitive-key stripping and size truncation. Nested byte containers and cyclic edges are stripped; Maps use stringified primitive keys and omit object or symbol keys; Sets become arrays.

Google GenAI automatic function calling is a platform limit: one chat span covers the entire request and its AFC turns, and only the final response report has `span_id`. The Node wrapper currently combines those turns into that final product call report.

### One span per call with the span processor

When `emitSpans` and a RudderStack span processor (`registerTracing`, `createSpanProcessor` or the Vercel AI SDK variants) both see a model call, the SDK span is the one sent when it has an analytics client and its mandatory core fits the span size budget with room for completion timing and status. Otherwise the OTel span exports normally, and the SDK span follows its ordinary delivery path.

- An OpenTelemetry model-call span (the conventions [below](#product-events-from-spans): GenAI `chat` / `text_completion` / `generate_content`, OpenInference `LLM`, older OpenLLMetry `llm.request.type`, the Vercel preset's `doGenerate` / `doStream`) that starts inside any active wrapper call or integration chat ancestor in the current interaction is dropped by every RudderStack processor using a shared coverage mark, including across package copies and mixed presets. Manual tool, retrieval and agent middleware do not hide the call ancestor; ancestry stops at the interaction boundary. Other processors receive it unchanged. Exported descendants of a covered OTel model span keep their span IDs in the SDK owner’s trace; direct children use the SDK owner as parent, and deeper parent links stay intact. APM spans and user callbacks keep the original OTel data. Span-built product events still count the call once.
- For an active, still-recording model-call span observed by a processor outside an SDK call in the same open interaction, the first SDK call that starts directly inside it takes its place. The SDK span adopts its trace ID, span ID and parent span ID, and fixes the interaction's SDK trace, including pause snapshots. It sends normally through the SDK's own path; `ai_llm_response_received.span_id` carries the adopted ID. Later direct SDK calls inside that OTel span are ordinary children of that ID. Every RudderStack processor synchronously drops the replaced OTel span at end using a mark shared across processors and package copies. Filters, sampling, batching, tracing-client failures and processor shutdown do not decide SDK call delivery. Streaming completion can send the adopted SDK span after the OTel span ended.
- An outer model-call span with no SDK call inside is exported normally. A newer SDK span in between prevents adoption; the innermost active SDK span decides by start order.

The trade-off: RudderStack receives SDK attributes and the SDK call's timing under the OTel span's IDs, rather than the application's span attributes and timing. Non-RudderStack processors (APM) receive the original OTel span unchanged. No SDK attributes are copied onto it; usual processor identity tagging still applies.

Matching uses active context nesting, never times or model names. Limits:

- An SDK span that replaced or covered an OTel span sheds optional fields in this order after ordinary string truncation: (1) content span/resource/scope attributes and events identified by [`span-content-keys-v0.1.json`](../spec/fixtures/span-content-keys-v0.1.json), OTLP `status.message` and property `status_message`; (2) all other optional span attributes, resource/scope attributes, events, links, optional `gen_ai` entries and properties, and span `droppedAttributesCount`, `droppedEventsCount`, `droppedLinksCount`. Each group sheds largest compact-JSON UTF-8 value first; ties follow the [shared delivery rule](../spec/fixtures/FIXTURE-FORMAT.md#sdk-span-delivery-budget). The message identity/context, span IDs/name/kind/timing/status, session/interaction/conversation IDs, OTLP envelope/scope and core GenAI summary are never shed. Core span attribute keys, when present at admission, are `gen_ai.operation.name`, `gen_ai.provider.name`, `gen_ai.system`, `gen_ai.request.model`, `gen_ai.conversation.id`, `rudderstack.interaction_id`, `rudderstack.span_source`, `user.id`, `rudderstack.anonymous_id`. String shortening or shedding sets `truncated: true`; an ordinary oversized non-dedup span still drops.
- When RudderStack processors replace an OTel model span, the SDK span is the one kept; if the SDK's own client fails to deliver, that span is lost, as the call's product events are.
- If an earlier processor or admission hook already sent a child under an OTel model’s original IDs before RudderStack observed that parent, keep the original OTel parent as well as the SDK span. Buffered children still resolve to the SDK owner at export.
- Instrumentations that never make their span active cannot be matched.
- An OpenAI Agents generation or response whose start callback arrives after a child reserved its ID repoints that reservation and unsent children only if no child was sent. If any child was already sent, it keeps the reserved ID, clears the replacement mark and sends normally; the OTel span also exports, preserving both trees.
- The bare `RudderStackSpanExporter` has no start hook; use the processor.
- A span is classified when it starts: model-call attributes added later cannot enable adoption. A recording unsampled span observed at start is eligible.
- An explicit `rudderstack.interaction_id` present before processor identity tagging and different from the ambient interaction's ID prevents coverage or adoption by that ambient interaction. Only the open, unpaused interaction it names can cover or adopt it through its own SDK calls; ended, paused or unknown routes export normally. Spans with no explicit ID or the ambient interaction's own ID deduplicate as above. Ended spans never adopt.

## Entry points

| Entry                                   | Exports                                                                                                                                                                                                                                                                                                                                                                                    |
| --------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `@rudderstack/ai/tracing`               | `registerTracing`, `createSpanProcessor`, `RudderStackSpanExporter`, `isAiSpan`, `defaultIdentity`, `isContentAttribute`, `isContentEvent`, the content and default constants (`CONTENT_*`, `SCOPED_CONTENT_ATTRIBUTE_KEYS`, `ALWAYS_STRIPPED_ATTRIBUTE_PREFIXES`, `DEFAULT_EVENT_NAME`, `DEFAULT_MAX_EVENT_BYTES`, `SCHEMA_VERSION`, `IDENTITY_ATTRIBUTES`) and the option and OTLP types |
| `@rudderstack/ai/tracing/vercel-ai-sdk` | `registerVercelAISDKTracing`, `createVercelAISDKSpanProcessor`, `RudderStackVercelAISDKExporter`; needs `ai` v7 and `@ai-sdk/otel`                                                                                                                                                                                                                                                         |

Other exports of these entries (`spanToTrackMessage`, `summarizeGenAi`, the attribute-name constants, `VERCEL_AI_SDK_PRESET`, ...) are deprecated and removed in 1.0.

## Setup

```ts
import { configure } from '@rudderstack/ai';
import { registerTracing } from '@rudderstack/ai/tracing';

configure({ analytics });
const tracing = registerTracing(); // or registerTracing({ analytics, resource, spanProcessors })

// ... register your GenAI instrumentation (OpenInference, OpenLLMetry, @opentelemetry/instrumentation-openai, ...) and run your app ...

await tracing.shutdown(); // on exit: exports pending spans, waits for classifications, flushes the client
```

`flush()` from `@rudderstack/ai` also flushes the tracing setup's client; the span processor's `forceFlush()` waits for classifications and flushes the client too.

`registerTracing` creates a `NodeTracerProvider` with RudderStack's span processor and registers it globally; it returns a `TracingHandle` (`tracerProvider`, `spanProcessor`, `forceFlush()`, `shutdown()`). It throws when a global tracer provider is already registered (another vendor's, or its own from an earlier call), because OpenTelemetry keeps the first one and the new provider would export nothing; pass `setGlobal: false` to skip global registration. Already building a tracer provider (or using `NodeSDK`)? Add the processor instead; OpenTelemetry JS 2.x providers take processors at construction:

```ts
import { createSpanProcessor } from '@rudderstack/ai/tracing';

const provider = new NodeTracerProvider({
  spanProcessors: [createSpanProcessor({ analytics }), yourOtlpProcessor],
});
provider.register();
```

`RudderStackSpanExporter` is the bare `SpanExporter`, for your own `BatchSpanProcessor`.

## Vercel AI SDK v7

AI SDK v7 moved OpenTelemetry into `@ai-sdk/otel`: once an integration (`OpenTelemetry` or `LegacyOpenTelemetry`) is registered with `registerTelemetry`, every `generateText` / `streamText` / `embed` / tool call is traced through the global tracer provider.

Add RudderStack's **span processor**, not only its exporter. Its `onStart` tags each span with the active `aiContext` / `aiInteraction` (`user.id`, `rudderstack.anonymous_id`, `gen_ai.conversation.id`, `rudderstack.interaction_id`), and with `linkTraceId: true` sets the interaction's `trace_id`: that is [the join](#the-join).

**Already running OpenTelemetry** (an observability vendor's processor or exporter, `@vercel/otel`, `NodeSDK`): add `createVercelAISDKSpanProcessor()` next to your existing processors and keep your AI SDK integration. Next.js `instrumentation.ts` with `@vercel/otel` ([`examples/tracing-nextjs`](../examples/tracing-nextjs)):

```ts
export async function register() {
  if (process.env.NEXT_RUNTIME !== 'nodejs') return;
  const { registerOTel } = await import('@vercel/otel');
  const { LegacyOpenTelemetry } = await import('@ai-sdk/otel');
  const { registerTelemetry } = await import('ai');
  const { createVercelAISDKSpanProcessor } = await import('@rudderstack/ai/tracing/vercel-ai-sdk');

  registerOTel({
    serviceName: 'chat',
    // 'auto' keeps @vercel/otel's default processors; add other vendors' processors here too.
    spanProcessors: ['auto', createVercelAISDKSpanProcessor({ analytics })],
  });
  registerTelemetry(new LegacyOpenTelemetry());
}
```

On Vercel, `@vercel/otel` flushes every processor at the end of each request. Also register the SDK's `flush()` with Vercel's request lifetime so asynchronous classifications and product events finish before the serverless invocation is frozen:

```ts
import { flush } from '@rudderstack/ai';
import { waitUntil } from '@vercel/functions';

export async function POST(request: Request) {
  const response = await handleRequest(request);
  waitUntil(flush());
  return response;
}
```

Call `waitUntil(flush())` after the interaction or AI SDK response has completed; it does not delay the HTTP response. See the complete [`tracing-nextjs`](../examples/tracing-nextjs) route. `NodeSDK` from `@opentelemetry/sdk-node`, beside another vendor's processor:

```ts
const sdk = new NodeSDK({
  spanProcessors: [createVercelAISDKSpanProcessor({ analytics }), otherVendorSpanProcessor],
});
sdk.start();
registerTelemetry(new LegacyOpenTelemetry()); // or new OpenTelemetry({ runtimeContext: true })
```

**No OpenTelemetry yet:** `registerVercelAISDKTracing()` creates and registers a `NodeTracerProvider` with the processor, then registers `new OpenTelemetry({ runtimeContext: true })`:

```ts
import { registerVercelAISDKTracing } from '@rudderstack/ai/tracing/vercel-ai-sdk';

const tracing = registerVercelAISDKTracing({ analytics });
await generateText({
  model: openai('gpt-5-mini'),
  prompt,
  // Only runtime context keys listed in includeRuntimeContext reach telemetry.
  runtimeContext: { userId: 'user_123', sessionId: 'chat_9' },
  telemetry: {
    functionId: 'support-chat',
    includeRuntimeContext: { userId: true, sessionId: true },
  },
});
```

It takes every `registerTracing` option plus `aiSDKTelemetry` (options for `@ai-sdk/otel`'s `OpenTelemetry`, default `{ runtimeContext: true }` with a `tracer` from the new provider; your values win) and `registerAISDKTelemetry` (default: register unless an integration exists, below). Every registered integration traces each call again, so it skips its own when an `OpenTelemetry` or `LegacyOpenTelemetry` integration is already registered; that one must use the global tracer (no `tracer` option) for its spans to reach RudderStack. `true` always registers, `false` never does. It cannot see an integration registered after it: register one. Like `registerTracing`, it throws when a global tracer provider already exists, before registering any AI SDK integration.

**Exporter only (raw spans, no join):** `RudderStackVercelAISDKExporter` goes wherever a `SpanExporter` does (`registerOTel({ traceExporter })`, `new BatchSpanProcessor(exporter)`). Spans then carry only what the instrumentation set: no `interaction_id`, no AI-context identity or conversation, and `ai_response_received` gets no `trace_id`.

Both integrations work. The preset fills the `gen_ai` summary from GenAI semconv attributes (`OpenTelemetry`) or from the AI SDK's `ai.model.*`, `ai.usage.*`, `ai.response.*` and `ai.operationId` attributes (`LegacyOpenTelemetry`). Runtime context keys listed in `telemetry.includeRuntimeContext` arrive as `ai.settings.context.<key>` from both (`OpenTelemetry` needs `runtimeContext: true`); AI SDK v6 `telemetry.metadata` arrived as `ai.telemetry.metadata.<key>` and is read as a fallback. See [Identity](#identity) for the keys.

## Options

Accepted by `RudderStackSpanExporter`, `createSpanProcessor` (`SpanProcessorOptions`) and `registerTracing` (`RegisterTracingOptions`), and their Vercel equivalents:

| Option                                    | Default                                    | Description                                                                                                                                                                                                                      |
| ----------------------------------------- | ------------------------------------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `analytics`                               | `configure()`'s client                     | RudderStack client. Registration throws when neither is set. Without `flush()`, nothing is flushed.                                                                                                                              |
| `captureContent`                          | `configure()`'s `captureContent` (`false`) | Keep prompts, completions, tool arguments/results (per kind with `{ spans: { messages, toolCalls, http } }`, see [Content capture](configuration.md#content-capture)) and content span events. An explicit value wins.           |
| `exportAllSpans`                          | `false`                                    | Export every span, not only AI spans.                                                                                                                                                                                            |
| `filter`                                  | `isAiSpan`                                 | Custom `(span) => boolean`; replaces the default filter and `exportAllSpans`.                                                                                                                                                    |
| `resolveIdentity`                         | see [Identity](#identity)                  | `(span) => ({ userId?, anonymousId? })`.                                                                                                                                                                                         |
| `maxEventBytes`                           | `32000`                                    | Budget for the event the SDK builds, including properties, context and identity; longer attribute values get truncated. Values above 32000 are capped, since the RudderStack client logs a message over 32 KiB with its payload. |
| `eventName`                               | `ai_otel_span`                             | Track event name.                                                                                                                                                                                                                |
| `extraProperties`                         | -                                          | Object or `(span) => object` merged into `properties` (cannot override SDK keys).                                                                                                                                                |
| `processor`                               | `batch`                                    | Processor/setup only. `simple` exports each span as it ends (serverless).                                                                                                                                                        |
| `batchConfig`                             | OTel defaults                              | Processor/setup only. `BatchSpanProcessor` tuning.                                                                                                                                                                               |
| `propagateIdentity`                       | `true`                                     | Processor/setup only. Copy `user.id`/`session.id` from parent to child spans at start.                                                                                                                                           |
| `linkTraceId`                             | `false`                                    | Processor/setup only. Set the interaction's `trace_id` from the first span started in it, when the app passed none ([the join](#the-join)). Off by default: `trace_id` is the app's own tracing ID.                              |
| `productEvents`                           | `false`                                    | Processor/setup only. Product events from spans, see [below](#product-events-from-spans).                                                                                                                                        |
| `resource`, `spanProcessors`, `setGlobal` | -, `[]`, `true`                            | Setup only. Provider resource, extra processors, global registration.                                                                                                                                                            |

**AI spans** (default filter): spans with any `gen_ai.*` attribute (GenAI semantic conventions), an OpenInference `openinference.span.kind` attribute, a Traceloop tool (`traceloop.span.kind = "tool"`), or an AI SDK `ai.operationId` attribute.

## Identity

SDK wrapper and manual spans use the identity captured when they start, with `ai_system` as the anonymous product-event fallback. The following defaults apply to the optional OpenTelemetry exporter.

`userId` comes from `user.id`, then Traceloop's `traceloop.association.properties.user_id`; `anonymousId` from `rudderstack.anonymous_id`, then `session.id`, then `traceloop.association.properties.session_id` (each from the span, then resource attributes), else the trace id, so every span of a trace lands on one anonymous profile and the span that carries `user.id` stitches it to the user. The span processor copies identity attributes from parent to child spans, because instrumentations usually set them on the root span only.

After those defaults, the Vercel preset reads AI SDK runtime context, `ai.settings.context.<key>`, then v6 metadata, `ai.telemetry.metadata.<key>`. First match wins:

| Field             | Precedence                                                                                            |
| ----------------- | ----------------------------------------------------------------------------------------------------- |
| `userId`          | `user.id` (instrumentation, else `aiInteraction` / `aiContext`), Traceloop, then `userId`             |
| `anonymousId`     | `rudderstack.anonymous_id`, `session.id`, Traceloop, then `anonymousId`, `sessionId`, else trace id   |
| `session_id`      | `session.id`, then `sessionId`                                                                        |
| `conversation_id` | `gen_ai.conversation.id` (instrumentation, else `aiInteraction` / `aiContext`), then `conversationId` |

So an active interaction wins over per-call runtime context, keeping spans on the identity of the product events they join.

Outside `aiContext`, set identity with your instrumentation's own API and the defaults above pick it up: OpenInference's `setUser` / `setSession` context helpers (`@arizeai/openinference-core`), Traceloop's `withAssociationProperties({ user_id, session_id })`, or `user.id` / `session.id` baggage copied onto spans by `@opentelemetry/baggage-span-processor`.

## The join

When a span starts inside `aiContext()` or an interaction, the span processor adds, never overwriting a value the instrumentation set:

- `user.id` and `rudderstack.anonymous_id` from the interaction's (or context's) `userId` and `anonymousId`;
- `gen_ai.conversation.id` from its `conversationId`, on AI spans only (so HTTP or database spans do not start passing the AI-span filter);
- `rudderstack.interaction_id` from the active interaction.

Span events carry `properties.interaction_id` and `properties.conversation_id` when available: join on them in the warehouse. `trace_id` is opt-in. By default `ai_response_received.trace_id` is only what the app set (`traceId` or `setTraceId()`). With `linkTraceId: true` on the processor (`registerTracing`, `createSpanProcessor` and the Vercel AI SDK variants), the first span started inside an interaction that has no `trace_id` (any span, not only AI spans) sets it to that span's trace id, so `ai_response_received.trace_id` matches the spans' `trace_id`. An app value wins: one passed as `traceId` is kept, and a later `setTraceId()` replaces the linked one. MCP tool calls from the OpenAI Agents SDK follow the same rule through `rudderStackMcpToolMeta()`: `com.rudderstack/interaction_id` always, `com.rudderstack/trace_id` when the interaction has a `trace_id`, and the W3C `traceparent` only when `linkTraceId` linked the interaction and the active span is in that trace. With neither an app value nor `linkTraceId`, the answer and its MCP tool calls have no `trace_id` ([MCP joins](mcp.md#joining-the-calling-agent)). [`examples/chat-app`](../examples/chat-app) shows it with `RUDDERSTACK_TRACING=1`, and [`examples/tracing-nextjs`](../examples/tracing-nextjs) in a Next.js route handler.

## Product events from spans

With `productEvents: true` (on `createSpanProcessor`, `registerTracing` or their Vercel equivalents), the span processor records each finished model-call span of an open `aiInteraction()` as a call of that interaction, as a wrapper would. Its `ai_response_received` (and `ai_llm_response_received` with `emitLlmCalls`) then carries models, tokens, cost, tool calls, finish reason and status without any wrapper:

```ts
registerTracing({ analytics, productEvents: true }); // plus your OpenTelemetry instrumentation
await aiInteraction({ userId, conversationId }, () => generateText({ model, prompt }));
```

Explicit mode only: spans count only inside `aiInteraction()` (they carry its `rudderstack.interaction_id` from `onStart`). Spans outside an interaction, and spans that end after it ended, produce no product events. `ai_user_prompt_created` and `ai_user_action` are unchanged. The product events go to the tracing setup's client (`analytics` there, else `configure()`'s), like an integration's.

Which spans count, one per model request (agent, workflow, step and embedding spans never do):

| Convention                                  | Model call                                                                                                         | Tool call                                                |
| ------------------------------------------- | ------------------------------------------------------------------------------------------------------------------ | -------------------------------------------------------- |
| GenAI semconv (also OpenLLMetry, AI SDK v7) | `gen_ai.operation.name` `chat`, `text_completion`, `generate_content`                                              | `execute_tool` (`gen_ai.tool.call.id`)                   |
| OpenInference                               | `openinference.span.kind` `LLM`                                                                                    | `TOOL` (`tool_call.id`, `tool.id`)                       |
| Traceloop / OpenLLMetry tools               | -                                                                                                                  | `traceloop.span.kind = "tool"` (`traceloop.entity.name`) |
| Older OpenLLMetry                           | `llm.request.type` `chat`, `completion`                                                                            | -                                                        |
| Vercel preset, `LegacyOpenTelemetry`        | `ai.generateText.doGenerate`, `ai.streamText.doStream`, `ai.generateObject.doGenerate`, `ai.streamObject.doStream` | `ai.toolCall` (`ai.toolCall.id`)                         |

The first convention a span carries decides. Provider, model (response, else request), tokens (input including cache reads and writes, as GenAI semconv defines it), finish reason, response id and time to first token come from the span; cost from your registered prices. A span with status `ERROR` is a failed call (unpriced, like any failed call), its `error_type` from `http.response.status_code`, `error.type` or the exception event (429 is `rate_limit`, 408/504 `timeout`, aborts `cancelled`). With content capture on and no `responseText` passed to `end()`, `response_text` is the output text of the last successful model-call span; prompt text never comes from spans. Calls from spans carry `integration: "tracing"` (`"tracing/vercel-ai-sdk"` with the Vercel preset) when they are the interaction's first call.

Span mapping rules (SDK-6898; shared cases in [`tracing-product-events-v0.1.json`](../spec/fixtures/tracing-product-events-v0.1.json)):

- Nested model calls: skip a model-call span only when a retained descendant model-call span in the same trace carries a response ID or usage attributes, and either has a response ID or shares any exact response/request model name with an overlapping time window (inclusive endpoints). The parent must have no response ID or the same response ID as that descendant; different response IDs keep both calls even when the model and time window match. A descendant with no usage attributes and no response ID never suppresses its richer parent; explicit zero token counts are usage evidence. A failed parent is skipped only for a failed descendant with the same model and overlapping window; a successful fallback never removes its failure. Keep the descendant. This includes ADK Go `generate_content` with a direct `anthropic.messages.create` child and descendants through non-model spans. Nesting alone is insufficient: different or unknown models without a response ID remain separate calls.
- OpenInference prep spans: skip an `openinference.span.kind = "LLM"` model-call span only if it has no token-usage attributes in any supported convention (including input, output and cache counts; zero counts are usage), no response ID, no output messages or text (including tool-only output), and status other than `ERROR`; another unrelated model-call span with usage (neither ancestor nor descendant) must share its interaction and trace and start between this span's start minus **1 ms** and the interaction end, inclusive. This covers overlapping calls and later LlamaIndex `_prepare_chat_with_tools` / `achat` root siblings in either end order. A lone span, a failed span, or usage in another trace/interaction cannot trigger this rule.
- Counting at End: every model-call span records immediately, retaining internal trace/span IDs, parent/ancestor IDs, raw request/response model, response ID, timing, usage/output presence, ERROR status and OpenInference LLM kind. These tags never appear in product or exported span events. After interaction finalizers, the interaction's synchronous end path applies both rules once to recorded span calls, before pending call events, totals, costs, breakdowns, primary model and answer selection. Skipped calls cannot provide evidence. Cycles are handled conservatively so a group retains a call. A call whose event was already emitted by an earlier adapter match is kept and counted, even if later spans make it redundant; published call events must agree with answer totals. Remaining pending calls close skipped positions in `call_index`. Processor/SDK flush and processor shutdown do not settle or hold model calls. At `maxCallsPerInteraction`, folded calls count conservatively and cannot provide individual span evidence; non-model ancestry is bounded by `maxMapEntries`.
- Pause/resume: pause finalizes and filters its segment before publishing its totals and pending calls, then clears that segment's calls and ancestry. Its calls do not count again after resume. Calls recorded during call/tool delivery passes before totals are captured join the paused segment. Calls accepted after capture remain pending for the next segment before the pause snapshot is returned. Those pending calls carry the same internal tags, including resolved ancestors through non-model spans, in `pending_calls[].span_source`; JSON restoration retains and validates them, so End can apply the rules across resume. Older snapshots without tags count conservatively.
- Cache writes: `gen_ai.usage.cache_write.input_tokens` takes precedence over `gen_ai.usage.cache_creation.input_tokens`, then `gen_ai.usage.cache_creation_input_tokens`, then `llm.token_count.prompt_details.cache_write`. Use the first valid nonnegative integer, including zero. Map it once to `cache_write_tokens` and apply the same cache-write price as cache creation; never sum aliases.
- Provider API IDs: product calls map only `anthropic.messages` → `anthropic`, `openai.chat` / `openai.responses` → `openai`, and `google.generative-ai` → `gcp.gemini`. The first three are provider IDs in AI SDK v7's installed `@ai-sdk/anthropic` 4.0.89 and `@ai-sdk/openai` 4.0.103 `src/*-provider.ts`; the Google ID is already documented in [`providers-v0.1.json`](../spec/fixtures/providers-v0.1.json). Apply this explicit allow-list after the existing lowercase step; never split arbitrary names at a dot. `aws.bedrock`, `gcp.vertex_ai`, `gcp.gemini`, `azure.ai.openai`, `azure.ai.inference` and unknown dotted names stay unchanged. Raw OTLP provider attributes and the GenAI provider summary keep the reported label.
- Semantic Kernel: when `gen_ai.response.finish_reasons` is absent, read singular `gen_ai.response.finish_reason`. Strip the prefix through the last dot and lowercase the value: `FinishReason.STOP` / `STOP` → `stop`, `LENGTH` → `length`, `TOOL_CALLS` → `tool_calls`, `CONTENT_FILTER` → `content_filter`, case-insensitively. Unknown suffixes are lowercased too. Existing plural values keep their precedence and spelling.
- Traceloop / OpenLLMetry: after GenAI and OpenInference classification, `traceloop.span.kind = "tool"` identifies one `execute_tool` execution. Read the tool name from `traceloop.entity.name` after `gen_ai.tool.name` / `tool.name`, and arguments/result from `traceloop.entity.input` / `traceloop.entity.output` after the existing tool content keys. Successful and failed executions count in `tool_breakdown`; these entity content keys follow `captureContent` and masking. The default AI-span filter also exports these tools and attaches interaction context when they start.
- Mirascope native ops: parse `mirascope.response.usage` only if it is a JSON string of at most 64 KiB (65,536 UTF-8 bytes). Ignore malformed JSON, non-object JSON and invalid counts without throwing. Mirascope 2.8.2's `serialize_mirascope_usage` writes `input_tokens`, `output_tokens`, `cache_read_tokens`, `cache_write_tokens`, `reasoning_tokens` and `total_tokens`; map only the first four as independent fallbacks after existing GenAI and OpenInference usage keys. Zero counts are valid and existing counts win. Input tokens already include cache reads/writes; do not add them again. Ignore reasoning/total counts rather than deriving missing usage. Cache counts use registered cache pricing.

OpenLLMetry Anthropic instrumentation 0.63.0 can overcount streamed output before emitting the span: it adds cumulative message-delta usage to message-start usage. The mapper copies the output count directly, without summing deltas or total-token attributes. Streamed output from that version can read one token high; it's an upstream issue.

**Wrapper and spans together count each call once.** A call with the same provider response id is recorded once. A call without a shared response id matches the closest overlapping call (in time, within a millisecond) from the same provider and model (the response model may extend the requested one) reported by the other source, each call matched at most once, keeping the wrapper's token counts; calls that do not overlap, or name different models, stay separate. A tool span without a call id completes the same tool's call a wrapper counted, rather than adding one.

## Frameworks through OpenTelemetry

### Convex

Verified with `convex` `1.50.0` and `@convex-dev/agent` `0.7.9`, using Vercel AI SDK v7 GenAI-semconv spans in a Node action:

```sh
npm install --save-exact convex@1.50.0 ai@7.0.154 @ai-sdk/anthropic@4.0.89 @ai-sdk/otel@1.0.154
npm install --save-exact @convex-dev/agent@0.7.9 convex-helpers@0.1.127 react@19.3.1 # optional agent component
```

Install the [OpenTelemetry peers](#tracing) too. Inside a `"use node"` action, import `BasicTracerProvider` from `@opentelemetry/sdk-trace-base`, `OpenTelemetry` from `@ai-sdk/otel`, `createSpanProcessor` from `@rudderstack/ai/tracing`, and `configure` / `aiInteraction` from `@rudderstack/ai`:

```ts
configure({ analytics, captureContent: false });
const provider = new BasicTracerProvider({
  spanProcessors: [createSpanProcessor({ analytics, productEvents: true, processor: 'simple' })],
});
const telemetry = {
  recordInputs: false, // also keeps tool descriptions and schemas off the spans
  recordOutputs: false,
  integrations: [new OpenTelemetry({ tracer: provider.getTracer('convex-action') })],
};
try {
  await aiInteraction({ analytics, userId, conversationId }, () =>
    generateText({ model, prompt, telemetry }),
  );
} finally {
  await provider.forceFlush(); // after the interaction ends, before the action returns
}
```

The default Convex runtime cannot load the SDK's Node APIs; `aiInteraction` async context works in Node actions. An anonymous local backend needs no Convex account (`CONVEX_AGENT_MODE=anonymous npx convex dev` with this version). Fully consume streams inside the interaction, and flush after it ends. Pass one telemetry integration per call; registering integrations again on successive actions can duplicate calls or retain an earlier client. Keep `recordInputs: false` while `captureContent` is off: with inputs recorded, the AI SDK puts tool descriptions and schemas in `gen_ai.tool.definitions`, which the processor strips with content capture off. The same setup works around the agent component's `generateText` / `streamText`; register the component and supply a thread. The component stores the thread's prompts and outputs in Convex by default, whatever `captureContent` says; pass `storageOptions: { saveMessages: 'none' }` where that is unwanted. If you use `LegacyOpenTelemetry`, replace `createSpanProcessor` with `createVercelAISDKSpanProcessor` ([Vercel preset](#vercel-ai-sdk-v7)); the generic processor exports its `ai.*` spans but does not build model or tool product events from them.

## Span events

| Field                                   | Description                                                                                                                                                                  |
| --------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `messageId`                             | `<trace_id>-<span_id>`, so retries de-duplicate.                                                                                                                             |
| `timestamp`                             | Span end time.                                                                                                                                                               |
| `properties.schema_version`             | `"0.1"`.                                                                                                                                                                     |
| `trace_id`, `span_id`, `parent_span_id` | Lowercase hex; `parent_span_id` is `null` for roots.                                                                                                                         |
| `span_name`, `span_kind`                | Span name; `internal` / `server` / `client` / `producer` / `consumer`.                                                                                                       |
| `start_time`, `end_time`, `duration_ms` | UTC ISO 8601 (millisecond precision); duration with microsecond precision.                                                                                                   |
| `status_code`, `status_message`         | `unset` / `ok` / `error`, plus the masked message when set and `captureContent` is on.                                                                                       |
| `session_id`                            | From `session.id` (or AI SDK runtime context).                                                                                                                               |
| `interaction_id`, `conversation_id`     | From `rudderstack.interaction_id` and `gen_ai.conversation.id` (or AI SDK runtime context), when present.                                                                    |
| `gen_ai`                                | GenAI summary: `provider_name`, `operation_name`, `request_model`, `response_model`, `input_tokens`, `output_tokens`, `finish_reasons`, `conversation_id`. GenAI spans only. |
| `truncated`                             | `true` when attribute values were shortened to fit the size limit.                                                                                                           |
| `otlp`                                  | Complete OTLP/JSON `ExportTraceServiceRequest` holding this one span.                                                                                                        |
| `context.wrapperLibrary`                | `{ name: "@rudderstack/ai", version, integration: "tracing" \| "tracing/vercel-ai-sdk" }`, beside the client's own `context.library`.                                        |

Token usage is reported on every span that carries it: an AI SDK `invoke_agent` root span totals its `chat` child spans. Sum `operation_name = 'chat'` spans (or roots only) to avoid double counting.

## Tracing privacy

Content capture is off by default. Before export, the exporter removes the attributes and span events listed in the exported `CONTENT_ATTRIBUTE_KEYS`, `CONTENT_ATTRIBUTE_PREFIXES`, `CONTENT_EVENT_NAMES` and `CONTENT_EVENT_NAME_PATTERN` (identical in the Python SDK):

- GenAI semantic conventions: `gen_ai.input.messages`, `gen_ai.output.messages`, `gen_ai.system_instructions`, `gen_ai.tool.call.arguments` / `.result`, `gen_ai.retrieval.*`, legacy `gen_ai.prompt*` / `gen_ai.completion*`, and the `gen_ai.<role>.message`, `gen_ai.choice` and `gen_ai.client.inference.operation.details` events;
- OpenInference: `input.value`, `output.value`, `llm.input_messages*`, `llm.output_messages*`, `llm.prompts*`, `llm.prompt_template.*`, retrieval, embedding and reranker documents;
- Vercel AI SDK: `ai.prompt*`, `ai.response.text` / `.object` / `.reasoning` / `.toolCalls` / `.files`, `ai.toolCall.args` / `.result`, `ai.value(s)`, `ai.embedding(s)` and similar;
- OpenLLMetry: `traceloop.entity.input`, `traceloop.entity.output`;
- Pydantic AI (its default `include_content=True`): `pydantic_ai.all_messages`, `all_messages_events`, `final_result`, `tool_arguments` / `tool_response`, `pydantic_ai.tool.deferral.metadata`, `pydantic_ai.decision.state` / `.questions` / `.route_questions` / `.answers`, `model_request_parameters`, `model_settings` and `embedding_settings`, plus `prompt` and `inputs` on spans from its `pydantic-ai` instrumentation scope only (`SCOPED_CONTENT_ATTRIBUTE_KEYS`);
- tool definitions: `gen_ai.tool.definitions`;
- Mirascope: `mirascope.response.messages`, `mirascope.response.content`, `mirascope.trace.arg_values`, `mirascope.trace.output` and `mirascope.annotation.reasoning`, plus its native `error.message` on spans from its `mirascope.llm` and `mirascope.ops` scopes, handled like `exception.message`. A custom Mirascope tracer name doesn't match, so its `error.message` is exported as is.
- Eve: `ai.response.tool_calls`, plus `agent.session.title` and `agent.channel.delivery.input` on spans from its `eve.agent` scope.

Pydantic AI's `metadata` (run metadata your app passes) and `gen_ai.agent.description` (written by your app) are exported as they are; keep personal data out of them.

With capture off, status descriptions and `exception.message` / `exception.stacktrace` on exception events are also removed; status codes, `exception.type` and other exception attributes are kept, and captured error text is masked with capture on. The known content-key stripping/masking and always-stripped attribute rules apply to span, event, resource, instrumentation scope and link attributes; app-defined custom attributes are outside this policy.

Other events keep their non-content attributes. Set `captureContent: true` (or `configure({ captureContent: true })`) to keep content. With capture on, captured content is [masked](../README.md#privacy) like product-event text: every string inside object and array values is masked recursively, non-string leaves are kept, and any withheld nested string drops the whole attribute. Caller spans are not mutated. Per-call HTTP headers the Vercel AI SDK records (`ai.request.headers.*`, which can hold API keys) are never exported; neither are HTTP headers (`http.request.header.*`, `http.response.header.*`), client addresses (`client.address`, `network.peer.address`, `http.client_ip`, `net.peer.ip`), user agents (`user_agent.original`, `http.user_agent`) or `url.query`. URLs (`url.full`, `url.path`, `http.url`, `http.target`) are kept only with explicit `captureContent.spans.http`, without query strings or fragments (`url.path` as is; `http.route` is kept), which HTTP spans carry with `exportAllSpans`. `ai.response.providerMetadata` counts as content. Identity attributes (`user.id`, `session.id`, `rudderstack.anonymous_id`, `rudderstack.interaction_id`, `gen_ai.conversation.id`, AI SDK runtime context you opt in to) are not content and are kept. The span processor adds them only to AI spans, never to HTTP, database or other spans that may go to other exporters; inside `aiTask`, spans never take the requesting person's identity from a parent span; outside an interaction, AI spans take the browser cookie identity of the `aiContext`.

## Size limits, forwarding and diagnostics

- The exporter keeps the event the SDK builds (properties, context and identity) within `maxEventBytes` (default 32000). The analytics client may add its own small envelope fields: type, channel, library, integrations and timestamps. These added fields are outside this budget. When the serialized event exceeds it, the exporter repeatedly shortens the longest attribute string value inside `otlp` (UTF-8 safe, suffixed `...[truncated]`) and sets `truncated: true`. A span that still does not fit is dropped with a diagnostic warning.
- `properties.otlp` is standard OTLP/JSON (hex ids, nanosecond timestamps and int64 values as strings), forwardable as is: `POST <endpoint>/v1/traces` with `content-type: application/json`. Tests can post every payload to a real OpenTelemetry Collector.
- Tracing never throws into your app. Mapping errors are logged through OpenTelemetry's `diag` logger (`diag.setLogger(new DiagConsoleLogger(), DiagLogLevel.WARN)`), and a failing RudderStack client produces a `FAILED` export result (delivery errors themselves go to the client's `errorHandler` option).

## Compatibility

| Package                                   | Supported                              | Tested in CI         |
| ----------------------------------------- | -------------------------------------- | -------------------- |
| `@opentelemetry/api`                      | `^1.9.0`                               | 1.9.0 and latest 1.x |
| `@opentelemetry/sdk-trace-base` / `-node` | `^2.0.0`                               | 2.0.0 and latest 2.x |
| `@ai-sdk/otel` (Vercel AI SDK v7 preset)  | `^1.0.0`                               | 1.0.0 and latest 1.x |
| `ai` (Vercel AI SDK v7 preset)            | `>=5.0.0 <8.0.0`; the preset needs 7.x | 7.0.0 and latest 7.x |

## Upgrading from 0.4.0

- The span processor no longer sets the interaction's `trace_id` from spans by default; pass `linkTraceId: true` to keep that ([the join](#the-join)). `interaction_id` still joins spans and product events.

## Upgrading from 0.2.0

- With `captureContent: true`, content inside exported spans is masked by default; `redact: false` restores 0.2.0 behaviour.
- The span processor adds `user.id`, `rudderstack.anonymous_id` and the other AI-context attributes to AI spans only, and spans inside `aiTask` never take the requesting person's identity.
- With `productEvents`, span-built events now go to the tracing setup's client (`registerTracing({ analytics })`), not only `configure()`'s.

Wrapped OpenAI and Anthropic calls consumed with `.asResponse()` emit one wrapper span when the raw HTTP response settles, without reading its body. Its status follows the HTTP response and it includes `http.response.status_code`; usage and response content are unavailable. `.withResponse()` parses normally and includes available usage. Reading or parsing the same request again never emits another span. A request that settles after its interaction ends still emits its span with the original interaction, trace and parent IDs; its product call event remains dropped. Separate requests with the same provider response ID each emit a span, while the deduplicated product call event joins the first request's span.

With `emitSpans: true`, framework integrations emit spans with
`rudderstack.span_source: integration`. LangChain chains use `invoke_agent`, model
runs use `chat`, tools use `execute_tool`, and retrievers use `retrieval`; their
parents follow `parentRunId`. The handler uses LangChain's synchronous tracer-start
protocol to enter the run context before provider work, including parallel runs.
Pass the handler in the invocation configuration so it sees the whole tree.
OpenAI Agents spans follow SDK `parentId`, including agents, handoffs, function
tools, nested agents used as tools, and generation/response spans. Structural
SDK task, turn and custom nodes also use `invoke_agent`. Agents SDK tracing must
be enabled. Roots inherit an active SDK span (or OTel parent) and the interaction
trace, just like `span()`.

Integration model spans own their calls: wrapped provider clients executing inside
these model contexts join the same span ID and add provider metadata, instead of
emitting another model span. Wrappers called inside a chain, tool or agent get a
child span. This is context-based deduplication; work that loses framework context
cannot be joined through explicit IDs. `captureContent` controls all span input,
output, tool arguments/results and retrieved documents; ordinary product events
keep their existing behavior when spans are off.

Claude queries emit a root `invoke_agent` span per query turn. Task/Agent tool calls
emit subagent `invoke_agent` spans; model turns and tools use
`parent_tool_use_id` to find that parent. Claude runs providers in its CLI process,
so spans measure the message observations available in Node, rather than unseen
provider request timing. A streamed message start begins a model span; repeated
assistant fragments share the message ID. Model turns settle at the next turn,
subagent completion or query result. Subagent activity whose launching tool was
not observed attaches to the query root. A result recorded without its message
stream cannot reconstruct this tree. A subagent answer exposed only as tool-result usage
gets a model span under its launch span; matching input/cache usage joins the last
streamed model turn.

Vercel middleware emits a `chat` span for each model step, retaining one span
across retries of the same prompt/model. Steps inherit an enclosing SDK agent or
manual span when present. Language model middleware sees requested tool calls and
results sent to a later step, but cannot observe local `tool.execute` start/end or
its execution context. It therefore emits no tool execution spans; use `span()`
around application tool execution when those spans are needed. Provider-hosted
tool results remain content on the model span, rather than synthetic timed tools.

Integration availability differs by language: Vercel AI SDK is Node-only. Python
has LangChain, OpenAI Agents SDK and Claude Agent SDK integrations; Go has none of
these four framework integrations. The Express/Connect and Node HTTP request middleware is also Node-only.
LangGraph and Deep Agents coverage comes
through LangChain in Node and Python. The shared fixtures describe observed
framework lifecycles and allow the ports to add thread-pool/goroutine scenarios.

## Serializer capture

Manual span attributes go through `toJSON(key)` at End and context at span start, even with capture off. The span holds detached, byte-free output. Serializer failure, including a throwing getter in its output, gives JSON `null`; fields are never walked. Framework call spans reuse the report capture. OpenTelemetry JS rejects object attributes at `setAttribute`, so exporter and processor attribute paths keep base byte stripping without invoking app serializers. Filters, identity resolvers and extra-property hooks still receive the original OTel span. See [captured serializers](configuration.md#captured-serializers) for counts and limits.
