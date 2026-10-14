const PROVIDER_ALIASES: Readonly<Record<string, string>> = {
  'amazon-bedrock': 'aws.bedrock',
  amazon_bedrock: 'aws.bedrock',
  bedrock: 'aws.bedrock',
  anthropicaws: 'aws.bedrock',
  azure: 'azure.ai.openai',
  'azure.ai.openai': 'azure.ai.openai',
  'azure.ai.inference': 'azure.ai.inference',
  azure_openai: 'azure.ai.openai',
  firstparty: 'anthropic',
  foundry: 'azure.ai.inference',
  'google.generative-ai': 'gcp.gemini',
  google_genai: 'gcp.gemini',
  'google.vertex': 'gcp.vertex_ai',
  google_vertexai: 'gcp.vertex_ai',
  vertex: 'gcp.vertex_ai',
  anthropicgooglecloud: 'gcp.vertex_ai',
  mistralai: 'mistral',
  'vercel-ai-gateway': 'gateway',
  vercel_ai_gateway: 'gateway',
  vercel: 'gateway',
  gateway: 'gateway',
  openrouter: 'openrouter',
  litellm: 'litellm',
};

const PROVIDER_PREFIX_ALIASES: Readonly<Record<string, string>> = {
  'amazon-bedrock': 'aws.bedrock',
  azure: 'azure.ai.openai',
  'google.generative-ai': 'gcp.gemini',
  'google.vertex': 'gcp.vertex_ai',
  anthropic: 'anthropic',
  gateway: 'gateway',
  litellm: 'litellm',
  mistral: 'mistral',
  mistralai: 'mistral',
  openai: 'openai',
  openrouter: 'openrouter',
};

const CANONICAL_PROVIDERS = new Set([
  ...Object.values(PROVIDER_ALIASES),
  ...Object.values(PROVIDER_PREFIX_ALIASES),
]);
const ROUTERS = new Set(['gateway', 'openrouter', 'litellm']);

/** Canonical OpenTelemetry `gen_ai.provider.name` for a provider/framework label. */
export function normalizeProvider(provider: string | null | undefined): string | undefined {
  if (!provider) return undefined;
  const value = provider.trim().toLowerCase();
  if (!value) return undefined;
  const exact = PROVIDER_ALIASES[value];
  if (exact) return exact;
  for (const [prefix, canonical] of Object.entries(PROVIDER_PREFIX_ALIASES)) {
    if (value.startsWith(`${prefix}.`)) return canonical;
  }
  return value;
}

/** Whether a provider is already one of the canonical values this SDK knows. */
export function isCanonicalProvider(provider: string | null | undefined): boolean {
  const value = normalizeProvider(provider);
  return (
    value !== undefined &&
    value === provider?.trim().toLowerCase() &&
    CANONICAL_PROVIDERS.has(value)
  );
}

/**
 * Canonical provider for a served model. Routers retain their own name unless the served model
 * carries a vendor prefix (`openai/gpt-4o`), in which case the actual vendor is reported.
 */
export function providerForModel(
  provider: string | null | undefined,
  model: string | null | undefined,
): string | undefined {
  const canonical = normalizeProvider(provider);
  if (!canonical || !ROUTERS.has(canonical) || !model?.includes('/')) return canonical;
  const vendor = model.slice(0, model.indexOf('/'));
  return normalizeProvider(vendor) ?? canonical;
}

/** Bare model name used only for registered-price lookup. Emitted model names stay unchanged. */
export function bareModelName(model: string): string {
  const slash = model.indexOf('/');
  return slash >= 0 && slash < model.length - 1 ? model.slice(slash + 1) : model;
}
