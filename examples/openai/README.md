# OpenAI

Wraps an `openai` client with `wrapOpenAI`, streams one Chat Completions answer inside `aiInteraction`, then sends a thumbs-up with `trackAction`.

## Run

From the repository root, build the package once (`npm run build`), then:

```sh
cd examples/openai
cp .env.example .env    # OPENAI_API_KEY, RUDDERSTACK_WRITE_KEY, RUDDERSTACK_DATA_PLANE_URL
npm start
```

- `OPENAI_MODEL`: another model (default `gpt-4.1-mini`).
- `OPENAI_BASE_URL`: an OpenAI-compatible endpoint.
- `EMIT_SPANS=1`: also send one `ai_otel_span` for the model call (`emitSpans`), the product-and-traces setup ([choose a setup](../../docs/tracing.md#choose-a-setup)).

## Test without keys

From the repository root:

```sh
npx vitest run --config vitest.examples.config.ts examples/openai/
```

Runs the example against the mock LLM server and mock data plane (scripted answer, then a 429 `insufficient_quota`), then replays `spec/fixtures/cassettes/examples/node-openai.json` and checks every event field against it.

## Validate

| Event                    | When                                      | Key properties to check                                                                                                       |
| ------------------------ | ----------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------- |
| `ai_user_prompt_created` | Start of the interaction                  | `prompt_text`, `interaction_id`, `conversation_id`, `feature` = `openai_example`, `intent` = `order_status`                   |
| `ai_response_received`   | Stream finished                           | `response_status` = `success`, `llm_call_count` = 1, `outcome` = `answered`, `response_text`, `total_tokens`, `primary_model` |
| `ai_response_received`   | Provider error (429 `insufficient_quota`) | `response_status` = `error`, `error_type` = `rate_limit`                                                                      |
| `ai_user_action`         | Thumbs-up after the answer                | `interaction_id` (same as the response), `action_type` = `feedback_given`, `action_details.feedback_value` = 1                |
| `ai_otel_span`           | With `EMIT_SPANS=1`, the call finished    | `span_name` = `chat <model>`, `gen_ai.operation_name` = `chat`, `interaction_id` (same as the response), token counts         |

All three carry `userId` = `user_42` and the placeholder `anonymousId`; `context.wrapperLibrary.integration` is `openai` on the AI events, `manual` on `ai_user_action` and `tracing` on `ai_otel_span`.

Live, through the recording proxy, with every event checked against the recording:

```sh
npm run test:examples:live -- openai
```

Against a local Ollama model:

```sh
npm run test:examples:ollama -- openai
```

## Notes

- Identity: the `anonymousId` is a placeholder; in your app forward the one your browser SDK generated (`rudderanalytics.getAnonymousId()`) so AI events join the same user journey.
- Content capture is on (`captureContent: true`), so events carry `prompt_text` and `response_text`. The library default is off; review for PII before enabling it in production.
- A failing provider call still produces `ai_response_received`; the script prints one line, flushes the RudderStack client and exits with code 1.
