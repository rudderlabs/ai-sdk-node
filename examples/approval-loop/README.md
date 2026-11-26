# Approval loop

A refund task waits for a manager, then finance, and resumes from a JSON snapshot each time. The three worker invocations simulate approval deliveries. In production, invoke the next worker from the approval handler and persist the snapshot together with the job state in your database. [Setup](../README.md#setup) with Anthropic credentials.

Every pause sends `ai_response_received` with `response_status: paused`, the same interaction ID and only that segment's usage. The final answer adds `pause_count: 2` and `total_paused_ms`. `ai_task_started` is enabled here and sent only once. CI discovers `test/e2e.test.ts`. Locally run `npm run test:examples -- examples/approval-loop`.

Snapshots contain IDs and run metadata, never prompts or response content. Serialize approvals per job: a snapshot can be restored in another process, but the SDK does not coordinate workers or deduplicate replayed snapshots.
