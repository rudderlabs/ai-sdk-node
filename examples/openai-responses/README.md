# OpenAI Responses API

Uses the real OpenAI client through `wrapOpenAI` for a streamed function call followed by an `incomplete` continuation. The continuation sends the function output with `previous_response_id`; both Responses calls retain reasoning usage, and `max_output_tokens` maps to `finish_reason: length`.

```sh
cp .env.example .env
npm start
```

The deterministic test replays the shared synthetic cassette. The live cassette tier runs the same app through the recording proxy when `OPENAI_API_KEY` exists.
