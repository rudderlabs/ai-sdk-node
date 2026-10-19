# Cookieless bot and cron job

A Slack bot handler and a nightly cron job, both answering with a wrapped Anthropic client. Neither runs in a browser, so there are no cookies and no browser `anonymousId` to forward: each sets its identity and conversation explicitly.

- Slack mention (`aiInteraction`): `userId` is the Slack user who mentioned the bot, `accountId` the Slack workspace, `conversationId` `slack:<team>:<channel>:<thread_ts>`, so a thread is one conversation.
- Daily digest (`aiTask`): the system is the actor, so there is no `userId`. `anonymousId` is `workspace:<team>`, with `accountId` and `conversationId` `digest:<team>:<date>`.

## Run

From the repository root, build the package once (`npm run build`), then:

```sh
cd examples/cookieless-bot
cp .env.example .env    # ANTHROPIC_API_KEY, RUDDERSTACK_WRITE_KEY, RUDDERSTACK_DATA_PLANE_URL
npm start
```

- `ANTHROPIC_MODEL` overrides the model (default `claude-haiku-4-5`); `ANTHROPIC_BASE_URL` another endpoint.

## Test without keys

From the repository root:

```sh
npx vitest run --config vitest.examples.config.ts examples/cookieless-bot/
```

Replays `spec/fixtures/cassettes/examples/node-cookieless-bot.json`, a real recording, through the mock LLM server and mock data plane, and checks each answer's tokens, model and cost against it, and its identity and conversation against the handler inputs (`src/sample.ts`).

## Validate

| Event                    | When              | Key properties to check                                                                                                                                                                  |
| ------------------------ | ----------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `ai_user_prompt_created` | The Slack mention | `userId` = `U024BE7LH`, no `anonymousId`, `conversation_id` = `slack:T024BE7LD:C024BE91L:1760432400.000100`                                                                              |
| `ai_response_received`   | The Slack answer  | `trigger` = `user`, `trigger_source` = `slack`, `account_id` = `T024BE7LD`, `total_cost_usd` from the registered price ($1 / $5 per 1M tokens)                                           |
| `ai_response_received`   | The digest answer | No `userId`, `anonymousId` = `workspace:T024BE7LD`, `trigger` = `system`, `trigger_source` = `schedule`, `task_name` = `daily-digest`, `conversation_id` = `digest:T024BE7LD:2026-10-14` |

No event falls back to `anonymousId` `ai_system`.

Live, through the recording proxy, with every event checked against the recording:

```sh
npm run test:examples:live -- cookieless-bot
```

## Notes

- Why not leave identity out: an event with neither `userId` nor `anonymousId` is sent with `anonymousId: "ai_system"`, the same value for every bot, job and tenant. Machine activity then never counts as a person's, but identity-based analytics see it all as one anonymous user whose journeys merge across workspaces. Pass a tenant-scoped `anonymousId` (or the real `userId` when a person asked) and a stable `conversationId` for every bot and job.
- A top-level `aiTask` flushes the RudderStack client when it ends, so a cron process can exit right away.
- Content capture is on (`captureContent: true`). The library default is off; review for PII before enabling it in production.
