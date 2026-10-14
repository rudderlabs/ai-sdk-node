// Provider aliases -> canonical names. Same table as the Python SDK and
// spec/fixtures/providers-v0.1.json (a test keeps them equal). Only aliases are listed: a name
// already sent as a provider (`mistral`, `aws.bedrock`, `gcp.gemini`...) is never renamed. Used for
// framework labels and router vendors only; user-supplied labels are sent as given.
export const PROVIDER_ALIASES: Readonly<Record<string, string>> = {
  amazon_bedrock: 'aws.bedrock',
  'amazon-bedrock': 'aws.bedrock',
  bedrock: 'aws.bedrock',
  anthropicaws: 'aws.bedrock',
  google_vertexai: 'gcp.vertex_ai',
  'google.vertex': 'gcp.vertex_ai',
  vertex: 'gcp.vertex_ai',
  vertex_ai: 'gcp.vertex_ai',
  anthropicgooglecloud: 'gcp.vertex_ai',
  google_genai: 'gcp.gemini',
  'google.generative-ai': 'gcp.gemini',
  gemini: 'gcp.gemini',
  azure: 'azure.ai.openai',
  azure_openai: 'azure.ai.openai',
  foundry: 'azure.ai.inference',
  firstparty: 'anthropic',
  mistralai: 'mistral',
  litellm_proxy: 'litellm',
};

// Gateways and routers: a call's real vendor is the served model's prefix (`openai/gpt-4o`).
export const ROUTERS: readonly string[] = ['openrouter', 'litellm', 'gateway'];

/** A provider label's canonical name; an unknown label is returned unchanged. */
export function normalizeProvider(provider: string): string;
export function normalizeProvider(provider: string | null | undefined): string | undefined;
export function normalizeProvider(provider: string | null | undefined): string | undefined {
  if (!provider) return undefined;
  const key = provider.trim().toLowerCase();
  return Object.hasOwn(PROVIDER_ALIASES, key) ? PROVIDER_ALIASES[key] : provider;
}

/** The vendor of a router's vendor-prefixed model (`openrouter` + `openai/gpt-4o` -> `openai`). */
export function routedProvider<T extends string | null | undefined>(
  provider: T,
  model: string | null | undefined,
): T | string {
  const slash = model?.indexOf('/') ?? -1;
  if (!provider || !model || slash <= 0) return provider;
  if (!ROUTERS.includes(normalizeProvider(provider))) return provider;
  return normalizeProvider(model.slice(0, slash));
}

const bare = (model: string): string => model.slice(model.lastIndexOf('/') + 1).toLowerCase();

// What may follow a model name without changing its identity: dates, snapshots, versions and
// tags. Keep this dependency-free because scripts/run-tier.mjs loads this TypeScript module
// directly with Node's type stripping before the package has been built.
const VERSION_SUFFIX =
  /^(?:-[0-9]{4}-[0-9]{2}-[0-9]{2}|-[0-9]{8}|-[0-9]{3,4}|-v[0-9]+(?:\.[0-9]+)*|-latest)*(?:[:@][0-9a-z._-]+)?$/;

/** Whether `name` is `base`, or `base` followed by a version suffix. */
export const isVersionOf = (name: string, base: string): boolean =>
  name.startsWith(base) &&
  (name.length === base.length || VERSION_SUFFIX.test(name.slice(base.length)));

/**
 * The requested model when a router or fallback served another one; `undefined` when the served
 * model is the requested one, with or without a vendor prefix or version suffix (`gpt-4o` served
 * as `gpt-4o-2024-08-06` is the same model).
 */
export function routedModel(
  requested: string | null | undefined,
  served: string | null | undefined,
): string | undefined {
  if (!requested || !served) return undefined;
  const a = bare(requested);
  const b = bare(served);
  return isVersionOf(a, b) || isVersionOf(b, a) ? undefined : requested;
}
