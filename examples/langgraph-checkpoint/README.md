# LangGraph.js: Send fan-out, subgraph, interrupt() and resume in a new process

A report graph whose nodes call a real chat model (`ChatAnthropic`, or `ChatOpenAI` with `LLM_PROVIDER=openai`): `plan` outlines the report, `Send` fans out to a compiled `section` subgraph once per section (one model call each), `approve` stops at `interrupt()` for a human, and `finish` writes the report. The checkpoint lives in a file, so the resume runs in a new process and reports into the same answer.

## Run

From the repository root, build the package once (`npm run build`), then:

```sh
cd examples/langgraph-checkpoint
cp .env.example .env    # ANTHROPIC_API_KEY or OPENAI_API_KEY, RUDDERSTACK_WRITE_KEY, RUDDERSTACK_DATA_PLANE_URL
npm start               # stops at interrupt(): paused for approval
npm run resume          # a new process continues the same thread
```

- `LLM_PROVIDER=anthropic|openai` picks the provider; it defaults to `anthropic` when `ANTHROPIC_API_KEY` is set.
- `ANTHROPIC_MODEL` (default `claude-haiku-4-5`) or `OPENAI_MODEL` (default `gpt-4.1-mini`) overrides the model; `ANTHROPIC_BASE_URL` / `OPENAI_BASE_URL` another endpoint.
- `LANGGRAPH_CHECKPOINT_FILE` (default `.langgraph-checkpoint.json`) and `LANGGRAPH_THREAD_ID` (default `thread-42`) are shared by both runs.

## Test without keys

From the repository root:

```sh
npx vitest run --config vitest.examples.config.ts examples/langgraph-checkpoint/
```

Pauses and resumes in two processes against the mock LLM server and mock data plane: once replaying `spec/fixtures/cassettes/examples/node-langgraph-checkpoint.json` (Anthropic), once with the OpenAI-compatible mock.

## Validate

| Event                    | When                                          | Key properties to check                                                                                                             |
| ------------------------ | --------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------- |
| `ai_user_prompt_created` | `npm start`: the question is asked            | `interaction_id` = `report-<thread_id>`, `conversation_id` = thread ID, `prompt_text`                                               |
| `ai_response_received`   | `npm start`: the graph stops at `interrupt()` | `response_status` = `paused`, `llm_call_count` = 3 (plan and both `Send` branches), same `interaction_id` and `conversation_id`     |
| `ai_response_received`   | `npm run resume`: the report is written       | `response_status` = `success`, `llm_call_count` = 1 (the finish call), same `interaction_id` and `conversation_id`, `response_text` |

The resume sends no new prompt event: the warehouse sees one answer that waited for approval. Nothing stays open while the graph waits; the first process ends its answer as `paused`.

Live, through the recording proxy, with every event checked against the recording (both processes):

```sh
npm run test:examples:live -- langgraph-checkpoint
```

Against a local Ollama model (OpenAI API):

```sh
npm run test:examples:ollama -- langgraph-checkpoint
```

## Notes

- Checkpointer: `src/json-file-saver.ts` is an example-only file saver. Atomic writes make a sequential pause and resume safe, but it does not coordinate concurrent writers. The official `@langchain/langgraph-checkpoint-sqlite` needs the native `better-sqlite3` build, which this repository's install (lifecycle scripts disabled) skips. In production use a database-backed LangGraph saver (Postgres, SQLite, Redis, MongoDB).
- `interaction_id` is set by the app in both processes (`report-<thread_id>`): one report per thread. A chat thread would keep a per-turn ID in graph state.
- Content capture is on (`captureContent: true`), so events carry `prompt_text` and `response_text`. The library default is off; review for PII before enabling it in production.
