# Anthropic thinking and prompt caching

Two answers on Claude Haiku 4.5 with extended thinking (`budget_tokens: 1024`) and a ~5,600-token system prompt (`src/handbook.txt`) cached for one hour (`cache_control: { type: 'ephemeral', ttl: '1h' }`): a plain answer writes the system prompt to the cache, then a streamed answer (`messages.stream()`) reads it.

## Run

From the repository root, build the package once (`npm run build`), then:

```sh
cd examples/anthropic-thinking-cache
cp .env.example .env    # fill in ANTHROPIC_API_KEY, RUDDERSTACK_WRITE_KEY and RUDDERSTACK_DATA_PLANE_URL
npm start
```

`ANTHROPIC_BASE_URL` points the client at another Anthropic API endpoint.

## Test without keys

From the repository root:

```sh
npx vitest run --config vitest.examples.config.ts examples/anthropic-thinking-cache/
```

Replays `spec/fixtures/cassettes/examples/node-anthropic-thinking-cache.json` through the mock LLM server and checks every event field and the cost against it; then runs a throttled (429) call.

## Validate

| Event                    | When                                        | Key properties to check                                                                                                                                                                    |
| ------------------------ | ------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `ai_user_prompt_created` | Each of the two questions                   | `prompt_text`, `feature` = `thinking_cache_example`                                                                                                                                        |
| `ai_response_received`   | First (plain) answer                        | `total_reasoning_tokens` > 0 (thinking, part of the output tokens), `total_cache_write_tokens` > 0, `total_cost_usd` prices the one-hour writes at `cacheWrite1hPerMtok` (`src/prices.ts`) |
| `ai_response_received`   | Second (streamed) answer                    | `total_reasoning_tokens` > 0, `total_cached_input_tokens` = the first answer's cache writes, `response_text` without the thinking                                                          |
| `ai_response_received`   | The provider call fails (429 after retries) | `response_status` = `error`, `error_type` = `rate_limit`; the script exits 1                                                                                                               |

Live, against the real API through the recording proxy, with every event checked against the recording (nightly in CI):

```sh
npm run test:examples:live -- anthropic-thinking-cache
```

## Notes

- Content capture is on, so events carry prompt and answer text (the answer leaves the thinking out). The library default is off: review for PII before enabling it in production.
