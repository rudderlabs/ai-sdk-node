# Record a call manually

Manual instrumentation for a provider `@rudderstack/ai` does not wrap: a plain `fetch` to the Mistral chat API inside `aiInteraction`, reported with `interaction.recordCall({ provider: 'mistral_ai', model, inputTokens, outputTokens, ... })` and priced with `registerPrice`. A failed request is recorded with `errorType` from `errorTypeForError`. The same pattern fits any client or framework without an integration.

## Run

From the repository root, build the package once (`npm run build`), then:

```sh
cd examples/record-call
cp .env.example .env    # MISTRAL_API_KEY, RUDDERSTACK_WRITE_KEY, RUDDERSTACK_DATA_PLANE_URL
npm start
```

- `MISTRAL_MODEL`: another model (default `mistral-small-latest`). The price in `src/index.ts` is registered for the configured model; set your own rates.
- `MISTRAL_BASE_URL`: another endpoint (default `https://api.mistral.ai`).

## Test without keys

From the repository root:

```sh
npx vitest run --config vitest.examples.config.ts examples/record-call/
```

Runs the example against the mock LLM server (a scripted Mistral reply with fixed usage, then a 429) and the mock data plane, and checks the events against the spec, the recorded tokens and the cost from the registered price.

## Validate

| Event                    | When                      | Key properties to check                                                                                                                                                                                                                |
| ------------------------ | ------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `ai_user_prompt_created` | Start of the interaction  | `prompt_text`, `interaction_id`, `conversation_id`, `feature` = `record_call_example`                                                                                                                                                  |
| `ai_response_received`   | Answer recorded           | `response_status` = `success`, `llm_call_count` = 1, `primary_provider` = `mistral_ai`, `primary_model`, `total_input_tokens` / `total_output_tokens` = the API's `usage`, `total_cost_usd` from the registered price, `response_text` |
| `ai_response_received`   | Provider error (e.g. 429) | `response_status` = `error`, `error_type` = `rate_limit`, no cost                                                                                                                                                                      |

Both carry `userId` = `user_42` and the placeholder `anonymousId`; `context.wrapperLibrary.integration` is `manual`.

No live run: the example is not in the live tier (`scripts/run-tier.mjs`), which has no Mistral key or upstream. Run it with `npm start` and check the events in your RudderStack source's live events view.

## Notes

- `inputTokens` includes cached and cache-write tokens; see `LlmCall` in the package for every field (`cachedInputTokens`, `reasoningTokens`, `costUsd`, ...).
- A cost the provider reports (`costUsd`) wins over a registered price.
- Content capture is on (`captureContent: true`), so events carry `prompt_text` and `response_text`. The library default is off; review for PII before enabling it in production.
