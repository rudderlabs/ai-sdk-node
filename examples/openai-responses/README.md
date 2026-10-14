# OpenAI Responses API example

Wraps an `openai` client with `wrapOpenAI` and uses the Responses API with a reasoning model (`gpt-5-mini`):

1. `Where is order 1234?`: a streamed response calls `lookup_order`; the tool output goes back in a second streamed response chained with `previous_response_id`. One interaction, two model calls, one tool call.
2. A follow-up chained to that answer with `max_output_tokens: 16`: the model spends the limit on reasoning and the response ends with `status: incomplete` (`incomplete_details.reason: max_output_tokens`).

Events sent: `ai_user_prompt_created` and `ai_response_received` for each question. The answers carry `total_reasoning_tokens` (the reasoning part of the output tokens), `tool_breakdown`, and a cost from the registered price (`src/prices.ts`). The incomplete response has `response_status: success` and `finish_reason: length`.

## Run

From the repository root, build the package once, then:

```sh
cd examples/openai-responses
cp .env.example .env    # fill in OPENAI_API_KEY, RUDDERSTACK_WRITE_KEY and RUDDERSTACK_DATA_PLANE_URL
npm start
```

## Test without keys

`npm run test:examples` from the repository root replays `spec/fixtures/cassettes/examples/node-openai-responses.json` (synthetic, from the OpenAI API reference) through the mock LLM server and checks every event field against it. The nightly live run (`npm run test:examples:live`, needs `OPENAI_API_KEY`) records the real traffic and checks the events against that recording.
