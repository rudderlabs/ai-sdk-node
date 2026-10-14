# Provider SDK retry

Configures the real OpenAI SDK with `maxRetries: 1`. Its deterministic cassette returns HTTP 429 once and then succeeds: the test proves both transport attempts occurred while RudderStack records and prices one successful logical model call.

```sh
cp .env.example .env
npm start
```

The forced 429 is synthetic and deterministic, so this example is cassette-only rather than a live provider check.
