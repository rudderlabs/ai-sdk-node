# Lambda handler

An AWS Lambda-style handler using the OpenAI Responses API. It awaits `flush()` before returning because a serverless runtime may freeze the process as soon as the invocation completes. That boundary delivers both `ai_response_received` and any asynchronous classification event.

```bash
cp .env.example .env
npm start
```

For deployment, configure the variables from `.env.example` in the function environment and select the exported `handler` function as the entry point. The direct invocation at the bottom is only for running the example locally.
