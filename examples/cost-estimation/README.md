# Cost estimation example

`registerPrices` sets your prices for `gpt-4.1-mini` and `gpt-4.1` once; every answer on a priced model then carries `total_cost_usd`. After one wrapped OpenAI call, `estimateCost` prices the same usage itself (matching the event) and as a what-if on `gpt-4.1`.

Events sent: `ai_user_prompt_created`, `ai_response_received`.

## Run

[Setup](../README.md#setup). Set `OPENAI_API_KEY`.

Set `OPENAI_MODEL` to use another model (default `gpt-4.1-mini`). A model with neither a registered nor a default price prints `unpriced` and its event has no `total_cost_usd`.

## What the example shows besides tracking

- **Default list prices ship with the package; yours win:** `registerPrices` overrides them (USD per million tokens), for example with a negotiated rate, and `cost_source` is `registered` instead of `default`. A registered name also prices its dated versions (`gpt-4.1-mini` prices `gpt-4.1-mini-2025-04-14`), never a longer model name.
- **Content capture is off**.
- **Errors:** a failing provider call still produces `ai_response_received` with `response_status: error`; the script prints one line, flushes the RudderStack client and exits with code 1.

## Test against the mocks

```sh
npx vitest run --config vitest.examples.config.ts examples/cost-estimation/
```

Runs the example against the local mock LLM server and mock data plane, checks every event against the spec, checks `total_cost_usd` against the registered rates and the printed `estimateCost` value, and covers an unpriced model.

## Validate

In the source's **Live Events** view in RudderStack (or the test above), expect `ai_response_received` with `feature: cost_example`, `response_status: success` and:

- `total_cost_usd`: equal to the `Cost on <model>` line the script prints.
- `usage_breakdown[0]`: `provider: openai`, the served `model`, token counts and the same `cost_usd`.

With an `OPENAI_MODEL` that has no registered or default price, `total_cost_usd` and `cost_usd` are absent.
