# Bedrock Converse example

Wraps an AWS SDK v3 `BedrockRuntimeClient` with `wrapBedrock` and runs one answer in one interaction: a `ConverseCommand` that calls the `get_weather` tool, the tool run locally, then a `ConverseStreamCommand` with the tool result whose streamed text is printed. The system prompt ends in a `cachePoint`, so the response event shows cache writes and reads. Registers a price for `claude-sonnet-4-5`, which also prices Bedrock model IDs such as `us.anthropic.claude-sonnet-4-5-20250929-v1:0`, and turns on `toolBreakdown`.

Events sent: `ai_user_prompt_created`, `ai_response_received`.

## Run

From the repository root, build the package once, then:

```sh
cd examples/bedrock-converse
cp .env.example .env    # fill in AWS credentials, AWS_REGION, RUDDERSTACK_WRITE_KEY and RUDDERSTACK_DATA_PLANE_URL
npm start
```

Set `BEDROCK_MODEL_ID` to use another model or inference profile (default `us.anthropic.claude-sonnet-4-5-20250929-v1:0`).

**Errors:** a failing call (for example a `ThrottlingException`) still produces `ai_response_received` with `response_status: error` and `error_type: rate_limit`; the script prints one line, flushes the RudderStack client and exits with code 1.

## Test without AWS credentials

`npm run test:examples` from the repository root runs this example with the real `BedrockRuntimeClient` against the local mock LLM server, which replays the synthetic cassette [`spec/fixtures/cassettes/bedrock-converse.json`](../../spec/fixtures/cassettes/bedrock-converse.json) (the stream as AWS event-stream frames). The test points the SDK at it with `AWS_ENDPOINT_URL_BEDROCK_RUNTIME` and dummy credentials, and checks every event against the spec and the cassette's numbers. See [`../README.md`](../README.md).
