# LiteLLM proxy with a fallback

The OpenAI client against a [LiteLLM proxy](https://docs.litellm.ai/docs/simple_proxy), wrapped with `wrapOpenAI(client, { provider: 'litellm' })`. It asks for a model group that fails over to another model. The proxy runs the fallback, so the app makes one request and one call is reported:

- `model` is the deployment that served it (the `x-litellm-model-name` header; the body's `model` is the group the app asked for), and `provider` its vendor prefix (`openai/qwen3:1.7b` -> `openai`);
- `requested_model` (on `usage_breakdown` and `ai_llm_response_received`) is the group the app asked for;
- `cost_usd` is the proxy's `x-litellm-response-cost` (or `usage.cost` in a stream), ahead of any registered price.

Node.js reaches LiteLLM through the proxy only. The Python SDK also instruments the LiteLLM SDK (`litellm.completion` / `acompletion`) directly.

## Run

Start a LiteLLM proxy with a fallback, for example (`config.yaml`):

```yaml
model_list:
  - model_name: unavailable-model
    litellm_params:
      { model: openai/not-pulled, api_base: http://localhost:11434/v1, api_key: ollama }
  - model_name: qwen3:1.7b
    litellm_params:
      { model: openai/qwen3:1.7b, api_base: http://localhost:11434/v1, api_key: ollama }
litellm_settings:
  fallbacks: [{ unavailable-model: [qwen3:1.7b] }]
```

then:

```sh
npm run build
cd examples/litellm-proxy
cp .env.example .env
npm start
```

CI runs it against LiteLLM in front of Ollama (`npm run test:examples:litellm`, config in `testkit/litellm/config.yaml`) and checks its events against the recorded traffic.
