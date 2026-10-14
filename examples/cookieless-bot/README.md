# Cookieless bot and cron job

A Slack bot handler and a nightly cron job, both answering with a wrapped Anthropic client. Neither runs in a browser, so there are no cookies and no browser `anonymousId` to forward: each sets its identity and conversation explicitly.

- **Slack mention** (`aiInteraction`): `userId` is the Slack user who mentioned the bot, `accountId` the Slack workspace, `conversationId` `slack:<team>:<channel>:<thread_ts>`, so a thread is one conversation.
- **Daily digest** (`aiTask`): the system is the actor, so there is no `userId`. `anonymousId` is `workspace:<team>`, scoped to the workspace, with `accountId` and `conversationId` `digest:<team>:<date>`.

## Why not leave identity out

An event with neither `userId` nor `anonymousId` is sent with `anonymousId: "ai_system"`, the same value for every bot, job and tenant. That is intended (machine activity never counts as a person's), but identity-based analytics then see all of it as one anonymous user: one "user" with every bot conversation, and journeys that merge across workspaces. Pass a tenant-scoped `anonymousId` (or the real `userId` when a person asked) and a stable `conversationId` for every bot and job.

Events sent: `ai_user_prompt_created` and `ai_response_received` for the mention, `ai_response_received` (`trigger: system`, `task_name: daily-digest`) for the digest.

## Run

From the repository root, build the package once, then:

```sh
cd examples/cookieless-bot
cp .env.example .env    # fill in ANTHROPIC_API_KEY, RUDDERSTACK_WRITE_KEY and RUDDERSTACK_DATA_PLANE_URL
npm start
```

## Test without keys

`npm run test:examples` replays `spec/fixtures/cassettes/examples/node-cookieless-bot.json`, a real recording, and checks each answer's tokens, model and cost against it, and its identity and conversation against the handler inputs. The nightly live run records against the real API and checks the events against that recording.
