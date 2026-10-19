# OpenAI Responses API

Wraps an `openai` client with `wrapOpenAI` and uses the Responses API with a reasoning model (`gpt-5-mini`). Question one streams a `lookup_order` function call, then sends the tool output back in a second streamed response chained with `previous_response_id`; a follow-up with `max_output_tokens: 16` spends the limit on reasoning and ends with `status: incomplete`.

## Run

From the repository root, build the package once (`npm run build`), then:

```sh
cd examples/openai-responses
cp .env.example .env    # OPENAI_API_KEY, RUDDERSTACK_WRITE_KEY, RUDDERSTACK_DATA_PLANE_URL
npm start
```

- `OPENAI_MODEL`: another reasoning model (default `gpt-5-mini`; the price in `src/prices.ts` is registered under whichever model runs).
- `OPENAI_BASE_URL`: another OpenAI API endpoint.

## Test without keys

From the repository root:

```sh
npx vitest run --config vitest.examples.config.ts examples/openai-responses/
```

Replays `spec/fixtures/cassettes/examples/node-openai-responses.json` (synthetic, from the OpenAI API reference) through the mock LLM server and mock data plane, checks every event field and the request chaining against it, then checks a 429 `insufficient_quota` error.

## Validate

| Event                    | When                                      | Key properties to check                                                                                                                |
| ------------------------ | ----------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------- |
| `ai_user_prompt_created` | Each question (two)                       | `prompt_text`, `intent` = `order_status` / `delivery_options`, `feature` = `responses_example`                                         |
| `ai_response_received`   | Tool-call answer (two model calls)        | `llm_call_count` = 2, `tool_call_count` = 1, `tool_breakdown[].tool_name` = `lookup_order`, `total_reasoning_tokens`, `total_cost_usd` |
| `ai_response_received`   | Follow-up cut off at `max_output_tokens`  | `response_status` = `incomplete`, `error_type` = `length`, `finish_reason` = `length`, `total_reasoning_tokens`, `total_cost_usd`      |
| `ai_response_received`   | Provider error (429 `insufficient_quota`) | `response_status` = `error`, `error_type` = `rate_limit`                                                                               |

`total_cost_usd` is the registered price (`src/prices.ts`) times each call's usage.

Live, through the recording proxy, with every event checked against the recording:

```sh
npm run test:examples:live -- openai-responses
```

## Notes

- Content capture is on, so events carry prompt and answer text. The library default is off; review for PII before enabling it in production.
- The `anonymousId` is a placeholder: forward the one your browser SDK generated.
