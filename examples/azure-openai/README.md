# Azure OpenAI

`wrapOpenAI(new AzureOpenAI({ deployment }), { provider: 'azure.ai.openai', streamUsage: true })`: one streamed answer from a deployment, with its usage. Events carry the model Azure reports (the deployment's base model, e.g. `gpt-4o-mini-2024-07-18`); `configure({ azureDeploymentModels: { [deployment]: baseModel } })` prices a call by its deployment name when a response names no model. The base model's price is in `src/prices.ts`; no prices ship with the library.

## Run

From the repository root, build the package once, then:

```sh
cd examples/azure-openai
cp .env.example .env    # AZURE_OPENAI_API_KEY, AZURE_OPENAI_ENDPOINT; optionally AZURE_OPENAI_DEPLOYMENT
npm start
```

## Test without keys

```sh
npx vitest run --config vitest.examples.config.ts examples/azure-openai
```

From the repository root: replays `spec/fixtures/cassettes/examples/node-azure-openai.json` (including Azure's leading prompt-filter chunk with an empty model) through the mock LLM server and checks every event field and the cost against it.

## Validate

`ai_response_received` has `primary_provider: azure.ai.openai`, the base model Azure reports as `primary_model`, the streamed call's tokens, and `total_cost_usd` from the base model's price.

Against your Azure resource, through the recording proxy, with the events checked against that recording (nightly in CI):

```sh
npm run test:examples:live -- azure-openai
```

Content capture is on, so events carry prompt and answer text. The library default is off: review for PII before enabling it in production.
