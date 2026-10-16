# Lambda handler

An AWS Lambda-style handler that answers with the OpenAI Responses API inside `aiInteraction` and awaits `flush()` before returning, because a serverless runtime may freeze the process as soon as the invocation completes. That boundary delivers both `ai_response_received` and the asynchronous `ai_interaction_classified` event from the configured classifier.

## Run

From the repository root, build the package once (`npm run build`), then:

```sh
cd examples/lambda-handler
cp .env.example .env    # OPENAI_API_KEY, RUDDERSTACK_WRITE_KEY, RUDDERSTACK_DATA_PLANE_URL
npm start
```

- `OPENAI_MODEL` overrides the model (default `gpt-4.1-mini`); `OPENAI_BASE_URL` an OpenAI-compatible endpoint.
- To deploy, set the variables from `.env.example` in the function environment and use the exported `handler` as the entry point. The direct invocation at the bottom of `src/index.ts` is only for running locally.

## Test without keys

From the repository root:

```sh
npx vitest run --config vitest.examples.config.ts examples/lambda-handler/
```

Replays `spec/fixtures/cassettes/examples/node-lambda-handler.json` (synthetic, written from the API reference) through the mock LLM server and mock data plane, and checks that all events arrive before the process exits; a second test checks a provider error.

## Validate

| Event                       | When                                                 | Key properties to check                                                                                         |
| --------------------------- | ---------------------------------------------------- | --------------------------------------------------------------------------------------------------------------- |
| `ai_user_prompt_created`    | The invocation starts                                | `userId` = `user_42`, no `anonymousId`, `prompt_text`                                                           |
| `ai_response_received`      | The answer, before the handler returns               | `response_status` = `success`, `llm_call_count` = 1, `primary_provider` = `openai`, usage and model as recorded |
| `ai_interaction_classified` | After the answer, flushed before the handler returns | `intent` = `support`, `outcome` = `resolved`                                                                    |
| `ai_response_received`      | Provider error (test: a 401)                         | `response_status` = `error`, `error_type` = `auth_error`; the script exits 1                                    |

Live, through the recording proxy, with every event checked against the recording:

```sh
npm run test:examples:live -- lambda-handler
```

## Notes

- A server-side handler knows the user only, so events carry `userId` and no `anonymousId`.
- Content capture is on (`captureContent: true`). The library default is off; review for PII before enabling it in production.
