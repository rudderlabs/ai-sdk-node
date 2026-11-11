/** JSON input schemas from registered tools, without loading an unused optional MCP peer. */
import { createRequire } from 'node:module';
import { isObject, type Json } from './util.js';

const require = createRequire(import.meta.url);
const converted = new WeakMap<object, Json>();

interface RegisteredServer {
  _registeredTools?: Record<string, { enabled?: boolean; inputSchema?: unknown }>;
  toolInputSchemaJson?: (name: string) => unknown;
  server?: { buildContext?: unknown };
}

export function registeredToolNames(server: RegisteredServer): string[] {
  return Object.keys(server._registeredTools ?? {});
}

export function registeredToolSchema(server: RegisteredServer, name: string): Json | undefined {
  const tool: unknown =
    server._registeredTools && Object.hasOwn(server._registeredTools, name)
      ? server._registeredTools[name]
      : undefined;
  if (!isObject(tool)) return undefined;
  // 2.x exposes the same JSON schema its tools/list handler advertises.
  if (typeof server.toolInputSchemaJson === 'function')
    return server.toolInputSchemaJson(name) as Json | undefined;
  const input: unknown = tool.inputSchema;
  if (!isObject(input)) return { type: 'object', properties: {} };
  const cached = converted.get(input);
  if (cached) return cached;
  const standard = input['~standard'] as
    { jsonSchema?: { input: (options: { target: string }) => Json } } | undefined;
  let schema: Json;
  if (typeof server.server?.buildContext === 'function' && standard?.jsonSchema) {
    schema = standard.jsonSchema.input({ target: 'draft-07' });
  } else {
    // 1.x accepts both Zod 3 and 4; use its own conversion, with its tools/list options.
    const { normalizeObjectSchema } = require('@modelcontextprotocol/sdk/server/zod-compat.js') as {
      normalizeObjectSchema: (schema: unknown) => unknown;
    };
    const { toJsonSchemaCompat } =
      require('@modelcontextprotocol/sdk/server/zod-json-schema-compat.js') as {
        toJsonSchemaCompat: (schema: unknown, options: Json) => Json;
      };
    const object = normalizeObjectSchema(input);
    schema = object
      ? toJsonSchemaCompat(object, { strictUnions: true, pipeStrategy: 'input' })
      : { type: 'object', properties: {} };
  }
  converted.set(input, schema);
  return schema;
}
