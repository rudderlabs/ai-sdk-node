# Azure OpenAI

`wrapOpenAI(new AzureOpenAI({ deployment }), { provider: 'azure.ai.openai', streamUsage: true })`: one streamed answer from a deployment, with its usage. Events carry the model Azure reports (the deployment's base model, e.g. `gpt-4o-mini-2024-07-18`); `configure({ azureDeploymentModels: { [deployment]: baseModel } })` prices a call by its deployment name when a response names no model. The base model's price is in `src/prices.ts`; no prices ship with the library.

## Run

From the repository root, build the package once (`npm run build`), then:

```sh
cd examples/azure-openai
cp .env.example .env    # fill in AZURE_OPENAI_API_KEY, AZURE_OPENAI_ENDPOINT, RUDDERSTACK_WRITE_KEY and RUDDERSTACK_DATA_PLANE_URL
npm start
```

- `AZURE_OPENAI_DEPLOYMENT`: your deployment name (default `support-chat`); `AZURE_OPENAI_BASE_MODEL`: the base model it serves (default `gpt-4o-mini`).
- `AZURE_OPENAI_API_VERSION`: API version (default `2024-10-21`).

## Test without keys

From the repository root:

```sh
npx vitest run --config vitest.examples.config.ts examples/azure-openai/
```

Replays `spec/fixtures/cassettes/examples/node-azure-openai.json` (including Azure's leading prompt-filter chunk with an empty model) through the mock LLM server and checks every event field and the cost against it; then runs a 429 `insufficient_quota` call.

## Validate

| Event                    | When                          | Key properties to check                                                                                                                                                                   |
| ------------------------ | ----------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `ai_user_prompt_created` | The question is asked         | `prompt_text`, `feature` = `azure_openai_example`                                                                                                                                         |
| `ai_response_received`   | The streamed answer ends      | `primary_provider` = `azure.ai.openai`; `primary_model` = the base model Azure reports, not the deployment name; the streamed call's tokens; `total_cost_usd` from the base model's price |
| `ai_response_received`   | The provider call fails (429) | `response_status` = `error`, `error_type` = `rate_limit`, `primary_provider` = `azure.ai.openai`; the script exits 1                                                                      |

Live, against your Azure resource through the recording proxy, with every event checked against the recording (nightly in CI):

```sh
npm run test:examples:live -- azure-openai
```

## Notes

- Content capture is on, so events carry prompt and answer text. The library default is off: review for PII before enabling it in production.
