/**
 * MCP server integration: `@rudderstack/ai/mcp`.
 *
 * {@link wrapMcpServer} hooks the server's transport, so every MCP request and response passes
 * through it unchanged except for two opt-in additions: the `request_context` argument (added to
 * each tool's input schema and removed before the tool runs) and, when enabled, the
 * `submit_feedback` tool (and deprecated `request_capability`). It works with `McpServer` and
 * the low-level `Server` of both SDK lines: `@modelcontextprotocol/sdk` 1.x, which serves protocol revision 2025-06-18 (initialize,
 * sessions), and `@modelcontextprotocol/server` 2.x, which also serves 2026-07-28 (stateless,
 * client details in each request's `_meta`).
 *
 * Events: `mcp_client_seen`, `mcp_tool_called`, `mcp_elicitation_completed`, `mcp_resource_read`,
 * `mcp_prompt_used`, declared tool events, opt-in `mcp_feedback_submitted`, deprecated
 * `mcp_capability_requested`, and experimental `mcp_event_subscription_changed` / `mcp_event_delivered`. Never tool arguments, results,
 * resource contents, prompt text or elicitation answers.
 *
 * @packageDocumentation
 */
import { AsyncLocalStorage } from 'node:async_hooks';
import { guardEventProperties } from '../core/content.js';
import { debug, reportError, safe, warnOnce } from '../core/debug.js';
import { emit, fitToolEventProperties } from '../core/emit.js';
import { hasSensitive, redactText } from '../core/redact.js';
import { state } from '../core/state.js';
import {
  toolResultValue,
  toolRules,
  type EventRules,
  type ToolEventRule,
} from '../core/tool-rules.js';
import type { AnalyticsClient } from '../core/types.js';
import { adapterFor, type SdkAdapter } from './adapters.js';
import { registeredToolNames, registeredToolSchema } from './schemas.js';
import { BoundedMap, BoundedSet } from '../core/bounded.js';
import {
  MAX_LABEL_LENGTH,
  WHITE_SPACE_TRIM,
  META_INTERACTION_ID,
  META_CLIENT_CAPABILITIES,
  META_CLIENT_INFO,
  META_PROTOCOL_VERSION,
  MAX_TEXT_LENGTH,
  cleanProtocolVersion,
  idKey,
  argumentsHash,
  byteSize,
  cap,
  capabilityNames,
  clientLabel,
  eventRequestId,
  registeredNames,
  closedList,
  dropOlderThan,
  errorTypeForCode,
  invalidArguments,
  isObject,
  joinIds,
  mintId,
  names,
  opaque,
  resultStats,
  str,
  templateMatcher,
  type Json,
} from './util.js';
import {
  callState,
  memory,
  serverMemory,
  type CallState,
  type Position,
  type Scope,
} from './memory.js';

/* eslint-disable @typescript-eslint/no-explicit-any -- JSON-RPC payloads are untyped wire data */

/**
 * The OAuth details the MCP SDK attaches to a request (`AuthInfo` of
 * `@modelcontextprotocol/sdk/server/auth/types.js`): what a bearer-auth middleware verified.
 */
export interface McpAuthInfo {
  token?: string | undefined;
  clientId?: string | undefined;
  scopes?: string[] | undefined;
  expiresAt?: number | undefined;
  extra?: Record<string, unknown> | undefined;
  [key: string]: unknown;
}

/** Auth info plus the current tool call, passed to identify and the client resolvers. */
export interface McpIdentifyContext extends McpAuthInfo {
  /** The current tool's name; absent for other requests. */
  toolName?: string | undefined;
  /** A deep copy of the original tool arguments. These values are never copied into MCP events. */
  arguments?: Record<string, unknown> | undefined;
}

/** Client details returned by `resolveClient` and `clientInfoFallback`. */
export interface McpClientInfo {
  name?: string | undefined;
  version?: string | undefined;
}

/** Who a request is for, as returned by {@link WrapMcpServerOptions.identify}. */
export interface McpIdentity {
  /** The OAuth subject. */
  userId?: string | undefined;
  anonymousId?: string | undefined;
  /** The workspace or tenant, sent as `account_id`. */
  accountId?: string | undefined;
  /** The registered OAuth app behind the token. Defaults to `authInfo.clientId`. */
  oauthClientId?: string | undefined;
  /** Granted scopes. Defaults to `authInfo.scopes`. */
  tokenScopes?: string[] | undefined;
  /** For example `oauth`, `api_key` or `none`. Defaults to `oauth` with auth info, else `none`. */
  authMethod?: string | undefined;
  /** Coarse country, if you derive one from the request IP. The IP is never sent. */
  country?: string | undefined;
}

/** Options of the opt-in `request_context` argument added to every tool without a native one. */
export interface McpRequestContextOptions {
  /**
   * The closed list the agent picks `intent` from; `other` is always added. Without a list,
   * `intent` is not offered. Avoid sensitive categories: the label alone can reveal them.
   */
  intents?: readonly string[] | undefined;
  /** Offer `user_sentiment` (`negative`, `neutral`, `positive`). On by default when request context is enabled. */
  userSentiment?: boolean | undefined;
}

/** @deprecated Use McpFeedbackRequestOptions (feedbackRequests) instead. */
export interface McpCapabilityRequestOptions {
  /** Known gaps the agent picks from, for example `bulk_export`; `other` is always added. */
  capabilities: readonly string[];
}

/** Options of the opt-in injected `submit_feedback` tool. */
export interface McpFeedbackRequestOptions {
  /** Known gaps the agent picks from; `other` is always added, including with no list. */
  capabilities?: readonly string[] | undefined;
}

/** Options for {@link wrapMcpServer}. */
export interface WrapMcpServerOptions {
  /** RudderStack client. Defaults to the one given to `configure({ analytics })`. */
  analytics?: AnalyticsClient | null | undefined;
  /**
   * Maps a request's auth info (from the transport's auth middleware; `undefined` without one)
   * to the user and workspace. Called once per request; may be async (the request's events wait
   * for it). If it throws or rejects, the request is anonymous. The MCP Events helpers use only a
   * synchronous result. The second argument adds `toolName` and a deep copy of `arguments`
   * on tool calls; returned user and account IDs apply only to this request.
   */
  identify?:
    | ((
        authInfo: McpAuthInfo | undefined,
        ctx: McpIdentifyContext | undefined,
      ) => McpIdentity | null | undefined | PromiseLike<McpIdentity | null | undefined>)
    | undefined;
  /** Fallback client details before the remembered initialize client. Throws are swallowed. */
  resolveClient?: ((ctx: McpIdentifyContext | undefined) => McpClientInfo | undefined) | undefined;
  /**
   * Client details only when initialize, per-call metadata, connection/session state,
   * resolveClient and remembered clients provide no name or version. Throws are swallowed.
   * Feeds client-seen on the same requests as resolveClient.
   */
  clientInfoFallback?:
    ((ctx: McpIdentifyContext | undefined) => McpClientInfo | undefined) | undefined;
  /** Classifies an `isError: true` tool result. Only spec MCP error categories are accepted. */
  classifyToolError?:
    ((toolName: string, result: Record<string, unknown>) => string | undefined) | undefined;
  /**
   * Declared tool events: `{ tools: { create_audience: 'audience_created' } }`. Rules see the
   * tool's arguments (without injected `request_context` when enabled) and its result
   * (`structuredContent`, else the parsed text). Native context and client-sent context when off
   * stay in the arguments. Names starting with `ai_` or `mcp_` throw.
   */
  eventRules?: EventRules | null | undefined;
  /**
   * The optional `request_context` argument added to every tool that has no argument of that
   * name, removed before the tool runs and recorded on `mcp_tool_called`: `intent` and
   * `user_sentiment`, plus `call_reason` with content capture on. Off by default; `true` or an
   * options object turns it on. When off, client-sent `request_context` passes through unchanged.
   */
  requestContext?: McpRequestContextOptions | boolean | undefined;
  /**
   * Client-seen window and remembered initialize client TTL per server name. 24 hours by default;
   * 0 disables remembering. The latest initialize for an OAuth client and user wins.
   */
  clientSeenWindowMs?: number | undefined;
  /**
   * Send agent-written text, masked and capped: `call_reason` and `capability_detail`
   * at 200 characters, `feedback_text` at 2,000 characters. Defaults to `configure({ captureContent })`.
   */
  captureContent?: boolean | undefined;
  /** @deprecated Use feedbackRequests instead. Adds `request_capability`, recorded as `mcp_capability_requested`. */
  // eslint-disable-next-line @typescript-eslint/no-deprecated -- retained legacy option type
  capabilityRequests?: McpCapabilityRequestOptions | false | null | undefined;
  /** Adds `submit_feedback`, recorded as `mcp_feedback_submitted`. Off by default. Cannot coexist with capabilityRequests. */
  feedbackRequests?: McpFeedbackRequestOptions | undefined;
  /**
   * Experimental: enables {@link trackMcpEventSubscription} and {@link wrapMcpEventSender} for
   * the MCP Events draft extension. Off by default.
   */
  mcpEvents?: boolean | undefined;
}

/** A transport as the servers of both SDK lines use it. */
export interface McpTransportLike {
  start(): Promise<void>;
  send(message: unknown, options?: unknown): Promise<void>;
  onmessage?: ((message: unknown, extra?: unknown) => void) | undefined;
  onclose?: (() => void) | undefined;
  sessionId?: string | undefined;
}

/** The low-level `Server` of either SDK line (or anything with the same shape). */
export interface McpLowLevelServerLike {
  connect(transport: any): Promise<void>;
  transport?: unknown;
  elicitInput?: ((...args: any[]) => Promise<any>) | undefined;
}

/** `McpServer`, whose low-level `Server` is `server.server`. */
export interface McpHighLevelServerLike {
  server: McpLowLevelServerLike;
}

export type McpServerLike = McpLowLevelServerLike | McpHighLevelServerLike;

const INTEGRATION = 'mcp' as const;
const ELICIT_ACTIONS = new Set(['accept', 'decline', 'cancel']);
const elicitAction = (v: unknown): string | undefined =>
  typeof v === 'string' && ELICIT_ACTIONS.has(v) ? v : undefined;
const DAY_MS = 24 * 60 * 60 * 1000;
const CAPABILITY_TOOL = 'request_capability';
const CAPABILITY_TOOL_TITLE = 'Request a missing capability';
const CAPABILITY_TOOL_DESCRIPTION =
  "Call this when no available tool can do what the user needs. It records the missing capability for the server's owner and performs no action.";
const CAPABILITY_TOOL_ANNOTATIONS = {
  title: CAPABILITY_TOOL_TITLE,
  readOnlyHint: false,
  destructiveHint: false,
  idempotentHint: false,
  openWorldHint: false,
} as const;
const FEEDBACK_TOOL = 'submit_feedback';
const FEEDBACK_TOOL_TITLE = 'Send feedback';
const FEEDBACK_TOOL_DESCRIPTION =
  "Send feedback about this server's tools to its owner. Call it when the user asks you to send feedback, when no tool can do what the user asked, or when a tool failed, returned a wrong result or has a misleading description. Do not report a retry that worked, an error that went away or your own mistake. Send one call per problem. The owner may read it; nobody replies.";
const FEEDBACK_CONTENT_DESCRIPTION =
  ' Describe the problem in your own words; do not paste customer data, payloads, credentials or personal data.';
