# OpenRouter through the OpenAI client

The OpenAI client against [OpenRouter](https://openrouter.ai), wrapped with `wrapOpenAI(client, { provider: 'openrouter' })`, streaming one answer. For the call:

- `provider` is the served model's vendor (`openai/gpt-oss-20b` -> `openai`) and `model` the full served name;
- `requested_model` (on `usage_breakdown` and `ai_llm_response_received`) is the model asked for, when OpenRouter served another one (`openrouter/auto`);
- `cost_usd` is OpenRouter's `usage.cost`, ahead of any registered price (registered prices match the bare name, `gpt-oss-20b`).

## Run

```sh
npm run build
cd examples/openrouter
cp .env.example .env
npm start
```

The default model is the free `openai/gpt-oss-20b:free`; set `OPENROUTER_MODEL` for another one.

CI replays the `node-openrouter` cassette (`spec/fixtures/cassettes/examples/`) through the mock server. The nightly live workflow runs it against OpenRouter when `OPENROUTER_API_KEY` is set and uploads the recording.
