# Google Gen AI example

Wraps an `@google/genai` client with `wrapGoogleGenAI`. A Gemini chat calls a `get_weather` function, gets the result back and streams the answer, all in one `aiInteraction`. Registers a model price with `registerPrice`, so the response event carries `total_cost_usd`.

Events sent: `ai_user_prompt_created`, `ai_response_received` (2 model calls, 1 tool call, thinking tokens as `total_reasoning_tokens`).

## Run

From the repository root, build the package once, then:

```sh
cd examples/google-genai
cp .env.example .env    # fill in GEMINI_API_KEY, RUDDERSTACK_WRITE_KEY and RUDDERSTACK_DATA_PLANE_URL
npm start
```

Set `GEMINI_MODEL` to use another model (default `gemini-2.5-flash`). For Vertex AI, create the client with `new GoogleGenAI({ vertexai: true, project, location })`; its calls report provider `google.vertex`.

## Test without keys

`npm run test:examples` from the repository root runs this example with the real `@google/genai` client against the local mock LLM server, which replays [`spec/fixtures/cassettes/google-genai.json`](../../spec/fixtures/cassettes/google-genai.json), and checks every event field against that cassette. The cassette is synthetic (written from Google's documented response shapes) until one is recorded with a real key.