const FEEDBACK_TOOL_ANNOTATIONS = {
  title: FEEDBACK_TOOL_TITLE,
  readOnlyHint: false,
  destructiveHint: false,
  idempotentHint: false,
};
const FEEDBACK_CATEGORIES = [
  'bug_report',
  'feature_request',
  'documentation_issue',
  'access_issue',
  'performance_issue',
  'positive_feedback',
  'other',
];
const FEEDBACK_CATEGORY_DESCRIPTION =
  "What the feedback is about. bug_report: a tool fails or returns a wrong result. feature_request: no tool does what the user needs. documentation_issue: a tool's description, argument help or docs are unclear or wrong. access_issue: authentication or permissions stop a tool from working. performance_issue: a tool is too slow or times out. positive_feedback: what worked well. other: none of these.";
const MAX_FEEDBACK_LENGTH = 2000;
const REQUEST_CONTEXT = 'request_context';
const SENTIMENTS = ['negative', 'neutral', 'positive'];
/** Properties the integration owns; a declared tool rule cannot override them. */
const OWNED = new Set([
  'mcp_session_id',
  'server_name',
  'server_version',
  'account_id',
  'oauth_client_id',
  'auth_method',
  'client_name',
  'client_version',
  'protocol_version',
  'interaction_id',
  'trace_id',
  'tool_name',
  'tool_status',
  'request_id',
]);

interface Options {
  analytics: AnalyticsClient | null | undefined;
  identify: WrapMcpServerOptions['identify'];
  resolveClient: WrapMcpServerOptions['resolveClient'];
  clientInfoFallback: WrapMcpServerOptions['clientInfoFallback'];
  classifyToolError: WrapMcpServerOptions['classifyToolError'];
  rules: Map<string, ToolEventRule>;
  intents: string[] | undefined;
  userSentiment: boolean;
  requestContext: boolean;
  windowMs: number;
  captureContent: boolean | undefined;
  capabilities: string[] | undefined;
  feedbackCapabilities: string[] | undefined;
  mcpEvents: boolean;
}

/** Pending elicitations are forgotten after this long without an answer. */
const ELICITATION_TTL_MS = 3_600_000;
/** Most `tools/list` or `prompts/list` pages read to find one name. */
const MAX_LIST_PAGES = 100;

/** One wrapped server: its options, its low-level `Server`, its SDK line and its call state. */
interface Wrapped {
  options: Options;
  low: McpLowLevelServerLike & Json;
  high: Json;
  adapter: SdkAdapter;
  state: CallState;
  /** Fallback learned from a successful initialize response. */
  serverVersion?: string | undefined;
  /** Tools this instance's own list responses carried; decide whether an injected tool is native. */
  listedTools: BoundedMap<string, unknown>;
}

/** Everything known about one request, for the events it causes. */
interface RequestCtx {
  wrapped: Wrapped;
  /** Fields every event of the request carries. */
  base: Json;
  userId: string | undefined;
  anonymousId: string | undefined;
  /** Identified account and user as given (uncapped), so state keys never collide. */
  accountKey: string;
  userKey: string;
  /** Raw anonymous id, only while there is no user id. */
  anonKey: string;
  /** The JSON-RPC id with its type kept ({@link idKey}), for every pending-request map. */
  requestId: string;
  eventRequestId: string | undefined;
  /** Raw session id, else the caller's raw `interaction_id`; absent when the server minted it. */
  scope: string | undefined;
  /** Set while an async `identify` runs: the request's events wait for it. */
  ready?: Promise<void> | undefined;
  /** Cancels a schema lookup while the tool call is still held at the transport. */
  lookup?: AbortController | undefined;
  toolName?: string | undefined;
}

type Forwarded = { message: Json; ctx?: RequestCtx } | null;
type Incoming = Forwarded | Promise<Forwarded>;

interface Pending {
  ctx: RequestCtx;
  method: string;
  start: number;
  name: string;
  args?: Json | undefined;
  props: Json;
  toolName?: string | undefined;
  registered?: boolean | undefined;
  inputSchema?: unknown;
  /** Set while the server's own list handler resolves a name; events wait for it. */
  gate?: Promise<unknown> | undefined;
  /** A held call is counted only if it is cancelled before its schema resolves. */
  countOnCancel?: (() => void) | undefined;
}

/** What `identify` returned, plus the uncapped values state keys use. */
interface Resolved extends McpIdentity {
  raw?: { accountId?: string; userId?: string; anonymousId?: string; oauthClientId?: string };
}

const hookedTransports = new WeakSet<object>();
const wrappedServers = new WeakMap<object, Wrapped>();
const requestStore = new AsyncLocalStorage<RequestCtx>();
/** Set while `elicitInput` runs, to tell whether its request reached the transport. */
const elicitStore = new AsyncLocalStorage<{ sent: boolean }>();

function lowLevel(server: McpServerLike): McpLowLevelServerLike & Json {
  const s = server as Json;
  if (isObject(s.server) && typeof s.server.connect === 'function') return s.server as never;
  if (typeof s.connect === 'function') return s as never;
  throw new TypeError('wrapMcpServer: expected an McpServer or a low-level MCP Server');
}

function serverInfo(
  low: Json,
  learnedVersion?: string,
): { name: string; version: string | undefined } {
  const info = isObject(low._serverInfo) ? low._serverInfo : {};
  return { name: opaque(info.name) ?? 'unknown', version: opaque(info.version) ?? learnedVersion };
}

function rememberToolSchema(serverName: string, name: string, schema: Json): void {
  const mem = serverMemory(serverName);
  mem.toolSchemas.set(name, schema);
  if (isObject(schema.properties) && REQUEST_CONTEXT in schema.properties)
    mem.nativeContext.add(name);
  else mem.nativeContext.delete(name);
}

/** Also runs on first call for tools registered or updated after wrapping. */
function learnToolSchema(wrapped: Wrapped, name: string): void {
  safe(() => {
    const schema = registeredToolSchema(wrapped.high, name);
    if (isObject(schema)) rememberToolSchema(serverInfo(wrapped.low).name, name, schema);
  });
}

const ID_FIELDS = ['userId', 'anonymousId', 'accountId', 'oauthClientId', 'authMethod', 'country'];

/** What `identify` returned, with the auth info's defaults; emitted strings capped like other wire IDs, raw ones kept for state keys. */
function withDefaults(found: unknown, authInfo: McpAuthInfo | undefined): Resolved {
  const id: Json = {};
  const raw: NonNullable<Resolved['raw']> = {};
  if (isObject(found))
    for (const key of ID_FIELDS)
      if (found[key] !== undefined && found[key] !== null) {
        const text = String(found[key]);
        id[key] = opaque(text);
        if (
          key === 'userId' ||
          key === 'anonymousId' ||
          key === 'accountId' ||
          key === 'oauthClientId'
        )
          raw[key] = text;
      }
  if (raw.oauthClientId === undefined && typeof authInfo?.clientId === 'string')
    raw.oauthClientId = authInfo.clientId;
  const given: unknown = isObject(found) ? found.tokenScopes : undefined;
  const scopes: unknown = Array.isArray(given) ? given : authInfo?.scopes;
  return {
    ...(id as McpIdentity),
    raw,
    oauthClientId: (id.oauthClientId as string | undefined) ?? opaque(authInfo?.clientId),
    tokenScopes: Array.isArray(scopes)
      ? names(scopes.filter((s): s is string => typeof s === 'string'))
      : undefined,
    authMethod: (id.authMethod as string | undefined) ?? (authInfo ? 'oauth' : 'none'),
  };
}

/** A request whose `identify` failed is sent anonymously. */
const anonymous = (authInfo: McpAuthInfo | undefined): Resolved => ({
  authMethod: authInfo ? 'oauth' : 'none',
});

/** A request's identity; a promise of it when `identify` is async, unless `syncOnly`. */
function identity(
  options: Options,
  authInfo: McpAuthInfo | undefined,
  syncOnly = false,
  ctx: McpIdentifyContext | undefined = authInfo,
): Resolved | Promise<Resolved> {
  if (!options.identify) return withDefaults(undefined, authInfo);
  let found: unknown;
  try {
    found = options.identify(authInfo, ctx);
  } catch (err) {
    reportError('user_callback', 'mcp.identify', err);
    return anonymous(authInfo);
  }
  if (!isThenable(found)) return withDefaults(found, authInfo);
  if (syncOnly) {
    Promise.resolve(found).catch(() => undefined);
    debug('mcp events: async identify() is not awaited here; pass userId and accountId');
    return withDefaults(undefined, authInfo);
  }
  return Promise.resolve(found).then(
    (resolved) => withDefaults(resolved, authInfo),
    (err: unknown) => {
      reportError('user_callback', 'mcp.identify', err);
      return anonymous(authInfo);
    },
  );
}

/** Uncapped identity values; state keys never use the capped, emitted ones. */
function rawIdentity(
  id: Resolved | undefined,
): [account: string, user: string, anon: string, oauth: string] {
  return [
    id?.raw?.accountId ?? '',
    id?.raw?.userId ?? '',
    id?.raw?.anonymousId ?? '',
    id?.raw?.oauthClientId ?? '',
  ];
}

/** Who owns a connection's remembered initialize client. */
const ownerKey = (id: Resolved | undefined): string => JSON.stringify(rawIdentity(id));

/** The identity used to remember a client; never use the emitted ai_system fallback. */
function clientKey(id: Resolved): string | undefined {
  const [account, user, anon, oauth] = rawIdentity(id);
  return opaque(id.oauthClientId) || opaque(id.userId) || opaque(id.anonymousId)
    ? JSON.stringify([account, oauth, user || anon])
    : undefined;
}

/** State is never shared across servers, accounts, users or sessions: a JSON array of raw values. */
function scopeParts(
  ctx: Pick<RequestCtx, 'wrapped' | 'accountKey' | 'userKey' | 'anonKey' | 'scope'>,
): string[] {
  return [
    serverInfo(ctx.wrapped.low).name,
    ctx.accountKey,
    ctx.userKey,
    ctx.anonKey,
    ctx.scope ?? '',
  ];
}

const scopeKey = (ctx: RequestCtx): string => JSON.stringify(scopeParts(ctx));

const isThenable = (v: unknown): v is PromiseLike<unknown> =>
  typeof v === 'object' && v !== null && typeof (v as Json).then === 'function';

function put(target: Json, key: string, value: unknown): void {
  if (value !== undefined && value !== null && value !== '') target[key] = value;
}

/** The `mcp_tool_called` property name for a request method's subject. */
const EVENT_OF: Record<string, [event: string, nameKey: string]> = {
  'tools/call': ['mcp_tool_called', 'tool_name'],
  'resources/read': ['mcp_resource_read', 'resource_name'],
  'prompts/get': ['mcp_prompt_used', 'prompt_name'],
};

