# Anthropic thinking and prompt caching

Two answers on Claude Haiku 4.5 with extended thinking (`budget_tokens: 1024`) and a ~5,600-token system prompt (`src/handbook.txt`) cached for one hour (`cache_control: { type: 'ephemeral', ttl: '1h' }`):

1. A plain answer writes the system prompt to the cache.
2. A streamed answer (`messages.stream()`) reads it.

## Run

From the repository root, build the package once, then:

```sh
cd examples/anthropic-thinking-cache
cp .env.example .env    # fill in ANTHROPIC_API_KEY, RUDDERSTACK_WRITE_KEY and RUDDERSTACK_DATA_PLANE_URL
npm start
```

## Test without keys

```sh
npx vitest run --config vitest.examples.config.ts examples/anthropic-thinking-cache
```

From the repository root: replays `spec/fixtures/cassettes/examples/node-anthropic-thinking-cache.json` through the mock LLM server and checks every event field and the cost against it.

## Validate

Each answer's `ai_response_received` carries the thinking tokens as `total_reasoning_tokens` (part of the output tokens). The first answer has `total_cache_write_tokens` > 0, the second `total_cached_input_tokens` > 0. `total_cost_usd` prices the one-hour writes at `cacheWrite1hPerMtok` (`src/prices.ts`).

Against the real API, through the recording proxy, with the events checked against that recording (nightly in CI):

```sh
npm run test:examples:live -- anthropic-thinking-cache
```

Content capture is on, so events carry prompt and answer text (the answer leaves the thinking out). The library default is off: review for PII before enabling it in production.
