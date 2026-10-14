# LangGraph.js: Send fan-out, subgraph, interrupt() and resume in a new process

A report graph whose nodes call a real chat model (`ChatAnthropic`, or `ChatOpenAI` with `LLM_PROVIDER=openai`): `plan` outlines the report, `Send` fans out to a compiled `section` subgraph once per section (one model call each), `approve` stops at `interrupt()` for a human, and `finish` writes the report. The checkpoint lives in a file, so the resume runs in a new process.

```sh
cp .env.example .env   # then fill in the real values
npm start              # stops at interrupt(): paused for approval
npm run resume         # a new process continues the same thread
```

## Events sent

| Process | Event                    | Notes                                                                                         |
| ------- | ------------------------ | --------------------------------------------------------------------------------------------- |
| first   | `ai_user_prompt_created` | the question                                                                                  |
| first   | `ai_response_received`   | `response_status: paused`; `llm_call_count` 3 (plan and both `Send` branches of the subgraph) |
| resume  | `ai_response_received`   | `response_status: success`; the finish call; no new prompt event                              |

Every event carries the same `interaction_id` (`report-<thread_id>`, set by the app in both processes) and `conversation_id` (the `thread_id`), so the warehouse sees one answer that waited for approval. Nothing stays open while the graph waits: the first process ends its answer as `paused`.

## Checkpointer

`src/json-file-saver.ts` is an example-only file saver: atomic writes make a sequential pause and resume safe, but it does not coordinate concurrent writers. The official `@langchain/langgraph-checkpoint-sqlite` needs the native `better-sqlite3` build, which this repository's install (lifecycle scripts disabled) skips. In production use a database-backed LangGraph saver (Postgres, SQLite, Redis, MongoDB).
