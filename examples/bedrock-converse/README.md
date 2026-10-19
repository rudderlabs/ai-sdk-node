# Bedrock Converse example

Wraps an AWS SDK v3 `BedrockRuntimeClient` with `wrapBedrock` and runs one answer in one interaction: a `ConverseCommand` that calls the `get_weather` tool, the tool run locally, then a `ConverseStreamCommand` with the tool result whose streamed text is printed. The system prompt ends in a `cachePoint`, so the response event shows cache writes and reads; a price registered for `claude-sonnet-4-5` also prices Bedrock model IDs such as `us.anthropic.claude-sonnet-4-5-20250929-v1:0`.

## Run

From the repository root, build the package once (`npm run build`), then:

```sh
cd examples/bedrock-converse
cp .env.example .env    # AWS_ACCESS_KEY_ID, AWS_SECRET_ACCESS_KEY, AWS_REGION, RUDDERSTACK_WRITE_KEY, RUDDERSTACK_DATA_PLANE_URL
npm start
```

- Any source of the AWS default credential chain works (for example `AWS_PROFILE`); `AWS_SESSION_TOKEN` for temporary credentials. `AWS_REGION` defaults to `us-east-1`.
- `BEDROCK_MODEL_ID` selects another model or inference profile (default `us.anthropic.claude-sonnet-4-5-20250929-v1:0`).

## Test without keys

From the repository root:

```sh
npx vitest run --config vitest.examples.config.ts examples/bedrock-converse/
```

Runs the real `BedrockRuntimeClient` against the mock LLM server (`AWS_ENDPOINT_URL_BEDROCK_RUNTIME`, dummy credentials), which replays the synthetic `spec/fixtures/cassettes/bedrock-converse.json` (the stream as AWS event-stream frames), plus a `ThrottlingException` error case.

## Validate

| Event                    | When                     | Key properties to check                                                                                                                                                                                                                                                                                                |
| ------------------------ | ------------------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `ai_user_prompt_created` | The question is asked    | `userId` = `user_42`                                                                                                                                                                                                                                                                                                   |
| `ai_response_received`   | The streamed answer ends | `response_status` = `success`, `primary_provider` = `aws.bedrock`, `primary_model` = the Bedrock model ID, `finish_reason` = `stop`, `llm_call_count` = 2, `tool_call_count` = 1, `tool_breakdown` = `get_weather` x1, `total_cached_input_tokens` and `total_cache_write_tokens` (the `cachePoint`), `total_cost_usd` |

Every event carries `context.wrapperLibrary.integration` = `bedrock`.

No live run: the example is not in the live tier (`scripts/run-tier.mjs`).

## Notes

- Content capture is off (the library default), so events carry no prompt or answer text.
- Errors: a failing call (for example a `ThrottlingException`) still produces `ai_response_received` with `response_status: error` and `error_type: rate_limit`; the script prints one line, flushes the RudderStack client and exits with code 1.
