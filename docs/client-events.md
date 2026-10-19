# Browser client events

The server sends the AI events. The browser can send its own copies of what only it sees (clicks, copies, prompts typed before the server knew the thread) with the RudderStack JavaScript SDK. Those copies carry `source: "client"`; the SDK's events have no `source` (absent means `server`). Dashboards count answers with `source` absent or `server`, so client copies never double-count.

- [Join the browser to the answer](#join-the-browser-to-the-answer)
- [Send a client copy](#send-a-client-copy)
- [Which side sends what](#which-side-sends-what)
- [Validate](#validate)

## Join the browser to the answer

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

`ai_user_action` and `ai_response_received` need `interaction_id` and `conversation_id`. A client copy of `ai_user_prompt_created` needs `interaction_id` and may leave out `conversation_id` on the first message of a thread the server has not created yet. Use the same `userId` (or `anonymousId`) the server uses, so both copies land on one user. `clicked_through` is sent from the browser: `action_details.card_kind` and `target_type`, never the URL (`trackAction` accepts it too). To undo feedback, send `feedback_retracted`: the latest `feedback_given` or `feedback_retracted` per `interaction_id` is the final state.

Fields only a client copy carries (the SDK never sends them):

| Event                    | Field                     | Values                                                                                                                                    |
| ------------------------ | ------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------- |
| `ai_user_prompt_created` | `prompt_source`           | `composer`, `starter_suggestion`, `follow_up_action` or `retry`                                                                           |
| `ai_user_prompt_created` | `suggestion_id`           | The starter suggestion used, with `prompt_source: "starter_suggestion"`                                                                   |
| `ai_user_prompt_created` | `prompt_length`           | Characters typed, measured before any truncation                                                                                          |
| `ai_response_received`   | `client_error_kind`       | On error, the browser's view: `offline`, `interrupted`, `http_4xx`, `http_5xx`, `agent_error` or `unknown` (the server's is `error_type`) |
| `ai_response_received`   | `time_to_first_render_ms` | From submit until the user saw anything                                                                                                   |

Send prompt text or feedback text from the browser only if you would capture it on the server: the SDK sends `prompt_text` and `feedback_text` only with content capture on, masked.

## Which side sends what

| Event                    | Server (this SDK)                             | Browser (`source: "client"`)                          |
| ------------------------ | --------------------------------------------- | ----------------------------------------------------- |
| `ai_user_prompt_created` | Always                                        | Optional, for prompts the server never receives       |
| `ai_response_received`   | Always                                        | Optional, for what only the browser sees; not counted |
| `ai_user_action`         | `trackAction`, unless `serverFeedback: false` | Clicks, copies, feedback, `clicked_through`           |

When the browser sends the feedback itself, turn the server copy off with `configure({ serverFeedback: false })`: `trackAction` then sends nothing.

## Validate

In the source's Live Events view, a client copy shows `properties.source` `client` and the same `interaction_id` as the server's `ai_response_received` for that answer. Validate the `properties` object against [`spec/ai-events-v0.3.schema.json`](../spec/ai-events-v0.3.schema.json); in the warehouse, join the two on `interaction_id` and filter answers with `source IS NULL OR source = 'server'`.