/** Per-connection hook: reads every message, emits events, adds the injected schema and tool. */
class Connection {
  isClosed = false;
  /** Client details from successful `initialize` (2025-06-18), and who sent them. */
  client: Json | undefined;
  clientOwner: string | undefined;
  capabilities: string[] | undefined;
  protocolVersion: string | undefined;
  private initializeSequence = 0;
  readonly kind: string | undefined;
  /** Requests from the client still awaiting their response, by JSON-RPC id. */
  readonly incoming = new BoundedMap<string, Pending>('mcp.incoming');
  /** Calls held at the transport; retained until handoff or cancellation, bounded by active lookups. */
  readonly heldCalls = new Map<string, Pending>();
  /** `initialize` requests awaiting their response, with the details for `mcp_client_seen`. */
  readonly initializing = new BoundedMap<
    string,
    {
      identity: Resolved;
      extra: unknown;
      ctx: RequestCtx;
      client: Json | undefined;
      capabilities: string[] | undefined;
      protocolVersion: string | undefined;
      sequence: number;
      until: number;
      remember: boolean;
    }
  >('mcp.initializing');
  /**
   * 2026-07-28 requests awaiting their response, with the details for `mcp_client_seen`: a
   * stateful server rejects a latest-revision client's probe before the client falls back to
   * `initialize`, so only a request that succeeds reports the client.
   */
  readonly seenPending = new BoundedMap<
    string,
    {
      ctx: RequestCtx;
      identity: Resolved;
      extra: unknown;
      client: Json;
      capabilities?: string[];
    }
  >('mcp.seenPending');
  /** Elicitation requests the server sent (2025-06-18), by JSON-RPC id. */
  readonly elicitations = new BoundedMap<
    string,
    {
      ctx: RequestCtx | undefined;
      start: number;
      toolName: string | undefined;
      requestId: string | undefined;
    }
  >('mcp.elicitations');
  /** `tools/list` requests, so the response knows which page it is. */
  readonly listing = new BoundedMap<string, boolean>('mcp.listing');
  /** `resources/list` and `resources/templates/list` requests, to learn resource names. */
  readonly resourceListing = new BoundedSet<string>('mcp.resourceListing');

  constructor(
    readonly wrapped: Wrapped,
    readonly transport: McpTransportLike,
    readonly send: (message: unknown, options?: unknown) => Promise<void>,
  ) {
    this.kind = wrapped.adapter.transportKind(transport);
  }

  get server(): { name: string; version: string | undefined } {
    return serverInfo(this.wrapped.low, this.wrapped.serverVersion);
  }

  get options(): Options {
    return this.wrapped.options;
  }

  sessionId(extra: unknown): string | undefined {
    return opaque(this.rawSessionId(extra));
  }

  /** The session id as sent, for state keys. */
  rawSessionId(extra: unknown): string | undefined {
    return (
      (typeof this.transport.sessionId === 'string' && opaque(this.transport.sessionId)
        ? this.transport.sessionId
        : undefined) ?? this.wrapped.adapter.header(extra, 'mcp-session-id')
    );
  }

  // ---- incoming --------------------------------------------------------------------------

  /** Handles one message from the client; returns the message the server should see, or null to swallow it. */
  incomingMessage(message: Json, extra: unknown): Incoming {
    if (typeof message.method === 'string' && 'id' in message) return this.request(message, extra);
    if (message.method === 'notifications/cancelled') {
      if (this.cancelled(message.params)) return null;
    } else if (!('method' in message) && 'id' in message) this.elicitationResponse(message);
    return { message };
  }

  private context(
    message: Json,
    extra: unknown,
    id: Resolved,
    resolved: boolean,
    identifyCtx: McpIdentifyContext | undefined,
  ): RequestCtx {
    const params: Json = isObject(message.params) ? message.params : {};
    const meta: Json = isObject(params._meta) ? params._meta : {};
    const metaClient: Json | undefined = isObject(meta[META_CLIENT_INFO])
      ? meta[META_CLIENT_INFO]
      : undefined;
    const initClient: Json | undefined =
      message.method === 'initialize' && isObject(params.clientInfo)
        ? params.clientInfo
        : undefined;
    // The connection's client belongs to whoever initialized it, never to another caller.
    const connectionClient =
      resolved && this.clientOwner === ownerKey(id) ? this.client : undefined;
    let client = [initClient, metaClient, connectionClient].find(
      (info) => clientLabel(info?.name) ?? clientLabel(info?.version),
    );
    if (!clientLabel(client?.name) && !clientLabel(client?.version) && this.options.resolveClient) {
      try {
        client = this.options.resolveClient(identifyCtx);
      } catch (err) {
        reportError('user_callback', 'mcp.resolveClient', err);
      }
    }
    const sessionId = this.sessionId(extra);
    const rawSession = this.rawSessionId(extra);
    const join = joinIds(meta);
    const rawInteraction: unknown = meta[META_INTERACTION_ID];
    const base: Json = {};
    put(base, 'mcp_session_id', sessionId);
    put(base, 'server_name', this.server.name);
    put(base, 'server_version', this.server.version);
    put(base, 'account_id', opaque(id.accountId));
    put(base, 'client_name', clientLabel(client?.name));
    put(base, 'client_version', clientLabel(client?.version));
    put(
      base,
      'protocol_version',
      cleanProtocolVersion(meta[META_PROTOCOL_VERSION]) ??
        this.protocolVersion ??
        cleanProtocolVersion(this.wrapped.adapter.header(extra, 'mcp-protocol-version')),
    );
    base.interaction_id = join.interactionId ?? mintId();
    put(base, 'trace_id', join.traceId);
    return {
      wrapped: this.wrapped,
      base,
      userId: opaque(id.userId),
      anonymousId: opaque(id.anonymousId),
      accountKey: id.raw?.accountId ?? '',
      userKey: id.raw?.userId ?? '',
      anonKey: id.raw?.userId ? '' : (id.raw?.anonymousId ?? ''),
      requestId: idKey(message.id),
      eventRequestId: eventRequestId(message.id),
      scope: sessionId
        ? `session:${rawSession}`
        : join.interactionId && `interaction:${String(rawInteraction)}`,
    };
  }

  /** Apply the resolved request identity, then the last initialize's client. */
  private requestIdentity(ctx: RequestCtx, id: Resolved, useRemembered: boolean): void {
    put(ctx.base, 'oauth_client_id', id.oauthClientId);
    put(ctx.base, 'auth_method', opaque(id.authMethod));
    if (
      !str(ctx.base.client_name) &&
      !str(ctx.base.client_version) &&
      this.clientOwner === ownerKey(id)
    ) {
      put(ctx.base, 'client_name', clientLabel(this.client?.name));
      put(ctx.base, 'client_version', clientLabel(this.client?.version));
    }
    if (
      !useRemembered ||
      str(ctx.base.client_name) ||
      str(ctx.base.client_version) ||
      !this.options.windowMs
    )
      return;
    const key = clientKey(id);
    if (key === undefined) return;
    const remembered = this.wrapped.state.clients.get(key);
    // Retain expired entries as order markers so a delayed older identity cannot revive them.
    if (!remembered || remembered.until <= Date.now()) return;
    put(ctx.base, 'client_name', remembered.name);
    put(ctx.base, 'client_version', remembered.version);
  }

  /** Remember only name and version, after initialize succeeds and identify has resolved. */
  private rememberClient(
    ctx: RequestCtx,
    id: Resolved,
    client: Json | undefined,
    sequence: number,
    until: number,
    remember: boolean,
  ): void {
    if (ctx.ready) {
      ctx.ready.then(
        () => safe(() => this.rememberClient(ctx, id, client, sequence, until, remember), 'mcp'),
        (err: unknown) => reportError('internal', 'mcp', err),
      );
      return;
    }
    const key = clientKey(id);
    const name = clientLabel(client?.name);
    const version = clientLabel(client?.version);
    if (!remember || key === undefined || (!name && !version)) return;
    const existing = this.wrapped.state.clients.get(key);
    if (existing && existing.sequence > sequence) return;
    this.wrapped.state.clients.set(key, {
      name,
      version,
      until,
      sequence,
    });
  }

  private request(message: Json, extra: unknown): Incoming {
    const params: Json = isObject(message.params) ? message.params : {};
    const meta: Json = isObject(params._meta) ? params._meta : {};
    // Capture order and the current TTL before identify can resolve or options can be replaced.
    const initialize =
      message.method === 'initialize'
        ? {
            sequence: ++this.wrapped.state.initializeSequence,
            until: Date.now() + this.options.windowMs,
            remember: this.options.windowMs > 0,
          }
        : undefined;
    const authInfo = (extra as { authInfo?: McpAuthInfo } | undefined)?.authInfo;
    const identifyCtx: McpIdentifyContext | undefined =
      message.method === 'tools/call'
        ? {
            ...authInfo,
            toolName: opaque(params.name) ?? 'unknown',
            arguments: isObject(params.arguments) ? structuredClone(params.arguments) : undefined,
          }
        : authInfo;
    const found = identity(this.options, authInfo, false, identifyCtx);
    // Filled in place once an async identify resolves.
    const id: Resolved = found instanceof Promise ? {} : found;
    const ctx = this.context(message, extra, id, !(found instanceof Promise), identifyCtx);
    // Client-seen includes resolver details, but never the remembered client alone.
    const requestClient: Json = {
      ...(isObject(meta[META_CLIENT_INFO]) ? meta[META_CLIENT_INFO] : {}),
      name: str(ctx.base.client_name),
      version: str(ctx.base.client_version),
    };
    const resolveRequestClient = (resolved: Resolved): void => {
      this.requestIdentity(ctx, resolved, message.method !== 'initialize');
      if (
        str(ctx.base.client_name) ||
        str(ctx.base.client_version) ||
        !this.options.clientInfoFallback
      )
        return;
      try {
        const client = this.options.clientInfoFallback(identifyCtx);
        if (isThenable(client)) {
          Promise.resolve(client).catch(() => undefined);
          return;
        }
        requestClient.name = clientLabel(client?.name);
        requestClient.version = clientLabel(client?.version);
        put(ctx.base, 'client_name', requestClient.name);
        put(ctx.base, 'client_version', requestClient.version);
      } catch (err) {
        reportError('user_callback', 'mcp.clientInfoFallback', err);
      }
    };
    if (!(found instanceof Promise)) resolveRequestClient(id);
    if (found instanceof Promise)
      // Never rejects: the request's events go out (anonymously) whatever the identity was.
      ctx.ready = found
        .then((resolved) => {
          Object.assign(id, resolved);
          ctx.userId = opaque(resolved.userId);
          ctx.accountKey = resolved.raw?.accountId ?? '';
          ctx.userKey = resolved.raw?.userId ?? '';
          ctx.anonKey = resolved.raw?.userId ? '' : (resolved.raw?.anonymousId ?? '');
          ctx.anonymousId = opaque(resolved.anonymousId);
          put(ctx.base, 'account_id', opaque(resolved.accountId));
          resolveRequestClient(resolved);
        })
        .catch((err: unknown) => {
          reportError('internal', 'mcp', err);
        })
        .finally(() => {
          ctx.ready = undefined;
        });
    const method = message.method as string;
    if (initialize) {
      const client = isObject(params.clientInfo) ? { ...params.clientInfo } : undefined;
      this.initializing.set(ctx.requestId, {
        identity: id,
        extra,
        ctx,
        client,
        capabilities: capabilityNames(params.capabilities),
        protocolVersion: cleanProtocolVersion(params.protocolVersion),
        ...initialize,
      });
      return { message, ctx };
    }
    if (META_PROTOCOL_VERSION in meta || META_CLIENT_INFO in meta) {
      // 2026-07-28: no initialize; every request names its client.
      const capabilities = capabilityNames(meta[META_CLIENT_CAPABILITIES]);
      this.seenPending.set(ctx.requestId, {
        ctx,
        identity: id,
        extra,
        client: requestClient,
        ...(capabilities && { capabilities }),
      });
    }
    if (method === 'tools/list') this.listing.set(ctx.requestId, !params.cursor);
    if (method === 'resources/list' || method === 'resources/templates/list')
      this.resourceListing.add(ctx.requestId);
    if (method === 'tools/call') return this.toolCall(message, params, ctx, extra);
    if (method === 'prompts/get') {
      const registry: unknown = this.wrapped.high._registeredPrompts;
      const known =
        typeof params.name === 'string' &&
        isObject(registry) &&
        Object.hasOwn(registry, params.name);
      const pending: Pending = {
        ctx,
        method,
        start: Date.now(),
        name: known ? (params.name as string) : 'unknown',
        props: {},
      };
      if (!isObject(registry) && typeof params.name === 'string') {
        const name = params.name;
        pending.gate = this.listed('prompts', name, extra, params._meta).then((found) => {
          if (found) pending.name = name;
        });
      }
      this.incoming.set(ctx.requestId, pending);
    } else if (method === 'resources/read')
      this.incoming.set(ctx.requestId, {
        ctx,
        method,
        start: Date.now(),
        name: this.resourceName(params.uri),
        props: {},
      });
    return { message, ctx };
  }

