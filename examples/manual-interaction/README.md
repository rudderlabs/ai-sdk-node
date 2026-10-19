# Manual interaction example

For a client `@rudderstack/ai` has no wrapper for (here plain `fetch` against an OpenAI-compatible Chat Completions endpoint). `startInteraction` opens the interaction, `recordCall` reports each model call with its usage, `recordToolCall` / `recordToolResult` report the tool, and `end` sends the answer.

Events sent: `ai_user_prompt_created`, `ai_response_received`.

## Run

From the repository root, build the package once, then:

```sh
cd examples/manual-interaction
cp .env.example .env    # fill in OPENAI_API_KEY, RUDDERSTACK_WRITE_KEY and RUDDERSTACK_DATA_PLANE_URL
npm start
```

`OPENAI_BASE_URL` points it at any OpenAI-compatible endpoint (default `https://api.openai.com/v1`); `OPENAI_MODEL` picks the model (default `gpt-4.1-mini`).

## What the example shows besides tracking

- **No wrapper:** every call, tool and the final status are reported by your code. Pass `integration: 'manual'` in `recordCall`.
- **Errors are yours to record:** on a failure the script ends the interaction with `statusForError(err)` and `errorTypeForError(err)` (an HTTP 429 maps to `rate_limit`), prints one line, flushes the RudderStack client and exits with code 1.
- **Content capture is on** (`captureContent: true`), so events carry `prompt_text` and `response_text`. The library default is off; review for PII before enabling it in production.

## Test against the mocks

From the repository root, after `npm run build`:

```sh
npx vitest run --config vitest.examples.config.ts examples/manual-interaction/
```

Runs the example against the local mock LLM server and mock data plane, checks every event against the spec, and covers a 429 failure.

## Validate

In the source's **Live Events** view in RudderStack (or the test above), expect two events with `userId: user_42`, the same `interaction_id` and `context.wrapperLibrary.integration: manual`:

- `ai_user_prompt_created`: `feature: manual_example`, `intent: order_status`, `prompt_text`.
- `ai_response_received`: `response_status: success`, `llm_call_count: 2`, `tool_call_count: 1`, `outcome: answered`, `primary_provider: openai`, token counts from `recordCall`, `response_text`.

On a failure, `ai_response_received` has `response_status: error` and `error_type: rate_limit` for a 429.
