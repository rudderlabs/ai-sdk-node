import { normalizeProvider } from '../core/provider-normalization.js';

// Special provider prefixes use the shared alias table; other IDs use their first segment.
const PREFIXES = ['google.generative-ai', 'google.vertex', 'amazon-bedrock', 'azure'];

/** Maps an AI SDK provider ID (`anthropic.messages`) to a `gen_ai.provider.name` value. */
export function aiSdkProviderName(id: string): string {
  const known = PREFIXES.find((prefix) => id === prefix || id.startsWith(`${prefix}.`));
  return known ? normalizeProvider(known) : (id.split('.') as [string, ...string[]])[0];
}