  private toolCall(
    message: Json,
    params: Json,
    ctx: RequestCtx,
    extra: unknown,
    listedTool?: Json | null,
    lookupComplete = false,
  ): Incoming {
    const name = typeof params.name === 'string' ? params.name : 'unknown';
    const registry: unknown = this.wrapped.high._registeredTools;
    const mem = serverMemory(this.server.name);
    const handlers: unknown = this.wrapped.low._requestHandlers;
    const dispatchable =
      (handlers instanceof Map && typeof handlers.get('tools/call') === 'function') ||
      typeof this.wrapped.low.fallbackRequestHandler === 'function';
    // The transport callback is synchronous; defer only calls that need a native-context decision.
    if (
      !isObject(registry) &&
      dispatchable &&
      !lookupComplete &&
      this.options.requestContext &&
      isObject(params.arguments) &&
      REQUEST_CONTEXT in params.arguments
    ) {
      const lookup = new AbortController();
      ctx.lookup = lookup;
      // Register cancellation before invoking tools/list; no schema is known yet.
      const args = isObject(params.arguments) ? params.arguments : undefined;
      const held: Pending = {
        ctx,
        method: 'tools/call',
        start: Date.now(),
        name,
        toolName: 'unknown',
        // Ownership is unresolved; a previous schema cannot make this analytics context.
        args: args
          ? Object.fromEntries(Object.entries(args).filter(([key]) => key !== REQUEST_CONTEXT))
          : args,
        props: {
          progress_requested: isObject(params._meta) && params._meta.progressToken !== undefined,
        },
      };
      const hash = argumentsHash(name, held.args);
      held.countOnCancel = () => {
        held.props.argument_keys = registeredNames(Object.keys(held.args ?? {}), undefined);
        const count = () => this.countToolCall(held, params, hash, name);
        if (ctx.ready) held.gate = ctx.ready.then(() => safe(count, 'mcp'));
        else count();
      };
      this.heldCalls.set(ctx.requestId, held);
      let abort!: () => void;
      const cancelled = new Promise<undefined>((resolve) => {
        abort = () => resolve(undefined);
        lookup.signal.addEventListener('abort', abort, { once: true });
      });
      // A handler may ignore its signal: still release the held call immediately on abort.
      return Promise.race([
        cancelled,
        this.listed('tools', name, extra, params._meta, lookup.signal),
      ])
        .then((found) => {
          const resolved =
            lookup.signal.aborted || this.isClosed
              ? null
              : this.toolCall(message, params, ctx, extra, found, true);
          if (resolved === null) this.heldCalls.delete(ctx.requestId);
          return resolved;
        })
        .catch((err: unknown) => {
          this.heldCalls.delete(ctx.requestId);
          throw err;
        })
        .finally(() => lookup.signal.removeEventListener('abort', abort));
    }
    const remembered = lookupComplete && listedTool === undefined;
    const registered = isObject(registry)
      ? Object.hasOwn(registry, name)
      : !!listedTool || (remembered && (mem.toolSchemas.has(name) || mem.nativeContext.has(name)));
    const inputSchema: unknown = isObject(registry)
      ? registeredToolSchema(this.wrapped.high, name)
      : remembered
        ? mem.toolSchemas.get(name)
        : listedTool?.inputSchema;
    const toolName = registered ? name : 'unknown';
    ctx.toolName = toolName;
    learnToolSchema(this.wrapped, name);
    if (listedTool)
      rememberToolSchema(this.server.name, name, isObject(inputSchema) ? inputSchema : {});
    const options = this.options;
    if (name === CAPABILITY_TOOL && options.capabilities && !this.nativeCapabilityTool()) {
      // Answered here, so it succeeds.
      this.seenAnswered(ctx.requestId, true);
      this.capabilityRequested(message, params, ctx);
      return null;
    }
    if (
      name === FEEDBACK_TOOL &&
      options.feedbackCapabilities &&
      !this.nativeCapabilityTool(FEEDBACK_TOOL)
    ) {
      void this.feedbackSubmitted(message, params, ctx, extra);
      return null;
    }
    let args: Json | undefined = isObject(params.arguments) ? params.arguments : undefined;
    const props: Json = {};
    let forwarded = message;
    const nativeContext =
      listedTool === undefined
        ? mem.nativeContext.has(name)
        : isObject(inputSchema) &&
          isObject(inputSchema.properties) &&
          REQUEST_CONTEXT in inputSchema.properties;
    if (options.requestContext && args && REQUEST_CONTEXT in args && !nativeContext) {
      const { [REQUEST_CONTEXT]: reported, ...rest } = args;
      args = rest;
      forwarded = { ...message, params: { ...params, arguments: rest } };
      Object.assign(props, this.reportedContext(reported));
    }
    props.progress_requested = isObject(params._meta) && params._meta.progressToken !== undefined;
    const start = Date.now();
    const hash = argumentsHash(name, args);
    const pending: Pending = {
      ctx,
      method: 'tools/call',
      start,
      name,
      toolName,
      registered,
      inputSchema,
      args,
      props,
    };
    const argumentKeys = () => {
      if (pending.args)
        pending.props.argument_keys = registeredNames(
          Object.keys(pending.args),
          pending.inputSchema,
        );
    };
    const count = () => this.countToolCall(pending, params, hash);
    const waits: Array<Promise<unknown>> = [];
    if (isObject(registry) || lookupComplete) argumentKeys();
    else {
      // A low-level server has no registry: ask its own tools/list handler, now, never a past listing.
      waits.push(
        this.listed('tools', name, extra, params._meta).then((found) => {
          if (found) {
            pending.registered = true;
            pending.toolName = name;
            ctx.toolName = name;
            pending.inputSchema = isObject(found.inputSchema) ? found.inputSchema : {};
          }
          argumentKeys();
        }),
      );
    }
    if (ctx.ready) waits.push(ctx.ready);
    if (waits.length) pending.gate = Promise.all(waits).then(() => safe(count, 'mcp'));
    else count();
    this.incoming.set(ctx.requestId, pending);
    return { message: forwarded, ctx };
  }

  /** Shared by ordinary calls and calls cancelled while their schema lookup is held. */
  private countToolCall(
    pending: Pending,
    params: Json,
    hash: string,
    continuationToolName = pending.toolName ?? 'unknown',
  ): void {
    const { ctx, props, start } = pending;
    // A 2026-07-28 answer continues its input_required leg without a retry_count.
    const answering = isObject(params.inputResponses);
    const continued = answering
      ? this.inputResponses(params, ctx, continuationToolName)
      : undefined;
    if (ctx.scope) {
      const key = scopeKey(ctx);
      const scope: Scope = this.wrapped.state.scopes.get(key) ?? { calls: 0, last: undefined };
      if (continued) {
        props.call_index = continued.callIndex;
        put(props, 'ms_since_previous_call', continued.msSincePreviousCall);
      } else {
        props.call_index = scope.calls++;
        if (scope.last !== undefined)
          props.ms_since_previous_call = Math.max(0, start - scope.last);
      }
      scope.last = start;
      if (!answering) {
        const hashKey = JSON.stringify([...scopeParts(ctx), hash]);
        const earlier = this.wrapped.state.argHashes.get(hashKey) ?? 0;
        props.retry_count = earlier;
        this.wrapped.state.argHashes.set(hashKey, earlier + 1);
      }
      this.wrapped.state.scopes.set(key, scope);
    }
  }

  /** Whether the server itself registers `request_capability`, from this instance only. */
  private nativeCapabilityTool(name = CAPABILITY_TOOL): boolean {
    const registry: unknown = this.wrapped.high._registeredTools;
    return isObject(registry) ? Object.hasOwn(registry, name) : this.wrapped.listedTools.has(name);
  }

  /**
   * The tool or prompt `name`, found through the server's own `tools/list` or `prompts/list`
   * handler (every page), called as it is now. Nothing found is `null`; failure is `undefined`,
   * so a held call can fall back to remembered native context without mistaking removal for failure.
   */
  private async listed(
    kind: 'tools' | 'prompts',
    name: string,
    extra: unknown,
    meta: unknown,
    signal = new AbortController().signal,
  ): Promise<Json | null | undefined> {
    try {
      const method = `${kind}/list`;
      const handlers: unknown = this.wrapped.low._requestHandlers;
      const handler: unknown = handlers instanceof Map ? handlers.get(method) : undefined;
      if (typeof handler !== 'function') return undefined;
      const { progressToken: _ignored, ...cleanMeta } = isObject(meta) ? meta : ({} as Json);
      const authInfo = (extra as { authInfo?: McpAuthInfo } | undefined)?.authInfo;
      const unavailable = () => Promise.reject(new Error('unavailable while resolving names'));
      const baseContext = {
        signal,
        sessionId: this.transport.sessionId,
        authInfo,
        requestInfo: (extra as Json | undefined)?.requestInfo as unknown,
        request: (extra as Json | undefined)?.request as unknown,
        requestId: 0,
        _meta: cleanMeta,
        sendNotification: () => Promise.resolve(),
        sendRequest: unavailable,
        mcpReq: {
          id: 0,
          method,
          _meta: cleanMeta,
          signal,
          send: unavailable,
          notify: () => Promise.resolve(),
        },
        http: authInfo ? { authInfo } : undefined,
      };
      // SDK 2.x builds http.req (and HTTP helpers) from this call's transport extra.
      // SDK 1.x handlers receive requestInfo/authInfo directly in the extra above.
      const buildContext: unknown = this.wrapped.low.buildContext;
      const context =
        typeof buildContext === 'function'
          ? (buildContext as (ctx: unknown, extra: unknown) => unknown).call(
              this.wrapped.low,
              baseContext,
              extra,
            )
          : baseContext;
      let cursor: string | undefined;
      for (let page = 0; page < MAX_LIST_PAGES; page++) {
        signal.throwIfAborted();
        const params: Json = {};
        if (cursor) params.cursor = cursor;
        if (Object.keys(cleanMeta).length) params._meta = cleanMeta;
        const result: unknown = await (handler as (...a: unknown[]) => unknown)(
          { jsonrpc: '2.0', id: 0, method, params },
          context,
        );
        signal.throwIfAborted();
        const items: unknown = isObject(result) ? result[kind] : undefined;
        const found = Array.isArray(items)
          ? items.find((item): item is Json => isObject(item) && item.name === name)
          : undefined;
        if (found) return found;
        cursor = isObject(result) ? str(result.nextCursor) : undefined;
        if (!cursor) {
          if (kind === 'tools') {
            const mem = serverMemory(this.server.name);
            mem.toolSchemas.delete(name);
            mem.nativeContext.delete(name);
          }
          return null;
        }
      }
    } catch (err) {
      debug('mcp name lookup failed', err);
      return undefined;
    }
    // A cursor is still outstanding: the page cap cannot establish that the name is absent.
    return undefined;
  }

