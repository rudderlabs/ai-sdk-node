# Anthropic on Bedrock and Vertex AI

Claude Haiku 4.5 through the Anthropic SDK's cloud clients, `AnthropicBedrock` (InvokeModel) or `AnthropicVertex` (rawPredict): one answer, then one streamed answer (`messages.stream()`). `wrapAnthropic(client, { provider })` reports the calls as `aws.bedrock` or `gcp.vertex_ai`, and one price registered for `claude-haiku-4-5` matches both the Bedrock inference profile and the Vertex model ID (`src/prices.ts`).

## Run

From the repository root, build the package once (`npm run build`), then:

```sh
cd examples/anthropic-cloud
cp .env.example .env    # ANTHROPIC_CLOUD=bedrock or vertex, that cloud's settings, RUDDERSTACK_WRITE_KEY and RUDDERSTACK_DATA_PLANE_URL
npm start
```

- Bedrock: a Bedrock API key (`AWS_BEARER_TOKEN_BEDROCK`) and `AWS_REGION`; `BEDROCK_MODEL_ID` overrides the model.
- Vertex AI: `ANTHROPIC_VERTEX_PROJECT_ID` and `CLOUD_ML_REGION`; credentials from Application Default Credentials, or an access token in `ANTHROPIC_VERTEX_ACCESS_TOKEN`; `VERTEX_MODEL_ID` overrides the model.

## Test without keys

From the repository root:

```sh
npx vitest run --config vitest.examples.config.ts examples/anthropic-cloud/
```

Replays `spec/fixtures/cassettes/examples/node-anthropic-cloud-bedrock.json` (AWS event streams for the streamed answer) and `node-anthropic-cloud-vertex.json` through the mock LLM server, once per cloud, and checks every event field against them; then runs a throttled (429) Vertex call.

## Validate

| Event                    | When                                        | Key properties to check                                                                                                                                                                                                                           |
| ------------------------ | ------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `ai_user_prompt_created` | Each of the two questions                   | `prompt_text`, `feature` = `anthropic_cloud_example`                                                                                                                                                                                              |
| `ai_response_received`   | Each answer (one plain, one streamed)       | `primary_provider` and `usage_breakdown[].provider` = `aws.bedrock` or `gcp.vertex_ai`; `primary_model` is the cloud model ID (`us.anthropic.claude-haiku-4-5-...` or `claude-haiku-4-5@...`); `total_cost_usd` from the `claude-haiku-4-5` price |
| `ai_response_received`   | The provider call fails (429 after retries) | `response_status` = `error`, `error_type` = `rate_limit`; the script exits 1                                                                                                                                                                      |

Live, against the real clouds through the recording proxy, with every event checked against the recording (nightly in CI):

```sh
npm run test:examples:live -- anthropic-cloud-bedrock anthropic-cloud-vertex
```

## Notes

- Content capture is on, so events carry prompt and answer text. The library default is off: review for PII before enabling it in production.
