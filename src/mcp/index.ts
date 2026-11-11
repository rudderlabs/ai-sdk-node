/**
 * MCP server integration: `@rudderstack/ai/mcp`.
 *
 * {@link wrapMcpServer} hooks the server's transport, so every MCP request and response passes
 * through it unchanged except for two opt-in additions: the `request_context` argument (added to
 * each tool's input schema and removed before the tool runs) and, when enabled, the
 * `request_capability` tool. It works with `McpServer` and the low-level `Server` of both SDK
 * lines: `@modelcontextprotocol/sdk` 1.x, which serves protocol revision 2025-06-18 (initialize,
 * sessions), and `@modelcontextprotocol/server` 2.x, which also serves 2026-07-28 (stateless,
 * client details in each request's `_meta`).
 *
 * Events: `mcp_client_seen`, `mcp_tool_called`, `mcp_elicitation_completed`, `mcp_resource_read`,
 * `mcp_prompt_used`, declared tool events, opt-in `mcp_capability_requested`, and the experimental
 * `mcp_event_subscription_changed` / `mcp_event_delivered`. Never tool arguments, results,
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
  META_CLIENT_CAPABILITIES,
  META_CLIENT_INFO,
  META_PROTOCOL_VERSION,
  MAX_TEXT_LENGTH,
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

/** Auth info plus the current tool call, passed as identify's second argument and to resolveClient. */
export interface McpIdentifyContext extends McpAuthInfo {
  /** The current tool's name; absent for other requests. */
  toolName?: string | undefined;
  /** A deep copy of the original tool arguments. These values are never copied into MCP events. */
  arguments?: Record<string, unknown> | undefined;
}

/** Client details returned by `resolveClient`. */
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

/** Options of the injected `request_capability` tool. */
export interface McpCapabilityRequestOptions {
  /** Known gaps the agent picks from, for example `bulk_export`; `other` is always added. */
  capabilities: readonly string[];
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
   * Send agent-written text: `call_reason` and `capability_detail`, masked and capped at
   * 200 characters. Defaults to `configure({ captureContent })`.
   */
  captureContent?: boolean | undefined;
  /** Adds the `request_capability` tool, recorded as `mcp_capability_requested`. Off by default. */
  capabilityRequests?: McpCapabilityRequestOptions | false | null | undefined;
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
  classifyToolError: WrapMcpServerOptions['classifyToolError'];
  rules: Map<string, ToolEventRule>;
  intents: string[] | undefined;
  userSentiment: boolean;
  requestContext: boolean;
  windowMs: number;
  captureContent: boolean | undefined;
  capabilities: string[] | undefined;
  mcpEvents: boolean;
}

/** Pending elicitations are forgotten after this long without an answer. */
const ELICITATION_TTL_MS = 3_600_000;

/** One wrapped server: its options, its low-level `Server`, its SDK line and its call state. */
interface Wrapped {
  options: Options;
  low: McpLowLevelServerLike & Json;
  high: Json;
  adapter: SdkAdapter;
  state: CallState;
  /** Fallback learned from a successful initialize response. */
  serverVersion?: string | undefined;
  /** Low-level tools learned from this instance's list responses only. */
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
  requestId: string;
  eventRequestId: string | undefined;
  /** `mcp_session_id`, else the caller's `interaction_id`; absent when the server minted it. */
  scope: string | undefined;
  /** Set while an async `identify` runs: the request's events wait for it. */
  ready?: Promise<void> | undefined;
  toolName?: string | undefined;
}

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
  if (name === CAPABILITY_TOOL) mem.nativeCapabilityTool = true;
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

/** What `identify` returned, with the auth info's defaults; strings capped like other wire IDs. */
function withDefaults(found: unknown, authInfo: McpAuthInfo | undefined): McpIdentity {
  const id: Json = {};
  if (isObject(found))
    for (const key of ID_FIELDS)
      if (found[key] !== undefined && found[key] !== null) id[key] = opaque(String(found[key]));
  const given: unknown = isObject(found) ? found.tokenScopes : undefined;
  const scopes: unknown = Array.isArray(given) ? given : authInfo?.scopes;
  return {
    ...(id as McpIdentity),
    oauthClientId: (id.oauthClientId as string | undefined) ?? opaque(authInfo?.clientId),
    tokenScopes: Array.isArray(scopes)
      ? names(scopes.filter((s): s is string => typeof s === 'string'))
      : undefined,
    authMethod: (id.authMethod as string | undefined) ?? (authInfo ? 'oauth' : 'none'),
  };
}

