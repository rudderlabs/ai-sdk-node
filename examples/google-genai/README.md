# Google Gen AI example

Wraps an `@google/genai` client with `wrapGoogleGenAI`. A Gemini chat calls a `get_weather` function, gets the result back and streams the answer, all in one `aiInteraction`. Registers a model price with `registerPrice`, so the response event carries `total_cost_usd`.

## Run

From the repository root, build the package once (`npm run build`), then:

```sh
cd examples/google-genai
cp .env.example .env    # GEMINI_API_KEY, RUDDERSTACK_WRITE_KEY, RUDDERSTACK_DATA_PLANE_URL
npm start
```

- `GEMINI_MODEL` overrides the model (default `gemini-3.5-flash-lite`); `GEMINI_BASE_URL` points at another endpoint, such as a local mock.
- For Vertex AI, create the client with `new GoogleGenAI({ vertexai: true, project, location })`; its calls report provider `gcp.vertex_ai`, so register a price with `provider: 'gcp.vertex_ai'` for them.

## Test without keys

From the repository root:

```sh
npx vitest run --config vitest.examples.config.ts examples/google-genai/
```

Runs the real `@google/genai` client against the mock LLM server, which serves the Gemini replies in `spec/fixtures/cassettes/google-genai.json` (recorded from the real Gemini API and scrubbed), plus a 429 `RESOURCE_EXHAUSTED` error case.

## Validate

| Event                    | When                     | Key properties to check                                                                                                                                                                                                                                                       |
| ------------------------ | ------------------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `ai_user_prompt_created` | The question is asked    | `prompt_text`; `userId` = `user_42`                                                                                                                                                                                                                                           |
| `ai_response_received`   | The streamed answer ends | `response_status` = `success`, `primary_provider` = `gcp.gemini`, `primary_model`, `finish_reason` = `stop`, `llm_call_count` = 2, `tool_call_count` = 1, `tool_breakdown` = `get_weather` x1, `usage_breakdown`, `total_cost_usd`, `time_to_first_token_ms`, `response_text` |

Every event carries `context.wrapperLibrary.integration` = `google-genai`. A thinking model's thinking tokens appear as `total_reasoning_tokens`.

No live run: the example is not in the live tier (`scripts/run-tier.mjs`).

## Notes

- Identity: it passes `userId` and an `anonymousId`. The `anonymousId` is a placeholder; in your app forward the one your browser SDK generated (`rudderanalytics.getAnonymousId()`) so AI events join the same user journey.
- Content capture is on (`captureContent: true`), so events carry `prompt_text` and `response_text`. The library default is off; review for PII before enabling it in production.
- Errors: a 429 `RESOURCE_EXHAUSTED` still produces `ai_response_received` with `response_status: error` and `error_type: rate_limit`; the script prints one line, flushes the RudderStack client and exits with code 1.
