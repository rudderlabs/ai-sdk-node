# Privacy

Sent by default: IDs, models, token counts, latency, cost, status, tool names. Never sent by default: prompt, answer and feedback text, tool arguments and results, traits.

Custom properties named `prompt_text`, `response_text`, `feedback_text`, `intent_summary`, `explanation`, `call_reason` or `capability_detail` are dropped while content capture is off, with one warning per name. Use another name for non-content metadata.

`configure({ captureContent: true })` (or per interaction) adds `prompt_text` (from `promptText`), `response_text` and `action_details.feedback_text`, and, with `emitLlmCalls`, each call's `input_messages`, `output_text` and `output_tool_calls`. Captured text, and the classifier's `intent_summary` are masked before they leave the process:

| Pattern                                                                                                                                                                                                                                                                        | Becomes    |
| ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ---------- |
| Email addresses                                                                                                                                                                                                                                                                | `[email]`  |
| Phone numbers: `+` and 9-15 digits, or 10-12 digits in common groupings                                                                                                                                                                                                        | `[phone]`  |
| Payment card numbers that pass the Luhn check                                                                                                                                                                                                                                  | `[card]`   |
| IPv4 and IPv6 addresses                                                                                                                                                                                                                                                        | `[ip]`     |
| PEM private keys, API keys and tokens (`sk-`, Stripe `sk_live_`/`rk_live_`, Google `AIza` and `ya29.`, Groq `gsk_`, xAI `xai-`, Hugging Face `hf_`, Slack, GitHub, AWS, JWTs, `Bearer`), passwords in connection URLs, values of `api_key=`, `token=`, `password=` and similar | `[secret]` |
| US Social Security numbers                                                                                                                                                                                                                                                     | `[ssn]`    |
| IBANs (checksum-validated)                                                                                                                                                                                                                                                     | `[iban]`   |

```ts
configure({
  captureContent: true,
  redact: (text) => text.replace(/\b(?:Mr|Mrs|Ms)\. [A-Z][a-z]+/g, '[name]'), // runs after the built-ins; synchronous
});
```

- **Limits**: patterns catch fixed shapes only. Names, postal addresses and free-form IDs are not caught; some order numbers look like phone numbers and get masked. Use the hook, or leave capture off.
- **Invisible and fullwidth characters**: masking sees through zero-width and other invisible format characters and through fullwidth and other compatibility forms (`４１５-５５５-０１００`, `jane.doe＠example.com`); the mask covers the value's own characters, and text that is not masked is sent exactly as written. Compatibility forms come from the Node.js runtime's Unicode tables, so a character newer than those tables is not folded.
- **Fail closed**: if the hook throws or returns a non-string, the field is dropped. When masking is enabled, text over 32,000 code points is withheld rather than masked.
- `redact: false` turns masking off; `redact: true` restores the built-ins only. Agent-written MCP text (`call_reason`, `capability_detail`, `feedback_text`, `error_message`) that still matches a built-in rule is withheld either way ([`spec/fixtures/mcp-agent-text-v0.1.json`](../spec/fixtures/mcp-agent-text-v0.1.json)). Both SDKs share the patterns ([`spec/fixtures/redaction-v0.1.json`](../spec/fixtures/redaction-v0.1.json)).
- Keep personal data in RudderStack `identify` calls, not in AI events: the `userId` on every event joins it to that profile.

## Capture policy

`captureContent` is off by default: no prompt, answer, feedback or failure text is sent. `true` turns ordinary content kinds on; `intentSummary` and `spans.http` change only when explicitly set. An object turns kinds on one at a time; unset kinds take `default`, then the level above:

```ts
configure({ captureContent: { default: false, callReason: true, errorMessage: true } });
aiInteraction({ captureContent: { llmCalls: false } }, run); // the rest follows configure()
aiInteraction(
  { captureContent: { default: false, intentSummary: false, spans: { http: false } } },
  run,
); // also disables explicitly enabled intent summaries and HTTP capture
```

