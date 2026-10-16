# Streaming failures

Streams an Anthropic answer in which the model calls two tools in parallel (`lookup_customer`, `lookup_order`), and the stream does not finish. `ai_response_received` keeps what was seen before the failure: the input and output tokens from `message_start` and both tool calls. That partial usage is never priced, so `total_cost_usd` is absent.

## Run

From the repository root, build the package once (`npm run build`), then:

```sh
cd examples/streaming-failures
cp .env.example .env    # ANTHROPIC_API_KEY, RUDDERSTACK_WRITE_KEY, RUDDERSTACK_DATA_PLANE_URL
npm start abort
```

- `npm start abort` (the default): the user presses stop while the second tool call streams in. Leaving the `for await` loop closes the stream; the SDK records a cancelled call.
- `npm start provider-error`: the provider sends an `error` event mid-stream; the Anthropic SDK throws and the example exits 1. A real API cannot be made to fail mid-stream, so this only fails against the test cassette.
- `ANTHROPIC_MODEL` overrides the model (default `claude-haiku-4-5`); `ANTHROPIC_BASE_URL` another endpoint.

## Test without keys

From the repository root:

```sh
npx vitest run --config vitest.examples.config.ts examples/streaming-failures/
```

Replays two cassettes through the mock LLM server and mock data plane: `spec/fixtures/cassettes/examples/node-streaming-failures.json`, a real recorded stream (the abort happens client-side), and `node-streaming-failures-provider-error.json` (synthetic), cut where the user stops with Anthropic's documented `error` event appended. Expected tokens and tools come from the cassette, cut at the same event (`src/stop-rule.ts`).

## Validate

| Event                    | When                           | Key properties to check                                                                                                                                                                          |
| ------------------------ | ------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `ai_user_prompt_created` | The question is sent           | `prompt_text`; `userId` `user_42` and the placeholder `anonymousId`                                                                                                                              |
| `ai_response_received`   | `abort`: the user stops        | `response_status` = `cancelled`, `error_type` = `cancelled`, `llm_call_count` = 1, input and output tokens > 0, `tool_call_count` and `tool_breakdown` with both tools seen, no `total_cost_usd` |
| `ai_response_received`   | `provider-error`: stream error | `response_status` = `error`, `error_type` set (not `cancelled`), same partial tokens and tools, no `total_cost_usd`; the script exits 1                                                          |

Live, through the recording proxy, with every event checked against the recording (only the user abort runs live: a provider cannot be made to fail mid-stream on demand):

```sh
npm run test:examples:live -- streaming-failures
```

## Notes

- Content capture is on (`captureContent: true`), so events carry `prompt_text`. The library default is off; review for PII before enabling it in production.
