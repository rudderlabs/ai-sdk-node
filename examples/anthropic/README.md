# Anthropic examples

Uses `wrapAnthropic` with the official Anthropic clients in three modes:

- `advanced` (default): two direct Messages calls with extended thinking and a one-hour prompt-cache breakpoint, demonstrating a cache write followed by a cache read;
- `bedrock`: `AnthropicBedrock` from `@anthropic-ai/bedrock-sdk`, reported as provider `aws.bedrock`;
- `vertex`: `AnthropicVertex` from `@anthropic-ai/vertex-sdk`, reported as provider `gcp.vertex_ai`.

All modes register one `claude-sonnet-4-5` price. Bedrock inference-profile and vendor prefixes and the Vertex revision suffix still match that price; one-hour cache writes use `cacheWrite1hPerMtok`.

Events sent: `ai_user_prompt_created`, `ai_response_received`.

## Run

From the repository root, build the package once, then:

```sh
cd examples/anthropic
cp .env.example .env
npm start -- advanced
npm start -- bedrock
npm start -- vertex
```

Credentials by mode:

- `advanced`: `ANTHROPIC_API_KEY`; optionally `ANTHROPIC_MODEL` (default `claude-sonnet-4-5`).
- `bedrock`: the AWS SDK credential chain and `AWS_REGION`; optionally `ANTHROPIC_BEDROCK_MODEL`.
- `vertex`: Google Application Default Credentials, `ANTHROPIC_VERTEX_PROJECT_ID`, and `CLOUD_ML_REGION`; optionally `ANTHROPIC_VERTEX_MODEL`.

Every mode also needs `RUDDERSTACK_WRITE_KEY` and `RUDDERSTACK_DATA_PLANE_URL`.

## What the example shows besides tracking

- **Advanced Anthropic usage:** the request enables extended thinking with a 1,024-token budget and marks the stable system prefix with `cache_control: { type: "ephemeral", ttl: "1h" }`. The repeated call lets Anthropic report both `cache_creation_input_tokens`/`ephemeral_1h_input_tokens` and `cache_read_input_tokens`.
- **Cloud provider labels:** pass `{ provider: "aws.bedrock" }` or `{ provider: "gcp.vertex_ai" }` to `wrapAnthropic`; the integration remains `anthropic` while provider attribution and pricing use the cloud label.
- **Identity:** it passes `userId` and an `anonymousId`. The `anonymousId` is a placeholder; in your app forward the one your browser SDK generated (`rudderanalytics.getAnonymousId()`) so AI events join the same user journey.
- **Content capture is on** (`captureContent: true`), so events carry `prompt_text` and `response_text`. The library default is off; review for PII before enabling it in production.
- **Errors:** a failing provider call still produces `ai_response_received` with `response_status: error`; the script prints one line, flushes the RudderStack client and exits with code 1.

## Test without keys

`npm run test:examples` from the repository root replays three committed synthetic cassettes through the real Anthropic, Bedrock and Vertex SDK clients. The cassettes cite the provider documentation used to construct them because no reusable recording exists in the available git refs. Tests assert provider facts, extended-thinking and cache usage, the one-hour cache price, exact cloud routes, canonical provider labels, event conformance and cloud-model price matching.

The nightly live cassette tier runs `advanced` when `ANTHROPIC_API_KEY` exists. The manual live workflow also exposes Bedrock and Vertex modes; each is skipped with the exact missing credential/settings names when its cloud credentials are unavailable.
