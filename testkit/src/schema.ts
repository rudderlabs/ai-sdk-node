// Validates emitted track messages against the AI events spec (spec/ai-events-v0.4.schema.json).

import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
// ajv is CommonJS; require() avoids default-export interop differences between runtimes.
const Ajv2020 = require('ajv/dist/2020.js') as new (opts: Record<string, unknown>) => {
  addSchema(schema: unknown, key: string): void;
  getSchema(
    ref: string,
  ): (((data: unknown) => boolean) & { errors?: unknown[] | null }) | undefined;
};

export const SCHEMA_PATH = new URL('../../spec/ai-events-v0.4.schema.json', import.meta.url);
export const INTEGRATIONS = new Set([
  'openai',
  'openai-agents',
  'anthropic',
  'bedrock',
  'google-genai',
  'google-adk',
  'vercel-ai-sdk',
  'langchain',
  'claude-agent-sdk',
  'claude-managed-agents',
  'mastra',
  'mcp',
  'manual',
  'tracing',
  'tracing/vercel-ai-sdk',
]);
export const EVENT_NAMES = [
  'ai_user_prompt_created',
  'ai_response_received',
  'ai_llm_response_received',
  'ai_task_started',
  'ai_user_action',
  'ai_interaction_classified',
  'ai_interaction_scored',
];

const ajv = new Ajv2020({ strict: false, allErrors: true });
ajv.addSchema(JSON.parse(readFileSync(SCHEMA_PATH, 'utf8')), 'ai-events');

/** A track message as the RudderStack client receives it (or as the data plane stores it). */
export interface TrackedEvent {
  event?: string;
  type?: string;
  userId?: string;
  anonymousId?: string;
  properties?: Record<string, unknown>;
  context?: Record<string, unknown>;
  [key: string]: unknown;
}

/**
 * Returns the problems with one emitted event (empty when it conforms): spec schema,
 * identity and `context.wrapperLibrary` (including `specVersion`).
 */
export function schemaErrors(event: TrackedEvent, expectedVersion?: string): string[] {
  const errors: string[] = [];
  const name = event.event ?? '';
  // Customer-named declared tool events carry the SDK-owned tool_status.
  const declared =
    !name.startsWith('ai_') &&
    !name.startsWith('mcp_') &&
    name !== '' &&
    !!event.properties?.tool_status;
  const mcp = (event.context?.wrapperLibrary as Record<string, unknown> | undefined)?.integration;
  const def = declared ? (mcp === 'mcp' ? 'mcp_declared_tool_event' : 'declared_tool_event') : name;
  const validate = ajv.getSchema(`ai-events#/$defs/${def}`);
  if (!validate) return [`unknown event ${name}`];
  if (!event.userId && !event.anonymousId) errors.push('missing userId/anonymousId');
  const w = event.context?.wrapperLibrary as Record<string, unknown> | undefined;
  if (event.properties && 'spec_version' in event.properties)
    errors.push('spec_version must not be a property');
  if (w?.specVersion !== '0.4.0')
    errors.push(`wrapperLibrary.specVersion is ${String(w?.specVersion)}`);
  if (w?.name !== '@rudderstack/ai') errors.push(`wrapperLibrary.name is ${String(w?.name)}`);
  if (typeof w?.version !== 'string' || (expectedVersion && w.version !== expectedVersion)) {
    errors.push(`wrapperLibrary.version is ${String(w?.version)}`);
  }
  if (!INTEGRATIONS.has(String(w?.integration)))
    errors.push(`wrapperLibrary.integration is ${String(w?.integration)}`);
  if (!validate(event.properties ?? {})) {
    for (const e of validate.errors ?? []) errors.push(JSON.stringify(e));
  }
  return errors;
}

/** Throws with every problem when any event does not conform. */
export function assertEventsConform(events: TrackedEvent[], expectedVersion?: string): void {
  const bad = events
    .map((e) => ({ event: e.event, errors: schemaErrors(e, expectedVersion) }))
    .filter((r) => r.errors.length);
  if (bad.length) throw new Error(`non-conformant events:\n${JSON.stringify(bad, null, 2)}`);
}
