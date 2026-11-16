/** A forced single named tool, independent of provider or structured-output library. */
export function forcedToolName(request: unknown): string | undefined {
  const r = object(request);
  const choice = object(r.tool_choice ?? r.toolChoice);
  if (choice.type === 'function') return name(object(choice.function).name ?? choice.name);
  if (choice.type === 'tool') return name(choice.name ?? choice.toolName);
  const config = object(r.toolConfig ?? object(r.config).toolConfig);
  const bedrock = name(object(object(config.toolChoice).tool).name);
  if (bedrock) return bedrock;
  const gemini = object(config.functionCallingConfig);
  const allowed = gemini.allowedFunctionNames;
  return gemini.mode === 'ANY' && Array.isArray(allowed) && allowed.length === 1
    ? name(allowed[0])
    : undefined;
}

function object(value: unknown): Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}
const name = (value: unknown): string | undefined =>
  typeof value === 'string' && value.length > 0 ? value : undefined;