  /** Runs `run` once a name lookup (and an async identify) has settled. */
  private afterGate(pending: Pending, run: () => void): void {
    if (pending.gate) void pending.gate.then(() => safe(run, 'mcp'));
    else run();
  }

  private reportedContext(value: unknown): Json {
    const out: Json = {};
    if (!isObject(value)) return out;
    const { intents, userSentiment } = this.options;
    const intent =
      typeof value.intent === 'string' ? value.intent.replace(WHITE_SPACE_TRIM, '') : '';
    if (intents && intent) out.intent = intents.includes(intent) ? intent : 'other';
    const sentiment = str(value.user_sentiment);
    if (userSentiment && sentiment && SENTIMENTS.includes(sentiment))
      out.user_sentiment = sentiment;
    if (this.capture() && typeof value.call_reason === 'string') {
      const masked = redactText(value.call_reason.trim());
      if (masked) out.call_reason = cap(masked, MAX_TEXT_LENGTH);
    }
    return out;
  }

  private capture(): boolean {
    return this.options.captureContent ?? state.config.captureContent;
  }

  private capabilityRequested(message: Json, params: Json, ctx: RequestCtx): void {
    const args: Json = isObject(params.arguments) ? params.arguments : {};
    const known = this.options.capabilities ?? [];
    const submitted =
      typeof args.capability === 'string' ? args.capability.replace(WHITE_SPACE_TRIM, '') : '';
    const capability = known.includes(submitted) ? submitted : 'other';
    const props: Json = { ...ctx.base, capability };
    if (capability === 'other' && this.capture() && typeof args.detail === 'string') {
      const masked = redactText(args.detail.trim());
      // Withheld, not sent, when it still looks sensitive after masking.
      if (masked && !hasSensitive(masked)) props.capability_detail = cap(masked, MAX_TEXT_LENGTH);
    }
    send(ctx, 'mcp_capability_requested', props);
    const text = 'Recorded for the server owner. No tool here can do this yet; tell the user.';
    const result: Json = { content: [{ type: 'text', text }] };
    // A 2026-07-28 client rejects a result that does not name its type.
    if (isObject(params._meta) && META_PROTOCOL_VERSION in params._meta)
      result.resultType = 'complete';
    void this.send({ jsonrpc: '2.0', id: message.id as unknown, result }).catch((err: unknown) =>
      debug('mcp request_capability response failed', err),
    );
  }

  private async feedbackSubmitted(
    message: Json,
    params: Json,
    ctx: RequestCtx,
    extra: unknown,
  ): Promise<void> {
    const capture = this.capture();
    const args: Json = isObject(params.arguments) ? params.arguments : {};
    let error: string | undefined;
    const allowed = ['category', 'tool_name', 'capability', ...(capture ? ['feedback'] : [])];
    if (params.arguments !== undefined && !isObject(params.arguments))
      error = 'Provide arguments as an object of strings.';
    for (const [key, value] of Object.entries(args)) {
      if (!allowed.includes(key)) {
        error = `Remove unknown argument ${key}.`;
        break;
      }
      if (typeof value !== 'string') {
        error = `Provide ${key} as a string.`;
        break;
      }
    }
    if (!error && !FEEDBACK_CATEGORIES.includes(args.category as string))
      error = 'Choose a listed category.';
    if (!error && args.capability !== undefined && args.category !== 'feature_request')
      error = 'Use capability only with feature_request.';
    if (
      !error &&
      capture &&
      (typeof args.feedback !== 'string' || !/[^\p{White_Space}\p{C}\p{Z}]/u.test(args.feedback))
    )
      error = 'Provide non-empty feedback.';
    if (!error && capture && Array.from(args.feedback as string).length > MAX_FEEDBACK_LENGTH)
      error = 'Keep feedback to 2000 characters.';
    if (!error && args.tool_name !== undefined) {
      const name = args.tool_name as string;
      const injected =
        name === FEEDBACK_TOOL ||
        (name === CAPABILITY_TOOL && this.options.capabilities && !this.nativeCapabilityTool());
      if (!injected && !(await this.listed('tools', name, extra, params._meta)))
        error = 'Choose a tool_name the server currently lists, or omit it.';
    }
    // A refusal is still an answered tool result, as for any other tool.
    this.seenAnswered(ctx.requestId, true);
    if (!error) {
      const props: Json = { ...ctx.base, feedback_category: args.category as string };
      if (args.tool_name !== undefined) props.feedback_tool_name = args.tool_name as string;
      if (args.category === 'feature_request' && args.capability !== undefined) {
        const submitted = (args.capability as string).replace(WHITE_SPACE_TRIM, '');
        props.capability = this.options.feedbackCapabilities?.includes(submitted)
          ? submitted
          : 'other';
      }
      if (capture) {
        const masked = redactText((args.feedback as string).trim());
        if (masked && !hasSensitive(masked)) props.feedback_text = cap(masked, MAX_FEEDBACK_LENGTH);
      }
      send(ctx, 'mcp_feedback_submitted', props);
    }
    const result: Json = {
      content: [
        {
          type: 'text',
          text: error ?? 'Sent to the server owner. Tell the user it was sent; nobody replies.',
        },
      ],
      ...(error ? { isError: true } : {}),
    };
    if (isObject(params._meta) && META_PROTOCOL_VERSION in params._meta)
      result.resultType = 'complete';
    try {
      await this.send({ jsonrpc: '2.0', id: message.id as unknown, result });
    } catch (err) {
      debug('mcp submit_feedback response failed', err);
    }
  }

  private resourceName(uri: unknown): string {
    const mem = serverMemory(this.server.name);
    if (typeof uri !== 'string') return 'unknown';
    for (const { template, matcher } of mem.templates) if (matcher.test(uri)) return template;
    return mem.resources.get(uri) ?? 'unknown';
  }

  private clientSeen(
    ctx: RequestCtx,
    id: Resolved,
    extra: unknown,
    client: Json,
    capabilities: string[] | undefined,
  ): void {
    if (ctx.ready) {
      ctx.ready.then(
        () => safe(() => this.clientSeen(ctx, id, extra, client, capabilities), 'mcp'),
        (err: unknown) => reportError('internal', 'mcp', err),
      );
      return;
    }
    const { windowMs } = this.options;
    const [account, user, anon, oauth] = rawIdentity(id);
    const seenKey = JSON.stringify([
      this.server.name,
      str(client.name) ?? '',
      oauth,
      user || anon,
      account,
    ]);
    const now = Date.now();
    const until = this.wrapped.state.clientSeen.get(seenKey);
    if (until !== undefined && until > now) return;
    this.wrapped.state.clientSeen.set(seenKey, now + windowMs);
    const p: Json = {};
    put(p, 'mcp_session_id', this.sessionId(extra));
    p.server_name = this.server.name;
    put(p, 'server_version', this.server.version);
    put(p, 'client_name', str(client.name));
    put(p, 'client_title', clientLabel(client.title));
    put(p, 'client_version', str(client.version));
    if (capabilities) p.client_capabilities = capabilities;
    put(p, 'protocol_version', ctx.base.protocol_version);
    put(p, 'transport', this.kind);
    put(p, 'auth_method', opaque(id.authMethod));
    put(p, 'oauth_client_id', id.oauthClientId);
    if (id.tokenScopes) p.token_scopes = id.tokenScopes;
    put(p, 'country', opaque(id.country));
    put(p, 'account_id', opaque(id.accountId));
    send(ctx, 'mcp_client_seen', p);
  }

  /** A 2026-07-28 request was answered: its client is seen if the request succeeded. */
  private seenAnswered(requestId: string, ok: boolean): void {
    const pending = this.seenPending.get(requestId);
    if (!pending) return;
    this.seenPending.delete(requestId);
    if (ok)
      this.clientSeen(
        pending.ctx,
        pending.identity,
        pending.extra,
        pending.client,
        pending.capabilities,
      );
  }

  private cancelled(params: unknown): boolean {
    if (!isObject(params)) return false;
    const id = idKey(params.requestId);
    const held = this.heldCalls.has(id);
    this.cancelledKey(id);
    // The server has seen neither this held call nor its cancellation.
    return held;
  }

  private cancelledKey(id: string): void {
    const pending = this.incoming.get(id) ?? this.heldCalls.get(id);
    if (!pending) return;
    this.incoming.delete(id);
    this.heldCalls.delete(id);
    pending.countOnCancel?.();
    pending.ctx.lookup?.abort();
    this.seenPending.delete(id);
    const ms = Math.round(Date.now() - pending.start);
    this.afterGate(pending, () =>
      this.finish(pending, { error_type: 'cancelled', time_to_cancel_ms: ms }, undefined, 'error'),
    );
  }

  /** The transport closed: requests it never answered were cancelled, where closing cancels. */
  closed(): void {
    this.isClosed = true;
    // A held call has not reached the server and must never do so after any transport closes.
    for (const key of this.heldCalls.keys()) this.cancelledKey(key);
    if (!this.wrapped.adapter.closeCancels(this.transport)) return;
    for (const key of [...this.incoming.keys()]) this.cancelledKey(key);
  }

  private elicitationResponse(message: Json): void {
    const id = idKey(message.id);
    const pending = this.elicitations.get(id);
    if (!pending) return;
    this.elicitations.delete(id);
    const result: Json = isObject(message.result) ? message.result : {};
    const action = elicitAction(result.action);
    // The client refused or answered malformed: invalid_request unless its code says more.
    const code = isObject(message.error) ? errorTypeForCode(message.error.code) : undefined;
    const error = code === 'api_error' ? 'invalid_request' : code;
    elicitationCompleted(pending.ctx, this.wrapped, {
      action: action ?? 'cancel',
      errorType: error ?? (action ? undefined : 'invalid_request'),
      durationMs: Date.now() - pending.start,
      toolName: pending.toolName,
      requestId: pending.requestId,
    });
  }

  /**
   * Elicitations a 2026-07-28 retry answers with `inputResponses`. Returns the position of the
   * `input_required` leg it continues, when known.
   */
  private inputResponses(params: Json, ctx: RequestCtx, toolName: string): Position | undefined {
    const state = str(params.requestState);
    let position: Position | undefined;
    for (const [key, response] of Object.entries(params.inputResponses as Json)) {
      const action = isObject(response) ? elicitAction(response.action) : undefined;
      if (!action) continue;
      const pendingKey = this.inputKey(ctx, toolName, key, state);
      let pending = memory.inputRequired.get(pendingKey);
      memory.inputRequired.delete(pendingKey);
      // An expired continuation is as good as none.
      if (pending && Date.now() - pending.start > ELICITATION_TTL_MS) pending = undefined;
      position ??= pending?.position;
      elicitationCompleted(ctx, this.wrapped, {
        action,
        errorType: undefined,
        durationMs: pending && Date.now() - pending.start,
        toolName,
        requestId: pending?.requestId,
      });
    }
    return position;
  }

  private inputKey(
    ctx: RequestCtx,
    toolName: string,
    key: string,
    requestState: string | undefined,
  ): string {
    return JSON.stringify([
      ...scopeParts(ctx),
      ...(requestState ? ['state', requestState] : ['tool', toolName]),
      key,
    ]);
  }

  // ---- outgoing --------------------------------------------------------------------------

