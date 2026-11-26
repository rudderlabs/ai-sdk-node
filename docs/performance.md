# Performance and limits

The SDK runs in your process alongside model calls and MCP requests. It adds tens to hundreds of microseconds to a model call lasting hundreds of milliseconds to seconds: well under 1%.

- [Overhead](#overhead)
- [How it is measured](#how-it-is-measured)
- [Load](#load)
- [Limits](#limits)
- [Property tests](#property-tests)

## Overhead

The overhead is the median (p50) of the same call with and without the SDK. "CI" was measured on a GitHub-hosted `ubuntu-latest` runner (Intel Xeon Platinum 8573C, 2 vCPUs, Node.js 24.22.2); "laptop" was measured on an Apple M4 Pro (Node.js 24.22.1). Shared runners vary from run to run, by up to 2× on these figures, so the budget leaves room for that.

| Work                                                            | Budget (CI) | CI      | Laptop  |
| --------------------------------------------------------------- | ----------- | ------- | ------- |
| Interaction with one wrapped model call                         | ≤ 200 µs    | 45 µs   | 17 µs   |
| Interaction with one `recordCall`, no wrapper                   |             | 22 µs   | 10 µs   |
| MCP `tools/call` through `wrapMcpServer`                        | ≤ 100 µs    | 24 µs   | 9 µs    |
| Each streamed chunk                                             | ≤ 4 µs      | 2.3 µs  | 0.6 µs  |
| `emitSpans`, added per model call                               | ≤ +200 µs   | +139 µs | +24 µs  |
| `emitSpans`, added per streamed chunk                           | ≤ +4 µs     | +2.7 µs | +0.6 µs |
| `captureContent` with `emitLlmCalls`, 8 KB of prompt and answer | ≤ 1 ms      | 413 µs  | 188 µs  |

Every scenario retains 0 heap per ended interaction, measured after full garbage collection over a second round of calls. MCP keeps a few entries per session or interaction (call positions and argument hashes for `retry_count`), up to `limits.maxMapEntries` per map. The budget is a published target, not a CI gate: every pull request reports the numbers in its `Performance` workflow summary.

## How it is measured

`npm run bench` uses an in-process OpenAI endpoint and MCP server and a RudderStack client that drops all events. This measures SDK work without network time. Batches alternate with and without the SDK so machine drift affects both.

| Scenario                           | What runs                                                                           |
| ---------------------------------- | ----------------------------------------------------------------------------------- |
| `interaction/manual`               | `aiInteraction` with one `recordCall`: all of it is SDK work, so it has no baseline |
| `interaction/openai`               | `aiInteraction` with one wrapped chat completion                                    |
| `interaction/openai-stream`        | The same, streamed: 100 content chunks                                              |
| `interaction/openai+content`       | A 4 KB prompt and a 4 KB answer, `captureContent` and `emitLlmCalls` on, all masked |
| `interaction/openai+content-cjk`   | The same, in CJK text with fullwidth punctuation                                    |
| `interaction/openai+content-emoji` | The same, in text with emoji ZWJ sequences                                          |
| `interaction/openai+spans`         | `interaction/openai` with `emitSpans`                                               |
| `interaction/openai-stream+spans`  | `interaction/openai-stream` with `emitSpans`                                        |
| `mcp/tools-call`                   | One `tools/call` through `wrapMcpServer`, over in-memory transports                 |

Each run reports p50 and p99 per call, CPU time (`process.cpuUsage()`, which includes garbage-collector threads), extra garbage collections per 10,000 calls and heap retained per call after a full collection. Node.js has no per-call allocation counter, so allocation pressure shows as garbage collections. The Python and Go SDKs run the same scenario IDs. `BENCH_OPS` and `BENCH_BATCHES` scale a run; `npm run bench -- -t spans` picks scenarios; results go to `bench/results/node.json`.

## Load

`npm run load` runs 200 concurrent workers at 500 interactions per second. Nine in ten interactions make two wrapped calls with a tool call between them, and every tenth makes one streamed call instead; every fiftieth provider request fails with HTTP 429. Each interaction is followed by an MCP `tools/call` carrying the interaction's ID. Events go through `@rudderstack/rudder-sdk-node` to a local data plane. In the first phase, workers wait while the client's queue is half full, so a fast machine cannot overflow it (see [Delivery](#delivery)). A second phase repeats the workload while the data plane answers HTTP 500, and lets the queue fill.

The run fails if any prompt, answer or tool-call event goes missing while the data plane is healthy, a second-phase event is neither delivered, refused by the full queue, nor lost after the client's retries, an interaction stays open, an MCP map grows past its cap (lowered to 2,000 so a short run evicts), the SDK reports an `internal` error, the heap after garbage collection grows more than 25% (plus 8 MB) from the end of warm-up, the data plane rejected nothing in the second phase, or the flush after it recovers does not finish. On CI, 30 seconds at 500 interactions per second delivered all 15,000 answers and 15,000 tool calls; the heap went from 52 MB after warm-up to 45 MB at the end. Pull requests run 30 seconds; `main` and a nightly job run 5 minutes. `LOAD_SECONDS`, `LOAD_RATE` and `LOAD_WORKERS` change the run.

### Delivery

Events leave through the `@rudderstack/rudder-sdk-node` client you pass to `configure({ analytics })`. It holds them in an in-memory queue (`maxInternalQueueSize`, 20,000 events) and sends batches of up to `flushAt` events (20 by default) or every `flushInterval` (10 s by default); throughput is bounded by the client, not this SDK. On the laptop, 3,000 interactions per second (about 9,000 events per second) went through without loss.

Past the client's rate the queue fills, and the client refuses each further event: it logs an error for each one, and the SDK reports `limit_reached` (to `onError` at most once a minute, otherwise one warning). Your code is unaffected. While the data plane is down, the client retries each batch and then drops it, passing the error to its `errorHandler`; meanwhile the queue fills and refuses new events. The SDK's memory stays flat either way.

To deliver more, raise `flushAt`, or spread the work over more processes. A larger `maxInternalQueueSize` absorbs bursts, at the cost of memory, but not a sustained excess. See [client queue limits](configuration.md#limits).

## Limits

See [Limits](configuration.md#limits) and [event size](events.md#events).

Captured content keeps 64 levels of nesting and at most 100,000 values of each captured value (a context, a content field, a tool argument or result), counting a shared object at each place it appears; later values are left out. Input messages over that budget lose their newest messages, which the event size trim would otherwise keep. Only captured content is budgeted: `result_size_bytes`, MCP status and signals, and rule inputs are computed from the whole value exactly as before. They are exact up to 6.4 million values (64 times the budget); past that the work stops, which bounds a generated or endless value.

## Property tests

`test/property/` runs [fast-check](https://fast-check.dev) properties with the unit tests:

- **MCP `_meta`:** any `_meta` leaves the tool result unchanged and yields one conforming `mcp_tool_called`; a `traceparent` gives a trace ID exactly when it is valid W3C.
- **Usage:** whatever an OpenAI, Anthropic or Gemini response carries as usage, the app gets the provider SDK's result unchanged, and every event validates with non-negative integer token totals.
- **Streams:** recorded OpenAI Chat, OpenAI Responses and Anthropic streams give the same chunks and events however their bytes are split; a cut or corrupted stream reaches the app exactly as the provider SDK alone delivers it, and still ends in one conforming answer.

CI uses a fixed seed; locally each run draws new inputs and prints the seed of any failure. `FC_SEED` and `FC_RUNS` override both.

## Client throughput

Older versions slow down bursts of events (the SDK warns once, as `client_outdated`). See [the client minimum](../README.md#install).

For bursty servers, set `flushAt` to 100–200 so each request carries more events.
