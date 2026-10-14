import { isCanonicalProvider, normalizeProvider } from '../core/provider-normalization.js';

/** Maps an AI SDK provider ID (`anthropic.messages`) to a `gen_ai.provider.name` value. */
export function aiSdkProviderName(id: string): string {
  const value = id.trim().toLowerCase();
  const normalized = normalizeProvider(value);
  if (normalized && (normalized !== value || isCanonicalProvider(value))) return normalized;
  const first = value.split('.')[0] ?? value;
  return normalizeProvider(first) ?? normalized ?? id;
}