/** A request whose `identify` failed is sent anonymously. */
const anonymous = (authInfo: McpAuthInfo | undefined): McpIdentity => ({
  authMethod: authInfo ? 'oauth' : 'none',
});

/** A request's identity; a promise of it when `identify` is async, unless `syncOnly`. */
function identity(
  options: Options,
  authInfo: McpAuthInfo | undefined,
  syncOnly = false,
  ctx: McpIdentifyContext | undefined = authInfo,
): McpIdentity | Promise<McpIdentity> {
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

/** The identity used to remember a client; never use the emitted ai_system fallback. */
const rawId = (v: unknown): string => (typeof v === 'string' ? v : '');

function clientKey(id: McpIdentity): string | undefined {
  const oauthClient = opaque(id.oauthClientId);
  const user = opaque(id.userId) ?? opaque(id.anonymousId);
  return oauthClient || user
    ? JSON.stringify([rawId(id.accountId), oauthClient ?? '', user ?? ''])
    : undefined;
}

/** A scope never shares state across identified accounts or users. */
function identityKey(ctx: RequestCtx): string {
  return JSON.stringify([serverInfo(ctx.wrapped.low).name, ctx.accountKey, ctx.userKey]);
}

function scopeKey(ctx: RequestCtx): string {
  return JSON.stringify([identityKey(ctx), ctx.scope ?? '']);
}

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
  /** Client details from successful `initialize` (2025-06-18). */
  client: Json | undefined;
  capabilities: string[] | undefined;
  protocolVersion: string | undefined;
  private initializeSequence = 0;
  readonly kind: string | undefined;
  /** Requests from the client still awaiting their response, by JSON-RPC id. */
  readonly incoming = new BoundedMap<string, Pending>('mcp.incoming');
  /** `initialize` requests awaiting their response, with the details for `mcp_client_seen`. */
  readonly initializing = new BoundedMap<
    string,
    {
      identity: McpIdentity;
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
      identity: McpIdentity;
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
    return opaque(this.transport.sessionId) ?? this.wrapped.adapter.header(extra, 'mcp-session-id');
  }

  // ---- incoming --------------------------------------------------------------------------

  /** Handles one message from the client; returns the message the server should see, or null to swallow it. */
  incomingMessage(message: Json, extra: unknown): { message: Json; ctx?: RequestCtx } | null {
    if (typeof message.method === 'string' && 'id' in message) return this.request(message, extra);
    if (message.method === 'notifications/cancelled') this.cancelled(message.params);
    else if (!('method' in message) && 'id' in message) this.elicitationResponse(message);
    return { message };
  }

  private context(
    message: Json,
    extra: unknown,
    id: McpIdentity,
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
    let client = [initClient, metaClient, this.client].find(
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
    const join = joinIds(meta);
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
      opaque(meta[META_PROTOCOL_VERSION]) ??
        this.protocolVersion ??
        this.wrapped.adapter.header(extra, 'mcp-protocol-version'),
    );
    base.interaction_id = join.interactionId ?? mintId();
    put(base, 'trace_id', join.traceId);
    return {
      wrapped: this.wrapped,
      base,
      userId: opaque(id.userId),
      anonymousId: opaque(id.anonymousId),
      accountKey: rawId(id.accountId),
      userKey: rawId(id.userId),
      requestId: String(message.id),
      eventRequestId: eventRequestId(message.id),
      scope: sessionId
        ? `session:${sessionId}`
        : join.interactionId && `interaction:${join.interactionId}`,
    };
  }

  /** Apply the resolved request identity, then the last initialize's client as a final fallback. */
  private requestIdentity(ctx: RequestCtx, id: McpIdentity, useRemembered: boolean): void {
    put(ctx.base, 'oauth_client_id', id.oauthClientId);
    put(ctx.base, 'auth_method', opaque(id.authMethod));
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
    id: McpIdentity,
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

  private request(message: Json, extra: unknown): { message: Json; ctx?: RequestCtx } | null {
    const params: Json = isObject(message.params) ? message.params : {};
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
    const id: McpIdentity = found instanceof Promise ? {} : found;
    const ctx = this.context(message, extra, id, identifyCtx);
    // Client-seen keeps reporting only the existing sources, without the remembered fallback.
    const requestClient = {
      name: str(ctx.base.client_name),
      version: str(ctx.base.client_version),
    };
    if (!(found instanceof Promise)) this.requestIdentity(ctx, id, message.method !== 'initialize');
    if (found instanceof Promise)
      // Never rejects: the request's events go out (anonymously) whatever the identity was.
      ctx.ready = found
        .then((resolved) => {
          Object.assign(id, resolved);
          ctx.userId = opaque(resolved.userId);
          ctx.accountKey = rawId(resolved.accountId);
          ctx.userKey = rawId(resolved.userId);
          ctx.anonymousId = opaque(resolved.anonymousId);
          put(ctx.base, 'account_id', opaque(resolved.accountId));
          this.requestIdentity(ctx, resolved, message.method !== 'initialize');
        })
        .catch((err: unknown) => {
          reportError('internal', 'mcp', err);
        })
        .finally(() => {
          ctx.ready = undefined;
        });
    const method = message.method as string;
    const meta: Json = isObject(params._meta) ? params._meta : {};
    if (initialize) {
      const client = isObject(params.clientInfo) ? { ...params.clientInfo } : undefined;
      this.initializing.set(ctx.requestId, {
        identity: id,
        extra,
        ctx,
        client,
        capabilities: capabilityNames(params.capabilities),
        protocolVersion: opaque(params.protocolVersion),
        ...initialize,
      });
      return { message, ctx };
    }
    if (META_PROTOCOL_VERSION in meta || META_CLIENT_INFO in meta) {
      // 2026-07-28: no initialize; every request names its client.
      const client: Json = {
        ...(isObject(meta[META_CLIENT_INFO]) ? meta[META_CLIENT_INFO] : {}),
        ...requestClient,
      };
      const capabilities = capabilityNames(meta[META_CLIENT_CAPABILITIES]);
      this.seenPending.set(ctx.requestId, {
        ctx,
        identity: id,
        extra,
        client,
        ...(capabilities && { capabilities }),
      });
    }
    if (method === 'tools/list') this.listing.set(ctx.requestId, !params.cursor);
    if (method === 'resources/list' || method === 'resources/templates/list')
      this.resourceListing.add(ctx.requestId);
    if (method === 'tools/call') return this.toolCall(message, params, ctx);
    if (method === 'resources/read' || method === 'prompts/get') {
      const name =
        method === 'prompts/get'
          ? (opaque(params.name) ?? 'unknown')
          : this.resourceName(params.uri);
      this.incoming.set(ctx.requestId, { ctx, method, start: Date.now(), name, props: {} });
    }
    return { message, ctx };
  }

  private toolCall(
    message: Json,
    params: Json,
    ctx: RequestCtx,
  ): { message: Json; ctx?: RequestCtx } | null {
    const name = typeof params.name === 'string' ? params.name : 'unknown';
    const registry: unknown = this.wrapped.high._registeredTools;
    const registered = isObject(registry)
      ? Object.hasOwn(registry, name)
      : this.wrapped.listedTools.has(name);
    const inputSchema = registered
      ? isObject(registry)
        ? registeredToolSchema(this.wrapped.high, name)
        : this.wrapped.listedTools.get(name)
      : undefined;
    const toolName = registered ? name : 'unknown';
    ctx.toolName = toolName;
    learnToolSchema(this.wrapped, name);
    const mem = serverMemory(this.server.name);
    const options = this.options;
    if (name === CAPABILITY_TOOL && options.capabilities && !mem.nativeCapabilityTool) {
      // Answered here, so it succeeds.
      this.seenAnswered(ctx.requestId, true);
      this.capabilityRequested(message, params, ctx);
      return null;
    }
    let args: Json | undefined = isObject(params.arguments) ? params.arguments : undefined;
    const props: Json = {};
    let forwarded = message;
    if (options.requestContext && args && REQUEST_CONTEXT in args && !mem.nativeContext.has(name)) {
      const { [REQUEST_CONTEXT]: reported, ...rest } = args;
      args = rest;
      forwarded = { ...message, params: { ...params, arguments: rest } };
      Object.assign(props, this.reportedContext(reported));
    }
    if (args) props.argument_keys = registeredNames(Object.keys(args), inputSchema, true);
    props.progress_requested = isObject(params._meta) && params._meta.progressToken !== undefined;
    // A 2026-07-28 retry answers the server's questions: its elicitations, never a retry_count.
    const answering = isObject(params.inputResponses);
    // It continues the input_required leg (which sent no event) at that leg's position.
    const start = Date.now();
    const hash = argumentsHash(name, args);
    const count = () => {
      const continued = answering ? this.inputResponses(params, ctx, toolName) : undefined;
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
          const hashKey = `${key}\0${hash}`;
          const earlier = this.wrapped.state.argHashes.get(hashKey) ?? 0;
          props.retry_count = earlier;
          this.wrapped.state.argHashes.set(hashKey, earlier + 1);
        }
        this.wrapped.state.scopes.set(key, scope);
      }
    };
    if (ctx.ready) void ctx.ready.then(() => safe(count, 'mcp'));
    else count();
    this.incoming.set(ctx.requestId, {
      ctx,
      method: 'tools/call',
      start,
      name,
      toolName,
      registered,
      inputSchema,
      args,
      props,
    });
    return { message: forwarded, ctx };
  }

  private reportedContext(value: unknown): Json {
    const out: Json = {};
    if (!isObject(value)) return out;
    const { intents, userSentiment } = this.options;
    if (intents && typeof value.intent === 'string' && value.intent)
      out.intent = intents.includes(value.intent) ? value.intent : 'other';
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
    const capability =
      typeof args.capability === 'string' && known.includes(args.capability)
        ? args.capability
        : 'other';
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

  private resourceName(uri: unknown): string {
    const mem = serverMemory(this.server.name);
    if (typeof uri !== 'string') return 'unknown';
    for (const { template, matcher } of mem.templates) if (matcher.test(uri)) return template;
    return mem.resources.get(uri) ?? 'unknown';
  }

  private clientSeen(
    ctx: RequestCtx,
    id: McpIdentity,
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
    const key = [
      this.server.name,
      str(client.name),
      id.oauthClientId,
      ctx.userId ?? ctx.anonymousId,
      ctx.accountKey,
    ];
    const seenKey = JSON.stringify(key.map((v: unknown) => v ?? ''));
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

  private cancelled(params: unknown): void {
    if (!isObject(params)) return;
    const id = String(params.requestId);
    const pending = this.incoming.get(id);
    if (!pending) return;
    this.incoming.delete(id);
    const ms = Math.round(Date.now() - pending.start);
    this.finish(pending, { error_type: 'cancelled', time_to_cancel_ms: ms }, undefined, 'error');
  }

  /** The transport closed: requests it never answered were cancelled, where closing cancels. */
  closed(): void {
    if (!this.wrapped.adapter.closeCancels(this.transport)) return;
    for (const requestId of [...this.incoming.keys()]) this.cancelled({ requestId });
  }

  private elicitationResponse(message: Json): void {
    const id = String(message.id);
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
      const pending = memory.inputRequired.get(pendingKey);
      memory.inputRequired.delete(pendingKey);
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
    if (requestState) return JSON.stringify([identityKey(ctx), 'state', requestState, key]);
    const who =
      str(ctx.base.mcp_session_id) ??
      `${str(ctx.base.client_name) ?? ''}\0${ctx.userId ?? ctx.anonymousId ?? ''}`;
    return JSON.stringify([identityKey(ctx), who, toolName, key]);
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
      this.elicitations.set(String(message.id), {
        ctx,
        start: Date.now(),
        toolName: ctx?.toolName,
        requestId: ctx?.eventRequestId,
      });
    } else if (message.method === 'notifications/cancelled' && isObject(message.params)) {
      // The server gave up on its own elicitation request (timeout or abort).
      const id = String(message.params.requestId);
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
    const id = String(message.id);
    this.seenAnswered(id, isObject(message.result));
    const init = this.initializing.get(id);
    if (init) {
      this.initializing.delete(id);
      if (isObject(message.result)) {
        const result = message.result;
        const protocolVersion = opaque(result.protocolVersion) ?? init.protocolVersion;
        if (init.sequence > this.initializeSequence) {
          this.initializeSequence = init.sequence;
          this.client = init.client;
          this.capabilities = init.capabilities;
          this.protocolVersion = protocolVersion;
          if (!this.server.version && isObject(result.serverInfo))
            this.wrapped.serverVersion = opaque(result.serverInfo.version);
        }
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
    if (isObject(message.error)) {
      this.finish(
        pending,
        { error_type: errorTypeForCode(message.error.code) },
        undefined,
        'error',
      );
      return undefined;
    }
    const result: Json = isObject(message.result) ? message.result : {};
    if (pending.method === 'tools/call' && result.resultType === 'input_required') {
      this.inputRequired(pending, result);
      return undefined;
    }
    if (pending.method !== 'tools/call') {
      this.finish(pending, { result_size_bytes: byteSize(result) }, result, 'success');
      return undefined;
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
    return undefined;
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
          if ('request_id' in extra) put(custom, 'request_id', pending.ctx.eventRequestId);
          for (const key of ['argument_keys', 'invalid_arguments']) {
            if (Array.isArray(extra[key]))
              custom[key] = registeredNames(
                extra[key].map((value: unknown) => (typeof value === 'string' ? value : 'unknown')),
                pending.inputSchema,
              );
          }
          if ('client_title' in custom) {
            const title = clientLabel(custom.client_title);
            delete custom.client_title;
            put(custom, 'client_title', title);
          }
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

  /** Records the tools and adds `request_context` and `request_capability` to a `tools/list` page. */
  private toolsList(message: Json): Json | undefined {
    const result = message.result as Json;
    const mem = serverMemory(this.server.name);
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
    if (options.capabilities && !mem.nativeCapabilityTool && !str(result.nextCursor)) {
      tools.push(capabilityTool(options.capabilities, this.capture()));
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
      if (handled === null) return;
      const forwarded = handled?.message ?? message;
      if (handled?.ctx) requestStore.run(handled.ctx, () => inner(forwarded, extra));
      else inner(forwarded, extra);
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
  const caps = options.capabilityRequests;
  if (caps && !Array.isArray(caps.capabilities))
    throw new TypeError('capabilityRequests.capabilities must be an array of names');
  return {
    analytics: options.analytics,
    identify: options.identify,
    resolveClient: options.resolveClient,
    classifyToolError: options.classifyToolError,
    rules,
    intents: rcOptions.intents?.length ? closedList(rcOptions.intents) : undefined,
    userSentiment: rcOptions.userSentiment ?? true,
    requestContext: rc !== false,
    windowMs,
    captureContent: options.captureContent,
    capabilities: caps ? closedList(caps.capabilities) : undefined,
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
  ctx: Pick<RequestCtx, 'wrapped' | 'userId' | 'anonymousId' | 'accountKey' | 'userKey'>;
  base: Json;
} {
  const id = identity(wrapped.options, who.authInfo, true) as McpIdentity;
  const server = serverInfo(wrapped.low, wrapped.serverVersion);
  const base: Json = { server_name: server.name };
  put(base, 'server_version', server.version);
  put(base, 'account_id', opaque(who.accountId) ?? opaque(id.accountId));
  return {
    ctx: {
      wrapped,
      userId: opaque(who.userId) ?? opaque(id.userId),
      anonymousId: opaque(id.anonymousId),
      accountKey: rawId(who.accountId ?? id.accountId),
      userKey: rawId(who.userId ?? id.userId),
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
      p.argument_keys = registeredNames(Object.keys(change.arguments), undefined, true);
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
