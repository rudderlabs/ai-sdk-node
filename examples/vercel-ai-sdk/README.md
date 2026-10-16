# Vercel AI SDK example

Wraps an AI SDK model with `rudderstackMiddleware` and runs `generateText` with a `lookup_order` tool. The tool loop takes two model calls; both land in one `ai_response_received` (`llm_call_count: 2`, `tool_call_count: 1`).

## Run

From the repository root, build the package once (`npm run build`), then:

```sh
cd examples/vercel-ai-sdk
cp .env.example .env    # ANTHROPIC_API_KEY or OPENAI_API_KEY, RUDDERSTACK_WRITE_KEY, RUDDERSTACK_DATA_PLANE_URL
npm start
```

- `LLM_PROVIDER=anthropic|openai` picks the provider; it defaults to `anthropic` when `ANTHROPIC_API_KEY` is set.
- `ANTHROPIC_MODEL` (default `claude-haiku-4-5`) or `OPENAI_MODEL` (default `gpt-4.1-mini`) overrides the model; `ANTHROPIC_BASE_URL` / `OPENAI_BASE_URL` another endpoint.

## Test without keys

From the repository root:

```sh
npx vitest run --config vitest.examples.config.ts examples/vercel-ai-sdk/
```

Runs the tool loop against the mock LLM server and mock data plane for each provider, a 429 error case, and a replay of `spec/fixtures/cassettes/examples/node-vercel-ai-sdk-openai.json`.

## Validate

| Event                    | When                        | Key properties to check                                                                                                |
| ------------------------ | --------------------------- | ---------------------------------------------------------------------------------------------------------------------- |
| `ai_user_prompt_created` | The question is asked       | `prompt_text`; `userId` = `user_42`, `anonymousId` set                                                                 |
| `ai_response_received`   | The tool loop has an answer | `response_status` = `success`, `llm_call_count` = 2, `tool_call_count` = 1, `intent` = `order_status`, `response_text` |

Every event carries `context.wrapperLibrary.integration` = `vercel-ai-sdk`.

Live, through the recording proxy, with every event checked against the recording:

```sh
npm run test:examples:live -- vercel-ai-sdk
```

Against a local Ollama model (OpenAI API):

```sh
npm run test:examples:ollama -- vercel-ai-sdk
```

## Notes

- Identity: it passes `userId` and an `anonymousId`. The `anonymousId` is a placeholder; in your app forward the one your browser SDK generated (`rudderanalytics.getAnonymousId()`) so AI events join the same user journey.
- Content capture is on (`captureContent: true`), so events carry `prompt_text` and `response_text`. The library default is off; review for PII before enabling it in production.
- Errors: a failing provider call (for example a 429 `insufficient_quota`) still produces `ai_response_received` with `response_status: error` and `error_type: rate_limit`; the script prints one line, flushes the RudderStack client and exits with code 1.
