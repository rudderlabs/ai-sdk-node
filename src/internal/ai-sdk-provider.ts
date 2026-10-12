// 'anthropic.messages' -> 'anthropic', 'openai.responses' -> 'openai'
// AI SDK provider IDs whose first segment is not the OpenTelemetry gen_ai.provider.name.
const PROVIDERS: Array<[prefix: string, name: string]> = [
  ['google.generative-ai', 'gcp.gemini'],
  ['google.vertex', 'gcp.vertex_ai'],
  ['amazon-bedrock', 'aws.bedrock'],
  ['azure', 'azure.ai.openai'],
];

/** Maps an AI SDK provider ID (`anthropic.messages`) to a `gen_ai.provider.name` value. */
export function aiSdkProviderName(id: string): string {
  const known = PROVIDERS.find(([prefix]) => id === prefix || id.startsWith(`${prefix}.`));
  return known ? known[1] : (id.split('.')[0] ?? id);
}