| Key                | Sends                                                                                                     |
| ------------------ | --------------------------------------------------------------------------------------------------------- |
| `default`          | Every key not set at this level (not `intentSummary` or `spans.http`), and MCP `requested_fields`.        |
| `answerText`       | `prompt_text` and `response_text`.                                                                        |
| `llmCalls`         | `input_messages`, `input_truncated`, `output_text` and `output_tool_calls` (with `emitLlmCalls`).         |
| `spans`            | Span content: a boolean for all kinds but `http`, or `{ default, messages, toolCalls, http }`, see below. |
| `feedbackText`     | `feedback_text` (`trackAction`, MCP `submit_feedback`) and `capability_detail`.                           |
| `scoreExplanation` | Score `explanation`.                                                                                      |
| `intentSummary`    | `intent_summary`, only when set: `false` drops it; unset keeps the classifier's own `intentSummary`.      |
| `callReason`       | MCP `call_reason`, and its field in `request_context`.                                                    |
| `errorMessage`     | MCP `error_message`.                                                                                      |

`spans` covers the [tracing exporter](tracing.md) and SDK spans: `messages` is prompt, completion, instruction, retrieval and error text, `gen_ai.*.message` and `gen_ai.choice` events and the status message; `toolCalls` is tool arguments and results; unset kinds take `spans.default`, then `default`. `http: true` (off unless set) keeps `url.path` and `url.full` / `http.url` / `http.target` without the query string. `url.full`, `http.url` and `http.target` also lose fragments; `url.path` is kept as is, as is `http.route`. `url.query`, user agents (`user_agent.original`, `http.user_agent`), client addresses (`client.address`, `network.peer.address`, `http.client_ip`, `net.peer.ip`) and headers (`http.request.header.*`, `http.response.header.*`, including the Vercel AI SDK's `ai.request.headers.*`) are never sent. Other non-content attributes are sent as is: every exported span carries its resource attributes, such as `process.command_line` and `host.name` when your OpenTelemetry setup adds them, and `exportAllSpans` also sends non-AI spans' attributes, such as a database span's `db.statement`.

Levels, most general first: `configure()`, then the interaction or task (it resolves when it starts), the MCP wrapper, or the tracing exporter (both read `configure()` on each request or export). A boolean at any level sets ordinary content kinds at that level, leaving explicit `intentSummary` and `spans.http` settings unchanged; `true` and `false` behave exactly as in earlier versions. Custom properties named like a content field follow that field's key. The masking scan cap applies only with masking enabled; `redact: false` bypasses both. [Event-byte budgets](events.md) and per-call content truncation still apply, as do the stricter MCP text rules above. In the object form, an unknown key or a non-boolean value throws a `TypeError`; any other value is read with `Boolean()` as before, with a warning when it is not a boolean.

**Media URLs.** A `uri` part of `input_messages` (an image or file given by URL) is sent without its query string and fragment: a presigned URL (`X-Amz-Signature`, an Azure SAS `sig`) carries a short-lived credential there. The URL is masked before it is cut; where a value masking hides runs past the `?`, the whole URL is sent as `[secret]`. To tell, the built-in patterns run first on the parts before and after the `?`, so a redact hook never sees part of a value they hide whole; otherwise the hook also masks each part on its own and should give the same output for the same text. This holds for every integration, for the messages you pass to `recordCall`, and for the SDK's own spans; a `data:` URI part becomes a `blob` part without the bytes. A URL inside text, tool arguments or results, or other span content the SDK does not build as parts (such as another instrumentation's attributes) is sent as written, masked. A pending call restored from a pause snapshot an earlier version saved sends the URL it stored: the cut applies to newly captured content.

## Custom properties

App message context (including pause snapshots), response extra properties, action details and tracing exporter extra properties silently omit cyclic edges, containers past 64 levels, counting the supplied map as level 1, and values past the first 100,000 one map reaches, counting a shared value at each place and a left-out cyclic edge as well, so a map that is mostly left-out values can lose the values after them, a `context.sessionId` read from the `rl_session` cookie included; a value with no JSON form, such as a `BigInt`, drops only the nearest plain-object key that holds it, or the key that holds the array or class instance it is in. During recovery, fields copied from a bag with an app serializer are omitted together to preserve its masking. To find that key, the SDK rebuilds the map's plain objects up to the same bound; past it, each value is kept or left out whole by its own JSON form, so a large graph a getter returns is still serialized whole, as the client would. While finding that key, the SDK may call an app `toJSON` or getter more than once, and an array index getter inherited from a prototype may be read again when a cut forces a copy. Shared references and other values keep their existing encoding.

