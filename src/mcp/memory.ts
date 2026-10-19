/** Process-wide MCP state, keyed by server name. Not exported from the package. */

import { BoundedMap } from './util.js';

/** Most entries per map (client windows, scopes, pending elicitations). */
export const MAX_ENTRIES = 10_000;
/** Most argument hashes kept per scope, for `retry_count`. */
export const MAX_CALLS_PER_SCOPE = 1_000;

export interface Scope {
  calls: number;
  last: number | undefined;
  hashes: BoundedMap<string, number>;
}

/** A tool call's place in its scope; the 2026-07-28 retry that completes the call keeps it. */
export interface Position {
  callIndex: number;
  msSincePreviousCall: number | undefined;
}

/** Learned from list responses, per server name. */
export interface ServerMemory {
  /** Original input schemas from `tools/list`, by tool name. */
  toolSchemas: Map<string, unknown>;
  /** Tools that define `request_context` themselves: never stripped. */
  nativeContext: Set<string>;
  nativeCapabilityTool: boolean;
  resources: Map<string, string>;
  templates: Array<{ template: string; matcher: RegExp }>;
}

/**
 * Keys start with the server name, so a server rebuilt per request or connection (stateless HTTP,
 * MCP SDK 2.x) keeps its client window and counters.
 */
export const memory = {
  servers: new Map<string, ServerMemory>(),
  /** `mcp_client_seen` keys to when their window ends. */
  clientSeen: new BoundedMap<string, number>(MAX_ENTRIES),
  /** Tool-call position, last activity and argument hashes per scope. */
  scopes: new BoundedMap<string, Scope>(MAX_ENTRIES),
  /** 2026-07-28 `input_required` elicitations awaiting the client's retry. */
  inputRequired: new BoundedMap<
    string,
    { start: number; requestId: string; toolName: string; position?: Position | undefined }
  >(MAX_ENTRIES),
  /** Expiry timers of MCP Events subscriptions. */
  expiries: new Map<string, ReturnType<typeof setTimeout>>(),
};

export function serverMemory(name: string): ServerMemory {
  let m = memory.servers.get(name);
  if (!m) {
    m = {
      toolSchemas: new Map(),
      nativeContext: new Set(),
      nativeCapabilityTool: false,
      resources: new Map(),
      templates: [],
    };
    memory.servers.set(name, m);
  }
  return m;
}

/** Forgets all MCP state. For tests. */
export function resetMcpMemory(): void {
  memory.servers.clear();
  memory.clientSeen.clear();
  memory.scopes.clear();
  memory.inputRequired.clear();
  for (const timer of memory.expiries.values()) clearTimeout(timer);
  memory.expiries.clear();
}
