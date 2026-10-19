# LiteLLM proxy with a fallback

The OpenAI client against a [LiteLLM proxy](https://docs.litellm.ai/docs/simple_proxy), wrapped with `wrapOpenAI(client, { provider: 'litellm' })`. It asks for a model group that fails over to another model; the proxy runs the fallback, so the app makes one request and one call is reported, under the deployment that served it.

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

From the repository root, build the package once (`npm run build`), then:

```sh
cd examples/litellm-proxy
cp .env.example .env    # LITELLM_BASE_URL, LITELLM_API_KEY, LITELLM_MODEL, RUDDERSTACK_WRITE_KEY, RUDDERSTACK_DATA_PLANE_URL
npm start
```

- `LITELLM_BASE_URL`: the proxy (default `http://127.0.0.1:4000/v1`).
- `LITELLM_API_KEY`: the proxy's master key, when it has one (default `sk-litellm`).
- `LITELLM_MODEL`: a model group with a fallback (default `unavailable-model`).

## Test without keys

From the repository root:

```sh
npx vitest run --config vitest.examples.config.ts examples/litellm-proxy/
```

Replays `spec/fixtures/cassettes/examples/node-litellm-proxy.json` through the mock LLM server and mock data plane and checks every event field against it.

## Validate

| Event                    | When                     | Key properties to check                                                                                                                                                           |
| ------------------------ | ------------------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `ai_user_prompt_created` | Start of the interaction | `feature` = `litellm_proxy_example`, `conversation_id`                                                                                                                            |
| `ai_response_received`   | Answer received          | `llm_call_count` = 1, `primary_provider` = `openai`, `usage_breakdown[].model` = `openai/qwen3:1.7b`, `usage_breakdown[].requested_model` = `unavailable-model`, `total_cost_usd` |

- `model` is the served deployment (the `x-litellm-model-name` header; the body's `model` is the group asked for), and `provider` its vendor prefix (`openai/qwen3:1.7b` -> `openai`).
- `cost_usd` is the proxy's `x-litellm-response-cost` (or `usage.cost` in a stream), ahead of any registered price.

No live run (`live: false` in `scripts/run-tier.mjs`): it runs in the LiteLLM tier only, where the proxy falls back from a model Ollama lacks to the local model (config in `testkit/litellm/config.yaml`):

```sh
npm run test:examples:litellm -- litellm-proxy
```

## Notes

- `requested_model` is also on `ai_llm_response_received`, sent only with `emitLlmCalls: true`.
- Content capture is off (the library default), so events carry no prompt or answer text.