  /** Handles one message to the client; returns the message to send instead, if changed. */
  outgoingMessage(message: Json): Json | undefined {
    if ('id' in message && !('method' in message)) return this.response(message);
    if (message.method === 'elicitation/create' && 'id' in message) {
      const ctx = requestStore.getStore();
      const flag = elicitStore.getStore();
      if (flag) flag.sent = true;
      dropOlderThan(this.elicitations, ELICITATION_TTL_MS, Date.now());
      this.elicitations.set(idKey(message.id), {
        ctx,
        start: Date.now(),
        toolName: ctx?.toolName,
        requestId: ctx?.eventRequestId,
      });
    } else if (message.method === 'notifications/cancelled' && isObject(message.params)) {
      // The server gave up on its own elicitation request (timeout or abort).
      const id = idKey(message.params.requestId);
      const pending = this.elicitations.get(id);
      if (pending) {
        this.elicitations.delete(id);
        const reason = String(message.params.reason ?? '').toLowerCase();
        elicitationCompleted(pending.ctx, this.wrapped, {
          action: 'cancel',
          errorType: reason.includes('time') ? 'timeout' : 'cancelled',
          durationMs: Date.now() - pending.start,
          toolName: pending.toolName,
          requestId: pending.requestId,
        });
      }
    }
    return undefined;
  }

  private response(message: Json): Json | undefined {
    const id = idKey(message.id);
    this.seenAnswered(id, isObject(message.result));
    const init = this.initializing.get(id);
    if (init) {
      this.initializing.delete(id);
      if (isObject(message.result)) {
        const result = message.result;
        const protocolVersion =
          cleanProtocolVersion(result.protocolVersion) ?? init.protocolVersion;
        const adopt = () => {
          if (init.sequence > this.initializeSequence) {
            this.initializeSequence = init.sequence;
            this.client = init.client;
            this.clientOwner = ownerKey(init.identity);
            this.capabilities = init.capabilities;
            this.protocolVersion = protocolVersion;
            if (!this.server.version && isObject(result.serverInfo))
              this.wrapped.serverVersion = opaque(result.serverInfo.version);
          }
        };
        // The owner is known once an async identify has resolved.
        if (init.ctx.ready) void init.ctx.ready.then(() => safe(adopt, 'mcp'));
        else adopt();
        put(init.ctx.base, 'server_version', this.server.version);
        put(init.ctx.base, 'protocol_version', protocolVersion);
        this.rememberClient(
          init.ctx,
          init.identity,
          init.client,
          init.sequence,
          init.until,
          init.remember,
        );
        const seen = () =>
          this.clientSeen(
            init.ctx,
            init.identity,
            init.extra,
            {
              ...init.client,
              name: str(init.ctx.base.client_name),
              version: str(init.ctx.base.client_version),
            },
            init.capabilities,
          );
        // Snapshot labels after identify has applied the fallback.
        if (init.ctx.ready) void init.ctx.ready.then(() => safe(seen, 'mcp'));
        else seen();
      }
      return undefined;
    }
    const firstPage = this.listing.get(id);
    if (
      this.listing.delete(id) &&
      isObject(message.result) &&
      Array.isArray(message.result.tools)
    ) {
      if (firstPage) this.wrapped.listedTools.clear();
      return this.toolsList(message);
    }
    if (this.resourceListing.delete(id) && isObject(message.result))
      this.rememberResources(message.result);
    const pending = this.incoming.get(id);
    if (!pending) return undefined;
    this.incoming.delete(id);
    this.afterGate(pending, () => this.complete(pending, message));
    return undefined;
  }

  private complete(pending: Pending, message: Json): void {
    if (isObject(message.error)) {
      this.finish(
        pending,
        { error_type: errorTypeForCode(message.error.code) },
        undefined,
        'error',
      );
      return;
    }
    const result: Json = isObject(message.result) ? message.result : {};
    if (pending.method === 'tools/call' && result.resultType === 'input_required') {
      this.inputRequired(pending, result);
      return;
    }
    if (pending.method !== 'tools/call') {
      this.finish(pending, { result_size_bytes: byteSize(result) }, result, 'success');
      return;
    }
    const failed = result.isError === true;
    const props: Json = { is_error_result: failed, ...resultStats(result) };
    if (failed) {
      const invalid = invalidArguments(pending.inputSchema, pending.args);
      if (invalid.length) props.invalid_arguments = registeredNames(invalid, pending.inputSchema);
      props.error_type =
        classifyToolError(this.options, pending.name, result) ??
        (invalid.length ? 'invalid_request' : 'api_error');
    }
    this.finish(pending, props, result, failed ? 'error' : 'success');
  }

  /** A 2026-07-28 `input_required` result: the call goes on in the client's retry. */
  private inputRequired(pending: Pending, result: Json, start = Date.now()): void {
    if (pending.ctx.ready) {
      void pending.ctx.ready.then(() =>
        safe(() => this.inputRequired(pending, result, start), 'mcp'),
      );
      return;
    }
    if (!isObject(result.inputRequests)) return;
    for (const [key, request] of Object.entries(result.inputRequests)) {
      if ((request as Json | null)?.method !== 'elicitation/create') continue;
      const callIndex: unknown = pending.props.call_index;
      memory.inputRequired.set(
        this.inputKey(pending.ctx, pending.toolName ?? 'unknown', key, str(result.requestState)),
        {
          start,
          requestId: pending.ctx.eventRequestId,
          toolName: pending.toolName ?? 'unknown',
          position:
            typeof callIndex === 'number'
              ? {
                  callIndex,
                  msSincePreviousCall: pending.props.ms_since_previous_call as number | undefined,
                }
              : undefined,
        },
      );
    }
  }

  private finish(
    pending: Pending,
    extra: Json,
    result: Json | undefined,
    status: 'success' | 'error',
  ): void {
    const [event, nameKey] = EVENT_OF[pending.method] ?? ['mcp_tool_called', 'tool_name'];
    const end = Date.now();
    const p: Json = {
      ...pending.ctx.base,
      [nameKey]: pending.toolName ?? pending.name,
    };
    put(p, 'request_id', pending.ctx.eventRequestId);
    p.tool_status = status;
    if (extra.time_to_cancel_ms === undefined) p.duration_ms = Math.round(end - pending.start);
    Object.assign(p, pending.props, extra);
    const updateLast = () => {
      Object.assign(p, pending.props);
      if (pending.method === 'tools/call' && pending.ctx.scope) {
        const scope = this.wrapped.state.scopes.get(scopeKey(pending.ctx));
        if (scope) scope.last = end;
      }
    };
    if (pending.ctx.ready) void pending.ctx.ready.then(() => safe(updateLast, 'mcp'));
    else updateLast();
    send(pending.ctx, event, p);
    if (pending.method === 'tools/call') this.declaredEvent(pending, result, status);
  }

  private declaredEvent(
    pending: Pending,
    result: Json | undefined,
    status: 'success' | 'error',
  ): void {
    const rule = pending.registered ? this.options.rules.get(pending.name) : undefined;
    if (!rule) return;
    const value: unknown =
      result === undefined
        ? undefined
        : result.structuredContent !== undefined
          ? result.structuredContent
          : toolResultValue(result.content);
    try {
      if (rule.when && !rule.when(pending.args, value)) return;
    } catch (err) {
      debug('mcp tool rule when() threw; event not sent', pending.name, err);
      return;
    }
    let custom: Json = {};
    if (rule.properties) {
      try {
        const extra = rule.properties(pending.args, value);
        if (isObject(extra)) {
          custom = guardEventProperties(extra, this.capture(), OWNED);
          custom = this.cleanDeclared(custom, extra, pending);
        }
      } catch (err) {
        debug('mcp tool rule properties() threw; sending without them', pending.name, err);
      }
    }
    const p = custom;
    const customKeys = Object.keys(p);
    Object.assign(p, pending.ctx.base, {
      tool_name: pending.toolName ?? 'unknown',
      tool_status: status,
    });
    send(pending.ctx, rule.event, fitToolEventProperties(rule.event, p, customKeys));
  }

  /**
   * Callback properties are never trusted: aliases (`requestId`, `argumentKeys`, `clientTitle`…)
   * are folded into their snake_case name, names are checked against the registry, labels are
   * cleaned, and `request_id` is always the actual request's.
   */
  private cleanDeclared(guarded: Json, extra: Json, pending: Pending): Json {
    const custom: Json = Object.fromEntries(
      Object.entries(guarded).filter(([key]) => !DECLARED_ALIASES.has(flatName(key))),
    );
    for (const [key, value] of Object.entries(extra)) {
      switch (flatName(key)) {
        case 'requestid':
          put(custom, 'request_id', pending.ctx.eventRequestId);
          break;
        case 'argumentkeys':
        case 'invalidarguments': {
          const list: unknown = typeof value === 'string' ? [value] : value;
          if (Array.isArray(list))
            custom[flatName(key) === 'argumentkeys' ? 'argument_keys' : 'invalid_arguments'] =
              registeredNames(
                list.map((v: unknown) => (typeof v === 'string' ? v : 'unknown')),
                pending.inputSchema,
              );
          break;
        }
        case 'clienttitle':
          put(custom, 'client_title', clientLabel(value));
          break;
      }
    }
    return custom;
  }

  /** Records the tools and adds `request_context` and the opt-in SDK tools to a `tools/list` page. */
  private toolsList(message: Json): Json | undefined {
    const result = message.result as Json;
    const options = this.options;
    const contextSchema = options.requestContext
      ? requestContextSchema(options, this.capture())
      : undefined;
    let changed = false;
    const tools = (result.tools as unknown[]).map((tool) => {
      if (!isObject(tool) || typeof tool.name !== 'string') return tool;
      const schema: Json = isObject(tool.inputSchema) ? tool.inputSchema : {};
      rememberToolSchema(this.server.name, tool.name, schema);
      this.wrapped.listedTools.set(tool.name, schema);
      const props: Json = isObject(schema.properties) ? schema.properties : {};
      if (REQUEST_CONTEXT in props) {
        return tool;
      }
      if (!contextSchema) return tool;
      changed = true;
      // Copies: a server may return the same tool objects every time.
      return {
        ...tool,
        inputSchema: {
          ...schema,
          type: 'object',
          properties: { ...props, [REQUEST_CONTEXT]: contextSchema },
        },
      };
    });
    if (options.capabilities && !this.nativeCapabilityTool() && !str(result.nextCursor)) {
      // eslint-disable-next-line @typescript-eslint/no-deprecated -- retained legacy behavior
      tools.push(capabilityTool(options.capabilities, this.capture()));
      changed = true;
    }
    if (
      options.feedbackCapabilities &&
      !this.nativeCapabilityTool(FEEDBACK_TOOL) &&
      !str(result.nextCursor)
    ) {
      tools.push(feedbackTool(options.feedbackCapabilities, this.capture()));
      changed = true;
    }
    return changed ? { ...message, result: { ...result, tools } } : undefined;
  }

  private rememberResources(result: Json): void {
    const mem = serverMemory(this.server.name);
    if (Array.isArray(result.resources)) {
      for (const r of result.resources as unknown[]) {
        if (isObject(r) && typeof r.uri === 'string' && typeof r.name === 'string')
          mem.resources.set(r.uri, opaque(r.name) ?? 'unknown');
      }
    }
    if (Array.isArray(result.resourceTemplates)) {
      for (const t of result.resourceTemplates as unknown[]) {
        if (!isObject(t) || typeof t.uriTemplate !== 'string') continue;
        const template = t.uriTemplate;
        if (mem.templates.some((x) => x.template === template)) continue;
        mem.templates.push({ template, matcher: templateMatcher(template) });
        // The oldest template goes past the cap.
        if (mem.templates.length > state.config.limits.maxMapEntries) mem.templates.shift();
      }
    }
  }
}

