/** Process-wide MCP state, keyed by server name. Not exported from the package. */

import { BoundedMap, BoundedSet } from '../core/bounded.js';
import { dropOlderThan, type InactivityEntry } from './util.js';

export const ELICITATION_TTL_MS = 3_600_000;

export type QuestionWrite = PromiseWithResolvers<boolean> & { accepted?: boolean };

interface InputMarker {
  start: number;
  serverName: string;
}

export interface InputReservation extends InputMarker {
  coarseKey: string;
  readonly scopeKey: string | undefined;
  shared: boolean;
}

let evictedDeadline = 0;
const inputEvictions = new BoundedMap<string, { start: number }>(
  'mcp.inputEvictions',
  undefined,
  // A dropped deadline must not re-enable names before it expires.
  ({ start }) => (evictedDeadline = Math.max(evictedDeadline, start + ELICITATION_TTL_MS)),
);

function inputEvicted({ serverName }: Pick<InputMarker, 'serverName'>): void {
  const now = Date.now();
  dropOlderThan(inputEvictions, ELICITATION_TTL_MS, now);
  inputEvictions.set(serverName, { start: now });
}

export function inputNamesAllowed(serverName: string): boolean {
  const start = inputEvictions.get(serverName)?.start;
  const now = Date.now();
  return now >= evictedDeadline && (start === undefined || now >= start + ELICITATION_TTL_MS);
}

/** Tool-call position and last activity per account, user and scope. */
export interface Scope {
  calls: number;
  last: number | undefined;
}

/** The `mcp_client_seen` window and the tool-call counters of one server name. */
export interface CallState {
  serverName: string;
  /** `mcp_client_seen` keys to when their window ends. */
  clientSeen: BoundedMap<string, number>;
  /** `inactivity` sessions per `clientSeen` key tuple. */
  inactivity: BoundedMap<string, InactivityEntry>;
  /** Initialize order shared by all connections and instances of this server name. */
  initializeSequence: number;
  /** Client name and version from successful initialize requests, by account, OAuth client and user. */
  clients: BoundedMap<
    string,
    { name?: string | undefined; version?: string | undefined; until: number; sequence: number }
  >;
  /** Tool-call position and last activity per account, user and scope. */
  scopes: BoundedMap<string, Scope>;
  /** Calls per scope and argument hash (JSON array key), for `retry_count`. */
  argHashes: BoundedMap<string, number>;
}

/** A tool call's place in its scope; the 2026-07-28 retry that completes the call keeps it. */
export interface Position {
  callIndex: number;
  msSincePreviousCall: number | undefined;
  /** The counter key it was allocated in; reused only where the answer counts in the same one. */
  counterKey: string | undefined;
}

/** Learned from registered tools and list responses, per server name. */
export interface ServerMemory {
  serverName: string;
  /** Original JSON input schemas, by tool name; `tools/list` refreshes them. */
  toolSchemas: BoundedMap<string, unknown>;
  /** Tools that define `request_context` themselves: never stripped. */
  nativeContext: BoundedSet<string>;
  resources: BoundedMap<string, string>;
  templates: Array<{ template: string; matcher: { test(uri: string): boolean } }>;
}

/**
 * Keys start with the server name, so a server rebuilt per request or connection (stateless HTTP,
 * MCP SDK 2.x) keeps its client window and counters. Every map is capped at `limits.maxMapEntries`.
 */
export const memory = {
  servers: new BoundedMap<string, ServerMemory>('mcp.servers', undefined, inputEvicted),
  /** Call state per server name. */
  calls: new BoundedMap<string, CallState>('mcp.servers', undefined, inputEvicted),
  /** 2026-07-28 `input_required` elicitations awaiting the client's retry. */
  inputRequired: new BoundedMap<
    string,
    InputMarker & {
      coarseKey: string;
      scopeKey: string;
      requestId: string | undefined;
      position?: Position | undefined;
      requestedFields?: string[] | undefined;
      write?: QuestionWrite | undefined;
    }
  >('mcp.inputRequired', undefined, inputEvicted),
  /** When calls last waited under one `inputRequired` key at once. */
  sharedInputKeys: new BoundedMap<string, InputMarker>(
    'mcp.inputRequired',
    undefined,
    inputEvicted,
  ),
  /** Questions awaiting identity or the tool catalog. */
  inputReservations: new BoundedMap<InputReservation, InputReservation>(
    'mcp.inputRequired',
    undefined,
    (reservation) => {
      reservation.shared = true;
      inputEvicted(reservation);
    },
  ),
  /** Expiry timers of MCP Events subscriptions; a timer dropped at the cap is cleared. */
  expiries: new BoundedMap<string, ReturnType<typeof setTimeout>>(
    'mcp.expiries',
    undefined,
    (timer) => clearTimeout(timer),
  ),
};

/** The call state of a server name, shared by every instance with that name. */
export function callState(name: string): CallState {
  let state = memory.calls.get(name);
  if (!state) {
    state = {
      serverName: name,
      clientSeen: new BoundedMap('mcp.clientSeen'),
      inactivity: new BoundedMap('mcp.inactivity'),
      initializeSequence: 0,
      clients: new BoundedMap('mcp.clients'),
      scopes: new BoundedMap('mcp.scopes'),
      argHashes: new BoundedMap('mcp.argHashes'),
    };
    memory.calls.set(name, state);
  }
  return state;
}

export function serverMemory(name: string): ServerMemory {
  let m = memory.servers.get(name);
  if (!m) {
    m = {
      serverName: name,
      toolSchemas: new BoundedMap('mcp.toolSchemas'),
      nativeContext: new BoundedSet('mcp.nativeContext'),
      resources: new BoundedMap('mcp.resources'),
      templates: [],
    };
    memory.servers.set(name, m);
  }
  return m;
}

/** Forgets all MCP state. For tests. */
export function resetMcpMemory(): void {
  memory.servers.clear();
  memory.calls.clear();
  memory.inputRequired.clear();
  memory.sharedInputKeys.clear();
  memory.inputReservations.clear();
  inputEvictions.clear();
  evictedDeadline = 0;
  for (const timer of memory.expiries.values()) clearTimeout(timer);
  memory.expiries.clear();
}
