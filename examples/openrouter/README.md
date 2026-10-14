# OpenRouter through the OpenAI client

Uses OpenAI's client against OpenRouter and wraps it with `provider: 'openrouter'`. The emitted response keeps the full served model, records the requested model when routing changes it, attributes a vendor-prefixed model to its real vendor, and uses OpenRouter's `usage.cost` ahead of registered prices.

## Run

```sh
npm run build
cd examples/openrouter
cp .env.example .env
npm start
```

The default model is `deepseek/deepseek-chat-v3-0324:free`, so live runs use OpenRouter's free-model route by default. Set `OPENROUTER_MODEL` to another OpenRouter `:free` model if that one is unavailable. `OPENROUTER_BASE_URL` defaults to `https://openrouter.ai/api/v1`.

`npm run test:examples` runs this example against deterministic scripted responses and verifies the emitted cost without credentials. The manual live workflow skips it when `OPENROUTER_API_KEY` or RudderStack credentials are absent.
