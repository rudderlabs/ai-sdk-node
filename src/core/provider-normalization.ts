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
  if (!ROUTERS.includes(normalizeProvider(provider).trim().toLowerCase())) return provider;
  return normalizeProvider(model.slice(0, slash));
}

// Bedrock's `[region.]anthropic.` prefix and `-v1:0` suffix, and Vertex's `@<date>`, name the same
// model Anthropic serves as `claude-…-<date>`.
const bare = (model: string): string =>
  model
    .slice(model.lastIndexOf('/') + 1)
    .toLowerCase()
    .replace(/^(?:[a-z-]+\.)?anthropic\.(claude-.*?)(?:-v[0-9]+:[0-9]+)?$/, '$1')
    .replace(/^(claude-.*)@([0-9]{8})$/, '$1-$2');

// What may follow a model name without changing its identity: dates, snapshots, versions and
// tags. Pricing and router normalization share this definition without depending on each other.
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

// Gemini `finishReason` values (Gemini API and Vertex AI) in Chat Completions' terms.
const GEMINI_FINISH_REASONS: ReadonlyMap<string, string> = new Map([
  ['STOP', 'stop'],
  ['MAX_TOKENS', 'length'],
  ['SAFETY', 'content_filter'],
  ['RECITATION', 'content_filter'],
  ['BLOCKLIST', 'content_filter'],
  ['PROHIBITED_CONTENT', 'content_filter'],
  ['SPII', 'content_filter'],
  ['IMAGE_SAFETY', 'content_filter'],
  ['IMAGE_PROHIBITED_CONTENT', 'content_filter'],
  ['IMAGE_RECITATION', 'content_filter'],
]);

/** A Gemini `finishReason` as a spec `finish_reason`; unknown values pass through. */
export function geminiFinishReason<T extends string | undefined>(raw: T): T | string {
  return (raw === undefined ? undefined : GEMINI_FINISH_REASONS.get(raw)) ?? raw;
}

/**
 * A provider-reported service tier as a spec `service_tier`: `default`/`auto` are `standard`,
 * `priority` is `fast` (a premium, faster tier) except at Anthropic, where Priority Tier is
 * committed capacity (`other`); `scale` (reserved capacity) and anything unknown are `other`.
 */
export function normalizeServiceTier(
  provider: string | null | undefined,
  tier: unknown,
): 'batch' | 'flex' | 'standard' | 'fast' | 'other' | undefined {
  if (typeof tier !== 'string' || !tier.trim()) return undefined;
  const t = tier.trim().toLowerCase();
  switch (t) {
    case 'batch':
    case 'flex':
    case 'standard':
    case 'fast':
    case 'other':
      return t;
    case 'default':
    case 'auto':
    case 'standard_only':
      return 'standard';
    case 'priority':
      return normalizeProvider(provider)?.toLowerCase() === 'anthropic' ? 'other' : 'fast';
    default:
      return 'other';
  }
}

/** Claude family name shared by direct, Bedrock, Vertex and Agent SDK calls. Other IDs stay intact. */
export function canonicalModel(model: string): string {
  let value = model.slice(model.lastIndexOf('/') + 1);
  for (;;) {
    const stripped = value
      .replace(/^(?:us|us-gov|eu|apac|jp|au|in|global)\./i, '')
      .replace(/^anthropic\./i, '')
      .replace(/(?:-v[0-9]+:[0-9]+|:[0-9]+)$/i, '')
      .replace(/@[0-9a-z._-]+$/i, '')
      .replace(/-[0-9]{8}$/, '');
    if (stripped === value) break;
    value = stripped;
  }
  return /claude/i.test(value) ? value.toLowerCase() : model;
}
