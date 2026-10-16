# OpenAI Agents SDK

A triage agent hands off to an `orders` or a `returns` specialist, each with its own tool, run with `trackedRun` from `@rudderstack/ai/openai-agents`. The whole multi-agent run is one interaction, with per-agent usage and tool breakdowns; the `MemorySession` ID becomes `conversation_id`.

## Run

From the repository root, build the package once (`npm run build`), then:

```sh
cd examples/openai-agents
cp .env.example .env    # OPENAI_API_KEY, RUDDERSTACK_WRITE_KEY, RUDDERSTACK_DATA_PLANE_URL
npm start
```

- `OPENAI_MODEL`: another model (default `gpt-4.1-mini`).
- `OPENAI_BASE_URL`: an OpenAI-compatible endpoint (Ollama: `http://127.0.0.1:11434/v1`, any API key).
- `OPENAI_AGENTS_API`: `responses` (the default for api.openai.com) or `chat_completions` (the default for other endpoints).

## Test without keys

From the repository root:

```sh
npx vitest run --config vitest.examples.config.ts examples/openai-agents/
```

Scripts the mock LLM server from `spec/fixtures/cassettes/openai-agents-triage-responses.json` and `openai-agents-triage-chat.json` (one run per API, shared with the Python SDK) and checks the response event against each cassette's `expected` block.

## Validate

| Event                    | When                   | Key properties to check                                                                                                                                                                                                                            |
| ------------------------ | ---------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `ai_user_prompt_created` | Start of the agent run | `prompt_text` = `Where is order 1234?`, `feature` = `support_agent`, `conversation_id` (the session ID)                                                                                                                                            |
| `ai_response_received`   | Run finished           | `response_status` = `success`, `llm_call_count` = 3, `tool_call_count` = 2, `usage_breakdown[].agent_name` (`triage`, `orders`), `tool_breakdown[].tool_name` (`lookup_order`, `transfer_to_orders`), `total_cached_input_tokens`, `response_text` |

Both events carry `userId` = `user_42` and `context.wrapperLibrary.integration` = `openai-agents`.

No live run: the example is not in the live tier (`scripts/run-tier.mjs`).

## Notes

- Content capture and the tool breakdown are on (`captureContent: true`, `toolBreakdown: true`). Content capture is off by default; review for PII before enabling it in production.
- A failed run is still recorded (`response_status: error`); the script prints one line and exits with code 1.
- The `anonymousId` is a placeholder: forward the one the RudderStack JavaScript SDK set in the user's browser.
