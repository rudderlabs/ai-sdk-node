# Background agent example

A scheduled job with no UI, the way an alert-triage agent runs from cron, a queue worker or a Lambda. `aiTask('alert-triage', …)` runs it as a system-triggered interaction for a customer account; a nested `aiTask('draft-status-update', …)` is a sub-agent that chains to it.

Events sent: two `ai_response_received` (the sub-task's first, as it ends first). No `ai_user_prompt_created`: nobody typed a prompt.

## Run

From the repository root, build the package once, then:

```sh
cd examples/background-agent
cp .env.example .env    # fill in ANTHROPIC_API_KEY, RUDDERSTACK_WRITE_KEY and RUDDERSTACK_DATA_PLANE_URL
npm start
```

Set `ANTHROPIC_MODEL` to use another model (default `claude-haiku-4-5`).

## What the example shows

- **Actor vs beneficiary:** the events have no `userId` (`anonymousId: ai_system`); the customer is `account_id` and the user who owns the job is `on_behalf_of`, so job runs never count as that user's activity.
- **Chaining:** the sub-task gets `parent_interaction_id` (the triage task's `interaction_id`), the same `conversation_id`, `trigger_source: agent`, and inherits `account_id` / `on_behalf_of`. The triage task has `trigger_source: schedule`.
- **Flush:** `aiTask` flushes the RudderStack client when each task ends, so the script needs no `analytics.flush()` of its own.
- **Content capture is off** (the library default): background jobs often process customer data.
- **Errors:** a failing provider call (for example a 429) fails the task's `ai_response_received` with `response_status: error` and `error_type: rate_limit`; the script prints one line and exits with code 1.

## Test without keys

`npm run test:examples` from the repository root runs this example against the local mock LLM server and mock data plane, and checks every event against the spec. See [`../README.md`](../README.md).
