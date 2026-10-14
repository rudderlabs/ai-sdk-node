# Azure OpenAI

A minimal Azure OpenAI example using the real `AzureOpenAI` client from `openai`, wrapped by `wrapOpenAI` with provider `azure.ai.openai`.

It demonstrates:

- a deployment name retained as `primary_model`;
- `stream_options.include_usage` added by `streamUsage: true`, so streamed tokens are recorded;
- `configure({ azureDeploymentModels: { [deployment]: baseModel } })`, used only to match the registered base-model price; and
- field-by-field cassette assertions for provider, model, finish reason, tokens, cost and captured content.

```sh
cp .env.example .env
# Fill in the Azure OpenAI and RudderStack values.
npm start
```

`npm run test:examples` from the repository root replays the synthetic cassette [`spec/fixtures/cassettes/examples/node-azure-openai.json`](../../spec/fixtures/cassettes/examples/node-azure-openai.json) through the real `AzureOpenAI` SDK and checks every event field. `npm run test:examples:live -- azure-openai` records and checks a real run when `AZURE_OPENAI_API_KEY`, `AZURE_OPENAI_ENDPOINT` and `AZURE_OPENAI_DEPLOYMENT` are set; otherwise it prints the missing credentials and skips.
