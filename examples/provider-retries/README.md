# Provider retries

The Anthropic client retries a throttled call (429, then success) inside one `messages.create()`. The wrapper sees one call, so `ai_response_received` reports `llm_call_count: 1` with the usage and cost of the reply that answered. When the retries are used up, it reports `response_status: error` with `error_type: rate_limit`.

## Run

From the repository root, build the package once (`npm run build`), then:

```sh
cd examples/provider-retries
cp .env.example .env    # fill in ANTHROPIC_API_KEY, RUDDERSTACK_WRITE_KEY and RUDDERSTACK_DATA_PLANE_URL
npm start
```

`ANTHROPIC_BASE_URL` points the client at another Anthropic API endpoint.

## Test without keys

From the repository root:

```sh
npx vitest run --config vitest.examples.config.ts examples/provider-retries/
```

The mock LLM server answers with a 429 first, then the recorded answer from `spec/fixtures/cassettes/examples/node-provider-retries.json`; every event field and the cost are checked against the cassette. A second test returns 429s until the retries are used up.

## Validate

| Event                    | When                                 | Key properties to check                                                                                         |
| ------------------------ | ------------------------------------ | --------------------------------------------------------------------------------------------------------------- |
| `ai_user_prompt_created` | The question is asked                | `prompt_text`, `feature` = `provider_retries_example`                                                           |
| `ai_response_received`   | The answer arrives after a retry     | `response_status` = `success`, `llm_call_count` = 1, the answering reply's tokens, `total_cost_usd` priced once |
| `ai_response_received`   | The retries are used up (three 429s) | `response_status` = `error`, `error_type` = `rate_limit`, `llm_call_count` = 1; the script exits 1              |

Live, against the real API through the recording proxy, with every event checked against the recording (nightly in CI; a real run is usually not throttled, so the recording is the one successful call):

```sh
npm run test:examples:live -- provider-retries
```

## Notes

- Content capture is on, so events carry prompt and answer text. The library default is off: review for PII before enabling it in production.
