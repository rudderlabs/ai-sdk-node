# Anthropic example

Wraps an `@anthropic-ai/sdk` client with `wrapAnthropic` and streams one answer with `messages.stream()` inside `aiInteraction`. Registers a model price with `registerPrice`, so the response event carries `total_cost_usd`.

## Run

From the repository root, build the package once (`npm run build`), then:

```sh
cd examples/anthropic
cp .env.example .env    # fill in ANTHROPIC_API_KEY, RUDDERSTACK_WRITE_KEY and RUDDERSTACK_DATA_PLANE_URL
npm start
```

- `ANTHROPIC_MODEL` selects another model (default `claude-haiku-4-5`).
- `ANTHROPIC_BASE_URL` points the client at another Anthropic API endpoint.

## Test without keys

From the repository root:

```sh
npx vitest run --config vitest.examples.config.ts examples/anthropic/
```

Runs the example against the mock LLM server and mock data plane (a success run and a 429 `insufficient_quota` run), then replays `spec/fixtures/cassettes/examples/node-anthropic.json` and checks every event field against it.

## Validate

| Event                    | When                          | Key properties to check                                                                                                      |
| ------------------------ | ----------------------------- | ---------------------------------------------------------------------------------------------------------------------------- |
| `ai_user_prompt_created` | The question is asked         | `prompt_text`, `feature` = `anthropic_example`; `userId` = `user_42` and the `anonymousId`                                   |
| `ai_response_received`   | The streamed answer ends      | `response_status` = `success`, `llm_call_count` = 1, `primary_provider` = `anthropic`, `total_cost_usd` > 0, `response_text` |
| `ai_response_received`   | The provider call fails (429) | `response_status` = `error`, `error_type` = `rate_limit`; the script exits 1                                                 |

Every event carries `context.wrapperLibrary.integration` = `anthropic`.

Live, through the recording proxy, with every event checked against the recording:

```sh
npm run test:examples:live -- anthropic
```

Against a local LiteLLM proxy serving an Ollama model:

```sh
npm run test:examples:litellm -- anthropic
```

## Notes

- Identity: the `anonymousId` is a placeholder; in your app forward the one your browser SDK generated (`rudderanalytics.getAnonymousId()`) so AI events join the same user journey.
- Content capture is on (`captureContent: true`), so events carry `prompt_text` and `response_text`. The library default is off; review for PII before enabling it in production.
- On a provider error the script prints one line, flushes the RudderStack client and exits with code 1.