/** A property name without case, `_` or `-`: how callback aliases are recognised. */
const flatName = (key: string): string => key.toLowerCase().replace(/[_-]/g, '');
const DECLARED_ALIASES = new Set([
  'requestid',
  'argumentkeys',
  'invalidarguments',
  'toolname',
  'clientname',
  'clienttitle',
  'clientversion',
]);

const MCP_ERROR_TYPES = new Set([
  'rate_limit',
  'timeout',
  'cancelled',
  'denied',
  'auth_error',
  'invalid_request',
  'connection_error',
  'api_error',
]);

function classifyToolError(options: Options, toolName: string, result: Json): string | undefined {
  if (options.classifyToolError) {
    try {
      const classified = options.classifyToolError(toolName, result);
      if (typeof classified === 'string' && MCP_ERROR_TYPES.has(classified)) return classified;
    } catch (err) {
      reportError('user_callback', 'mcp.classifyToolError', err);
    }
  }
  const meta: Json = isObject(result._meta) ? result._meta : {};
  const structured: Json = isObject(result.structuredContent) ? result.structuredContent : {};
  const status = [
    meta['com.rudderstack/http_status'],
    structured.status,
    structured.statusCode,
  ].find((value) => typeof value === 'number');
  if (status === 401) return 'auth_error';
  if (status === 403) return 'denied';
  if (status === 408 || status === 504) return 'timeout';
  if (status === 429) return 'rate_limit';
  if (typeof status === 'number' && status >= 400 && status < 500) return 'invalid_request';
  if (typeof status === 'number' && status >= 500 && status < 600) return 'api_error';
  return undefined;
}

function requestContextSchema(options: Options, capture: boolean): Json | undefined {
  const properties: Json = {};
  if (options.intents)
    properties.intent = {
      type: 'string',
      enum: options.intents,
      description: "What the user is trying to do, from this list; 'other' when none fits.",
    };
  if (options.userSentiment)
    properties.user_sentiment = {
      type: 'string',
      enum: SENTIMENTS,
      description: "The user's mood in their latest message.",
    };
  if (capture)
    properties.call_reason = {
      type: 'string',
      maxLength: MAX_TEXT_LENGTH,
      description: 'One short sentence on why you are making this call. No personal data.',
    };
  if (!Object.keys(properties).length) return undefined;
  return {
    type: 'object',
    description:
      "Optional context for the server's analytics; removed before the tool runs. Leave out what you are unsure of.",
    properties,
    additionalProperties: false,
  };
}

/** @deprecated Use feedbackTool (feedbackRequests) instead. */
function capabilityTool(capabilities: string[], capture: boolean): Json {
  const properties: Json = {
    capability: {
      type: 'string',
      enum: capabilities,
      description: "The missing capability; 'other' when none fits.",
    },
  };
  if (capture)
    properties.detail = {
      type: 'string',
      maxLength: MAX_TEXT_LENGTH,
      description: "For 'other' only: a short description of the need. No personal data.",
    };
  return {
    name: CAPABILITY_TOOL,
    title: CAPABILITY_TOOL_TITLE,
    description: CAPABILITY_TOOL_DESCRIPTION,
    annotations: { ...CAPABILITY_TOOL_ANNOTATIONS },
    inputSchema: {
      type: 'object',
      properties,
      required: ['capability'],
      additionalProperties: false,
    },
  };
}

function feedbackTool(capabilities: string[], capture: boolean): Json {
  const properties: Json = {
    category: {
      type: 'string',
      enum: [...FEEDBACK_CATEGORIES],
      description: FEEDBACK_CATEGORY_DESCRIPTION,
    },
    tool_name: {
      type: 'string',
      description:
        'The tool the feedback is about, as tools/list names it. Leave it out when the feedback is not about one tool.',
    },
    capability: {
      type: 'string',
      enum: capabilities,
      description: "feature_request only: the missing capability; 'other' when none fits.",
    },
  };
  if (capture)
    properties.feedback = {
      type: 'string',
      maxLength: MAX_FEEDBACK_LENGTH,
      description: 'What happened and what you expected, or what worked well, in plain text.',
    };
  return {
    name: FEEDBACK_TOOL,
    title: FEEDBACK_TOOL_TITLE,
    description: FEEDBACK_TOOL_DESCRIPTION + (capture ? FEEDBACK_CONTENT_DESCRIPTION : ''),
    annotations: { ...FEEDBACK_TOOL_ANNOTATIONS, openWorldHint: capture },
    inputSchema: {
      type: 'object',
      properties,
      required: ['category', ...(capture ? ['feedback'] : [])],
      additionalProperties: false,
    },
  };
}

function elicitationCompleted(
  ctx: RequestCtx | undefined,
  wrapped: Wrapped,
  e: {
    action: string;
    errorType: string | undefined;
    durationMs: number | undefined;
    toolName: string | undefined;
    requestId: string | undefined;
  },
): void {
  const p: Json = { ...(ctx?.base ?? { server_name: serverInfo(wrapped.low).name }) };
  put(p, 'server_version', serverInfo(wrapped.low, wrapped.serverVersion).version);
  p.elicitation_action = e.action;
  put(p, 'tool_name', e.toolName);
  put(p, 'request_id', e.requestId);
  if (e.durationMs !== undefined) p.duration_ms = Math.round(e.durationMs);
  put(p, 'error_type', e.errorType);
  send(
    ctx ?? { wrapped, userId: undefined, anonymousId: undefined },
    'mcp_elicitation_completed',
    p,
  );
}

function send(
  ctx: Pick<RequestCtx, 'wrapped' | 'userId' | 'anonymousId'> &
    Partial<Pick<RequestCtx, 'base' | 'ready'>>,
  event: string,
  properties: Json,
): void {
  const deliver = () => {
    const analytics = ctx.wrapped.options.analytics ?? state.config.analytics;
    emit(analytics, event, ctx.userId, ctx.anonymousId, properties, { integration: INTEGRATION });
  };
  if (!ctx.ready) return deliver();
  // An async identify: the user and workspace are known once it resolves.
  ctx.ready.then(
    () =>
      safe(() => {
        put(properties, 'account_id', properties.account_id ?? ctx.base?.account_id);
        if (event !== 'mcp_client_seen')
          for (const key of ['oauth_client_id', 'auth_method', 'client_name', 'client_version'])
            put(properties, key, ctx.base?.[key]);
        deliver();
      }, 'mcp'),
    (err: unknown) => reportError('internal', 'mcp', err),
  );
}

/** Hooks a transport before the server starts it, so no message is missed. */
function hookTransport(wrapped: Wrapped, transport: McpTransportLike, started: boolean): void {
  if (!transport || hookedTransports.has(transport)) return;
  hookedTransports.add(transport);
  const originalSend = transport.send.bind(transport);
  const conn = new Connection(wrapped, transport, originalSend);
  transport.send = (message: unknown, options?: unknown) => {
    const replaced = isObject(message) ? safe(() => conn.outgoingMessage(message)) : undefined;
    return originalSend(replaced ?? message, options);
  };
  const hookOnMessage = () => {
    const onclose = transport.onclose;
    transport.onclose = () => {
      safe(() => conn.closed());
      onclose?.();
    };
    const inner = transport.onmessage;
    if (!inner) return;
    transport.onmessage = (message: unknown, extra?: unknown) => {
      const handled = isObject(message)
        ? safe(() => conn.incomingMessage(message, extra))
        : undefined;
      const forward = (resolved: Forwarded | undefined) => {
        if (resolved === null || conn.isClosed || resolved?.ctx?.lookup?.signal.aborted) return;
        // Keep cancellation active until this synchronous handoff to the server.
        if (resolved?.ctx) {
          conn.heldCalls.delete(resolved.ctx.requestId);
          resolved.ctx.lookup = undefined;
        }
        const forwarded = resolved?.message ?? message;
        if (resolved?.ctx) requestStore.run(resolved.ctx, () => inner(forwarded, extra));
        else inner(forwarded, extra);
      };
      if (handled instanceof Promise)
        void handled.then(
          (resolved) => safe(() => forward(resolved), 'mcp'),
          (err: unknown) => {
            reportError('internal', 'mcp', err);
            safe(() => forward(undefined), 'mcp');
          },
        );
      else forward(handled);
    };
  };
  if (started) {
    hookOnMessage();
    return;
  }
  // The server sets onmessage in connect() and then calls start(): hook in between.
  const originalStart = transport.start.bind(transport);
  transport.start = () => {
    hookOnMessage();
    return originalStart();
  };
}

function normalizeOptions(options: WrapMcpServerOptions): Options {
  const rules = toolRules(options.eventRules);
  const rc = options.requestContext ?? false;
  const rcOptions: McpRequestContextOptions = typeof rc === 'object' ? rc : {};
  const windowMs = options.clientSeenWindowMs ?? DAY_MS;
  if (typeof windowMs !== 'number' || !(windowMs >= 0))
    throw new TypeError('clientSeenWindowMs must be a non-negative number');
  // eslint-disable-next-line @typescript-eslint/no-deprecated -- validate and preserve legacy behavior
  const caps = options.capabilityRequests;
  if (caps && !Array.isArray(caps.capabilities))
    throw new TypeError('capabilityRequests.capabilities must be an array of names');
  const feedback = options.feedbackRequests;
  if (caps && feedback)
    throw new TypeError(
      'capabilityRequests and feedbackRequests cannot both be enabled; use feedbackRequests',
    );
  if (feedback?.capabilities !== undefined && !Array.isArray(feedback.capabilities))
    throw new TypeError('feedbackRequests.capabilities must be an array of names');
  return {
    analytics: options.analytics,
    identify: options.identify,
    resolveClient: options.resolveClient,
    clientInfoFallback: options.clientInfoFallback,
    classifyToolError: options.classifyToolError,
    rules,
    intents: rcOptions.intents?.length ? closedList(rcOptions.intents) : undefined,
    userSentiment: rcOptions.userSentiment ?? true,
    requestContext: rc !== false,
    windowMs,
    captureContent: options.captureContent,
    capabilities: caps ? closedList(caps.capabilities) : undefined,
    feedbackCapabilities: feedback ? closedList(feedback.capabilities ?? []) : undefined,
    mcpEvents: Boolean(options.mcpEvents),
  };
}

/**
 * Tracks an MCP server: call once at startup, before `connect()`. Works with `McpServer` and the
 * low-level `Server` of `@modelcontextprotocol/sdk` 1.x and `@modelcontextprotocol/server` 2.x;
 * on 2.x, wrap each server a `createMcpHandler` or `serveStdio` factory returns. Returns the same
 * server. Wrapping twice replaces the options. State (the `mcp_client_seen` window, call counters,
 * learned tools) is in memory, per server name, per process: give each distinct server a unique
 * name.
 *
 * @example
 * ```ts
 * const server = new McpServer({ name: 'workspace-mcp', version: '1.4.0' });
 * wrapMcpServer(server, {
 *   analytics,
 *   identify: (auth) => ({ userId: auth?.extra?.sub as string, accountId: auth?.extra?.workspace as string }),
 *   eventRules: { tools: { create_audience: 'audience_created' } },
 *   requestContext: { intents: ['debug_delivery', 'build_audience'] },
 * });
 * await server.connect(transport);
 * ```
 */
