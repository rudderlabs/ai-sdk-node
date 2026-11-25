# Client events

The [shared client specification](../spec/CLIENT-EVENTS.md) documents additions since v0.4; schema filenames and the server SDK spec version remain unchanged.

The server sends the AI events. A client app, web or mobile, can send its own copies of what only it sees (clicks, copies, prompts typed before the server knew the thread) and engagement events with no server counterpart, with a RudderStack client SDK (JavaScript, iOS, Android, React Native or Flutter). Those events carry `source: "client"`; the SDK's events have no `source` (absent means `server`). Dashboards count answers with `source` absent or `server`, so client copies never double-count.

- [Join the client to the answer](#join-the-client-to-the-answer)
- [Send a client copy](#send-a-client-copy)
- [One-shot features](#one-shot-features)
- [Engagement events](#engagement-events)
- [Which side sends what](#which-side-sends-what)
- [Validate](#validate)

## Join the client to the answer

Return the interaction's ID with the response, as an `x-interaction-id` header (or in the body):

```ts
import { aiInteraction } from '@rudderstack/ai';

export async function POST(req: Request) {
  const { id, messages } = await req.json();
  return aiInteraction({ userId, conversationId: id }, (interaction) => {
    const result = streamText({ model, messages });
    return result.toUIMessageStreamResponse({ headers: { 'x-interaction-id': interaction.id } });
  });
}
```

If the response is streamed through a proxy, allow the header (`Access-Control-Expose-Headers: x-interaction-id` across origins).

## Send a client copy

Read the header and send the event with the same `interaction_id` and `conversation_id`, plus `source: "client"`:

```ts
const res = await fetch('/api/chat', { method: 'POST', body: JSON.stringify({ id, messages }) });
const interactionId = res.headers.get('x-interaction-id');

thumbsUp.onclick = () =>
  rudderanalytics.track('ai_user_action', {
    source: 'client',
    interaction_id: interactionId,
    conversation_id: id,
    action_type: 'feedback_given',
    action_details: { feedback_type: 'thumbs', feedback_value: 1 },
  });
```

`ai_user_action` and `ai_response_received` need `interaction_id` and `conversation_id`. A client copy of `ai_user_prompt_created` needs `interaction_id` and may leave out `conversation_id` on the first message of a thread the server has not created yet. Use the same `userId` (or `anonymousId`) the server uses, so both copies land on one user. `clicked_through` is sent from the client: `action_details.card_kind` and `target_type`, never the URL (`trackAction` accepts it too). To undo feedback, send `feedback_retracted`: the latest `feedback_given` or `feedback_retracted` per `interaction_id` is the final state.

Fields a client copy carries (`input_method` is also sent by the server):

| Event                    | Field                                      | Values                                                                                                                                   |
| ------------------------ | ------------------------------------------ | ---------------------------------------------------------------------------------------------------------------------------------------- |
| `ai_user_prompt_created` | `prompt_source`                            | `composer`, `starter_suggestion`, `follow_up_action` or `retry`                                                                          |
| `ai_user_prompt_created` | `suggestion_id`                            | The starter suggestion used, with `prompt_source: "starter_suggestion"`                                                                  |
| `ai_user_prompt_created` | `prompt_length`                            | Characters typed, measured before any truncation                                                                                         |
| `ai_user_prompt_created` | `input_method`                             | How the prompt was entered, such as `text`, `voice` or `button`                                                                          |
| `ai_user_prompt_created` | `agent_name`, `mode`                       | The agent, persona or mode the user picked to answer                                                                                     |
| `ai_user_prompt_created` | `context_item_count`, `context_item_types` | Context attached that is not a file (a dashboard, a query, a selection), and its app-defined kinds; never names or content               |
| `ai_response_received`   | `client_error_kind`                        | On error, the client's view: `offline`, `interrupted`, `http_4xx`, `http_5xx`, `agent_error` or `unknown` (the server's is `error_type`) |
| `ai_response_received`   | `time_to_first_render_ms`                  | From submit until the user saw anything                                                                                                  |

`ai_user_action` from the client may also use `action_type` `feedback_dismissed` (the user closed a feedback request without answering), `exported` (with `action_details.destination`, a snake_case label such as `download`, `dashboard`, `agent` or `ide`: 1-64 ASCII characters, starting with a lowercase letter, followed by lowercase letters, digits or underscores) and `reverted` (the user undid an accepted suggestion). For actionable suggestions with several parts, `action_details.items_total` and `items_accepted` say how much was kept. `action_details.feedback_reasons` lists the app's preset choices the user picked, and `feedback_scope` says what the feedback is about: `interaction` (the default), `conversation` or `feature`. Conversation or feature feedback still carries both IDs: mint an `interaction_id` for the feedback, and use it as `conversation_id` too when there is no conversation.

Send prompt text or feedback text from the client only if you would capture it on the server: the SDK sends `prompt_text` and `feedback_text` only with content capture on, masked.

## One-shot features

A feature with no thread (a Generate button, a suggested fix, a prefilled form) is a one-turn conversation: `conversation_id` is the `interaction_id`. `aiInteraction({ oneShot: true, ... })` without an explicit or context `conversationId` does this, so the client copies and `trackAction` use the interaction's ID for both. The default still generates a separate conversation ID for existing chat callers:

```ts
const res = await fetch('/api/describe', { method: 'POST', body: JSON.stringify({ listingId }) });
const interactionId = res.headers.get('x-interaction-id');

rudderanalytics.track('ai_user_action', {
  source: 'client',
  interaction_id: interactionId,
  conversation_id: interactionId,
  action_type: 'accepted',
});
```

## Engagement events

Sent only by the client, each with `source: "client"`:

| Event                                                                               | When                                                                               | Fields                                                                                            |
| ----------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------- |
| `ai_assistant_opened`, `ai_assistant_closed`                                        | The user opens the assistant, or closes it explicitly                              | `entry_point` (open), `open_duration_ms` and `close_method` (close), `conversation_id` when known |
| `ai_conversation_started`                                                           | The user starts a new conversation                                                 | `conversation_id` once the server created it                                                      |
| `ai_conversation_switched`                                                          | The user opens another conversation                                                | `conversation_id`, `from_conversation_id`                                                         |
| `ai_conversation_renamed`, `_deleted`, `_pinned`, `_shared`                         | The user renames, deletes, pins or shares a conversation                           | `conversation_id`; never the title or a share link                                                |
| `ai_agent_selected`                                                                 | The user picks the agent, mode or persona that answers next                        | `agent_name` or `mode`, with `from_agent_name` / `from_mode`                                      |
| `ai_suggestion_shown`                                                               | AI output the user can act on appeared: a fix, an autofill, action items, starters | `conversation_id`, `interaction_id`, `suggestion_kind`, `item_count`                              |
| `ai_feedback_requested`                                                             | The app asked for feedback                                                         | `conversation_id`, `interaction_id`, `trigger` (what made the app ask)                            |
| `ai_limit_reached`                                                                  | The user hit a usage wall                                                          | `limit_type`: `rate`, `quota`, `credits` or `plan`                                                |
| A [declared tool event](../README.md#declared-tool-events) name, with `tool_status` | A tool the client ran itself finished; the server never sees its outcome           | `conversation_id`, `interaction_id`, `tool_name`, `tool_status`; never arguments or results       |

`ai_suggestion_shown` is the denominator of acceptance rate (`accepted`, `edited`, `rejected`, `reverted`) and `ai_feedback_requested` that of feedback response rate. Rendering a normal chat answer sends nothing.

## Which side sends what

| Event                    | Server (this SDK)                             | Client (`source: "client"`)                          |
| ------------------------ | --------------------------------------------- | ---------------------------------------------------- |
| `ai_user_prompt_created` | User turns, unless `emitPrompt: false`        | Optional, for prompts the server never receives      |
| `ai_response_received`   | Paused and final segments                     | Optional, for what only the client sees; not counted |
| `ai_user_action`         | `trackAction`, unless `serverFeedback: false` | Clicks, copies, feedback, `clicked_through`          |
| Engagement events        | Never                                         | As above                                             |

When the client sends the feedback itself, turn the server copy off with `configure({ serverFeedback: false })`: `trackAction` then sends nothing.

## Validate

In the source's Live Events view, a client copy shows `properties.source` `client` and the same `interaction_id` as the server's `ai_response_received` for that answer. Validate the `properties` object against [`spec/ai-client-events-v0.2.schema.json`](../spec/ai-client-events-v0.2.schema.json) (client copies also against [`spec/ai-events-v0.4.schema.json`](../spec/ai-events-v0.4.schema.json)), or run `npx @rudderstack/ai check events.jsonl` on a capture; in the warehouse, join the two on `interaction_id` and filter answers with `source IS NULL OR source = 'server'`.
