# Support bot example

An Express app with the two endpoints most AI features need:

- `POST /chat` `{ message, conversationId? }` answers with streamed text. Each answer takes a classifier call (sets the interaction's `intent`) and a writer call that can use a `lookup_order` tool, then sets an `outcome` (`answered`, `resolved` or `escalated`). The response headers carry `x-interaction-id` and `x-conversation-id` for the client to keep.
- `POST /feedback` `{ interactionId, conversationId, action }` (`thumbs_up`, `thumbs_down` or `copied`) sends `ai_user_action` from the server, joined to the answer by `interaction_id`.

The interaction stays open until the streamed body is fully sent, so `ai_response_received` has the totals of every model call; a client that disconnects mid-answer produces `response_status: cancelled`. The server flushes the RudderStack client on `SIGTERM`/`SIGINT`.

## Run

From the repository root, build the package once, then:

```sh
cd examples/support-bot
cp .env.example .env    # fill in OPENAI_API_KEY, RUDDERSTACK_WRITE_KEY and RUDDERSTACK_DATA_PLANE_URL
npm start
```

Then, in another terminal:

```sh
curl -N -i -X POST localhost:3000/chat -H 'content-type: application/json' \
  -d '{"message":"Where is my order 1234?"}'

curl -X POST localhost:3000/feedback -H 'content-type: application/json' \
  -d '{"interactionId":"<x-interaction-id>","conversationId":"<x-conversation-id>","action":"thumbs_up"}'
```

Orders `1234` (refundable) and `5678` (not refundable) exist in the demo data. Set `OPENAI_MODEL` (default `gpt-4.1-mini`) and `PORT` (default `3000`) as needed.

## Test without keys

`npm run test:examples` from the repository root starts this server against the local mock LLM server and mock data plane, calls both endpoints and checks every event against the spec. See [`../README.md`](../README.md).
