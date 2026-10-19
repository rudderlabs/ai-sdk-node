# Background agent

A scheduled job with no UI, the way an alert-triage agent runs from cron, a queue worker or a Lambda. `aiTask('alert-triage', …)` runs it as a system-triggered interaction for a customer account; a nested `aiTask('draft-status-update', …)` is a sub-agent that chains to it. There is no `ai_user_prompt_created`: nobody typed a prompt.

## Run

From the repository root, build the package once (`npm run build`), then:

```sh
cd examples/background-agent
cp .env.example .env    # ANTHROPIC_API_KEY, RUDDERSTACK_WRITE_KEY, RUDDERSTACK_DATA_PLANE_URL
npm start
```

- `ANTHROPIC_MODEL` overrides the model (default `claude-haiku-4-5`); `ANTHROPIC_BASE_URL` another endpoint.

## Test without keys

From the repository root:

```sh
npx vitest run --config vitest.examples.config.ts examples/background-agent/
```

Runs against the mock LLM server's built-in responses (no cassette) and the mock data plane; a second test checks a failed task.

## Validate

| Event                  | When                         | Key properties to check                                                                                                                                                                                   |
| ---------------------- | ---------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `ai_response_received` | The sub-task ends (first)    | `task_name` = `draft-status-update`, `trigger_source` = `agent`, `parent_interaction_id` = the triage task's `interaction_id`, same `conversation_id` as the triage task                                  |
| `ai_response_received` | The triage task ends         | `task_name` = `alert-triage`, `trigger_source` = `schedule`, no `parent_interaction_id`                                                                                                                   |
| Both of the above      | Every run                    | No `userId`, `anonymousId` = `ai_system`, `trigger` = `system`, `account_id` = `workspace_acme`, `on_behalf_of` = `user_42`, `llm_call_count` = 1, `primary_provider` = `anthropic`, `total_cost_usd` > 0 |
| `ai_response_received` | Provider error (test: a 429) | `task_name` = `alert-triage`, `response_status` = `error`, `error_type` = `rate_limit`; the script exits 1                                                                                                |

No live run: the example is not in the live tier (`scripts/run-tier.mjs`).

## Notes

- Actor vs beneficiary: the job is the actor (`anonymousId: ai_system`); the customer is `account_id` and the user who owns the job is `on_behalf_of`, so job runs never count as that user's activity.
- `aiTask` flushes the RudderStack client when each task ends, so the script needs no `analytics.flush()` of its own.
- Content capture is off (the library default): background jobs often process customer data.
