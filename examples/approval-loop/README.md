# Approval loop

A refund task waits for a manager, then finance, and resumes from a JSON snapshot each time. The three worker invocations simulate approval deliveries. In production, invoke the next worker from the approval handler and persist the snapshot together with the job state in your database.

Every pause sends `ai_response_received` with `response_status: paused`, the same interaction ID and only that segment's usage. The final answer adds `pause_count: 2` and `total_paused_ms`. `ai_task_started` is enabled here and sent only once.

Copy `.env.example` to `.env`, set the Anthropic and RudderStack credentials, then run `npm start` from this directory. CI discovers `test/e2e.test.ts`; locally run `npm run build` and `npm run test:examples -- examples/approval-loop`.

Snapshots contain IDs and run metadata, never prompts or response content. Serialize approvals per job: a snapshot can be restored in another process, but the SDK does not coordinate workers or deduplicate replayed snapshots.
