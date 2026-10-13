# Express chat example

A `POST /chat` endpoint that streams a Vercel AI SDK answer (with an order-lookup tool). The user id comes from the `x-user-id` header and the session id from the request body; both reach every span through `runtimeContext` + `telemetry.includeRuntimeContext`. `SIGTERM` / `SIGINT` flush pending spans and RudderStack events before exit.

## Run

From the repository root:

```bash
npm ci
npm run build
cd examples/tracing-express-chat
cp .env.example .env    # then fill it in
npm start                       # prints "listening on 3000" (override with PORT)
```

```bash
curl -N http://localhost:3000/chat \
  -H 'content-type: application/json' -H 'x-user-id: user_42' \
  -d '{"message": "Where is my order 98765?", "sessionId": "chat_7"}'
```

## Test without keys

`npm run test:examples` (repo root) starts the server against a local mock LLM server and mock data plane, sends a chat request, stops the server and validates the events.