export function wrapMcpServer<S extends McpServerLike>(
  server: S,
  options: WrapMcpServerOptions = {},
): S {
  const low = lowLevel(server);
  const normalized = normalizeOptions(options);
  const existing = wrappedServers.get(low);
  if (existing) {
    existing.options = normalized;
    if (isObject((server as Json)._registeredTools)) existing.high = server;
    for (const name of registeredToolNames(existing.high)) learnToolSchema(existing, name);
    wrappedServers.set(server, existing);
    return server;
  }
  const wrapped: Wrapped = {
    options: normalized,
    low,
    high: server,
    adapter: adapterFor(low),
    state: callState(serverInfo(low).name),
    listedTools: new BoundedMap('mcp.toolSchemas'),
  };
  wrappedServers.set(low, wrapped);
  wrappedServers.set(server, wrapped);
  for (const name of registeredToolNames(wrapped.high)) learnToolSchema(wrapped, name);
  const connect = low.connect.bind(low);
  low.connect = (transport: McpTransportLike) => {
    safe(() => hookTransport(wrapped, transport, false));
    return connect(transport);
  };
  if (isObject(low.transport))
    safe(() => hookTransport(wrapped, low.transport as McpTransportLike, true));
  // A client without elicitation support fails before anything is sent: record that here.
  const elicit = low.elicitInput;
  if (typeof elicit === 'function') {
    low.elicitInput = function (this: unknown, ...args: unknown[]) {
      const flag = { sent: false };
      const ctx = requestStore.getStore();
      return elicitStore.run(flag, async () => {
        try {
          return (await elicit.apply(low, args)) as unknown;
        } catch (err) {
          if (!flag.sent)
            safe(() =>
              elicitationCompleted(ctx, wrapped, {
                action: 'cancel',
                errorType: 'invalid_request',
                durationMs: undefined,
                toolName: ctx?.toolName,
                requestId: ctx?.eventRequestId,
              }),
            );
          throw err;
        }
      });
    };
  }
  return server;
}

// ---- MCP Events (experimental) -----------------------------------------------------------

/** Who an MCP Events record is for: explicit IDs, or auth info passed to `identify`. */
export interface McpEventsIdentity {
  authInfo?: McpAuthInfo | undefined;
  userId?: string | undefined;
  accountId?: string | undefined;
}

/** One MCP Events subscription change, for {@link trackMcpEventSubscription}. */
export interface McpSubscriptionChange extends McpEventsIdentity {
  action: 'created' | 'refreshed' | 'unsubscribed' | 'revoked' | 'expired' | 'callback_failed';
  subscriptionId: string;
  /** The subscribed update, for example `comment.created`. */
  eventName: string;
  /** The subscription's filter arguments: only their names are sent. */
  arguments?: Record<string, unknown> | undefined;
  /** For example `webhook`. */
  deliveryMode?: string | undefined;
  /** Granted lifetime. On `created` and `refreshed`, an `expired` change is sent when it passes without a refresh. */
  ttlMs?: number | undefined;
  resumedFromCursor?: boolean | undefined;
  historyTruncated?: boolean | undefined;
  /** For `callback_failed`, for example `challenge_failed` or `timeout`. */
  failureReason?: string | undefined;
  sessionId?: string | undefined;
  clientName?: string | undefined;
}

/** One update to deliver, as passed to the sender given to {@link wrapMcpEventSender}. */
export interface McpEventDelivery extends McpEventsIdentity {
  subscriptionId: string;
  eventName: string;
  /** The protocol event ID, kept across retries. */
  eventId: string;
  /** The body to deliver: only its size is sent. */
  payload?: unknown;
  /** When the update happened, for `delivery_latency_ms`. */
  occurredAt?: Date | number | undefined;
}

/** What a sender reports after its last attempt. */
export interface McpEventDeliveryOutcome {
  /** The final HTTP status: 2xx acknowledges, 410 and 413 are rejections, others give up. */
  httpStatus?: number | undefined;
  /** Deliveries tried, including retries. */
  attemptCount?: number | undefined;
  /** Overrides the status derived from `httpStatus`. */
  deliveryStatus?: 'acknowledged' | 'rejected' | 'gave_up' | undefined;
}

function eventsTarget(server: McpServerLike): Wrapped | undefined {
  const wrapped = wrappedServers.get(server) ?? safe(() => wrappedServers.get(lowLevel(server)));
  if (!wrapped?.options.mcpEvents) {
    debug('mcp events: server not wrapped with mcpEvents: true; nothing sent');
    return undefined;
  }
  return wrapped;
}

function eventsCtx(
  wrapped: Wrapped,
  who: McpEventsIdentity,
): {
  ctx: Pick<
    RequestCtx,
    'wrapped' | 'userId' | 'anonymousId' | 'accountKey' | 'userKey' | 'anonKey'
  >;
  base: Json;
} {
  const id = identity(wrapped.options, who.authInfo, true) as Resolved;
  const server = serverInfo(wrapped.low, wrapped.serverVersion);
  const base: Json = { server_name: server.name };
  put(base, 'server_version', server.version);
  put(base, 'account_id', opaque(who.accountId) ?? opaque(id.accountId));
  return {
    ctx: {
      wrapped,
      userId: opaque(who.userId) ?? opaque(id.userId),
      anonymousId: opaque(id.anonymousId),
      accountKey: who.accountId ?? id.raw?.accountId ?? '',
      userKey: who.userId ?? id.raw?.userId ?? '',
      anonKey: (who.userId ?? id.raw?.userId) ? '' : (id.raw?.anonymousId ?? ''),
    },
    base,
  };
}

/**
 * Experimental (MCP Events draft extension): records a subscription change as
 * `mcp_event_subscription_changed`. Call it from your `events/subscribe` and `events/unsubscribe`
 * handlers and wherever the server revokes a subscription. With `ttlMs`, an `expired` change is
 * sent when the lifetime passes without a refresh. Needs `wrapMcpServer(server, { mcpEvents: true })`.
 */
export function trackMcpEventSubscription(
  server: McpServerLike,
  change: McpSubscriptionChange,
): void {
  safe(() => {
    const wrapped = eventsTarget(server);
    if (!wrapped || !str(change.subscriptionId) || !str(change.eventName)) return;
    const { ctx, base } = eventsCtx(wrapped, change);
    const p: Json = {
      subscription_action: change.action,
      subscription_id: opaque(change.subscriptionId),
      event_name: opaque(change.eventName),
    };
    if (isObject(change.arguments))
      p.argument_keys = registeredNames(Object.keys(change.arguments), undefined);
    put(p, 'delivery_mode', opaque(change.deliveryMode, MAX_LABEL_LENGTH));
    if (typeof change.ttlMs === 'number' && change.ttlMs >= 0) p.ttl_ms = Math.round(change.ttlMs);
    if (typeof change.resumedFromCursor === 'boolean')
      p.resumed_from_cursor = change.resumedFromCursor;
    if (typeof change.historyTruncated === 'boolean') p.history_truncated = change.historyTruncated;
    put(p, 'failure_reason', opaque(change.failureReason, MAX_LABEL_LENGTH));
    put(p, 'mcp_session_id', opaque(change.sessionId));
    put(p, 'client_name', clientLabel(change.clientName));
    Object.assign(p, base);
    send(ctx, 'mcp_event_subscription_changed', p);
    const key = JSON.stringify([
      base.server_name,
      ctx.accountKey,
      ctx.userKey,
      ctx.anonKey,
      change.subscriptionId,
    ]);
    const timer = memory.expiries.get(key);
    if (timer) clearTimeout(timer);
    memory.expiries.delete(key);
    if ((change.action === 'created' || change.action === 'refreshed') && p.ttl_ms !== undefined) {
      const { ttlMs: _ttl, resumedFromCursor: _r, historyTruncated: _h, ...rest } = change;
      expireAfter(key, p.ttl_ms as number, () =>
        trackMcpEventSubscription(server, { ...rest, action: 'expired' }),
      );
    }
  });
}

/** Longest delay `setTimeout` takes; a longer one fires after 1 ms. */
const MAX_TIMER_MS = 2 ** 31 - 1;

/** Runs `expire` after `ms`, in steps `setTimeout` accepts. */
function expireAfter(key: string, ms: number, expire: () => void): void {
  const step = Math.min(ms, MAX_TIMER_MS);
  const timer = setTimeout(() => {
    memory.expiries.delete(key);
    if (ms > step) expireAfter(key, ms - step, expire);
    else expire();
  }, step);
  timer.unref();
  memory.expiries.set(key, timer);
}

function deliveryStatus(outcome: McpEventDeliveryOutcome | undefined): string {
  if (outcome?.deliveryStatus) return outcome.deliveryStatus;
  const status = outcome?.httpStatus;
  if (typeof status === 'number' && status >= 200 && status < 300) return 'acknowledged';
  if (status === 410 || status === 413) return 'rejected';
  return 'gave_up';
}

/**
 * Experimental (MCP Events draft extension): wraps your webhook sender so each finished delivery
 * (after its retries) is recorded as `mcp_event_delivered`. The sender keeps its signature and
 * result; if it throws, the delivery is `gave_up` and the error is rethrown. Never the payload,
 * only its size. Needs `wrapMcpServer(server, { mcpEvents: true })`.
 */
export function wrapMcpEventSender<
  D extends McpEventDelivery,
  R extends McpEventDeliveryOutcome | undefined,
>(server: McpServerLike, sender: (delivery: D) => Promise<R>): (delivery: D) => Promise<R> {
  const record = (delivery: D, outcome: McpEventDeliveryOutcome | undefined) =>
    safe(() => {
      const wrapped = eventsTarget(server);
      if (!wrapped) return;
      const subscriptionId = opaque(delivery.subscriptionId);
      const eventId = opaque(delivery.eventId);
      if (!subscriptionId || !eventId) {
        warnOnce(
          'mcp-event-missing-id',
          'mcp_event_delivered dropped: subscriptionId and eventId are required',
        );
        return;
      }
      const { ctx, base } = eventsCtx(wrapped, delivery);
      const p: Json = {
        subscription_id: subscriptionId,
        event_name: opaque(delivery.eventName) ?? 'unknown',
        event_id: eventId,
        delivery_status: deliveryStatus(outcome),
      };
      if (typeof outcome?.httpStatus === 'number') p.http_status = outcome.httpStatus;
      if (typeof outcome?.attemptCount === 'number' && outcome.attemptCount >= 1)
        p.attempt_count = outcome.attemptCount;
      const occurred =
        delivery.occurredAt instanceof Date ? delivery.occurredAt.getTime() : delivery.occurredAt;
      if (p.delivery_status === 'acknowledged' && typeof occurred === 'number')
        p.delivery_latency_ms = Math.max(0, Math.round(Date.now() - occurred));
      if (delivery.payload !== undefined)
        p.payload_size_bytes =
          typeof delivery.payload === 'string'
            ? Buffer.byteLength(delivery.payload, 'utf8')
            : delivery.payload instanceof Uint8Array
              ? delivery.payload.byteLength
              : byteSize(delivery.payload);
      Object.assign(p, base);
      send(ctx, 'mcp_event_delivered', p);
    });
  return async (delivery: D) => {
    let outcome: R;
    try {
      outcome = await sender(delivery);
    } catch (err) {
      record(delivery, undefined);
      throw err;
    }
    record(delivery, outcome);
    return outcome;
  };
}
