# Scores and evaluator example

`configure({ evaluator })` scores every successful answer after it is out: a code check (`concise`) and an LLM judge (`helpfulness`). `trackScore` then sends a score given later, here a support agent's review (`agent_review`). Each score is one `ai_interaction_scored` event on the answer's `interaction_id`.

Events sent: `ai_user_prompt_created`, `ai_response_received`, three `ai_interaction_scored`.

## Run

From the repository root, build the package once, then:

```sh
cd examples/scores-evaluator
cp .env.example .env    # fill in OPENAI_API_KEY, RUDDERSTACK_WRITE_KEY and RUDDERSTACK_DATA_PLANE_URL
npm start
```

Set `OPENAI_MODEL` to use another model (default `gpt-4.1-mini`); the judge uses the same model.

## What the example shows besides tracking

- **The evaluator runs in the background:** nothing waits for it, its own model calls are never tracked, and it runs only for answers with `response_status: success`.
- **Flush with the SDK's `flush()`:** it waits for pending evaluations before flushing the RudderStack client, so the scores leave before the process exits. It never throws; a failed delivery shows as `[Rudder] error` lines.
- **Content capture is on** (`captureContent: true`), so events carry `prompt_text`, `response_text` and the score's `explanation`. The library default is off; review for PII before enabling it in production.
- **Errors:** a failing provider call still produces `ai_response_received` with `response_status: error` and no evaluator score; the script prints one line and exits with code 1.

## Test against the mocks

From the repository root, after `npm run build`:

```sh
npx vitest run --config vitest.examples.config.ts examples/scores-evaluator/
```

Runs the example against the local mock LLM server and mock data plane, checks every event against the spec, and covers a 429 failure (no scores sent).

## Validate

In the source's **Live Events** view in RudderStack (or the test above), expect one `ai_response_received` (the judge's call adds none) and three `ai_interaction_scored` events with its `interaction_id` and `conversation_id`:

- `evaluation_name: concise`, `evaluator: code`, `score_label: pass`, `score_value` the answer's length.
- `evaluation_name: helpfulness`, `evaluator: model`, `score_label: helpful` or `unhelpful`.
- `evaluation_name: agent_review`, `evaluator: human`, `score_value: 4`, `explanation`.
