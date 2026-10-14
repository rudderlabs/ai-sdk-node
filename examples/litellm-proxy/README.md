# LiteLLM proxy fallback

Uses the OpenAI client against a LiteLLM proxy with `provider: 'litellm'`. Configure `LITELLM_MODEL` as a LiteLLM model group with fallbacks (for example, models backed by local Ollama). Node observes and records only the final OpenAI-compatible response: the final served model and `x-litellm-response-cost` are counted once; hidden failed routes are not synthesized.

## Run

Start your LiteLLM proxy, then:

```sh
npm run build
cd examples/litellm-proxy
cp .env.example .env
npm start
```

`npm run test:examples` scripts the proxy's observable fallback result deterministically, including the final cost header, and verifies that exactly one model call is emitted. Direct `litellm.completion` / `acompletion` instrumentation is Python-only.
