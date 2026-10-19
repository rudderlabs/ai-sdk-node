# Express middleware

An Express `POST /chat` endpoint with `aiContextMiddleware()` from `@rudderstack/ai/middleware`: one wrapped OpenAI call per request inside `aiInteraction`, with no identity passed in code. The RudderStack JavaScript SDK (v3) cookies the browser sends give every AI event of the request its `anonymousId` (`rl_anonymous_id`), `context.sessionId` (`rl_session`) and a fallback `userId` (`rl_user_id`), so server-side AI events join the browser's user journey.

## Run

From the repository root, build the package once (`npm run build`), then:

```sh
cd examples/express-middleware
cp .env.example .env    # OPENAI_API_KEY, RUDDERSTACK_WRITE_KEY, RUDDERSTACK_DATA_PLANE_URL
npm start               # prints "listening on 3000"
```

From a page running the RudderStack JavaScript SDK on the same site, or with its cookies copied from the browser:

```sh
curl http://localhost:3000/chat \
  -H 'content-type: application/json' \
  -H 'cookie: rl_anonymous_id=<value>; rl_user_id=<value>; rl_session=<value>' \
  -d '{"message": "How long does shipping take?", "conversationId": "conv_1"}'
```

- `OPENAI_MODEL`: another model (default `gpt-4.1-mini`). `OPENAI_BASE_URL`: an OpenAI-compatible endpoint.
- `PORT` overrides the port (default `3000`).

## Test without keys

From the repository root:

```sh
npx vitest run --config vitest.examples.config.ts examples/express-middleware/
```

Starts the server against the mock LLM server and mock data plane, sends one chat request with the cookies from `spec/fixtures/cookies-v3.json` (shared with the Python SDK), stops the server with `SIGTERM` and checks the flushed events against the spec and the cookie identity.

## Validate

| Event                    | When                     | Key properties to check                                                                                                                                              |
| ------------------------ | ------------------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `ai_user_prompt_created` | Start of the interaction | `anonymousId` = decoded `rl_anonymous_id`, `userId` = decoded `rl_user_id`, `context.sessionId` = `rl_session`'s `id`, `conversation_id`, `feature` = `express_chat` |
| `ai_response_received`   | Answer finished          | Same identity and `interaction_id` as the prompt (returned in the response body), `response_status` = `success`, `primary_provider` = `openai`, `llm_call_count` = 1 |

No live run: the example is a long-running server, so it is not in the live tier (`scripts/run-tier.mjs`). Run it with `npm start`, send a request with real browser cookies and check the events in your RudderStack source's live events view.

## Notes

- Precedence: identity passed to `aiInteraction` wins over `aiContext` values, which win over cookies; `rl_user_id` is a fallback only.
- After a server-side logout, call the browser SDK's `reset()` so the next person on the device is not attributed to the previous user via `rl_user_id`.
- `SIGTERM` / `SIGINT` flush pending RudderStack events before exit. A request without `message` answers 400; a failed provider call answers 502 and still sends `ai_response_received` with `response_status: error`.
- Content capture is on (`captureContent: true`), so events carry `prompt_text` and `response_text`. The library default is off; review for PII before enabling it in production.
