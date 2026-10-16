# Provider retries

The Anthropic client retries a throttled call (429, then success) inside one `messages.create()`. The wrapper sees one call, so `ai_response_received` reports `llm_call_count: 1` with the usage and cost of the reply that answered. When the retries are used up, it reports `response_status: error` with `error_type: rate_limit`.

## Run

From the repository root, build the package once, then:

```sh
cd examples/provider-retries
cp .env.example .env    # fill in ANTHROPIC_API_KEY, RUDDERSTACK_WRITE_KEY and RUDDERSTACK_DATA_PLANE_URL
npm start
```

## Test without keys

```sh
npx vitest run --config vitest.examples.config.ts examples/provider-retries
```

From the repository root: the mock LLM server answers with a 429 first, then the recorded answer from `spec/fixtures/cassettes/examples/node-provider-retries.json`; every event field and the cost are checked against the cassette. A second test returns 429s until the retries are used up.

## Validate

After a retry, `ai_response_received` has `response_status: success`, `llm_call_count: 1`, the answering reply's tokens, and `total_cost_usd` priced once. With the retries used up, it has `response_status: error` and `error_type: rate_limit`, and the script exits with code 1.

Against the real API, through the recording proxy, with the events checked against that recording (nightly in CI; a real run is usually not throttled):

```sh
npm run test:examples:live -- provider-retries
```

Content capture is on, so events carry prompt and answer text. The library default is off: review for PII before enabling it in production.