Custom content names such as `promptText`, `PromptText` and `prompt-text` follow the same capture rule as `prompt_text`; warnings name the original key once. Unrelated metadata such as `promptLength` and `cardKinds` is kept.

- `maskText(text): string | undefined` from `@rudderstack/ai` applies the same patterns to text you send yourself, such as free text a [declared tool event](events.md#declared-tool-events) rule's `properties` returns: the SDK sends those as returned. It ignores `configure({ redact })` and the hooks; `undefined` means the text is over 32,000 code points, which you should not send.
- Tool-rule `properties` capture objects and lists after the rule runs, including deletions, replacements, and argument changes the handler made before the rule ran. Normal capture limits and stripping still apply. Deleting a field of a class instance without an app serializer is not reflected, because class instances keep their reported copy. Arguments from an unnamed direct tool report are not retained, even if a later report supplies the name. If traversal stops before the object's snapshot is complete, removing the marker can expose the payload; remove the payload too. When a call's arguments or result held a stripped payload (an image, for example), the rule's changes to objects and lists from that call are not applied: the copy saved when the call was recorded is sent. To mask or drop a field there, build a new object from the values you want, or return them as their own properties. Calls recorded together in one `recordToolCall` count as one: record the calls separately to have a rule's changes apply to the ones without an image. An object or list a depth or size limit left out has no saved copy, so it is sent as the rule left it. Text you copy out of a payload into a new object or property is sent. A change the rule makes inside a value an app serializer already reported does not replace that captured output, even if the rule removes the serializer. A newly added value with its own serializer is serialized once. Serializers or getters with side effects on other values behave as before. See [MCP rules](mcp.md#declared-tool-events) for observed deliveries and their limits.

## Captured serializers

Captured content honors `toJSON(key)`, including class serializers, once per value in each report. A later report of the same object is serialized again. Call events, wrapper spans, tool events, sizes and rule-returned properties use the same serialized output. Raw bytes in the serializer output are stripped; text the serializer returns follows the existing masking and capture controls. Native buffers and byte views bypass app serializers, and serializers on `Object.prototype` are ignored. A serializer failure produces JSON `null` without inspecting its fields. This includes throwing getters in its output and re-entry while it runs. The event is still sent, and the failure never reaches the app. Non-nullable event fields such as `input_messages`, `output_text` and `output_tool_calls` are omitted when their root serializer fails. A failed custom-property root leaves the declared event intact. See [MCP response writes](mcp.md#successful-response-writes). Callbacks, rules and error classification keep their original inputs, as do request controls, application results and stream chunks. Rules always receive the application's original tool arguments. Classifier/evaluator text follows the captured projection. Manual span attributes are captured at End; span context is captured at start even with content capture off. A serializer cannot pause or end its own interaction while capture runs. Known limit: a `toJSON` getter that ends its own interaction while the SDK reads the property is not guarded, and that call's report is lost.

App serializers that an app serializer calls itself are outside the SDK's serializer count. Each request captures its content when it is handed to the provider; response content is captured when the response arrives or the stream ends. See [pause snapshot limits](configuration.md#pauses-and-resumes) and [OTel serializer boundaries](tracing.md#serializer-capture).

See [callback re-entry guarantees for property sizing and serialization](configuration.md#callback-re-entry).

Tool results and media remove native bytes: native byte buffers are removed from nested containers before serialization (including native object/model fields), except inside Go custom-marshaler output with spans off; cyclic edges are omitted, `data:` URIs become `data:<media type>` and base64 payloads of media objects are dropped; media is `image`, `audio`, `video` or `document`, with `file` parts for provider-held file IDs.
