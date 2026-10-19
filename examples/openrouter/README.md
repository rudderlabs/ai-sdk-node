# OpenRouter through the OpenAI client

The OpenAI client against [OpenRouter](https://openrouter.ai), wrapped with `wrapOpenAI(client, { provider: 'openrouter' })`, streaming one answer. The call is reported under the served model's vendor (`openai/gpt-oss-20b` -> `openai`), with OpenRouter's own `usage.cost` as its cost.

## Run

From the repository root, build the package once (`npm run build`), then:

```sh
cd examples/openrouter
cp .env.example .env    # OPENROUTER_API_KEY, RUDDERSTACK_WRITE_KEY, RUDDERSTACK_DATA_PLANE_URL
npm start
```

- `OPENROUTER_MODEL`: another model (default the free `openai/gpt-oss-20b:free`).

## Test without keys

From the repository root:

```sh
npx vitest run --config vitest.examples.config.ts examples/openrouter/
```

Replays `spec/fixtures/cassettes/examples/node-openrouter.json` through the mock LLM server and mock data plane and checks every event field against it, then a scripted `openrouter/auto` call served by another model.

## Validate

| Event                    | When                               | Key properties to check                                                                                                                            |
| ------------------------ | ---------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------- |
| `ai_user_prompt_created` | Start of the interaction           | `feature` = `openrouter_example`, `conversation_id`                                                                                                |
| `ai_response_received`   | Stream finished                    | `primary_provider` = `openai`, `primary_model` = `openai/gpt-oss-20b`, `total_cost_usd` = 0 (OpenRouter's cost for a `:free` model)                |
| `ai_response_received`   | `OPENROUTER_MODEL=openrouter/auto` | `primary_provider` / `primary_model` of the served model, `usage_breakdown[].requested_model` = `openrouter/auto`, `total_cost_usd` = `usage.cost` |

Live, through the recording proxy, with every event checked against the recording:

```sh
npm run test:examples:live -- openrouter
```

## Notes

- `cost_usd` is OpenRouter's `usage.cost`, ahead of any registered price (registered prices match the bare name, `gpt-oss-20b`).
- `requested_model` is also on `ai_llm_response_received`, sent only with `emitLlmCalls: true`.
- Content capture is off (the library default), so events carry no prompt or answer text.
