import { normalizeProvider } from '../core/provider-normalization.js';

// 'anthropic.messages' -> 'anthropic', 'openai.responses' -> 'openai'
// AI SDK provider IDs whose first segment is not the OpenTelemetry gen_ai.provider.name;
// the shared provider table names them.
const PREFIXES = ['google.generative-ai', 'google.vertex', 'amazon-bedrock', 'azure'];

/** Maps an AI SDK provider ID (`anthropic.messages`) to a `gen_ai.provider.name` value. */
export function aiSdkProviderName(id: string): string {
  const known = PREFIXES.find((prefix) => id === prefix || id.startsWith(`${prefix}.`));
  return known ? normalizeProvider(known) : (id.split('.') as [string, ...string[]])[0];
}
