import {
  observeTransportWrites,
  withWriteObservation,
  waitsForBatch,
  type DeliveredMessage,
} from './write-observer.js';
import { captureValue, type TopLevel } from '../core/capture-value.js';
import { stripBinary } from '../core/normalize.js';
import {
  liveGraph,
  serializes,
  withoutDeleted,
  type LiveGraph,
  type LiveNode,
} from '../core/rule-deletions.js';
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
 * `mcp_capability_requested`, and experimental `mcp_event_subscription_changed` / `mcp_event_delivered`. Never tool arguments (bar the opt-in
 * resolved tool name), results, resource contents, prompt text or elicitation answers.
 *
 * @packageDocumentation
 */
import {
  captureContentOf,
  resolveCapture,
  type CaptureContent,
  type ResolvedCapture,
} from '../core/capture.js';
import { AsyncLocalStorage } from 'node:async_hooks';
import { types } from 'node:util';
import { guardEventProperties } from '../core/content.js';
import { debug, debugError, reportError, safe, warnOnce } from '../core/debug.js';
import { emit, fitToolEventProperties } from '../core/emit.js';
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
  META_INTERACTION_ID,
  META_CLIENT_CAPABILITIES,
  META_CLIENT_INFO,
  META_PROTOCOL_VERSION,
  MAX_TEXT_LENGTH,
  cleanProtocolVersion,
  idKey,
  agentText,
  argumentsHash,
  byteSize,
  callerModel,
  capabilityNames,
  clientFromUserAgent,
  clientText,
  clientVersion,
  conversationSessionId,
  eventRequestId,
  inactivitySession,
  registeredNames,
  requestedFields,
  resolvedToolName,
  closedList,
  dropOlderThan,
  errorMessage,
  errorTypeForCode,
  invalidArguments,
  isObject,
  joinIds,
  mintId,
  names,
  opaque,
  resultSignals,
  sessionFrom,
  str,
  templateMatcher,
  trimWhiteSpace,
  type Json,
} from './util.js';
import {
  callState,
  ELICITATION_TTL_MS,
  inputNamesAllowed,
  memory,
  serverMemory,
  type CallState,
  type InputReservation,
  type Position,
  type QuestionWrite,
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
   * Names the tool a gateway or run tool dispatches to, sent as `resolved_tool_name` on
   * `mcp_tool_called`. Called for registered tools only, with the call's arguments as sent (without
   * injected `request_context` when enabled). Must be synchronous; throws are swallowed.
   */
  resolveToolName?:
    ((toolName: string, args: Record<string, unknown>) => string | undefined) | undefined;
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
   * Send agent-written text and failure text, masked and capped: `call_reason`,
   * `capability_detail` and `error_message` at 200 characters, `feedback_text` at 2,000 characters. Defaults to `configure({ captureContent })`.
   * Per kind with `{ callReason, feedbackText, errorMessage }`; unset keys follow `configure()`.
   */
  captureContent?: CaptureContent | undefined;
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
  'mcp_session_id_source',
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
  resolveToolName: WrapMcpServerOptions['resolveToolName'];
  rules: Map<string, ToolEventRule>;
  intents: string[] | undefined;
  userSentiment: boolean;
  requestContext: boolean;
  windowMs: number;
  captureContent: CaptureContent | undefined;
  capabilities: string[] | undefined;
  feedbackCapabilities: string[] | undefined;
  mcpEvents: boolean;
}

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
  /** Restore the incoming request's async context when its write settles elsewhere. */
  runInContext: (run: () => void) => void;
  /** `caller_model` of a `tools/call`, read before any app callback can change `_meta`. */
  callerModel?: Json;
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
  /** The derived `mcp_session_id`, the counters' scope when `scope` is absent. */
  derived?: string | undefined;
  /** Set while an async `identify` runs: the request's events wait for it. */
  ready?: Promise<void> | undefined;
  toolName?: string | undefined;
}

interface Pending {
  ctx: RequestCtx;
  method: string;
  start: number;
  completedAt?: number | undefined;
  name: string;
  args?: Json | undefined;
  props: Json;
  toolName?: string | undefined;
  registered?: boolean | undefined;
  inputSchema?: unknown;
  /** Set while the server's own list handler resolves a name; events wait for it. */
  gate?: Promise<unknown> | undefined;
}

interface InputQuestion {
  write: QuestionWrite;
  entries: Map<
    string,
    {
      coarseKey: string;
      reservation: InputReservation | undefined;
      requestedFields: string[] | undefined;
    }
  >;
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
        // auth_method and country are short labels, as in Python and Go.
        id[key] =
          key === 'authMethod' || key === 'country' ? opaque(text, MAX_LABEL_LENGTH) : opaque(text);
        if (
          key === 'userId' ||
          key === 'anonymousId' ||
          key === 'accountId' ||
          key === 'oauthClientId'
        )
          raw[key] = text;
      }
  // The token's client ID is the default only when identify leaves the field unset. Client state keeps it
  // under a blank override, as before; events and the inactivity key leave it out.
  const tokenClientId = raw.oauthClientId === undefined ? opaque(authInfo?.clientId) : undefined;
  if (!trimWhiteSpace(raw.oauthClientId ?? '') && typeof authInfo?.clientId === 'string')
    raw.oauthClientId = authInfo.clientId;
  const given: unknown = isObject(found) ? found.tokenScopes : undefined;
  const scopes: unknown = Array.isArray(given) ? given : authInfo?.scopes;
  return {
    ...(id as McpIdentity),
    raw,
    oauthClientId: (id.oauthClientId as string | undefined) ?? tokenClientId,
    tokenScopes: Array.isArray(scopes)
      ? names(
          scopes
            .filter((s): s is string => typeof s === 'string')
            .map((s) => trimWhiteSpace(s))
            .filter(Boolean),
        )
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
  // Read the result inside the guard too: a throwing getter on it is an identify failure.
  const resolve = (result: unknown): Resolved => {
    try {
      return withDefaults(result, authInfo);
    } catch (err) {
      reportError('user_callback', 'mcp.identify', err);
      return anonymous(authInfo);
    }
  };
  let found: unknown;
  try {
    found = options.identify(authInfo, ctx);
  } catch (err) {
    reportError('user_callback', 'mcp.identify', err);
    return anonymous(authInfo);
  }
  if (!isThenable(found)) return resolve(found);
  if (syncOnly) {
    Promise.resolve(found).catch(() => undefined);
    debug('mcp events: async identify() is not awaited here; pass userId and accountId');
    return withDefaults(undefined, authInfo);
  }
  return Promise.resolve(found).then(
    (resolved) => resolve(resolved),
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
  return trimWhiteSpace(oauth) || id.userId || id.anonymousId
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

/** The counters' key parts: the raw session or interaction scope, else the derived session; none without either. */
function counterParts(ctx: RequestCtx): string[] | undefined {
  const scope = ctx.scope ?? (ctx.derived && `derived:${ctx.derived}`);
  return scope ? [...scopeParts(ctx).slice(0, -1), scope] : undefined;
}

const isThenable = (v: unknown): v is PromiseLike<unknown> =>
  typeof v === 'object' && v !== null && typeof (v as Json).then === 'function';

function put(target: Json, key: string, value: unknown): void {
  if (value !== undefined && value !== null && value !== '') target[key] = value;
}

/** A client source's name and version under the client metadata rules; either may be absent. */
const checkedClient = (info: unknown): McpClientInfo => ({
  name: clientText((info as Json | null | undefined)?.name),
  version: clientVersion((info as Json | null | undefined)?.version),
});

/** The `mcp_tool_called` property name for a request method's subject. */
const EVENT_OF: Record<string, [event: string, nameKey: string]> = {
  'tools/call': ['mcp_tool_called', 'tool_name'],
  'resources/read': ['mcp_resource_read', 'resource_name'],
  'prompts/get': ['mcp_prompt_used', 'prompt_name'],
};

interface WriteObserver extends DeliveredMessage {
  settle: ((written: boolean) => void) | undefined;
  claimed?: boolean;
}

function completionProperty(value: object, key: string): PropertyDescriptor | undefined {
  return safe(() => Object.getOwnPropertyDescriptor(value, key), 'mcp');
}

function completionPlain(value: object): boolean {
  if (types.isProxy(value)) return false;
  const prototype = Object.getPrototypeOf(value) as object | null;
  return prototype === null || prototype === Object.prototype;
}

function completionEligible(message: Json, method: string): boolean | undefined {
  if (!completionPlain(message)) return undefined;
  const error = completionProperty(message, 'error');
  if (error && !('value' in error)) return undefined;
  if (isObject(error?.value)) return completionPlain(error.value) ? true : undefined;
  if (method !== 'tools/call') return false;
  const result = completionProperty(message, 'result');
  if (result && !('value' in result)) return undefined;
  if (!result || !isObject(result.value)) return false;
  if (!completionPlain(result.value)) return undefined;
  const isError = completionProperty(result.value, 'isError');
  if (isError && !('value' in isError)) return undefined;
  return isError?.value === true;
}

/**
 * The fields a result's status signals and error text read (`content[].type` and `text`,
 * `structuredContent`'s cursors, `nextCursor`, an error's `message`), taken from the whole value
 * as the capture copy has them: after the same serializers, each property read once.
 */
function topLevel(top: TopLevel, captured: unknown): Json {
  const text = (value: unknown, key: string): unknown => stripBinary(top.view(value, key));
  const root = top.view(captured, '');
  if (root === null || typeof root !== 'object' || Array.isArray(root)) return {};
  const shown: Json = {};
  const blocks: unknown[] = [];
  const message = top.read(root, 'message');
  if (message !== undefined) shown.message = text(message, 'message');
  let content = top.view(top.read(root, 'content'), 'content');
  if (content instanceof Set) content = Array.from(content);
  if (Array.isArray(content)) {
    shown.content = blocks;
    for (let i = 0; i < content.length; i++) {
      const block = top.view(top.read(content, i), String(i));
      if (block === null || typeof block !== 'object' || Array.isArray(block)) {
        blocks.push(block === null || typeof block !== 'object' ? undefined : []);
        continue;
      }
      const entry: Json = {};
      for (const key of ['type', 'text']) {
        const field = top.read(block, key);
        if (field !== undefined) entry[key] = text(field, key);
      }
      blocks.push(entry);
    }
  }
  const structured = top.view(top.read(root, 'structuredContent'), 'structuredContent');
  if (structured !== undefined) {
    if (structured !== null && typeof structured === 'object' && !Array.isArray(structured)) {
      const cursors: Json = {};
      for (const key of ['nextCursor', 'next_cursor']) {
        const field = top.read(structured, key);
        if (field !== undefined) cursors[key] = text(field, key);
      }
      shown.structuredContent = cursors;
    } else shown.structuredContent = structured;
  }
  const cursor = top.read(root, 'nextCursor');
  if (cursor !== undefined) shown.nextCursor = text(cursor, 'nextCursor');
  return shown;
}

type Resolve = (value: unknown) => unknown;
interface RuleDelivery {
  result: unknown;
  serialized: boolean | undefined;
  top: TopLevel;
  alias: (value: object, delivered: unknown, isCaptured?: boolean) => void;
}
type DeclaredBuilder = (resolve: Resolve, delivery?: RuleDelivery) => () => void;

type Placement = Map<object, { delivered: unknown; had: LiveNode['edges'] | null } | null>;

/**
 * Pairs the handler's result at the write with what the client
 * received: objects by key, arrays by index when the delivered array has the same length. A value
 * with a serializer pairs with whatever was written in its place; what it holds has no counterpart.
 * A value reached both ways is paired.
 */
function place(
  handler: LiveGraph,
  before: LiveGraph,
  roots: ReadonlyArray<readonly [object, unknown]>,
): Placement {
  const placed: Placement = new Map();
  // A delivered value read without app code: an in-memory transport hands over live objects.
  const own = (delivered: object, key: PropertyKey): unknown => {
    const descriptor = Object.getOwnPropertyDescriptor(delivered, key);
    return descriptor && 'value' in descriptor ? descriptor.value : undefined;
  };
  const todo: Array<[node: LiveNode, delivered: unknown, has: boolean]> = [];
  for (const [root, delivered] of roots) {
    const node = handler.nodes.get(root);
    if (node) todo.push([node, delivered, true]);
  }
  // The list grows as it is read.
  for (const [node, delivered, has] of todo) {
    const previous = placed.get(node.live);
    if (previous || (!has && previous === null)) continue;
    const array = Array.isArray(node.live);
    const container =
      delivered !== null && typeof delivered === 'object' && !types.isProxy(delivered)
        ? delivered
        : undefined;
    const dumps = container !== undefined && serializes(container);
    const counterpart =
      container !== undefined && Array.isArray(container) === array ? container : undefined;
    const matched = has && (node.opaque === true || dumps || counterpart !== undefined);
    if (!matched) {
      if (previous === null) continue;
      placed.set(node.live, null);
    } else {
      const original = before.nodes.get(node.live) ?? node;
      placed.set(node.live, { delivered, had: original.opaque || dumps ? null : original.edges });
    }
    // A shortened or lengthened list has no item the handler's can be told to be.
    const lined =
      matched &&
      !node.opaque &&
      !dumps &&
      counterpart &&
      (!array || (counterpart as unknown[]).length === node.length);
    for (const [key, kid] of node.edges ?? []) {
      if (kid) {
        const child =
          lined && (!array || typeof key === 'number') ? own(counterpart, key) : undefined;
        todo.push([kid, child, child !== undefined]);
      }
    }
  }
  for (const live of before.nodes.keys()) if (!placed.has(live)) placed.set(live, null);
  return placed;
}

/** Finds the rule values that reach a withheld handler value, visiting shared nodes once. */
function reachingWithheld(
  properties: Iterable<LiveNode | undefined>,
  placed: Placement,
): Set<LiveNode> {
  const todo = new Set(properties);
  const parents = new Map<LiveNode, LiveNode[]>();
  const withheld = new Set<LiveNode>();
  for (const node of todo) {
    if (!node) continue;
    const pair = placed.get(node.live);
    if (pair === null) withheld.add(node);
    if (pair !== undefined || node.opaque) continue;
    for (const child of node.edges?.values() ?? []) {
      if (!child) continue;
      todo.add(child);
      let known = parents.get(child);
      if (!known) parents.set(child, (known = []));
      known.push(node);
    }
  }
  for (const node of withheld) for (const parent of parents.get(node) ?? []) withheld.add(parent);
  return withheld;
}

function completionCopy(message: Json, rpc = false): Json | undefined {
  return safe(() => {
    const seen = new Map<object, unknown>();
    let exotic = false;
    const copy = (value: unknown, only?: readonly PropertyKey[]): unknown => {
      if (typeof value === 'bigint') exotic = true;
      // Functions are walked too: JSON.stringify calls a function's toJSON.
      if ((typeof value !== 'object' || value === null) && typeof value !== 'function')
        return value;
      if (types.isProxy(value) || types.isBoxedPrimitive(value)) {
        exotic = true;
        return undefined;
      }
      if (seen.has(value)) return seen.get(value);
      for (
        let proto: object | null = value;
        proto;
        proto = Object.getPrototypeOf(proto) as object | null
      ) {
        if (types.isProxy(proto)) {
          exotic = true;
          return undefined;
        }
        const json = Object.getOwnPropertyDescriptor(proto, 'toJSON');
        if (json && (!('value' in json) || typeof json.value === 'function')) {
          exotic = true;
          return undefined;
        }
      }
      const array = Array.isArray(value);
      const out: Json = array ? [] : {};
      seen.set(value, typeof value === 'function' ? undefined : out);
      for (const key of Reflect.ownKeys(value)) {
        if (only && !only.includes(key)) continue;
        const descriptor = Object.getOwnPropertyDescriptor(value, key);
        if (!descriptor) continue;
        if (!('value' in descriptor)) {
          exotic = true;
          return undefined;
        }
        // A JSON-RPC error's data is never read.
        const field = copy(
          descriptor.value,
          rpc && value === message && key === 'error' ? ['code', 'message'] : undefined,
        );
        if (exotic) return undefined;
        if (typeof descriptor.value === 'function') continue;
        if (array && key === 'length') out.length = field;
        else
          Object.defineProperty(out, key, {
            value: field,
            enumerable: descriptor.enumerable ?? false,
            writable: true,
            configurable: true,
          });
      }
      return typeof value === 'function' ? undefined : out;
    };
    const result = copy(message) as Json;
    return exotic ? undefined : result;
  }, 'mcp');
}

function observeWrite(
  observer: WriteObserver,
  promise: unknown,
  transport: McpTransportLike,
): void {
  void Promise.resolve(promise).then(
    async () => {
      if (!observer.message && waitsForBatch(transport, observer.id)) await observer.delivery;
      if (observer.ready) await observer.ready;
      safe(() => observer.settle?.(true), 'mcp');
    },
    () => safe(() => observer.settle?.(false), 'mcp'),
  );
}

/** Per-connection hook: reads every message, emits events, adds the injected schema and tool. */
class Connection {
  private writeClosed = false;
  /** Client details from successful `initialize` (2025-06-18), and who sent them. */
  client: Json | undefined;
  clientOwner: string | undefined;
  protocolVersion: string | undefined;
  private initializeSequence = 0;
  readonly kind: string | undefined;
  /** Requests from the client still awaiting their response, by JSON-RPC id. */
  readonly incoming = new BoundedMap<string, Pending>('mcp.incoming');
  // A list per message: an app may send one response object for two requests.
  private readonly writes = new Map<Json, WriteObserver[]>();
  readonly observations = new Map<unknown, WriteObserver>();
  /** Requests whose failed response is still being written: their later events wait for it. */
  private readonly held = new WeakMap<RequestCtx, Promise<void>>();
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
  /** Only successful requests report clients; a rejected revision probe precedes initialize. */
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
      requestedFields: string[] | undefined;
      write: QuestionWrite | undefined;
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

  /** The `mcp_session_id` to send: an issued ID, else a client header only when ID-shaped. */
  session(extra: unknown): ReturnType<typeof sessionFrom> {
    return sessionFrom(
      this.transport.sessionId,
      this.wrapped.adapter.header(extra, 'mcp-session-id'),
    );
  }

  /**
   * A request with no session (no issued ID, no non-blank header) gets one from the client's
   * conversation ID, else per client and identity by inactivity; run once identity and client are resolved.
   */
  private deriveSession(
    ctx: RequestCtx,
    id: Resolved,
    extra: unknown,
    meta: Json,
    receivedAt: number,
  ): void {
    if (ctx.base.mcp_session_id !== undefined) return;
    if (trimWhiteSpace(this.wrapped.adapter.header(extra, 'mcp-session-id') ?? '')) return;
    const conversation = conversationSessionId(ctx.base.client_name, meta);
    // A blank value (empty or only White_Space) is absent; a present one keeps its raw text.
    const [account, rawUser, rawAnon, rawOauth] = rawIdentity(id);
    const present = (v: string): string => (trimWhiteSpace(v) ? v : '');
    const [user, anon] = [present(rawUser), present(rawAnon)];
    const oauth = id.oauthClientId === undefined ? '' : rawOauth;
    let derived = conversation;
    if (!derived) {
      if (!user && !anon && !oauth) return;
      derived = inactivitySession(
        this.wrapped.state.inactivity,
        JSON.stringify([
          this.server.name,
          str(ctx.base.client_name) ?? '',
          oauth,
          user === '' ? anon : user,
          account,
        ]),
        receivedAt,
      );
    }
    // The derived session's counters pick the caller the same way.
    if (ctx.scope === undefined) {
      ctx.userKey = user;
      ctx.anonKey = user ? '' : anon;
    }
    ctx.base.mcp_session_id = derived;
    ctx.base.mcp_session_id_source = conversation ? 'client_conversation' : 'inactivity';
    ctx.derived = derived;
  }

  /** The session id as received, for in-process state keys (a header is never sent unless ID-shaped). */
  rawSessionId(extra: unknown): string | undefined {
    return (
      (typeof this.transport.sessionId === 'string' && opaque(this.transport.sessionId)
        ? this.transport.sessionId
        : undefined) ?? this.wrapped.adapter.header(extra, 'mcp-session-id')
    );
  }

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
    // A source whose name and version both fail the client metadata rules is skipped.
    let client: McpClientInfo | undefined;
    for (const info of [initClient, metaClient, connectionClient]) {
      client = checkedClient(info);
      if (client.name ?? client.version) break;
    }
    if (!client?.name && !client?.version && this.options.resolveClient) {
      try {
        const found = this.options.resolveClient(identifyCtx);
        // Read both inside the guard: a throwing getter falls through to the later sources.
        client = checkedClient(found);
      } catch (err) {
        reportError('user_callback', 'mcp.resolveClient', err);
      }
    }
    const session = this.session(extra);
    const rawSession = this.rawSessionId(extra);
    const join = joinIds(meta);
    const rawInteraction: unknown = meta[META_INTERACTION_ID];
    const base: Json = {};
    put(base, 'mcp_session_id', session?.id);
    put(base, 'mcp_session_id_source', session?.source);
    put(base, 'server_name', this.server.name);
    put(base, 'server_version', this.server.version);
    put(base, 'account_id', id.accountId);
    put(base, 'client_name', client?.name);
    put(base, 'client_version', client?.version);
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
      runInContext: AsyncLocalStorage.snapshot(),
      base,
      userId: id.userId,
      anonymousId: id.anonymousId,
      accountKey: id.raw?.accountId ?? '',
      userKey: id.raw?.userId ?? '',
      anonKey: id.raw?.userId ? '' : (id.raw?.anonymousId ?? ''),
      requestId: idKey(message.id),
      eventRequestId: eventRequestId(message.id),
      scope: opaque(rawSession)
        ? `session:${rawSession}`
        : join.interactionId && `interaction:${String(rawInteraction)}`,
    };
  }

  /** Apply the resolved request identity, then the last initialize's client. */
  private requestIdentity(ctx: RequestCtx, id: Resolved, useRemembered: boolean): void {
    put(ctx.base, 'oauth_client_id', id.oauthClientId);
    put(ctx.base, 'auth_method', id.authMethod);
    if (
      !str(ctx.base.client_name) &&
      !str(ctx.base.client_version) &&
      this.clientOwner === ownerKey(id)
    ) {
      const client = checkedClient(this.client);
      put(ctx.base, 'client_name', client.name);
      put(ctx.base, 'client_version', client.version);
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
    const { name, version } = checkedClient(client);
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
    const receivedAt = Date.now();
    const params: Json = isObject(message.params) ? message.params : {};
    const meta: Json = isObject(params._meta) ? params._meta : {};
    const caller = message.method === 'tools/call' ? callerModel(meta) : undefined;
    const retryCapture =
      message.method === 'tools/call' && isObject(params.inputResponses) && this.capture().fallback;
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
    if (caller) ctx.callerModel = caller;
    // Client-seen includes resolver details, but never the remembered client alone.
    const requestClient: Json = {
      ...(isObject(meta[META_CLIENT_INFO]) ? meta[META_CLIENT_INFO] : {}),
      name: str(ctx.base.client_name),
      version: str(ctx.base.client_version),
    };
    const resolveRequestClient = (resolved: Resolved): void => {
      // A sync identify reads the connection's client in context(); an async one once its owner is known.
      if (!requestClient.name && !requestClient.version && this.clientOwner === ownerKey(resolved))
        ({ name: requestClient.name, version: requestClient.version } = checkedClient(this.client));
      this.requestIdentity(ctx, resolved, message.method !== 'initialize');
      if (str(ctx.base.client_name) || str(ctx.base.client_version)) return;
      let name: string | undefined;
      let version: string | undefined;
      if (this.options.clientInfoFallback)
        try {
          const found = this.options.clientInfoFallback(identifyCtx);
          if (isThenable(found)) {
            Promise.resolve(found).catch(() => undefined);
            return;
          }
          // Read both before assigning: any throwing getter falls through to the User-Agent.
          ({ name, version } = checkedClient(found));
        } catch (err) {
          reportError('user_callback', 'mcp.clientInfoFallback', err);
        }
      if (!name && !version)
        ({ name, version } = checkedClient(
          clientFromUserAgent(this.wrapped.adapter.header(extra, 'user-agent')),
        ));
      requestClient.name = name;
      requestClient.version = version;
      put(ctx.base, 'client_name', requestClient.name);
      put(ctx.base, 'client_version', requestClient.version);
    };
    if (!(found instanceof Promise)) {
      resolveRequestClient(id);
      this.deriveSession(ctx, id, extra, meta, receivedAt);
    }
    if (found instanceof Promise)
      // Never rejects: the request's events go out (anonymously) whatever the identity was.
      ctx.ready = found
        .then((resolved) => {
          Object.assign(id, resolved);
          ctx.userId = resolved.userId;
          ctx.accountKey = resolved.raw?.accountId ?? '';
          ctx.userKey = resolved.raw?.userId ?? '';
          ctx.anonKey = resolved.raw?.userId ? '' : (resolved.raw?.anonymousId ?? '');
          ctx.anonymousId = resolved.anonymousId;
          put(ctx.base, 'account_id', resolved.accountId);
          resolveRequestClient(resolved);
          this.deriveSession(ctx, id, extra, meta, receivedAt);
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
    if (method === 'tools/call') return this.toolCall(message, params, ctx, extra, retryCapture);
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
    retryCapture: boolean,
  ): { message: Json; ctx?: RequestCtx } | null {
    const name = typeof params.name === 'string' ? params.name : 'unknown';
    const registry: unknown = this.wrapped.high._registeredTools;
    const registered = isObject(registry) && Object.hasOwn(registry, name);
    const inputSchema = registered ? registeredToolSchema(this.wrapped.high, name) : undefined;
    const toolName = registered ? name : 'unknown';
    ctx.toolName = toolName;
    learnToolSchema(this.wrapped, name);
    const mem = serverMemory(this.server.name);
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
    if (options.requestContext && args && REQUEST_CONTEXT in args && !mem.nativeContext.has(name)) {
      const { [REQUEST_CONTEXT]: reported, ...rest } = args;
      args = rest;
      forwarded = { ...message, params: { ...params, arguments: rest } };
      Object.assign(props, this.reportedContext(reported));
    }
    props.progress_requested = isObject(params._meta) && params._meta.progressToken !== undefined;
    Object.assign(props, ctx.callerModel);
    // A 2026-07-28 retry answers the server's questions: its elicitations, never a retry_count.
    const answering = isObject(params.inputResponses);
    // It continues the input_required leg (which sent no event) at that leg's position.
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
    const count = () => {
      const continued = answering
        ? this.inputResponses(params, ctx, pending.toolName ?? 'unknown', retryCapture)
        : undefined;
      const parts = counterParts(ctx);
      if (parts) {
        const key = JSON.stringify(parts);
        const entry: Scope = this.wrapped.state.scopes.get(key) ?? { calls: 0, last: undefined };
        if (continued?.counterKey === key) {
          props.call_index = continued.callIndex;
          put(props, 'ms_since_previous_call', continued.msSincePreviousCall);
        } else {
          props.call_index = entry.calls++;
          if (entry.last !== undefined)
            props.ms_since_previous_call = Math.max(0, start - entry.last);
        }
        entry.last = Math.max(entry.last ?? start, start);
        // A late answer in a new scope takes the next position there, without counting as a retry.
        if (!answering) {
          const hashKey = JSON.stringify([...parts, hash]);
          const earlier = this.wrapped.state.argHashes.get(hashKey) ?? 0;
          props.retry_count = earlier;
          this.wrapped.state.argHashes.set(hashKey, earlier + 1);
        }
        this.wrapped.state.scopes.set(key, entry);
      }
    };
    // Copied now: a low-level server's tool may run, and change its arguments, before listing resolves.
    // A call without a name can match a tool registered as `unknown`; it names nothing to resolve.
    const resolveArgs =
      options.resolveToolName && typeof params.name === 'string'
        ? structuredClone(args ?? {})
        : undefined;
    const resolve = () => {
      if (!options.resolveToolName || !resolveArgs) return;
      try {
        const resolved: unknown = options.resolveToolName(name, resolveArgs);
        // Not awaited: a promise sends nothing, and its rejection must not go unhandled.
        if (isThenable(resolved))
          Promise.resolve(resolved).catch((err: unknown) => {
            reportError('user_callback', 'mcp.resolveToolName', err);
          });
        else put(props, 'resolved_tool_name', resolvedToolName(resolved));
      } catch (err) {
        reportError('user_callback', 'mcp.resolveToolName', err);
      }
    };
    const waits: Array<Promise<unknown>> = [];
    if (isObject(registry)) {
      argumentKeys();
      if (registered) resolve();
    } else {
      // A low-level server has no registry: ask its own tools/list handler, now, never a past listing.
      waits.push(
        this.listed('tools', name, extra, params._meta).then((found) => {
          if (found) {
            pending.registered = true;
            pending.toolName = name;
            ctx.toolName = name;
            pending.inputSchema = isObject(found.inputSchema) ? found.inputSchema : {};
            resolve();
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

  /** Whether the server itself registers `request_capability`, from this instance only. */
  private nativeCapabilityTool(name = CAPABILITY_TOOL): boolean {
    const registry: unknown = this.wrapped.high._registeredTools;
    return isObject(registry) ? Object.hasOwn(registry, name) : this.wrapped.listedTools.has(name);
  }

  /** Use the server's current list handler and all pages; failures report unknown. */
  private async listed(
    kind: 'tools' | 'prompts',
    name: string,
    extra: unknown,
    meta: unknown,
  ): Promise<Json | undefined> {
    try {
      const method = `${kind}/list`;
      const handlers: unknown = this.wrapped.low._requestHandlers;
      const handler: unknown = handlers instanceof Map ? handlers.get(method) : undefined;
      if (typeof handler !== 'function') return undefined;
      const { progressToken: _ignored, ...cleanMeta } = isObject(meta) ? meta : ({} as Json);
      const signal = new AbortController().signal;
      const authInfo = (extra as { authInfo?: McpAuthInfo } | undefined)?.authInfo;
      const unavailable = () => Promise.reject(new Error('unavailable while resolving names'));
      const context = {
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
      let cursor: string | undefined;
      for (let page = 0; page < MAX_LIST_PAGES; page++) {
        const params: Json = {};
        if (cursor) params.cursor = cursor;
        if (Object.keys(cleanMeta).length) params._meta = cleanMeta;
        const result: unknown = await (handler as (...a: unknown[]) => unknown)(
          { jsonrpc: '2.0', id: 0, method, params },
          context,
        );
        const items: unknown = isObject(result) ? result[kind] : undefined;
        const found = Array.isArray(items)
          ? items.find((item): item is Json => isObject(item) && item.name === name)
          : undefined;
        if (found) return found;
        cursor = isObject(result) ? str(result.nextCursor) : undefined;
        if (!cursor) return undefined;
      }
    } catch (err) {
      debugError('mcp name lookup failed; reported as unknown', err);
    }
    return undefined;
  }

  /** Runs `run` once a name lookup (and an async identify) has settled. */
  private afterGate(pending: Pending, run: () => void): void {
    // The snapshot predates requestStore.run(): reinstall the request so callbacks keep its identity.
    const complete = () => pending.ctx.runInContext(() => requestStore.run(pending.ctx, run));
    if (pending.gate) void pending.gate.then(() => safe(complete, 'mcp'));
    else complete();
  }

  /** Chain events behind held writes in arrival order. */
  private afterHeld(ctx: RequestCtx | undefined, run: () => void): void {
    const held = ctx && this.held.get(ctx);
    if (!ctx || !held) return run();
    this.held.set(
      ctx,
      held.then(() => safe(run, 'mcp')),
    );
  }

  private reportedContext(value: unknown): Json {
    const out: Json = {};
    if (!isObject(value)) return out;
    const { intents, userSentiment } = this.options;
    const intent = typeof value.intent === 'string' ? trimWhiteSpace(value.intent) : '';
    if (intents && intent) out.intent = intents.includes(intent) ? intent : 'other';
    const sentiment = str(value.user_sentiment);
    if (userSentiment && sentiment && SENTIMENTS.includes(sentiment))
      out.user_sentiment = sentiment;
    if (this.capture().callReason && typeof value.call_reason === 'string') {
      const reason = agentText(value.call_reason, MAX_TEXT_LENGTH);
      if (reason) out.call_reason = reason;
    }
    return out;
  }

  /** Read on every request, so a later `configure()` applies. */
  private capture(): ResolvedCapture {
    return resolveCapture([state.config.captureContent, this.options.captureContent]);
  }

  private capabilityRequested(message: Json, params: Json, ctx: RequestCtx): void {
    const args: Json = isObject(params.arguments) ? params.arguments : {};
    const known = this.options.capabilities ?? [];
    const submitted = typeof args.capability === 'string' ? trimWhiteSpace(args.capability) : '';
    const capability = known.includes(submitted) ? submitted : 'other';
    const props: Json = { ...ctx.base, capability };
    if (capability === 'other' && this.capture().feedbackText && typeof args.detail === 'string') {
      const detail = agentText(args.detail, MAX_TEXT_LENGTH);
      if (detail) props.capability_detail = detail;
    }
    send(ctx, 'mcp_capability_requested', props);
    const text = 'Recorded for the server owner. No tool here can do this yet; tell the user.';
    const result: Json = { content: [{ type: 'text', text }] };
    // A 2026-07-28 client rejects a result that does not name its type.
    if (isObject(params._meta) && META_PROTOCOL_VERSION in params._meta)
      result.resultType = 'complete';
    void this.send({ jsonrpc: '2.0', id: message.id as unknown, result }).catch((err: unknown) =>
      debugError('mcp request_capability response failed', err),
    );
  }

  private async feedbackSubmitted(
    message: Json,
    params: Json,
    ctx: RequestCtx,
    extra: unknown,
  ): Promise<void> {
    const capture = this.capture().feedbackText;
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
        const submitted = trimWhiteSpace(args.capability as string);
        props.capability = this.options.feedbackCapabilities?.includes(submitted)
          ? submitted
          : 'other';
      }
      if (capture) {
        const feedback = agentText(args.feedback as string, MAX_FEEDBACK_LENGTH);
        if (feedback) props.feedback_text = feedback;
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
      debugError('mcp submit_feedback response failed', err);
    }
  }

  private resourceName(uri: unknown): string {
    const mem = serverMemory(this.server.name);
    if (typeof uri !== 'string') return 'unknown';
    for (const { template, matcher } of mem.templates)
      if (matcher.test(uri)) return opaque(template) ?? 'unknown';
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
    // A transport can issue its ID while answering initialize: read it now, over the derived one.
    const session = this.session(extra);
    put(p, 'mcp_session_id', session?.id ?? ctx.base.mcp_session_id);
    put(p, 'mcp_session_id_source', session?.source ?? ctx.base.mcp_session_id_source);
    p.server_name = this.server.name;
    put(p, 'server_version', this.server.version);
    put(p, 'client_name', str(client.name));
    put(p, 'client_title', clientText(client.title));
    put(p, 'client_version', str(client.version));
    if (capabilities) p.client_capabilities = capabilities;
    put(p, 'protocol_version', ctx.base.protocol_version);
    put(p, 'transport', this.kind);
    put(p, 'auth_method', id.authMethod);
    put(p, 'oauth_client_id', id.oauthClientId);
    if (id.tokenScopes) p.token_scopes = id.tokenScopes;
    put(p, 'country', id.country);
    put(p, 'account_id', id.accountId);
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
    if (isObject(params)) this.cancelledKey(idKey(params.requestId));
  }

  private cancelledKey(id: string): void {
    const pending = this.incoming.get(id);
    if (!pending) return;
    this.incoming.delete(id);
    const ms = Math.round(Date.now() - pending.start);
    this.afterGate(pending, () =>
      this.finish(pending, { error_type: 'cancelled', time_to_cancel_ms: ms }, undefined, 'error'),
    );
  }

  /** The transport closed: requests it never answered were cancelled, where closing cancels. */
  closed(): void {
    this.writeClosed = true;
    // Observe sends that resolve during terminal close before failing the rest.
    const writes = [...this.writes.values()].flat();
    setImmediate(() => {
      for (const observer of writes) safe(() => observer.settle?.(false), 'mcp');
    });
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
    const durationMs = Date.now() - pending.start;
    const requestedFields = this.capture().fallback ? pending.requestedFields : undefined;
    this.afterHeld(pending.ctx, () =>
      elicitationCompleted(pending.ctx, this.wrapped, {
        action: action ?? 'cancel',
        errorType: error ?? (action ? undefined : 'invalid_request'),
        durationMs,
        toolName: pending.toolName,
        requestId: pending.requestId,
        requestedFields,
        write: pending.write,
      }),
    );
  }

  /**
   * Elicitations a 2026-07-28 retry answers with `inputResponses`. Returns the position of the
   * `input_required` leg it continues, when known.
   */
  private inputResponses(
    params: Json,
    ctx: RequestCtx,
    toolName: string,
    retryCapture: boolean,
  ): Position | undefined {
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
        requestedFields: retryCapture ? pending?.requestedFields : undefined,
        inputServerName: this.server.name,
        write: pending?.write,
      });
    }
    return position;
  }

  private inputKey(
    ctx: RequestCtx,
    toolName: string,
    key: string,
    requestState: string | undefined,
    withIdentity = true,
  ): string {
    return JSON.stringify([
      ...(withIdentity ? scopeParts(ctx) : [this.server.name, ctx.scope ?? '']),
      ...(requestState ? ['state', requestState] : ['tool', toolName]),
      key,
    ]);
  }

  /** Handles one message to the client; returns the message to send instead, if changed. */
  outgoingMessage(message: Json, mayObserve: () => boolean): Json | undefined {
    if ('id' in message && !('method' in message)) return this.response(message, mayObserve);
    if (message.method === 'elicitation/create' && 'id' in message) {
      const ctx = requestStore.getStore();
      const flag = elicitStore.getStore();
      if (flag) flag.sent = true;
      dropOlderThan(this.elicitations, ELICITATION_TTL_MS, Date.now());
      const fields = this.capture().fallback ? requestedFields(message) : undefined;
      const write: QuestionWrite | undefined = fields && Promise.withResolvers<boolean>();
      this.elicitations.set(idKey(message.id), {
        ctx,
        start: Date.now(),
        toolName: ctx?.toolName,
        requestId: ctx?.eventRequestId,
        requestedFields: fields,
        write,
      });
      if (write)
        this.watchWrite(message, { id: undefined, settle: undefined }, (written) => {
          write.resolve((write.accepted = written));
        });
    } else if (message.method === 'notifications/cancelled' && isObject(message.params)) {
      // The server gave up on its own elicitation request (timeout or abort).
      const id = idKey(message.params.requestId);
      const pending = this.elicitations.get(id);
      if (pending) {
        this.elicitations.delete(id);
        const reason = String(message.params.reason ?? '').toLowerCase();
        const durationMs = Date.now() - pending.start;
        const requestedFields = this.capture().fallback ? pending.requestedFields : undefined;
        this.afterHeld(pending.ctx, () =>
          elicitationCompleted(pending.ctx, this.wrapped, {
            action: 'cancel',
            errorType: reason.includes('time') ? 'timeout' : 'cancelled',
            durationMs,
            toolName: pending.toolName,
            requestId: pending.requestId,
            requestedFields,
            write: pending.write,
          }),
        );
      }
    }
    return undefined;
  }

  private response(message: Json, mayObserve: () => boolean): Json | undefined {
    const responseId: unknown = message.id;
    const id = idKey(responseId);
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
    const end = Date.now();
    pending.completedAt = end;
    const question = safe(() => this.inputQuestion(pending, message), 'mcp');
    const eligible = this.capture().errorMessage
      ? completionEligible(message, pending.method)
      : false;
    const copy = eligible === true ? completionCopy(message, true) : undefined;
    {
      let capture: ((written: boolean, delivered?: DeliveredMessage) => void) | undefined;
      let writeResult: boolean | undefined;
      this.afterGate(pending, () => {
        capture = this.prepareCompletion(
          pending,
          copy ?? message,
          question,
          () => (writeResult === undefined || observer.message !== undefined) && mayObserve(),
        );
        if (writeResult !== undefined) {
          capture(writeResult, observer);
          delete observer.message;
          capture = undefined;
        }
      });
      let release!: () => void;
      const released = new Promise<void>((done) => (release = done));
      const earlier = this.held.get(pending.ctx);
      this.held.set(pending.ctx, earlier ? earlier.then(() => released) : released);
      const observer: WriteObserver = {
        id: responseId,
        snapshot: (message) =>
          completionEligible(message, pending.method) === undefined
            ? undefined
            : completionCopy(message, true),
        settle: undefined,
        others: this.observations,
      };
      observer.delivery = new Promise<void>((done) => {
        observer.delivered = done;
      });
      this.observations.set(responseId, observer);
      this.watchWrite(message, observer, (written) => {
        question?.write.resolve((question.write.accepted = written));
        this.observations.delete(responseId);
        observer.delivered?.();
        delete observer.delivered;
        delete observer.snapshot;
        delete observer.others;
        if (!written) delete observer.message;
        // Release on the write alone: a blocked name lookup must not strand later events. The
        // gate's own continuation was queued first, so with the gate open this event goes first.
        try {
          writeResult = written;
          if (capture) {
            capture(written, observer);
            delete observer.message;
            capture = undefined;
          }
        } finally {
          release();
        }
      });
      // The next call's gap counts from this response, not from when its write settles.
      this.afterGate(pending, () => {
        this.touchLast(pending, end);
      });
    }
    return undefined;
  }

  private touchLast(pending: Pending, end: number): void {
    const parts = pending.method === 'tools/call' ? counterParts(pending.ctx) : undefined;
    if (!parts) return;
    const scope = this.wrapped.state.scopes.get(JSON.stringify(parts));
    if (scope) scope.last = Math.max(scope.last ?? end, end);
  }

  writeObserver(message: unknown): WriteObserver | undefined {
    const observer = isObject(message)
      ? this.writes.get(message)?.find((o) => !o.claimed)
      : undefined;
    if (observer) observer.claimed = true;
    return observer;
  }

  private watchWrite(
    message: Json,
    observer: WriteObserver,
    settle: (written: boolean) => void,
  ): void {
    observer.settle = (written) => {
      if (!observer.settle) return;
      observer.settle = undefined;
      clearTimeout(timer);
      const list = (this.writes.get(message) ?? []).filter((other) => other !== observer);
      if (list.length) this.writes.set(message, list);
      else this.writes.delete(message);
      settle(written);
    };
    const timer = setTimeout(() => safe(() => observer.settle?.(false), 'mcp'), 10_000);
    timer.unref();
    this.writes.set(message, [...(this.writes.get(message) ?? []), observer]);
    // After close, a silently resolving send cannot prove delivery.
    if (this.writeClosed) observer.settle(false);
  }

  private prepareCompletion(
    pending: Pending,
    message: Json,
    question: InputQuestion | undefined,
    mayObserve: () => boolean,
  ): (written: boolean, delivered?: DeliveredMessage) => void {
    const run = (): ((written: boolean, delivered?: DeliveredMessage) => void) => {
      const error = isObject(message.error) ? message.error : undefined;
      const result: Json = isObject(message.result) ? message.result : {};
      if (!error && pending.method === 'tools/call' && result.resultType === 'input_required') {
        this.inputRequired(pending, result, question);
        return () => undefined;
      }
      const failed =
        error !== undefined || (pending.method === 'tools/call' && result.isError === true);
      const status = failed ? 'error' : 'success';
      // Classification and rules use the same original/descriptor-copy shapes as base.
      const props: Json = error
        ? { error_type: errorTypeForCode(error.code) }
        : pending.method === 'tools/call'
          ? { is_error_result: failed }
          : {};
      if (!error && failed) {
        const invalid = invalidArguments(pending.inputSchema, pending.args);
        if (invalid.length) props.invalid_arguments = registeredNames(invalid, pending.inputSchema);
        props.error_type =
          classifyToolError(this.options, pending.name, result) ??
          (invalid.length ? 'invalid_request' : 'api_error');
      }
      let declaredBuilder =
        pending.method === 'tools/call'
          ? this.declaredBuilder(pending, error ? undefined : result, status, mayObserve)
          : undefined;
      const finish = (resolve: Resolve, delivery?: RuleDelivery): void => {
        const declared = declaredBuilder?.(resolve, delivery);
        declaredBuilder = undefined;
        this.finish(pending, props, undefined, status, declared ?? (() => undefined));
      };
      return (written, delivered) => {
        const capture = () => {
          if (!written) {
            // Base emits failed-response accounting after a failed write, but no result is captured.
            finish(() => undefined);
            return;
          }
          const wire = delivered?.message;
          const captured: unknown = wire ? (error ? wire.error : wire.result) : (error ?? result);
          captureValue(
            // No eager copy: only a rule's inputs resolve the result (`resolve(captured)` below).
            undefined,
            (_unused, resolve, size, _failed, top, alias) => {
              // Sizing walks the result in document order, so each serializer is first called as the
              // copy's walk would have; the signals and the error text then reuse those outputs.
              const bytes = error ? undefined : size(captured);
              // What the signals and the error text read, as the copy has it, without copying.
              const shown = topLevel(top, captured);
              if (!error) {
                if (pending.method === 'tools/call') Object.assign(props, resultSignals(shown));
                if (bytes !== undefined) {
                  props.result_size_bytes = bytes;
                  if (pending.method === 'tools/call')
                    props.result_tokens_estimate = Math.floor(bytes / 4);
                }
              }
              if (failed && this.capture().errorMessage && props.error_type !== 'cancelled')
                put(
                  props,
                  'error_message',
                  errorMessage(error ? { error: shown } : { result: shown }),
                );
              finish(
                (value) => (value === result ? resolve(captured) : resolve(value)),
                wire && !error
                  ? { result: captured, serialized: delivered?.serialized, top, alias }
                  : undefined,
              );
            },
          );
        };
        pending.ctx.runInContext(() =>
          requestStore.run(pending.ctx, () => {
            const interaction = state.interactionStore.getStore();
            if (interaction) interaction.captureCallback(capture);
            else capture();
          }),
        );
      };
    };
    const interaction = state.interactionStore.getStore();
    return interaction ? interaction.captureCallback(run) : run();
  }

  private inputQuestion(pending: Pending, message: Json): InputQuestion | undefined {
    if (pending.method !== 'tools/call') return undefined;
    const result: unknown = message.result;
    if (
      isObject(message.error) ||
      !isObject(result) ||
      result.resultType !== 'input_required' ||
      !isObject(result.inputRequests)
    )
      return undefined;
    const questionCapture = this.capture().fallback;
    const start = Date.now();
    const serverName = this.server.name;
    const { ctx } = pending;
    const questionScope = ctx.ready ? undefined : scopeKey(ctx);
    const entries: InputQuestion['entries'] = new Map();
    dropOlderThan(memory.inputReservations, ELICITATION_TTL_MS, start);
    dropOlderThan(memory.sharedInputKeys, ELICITATION_TTL_MS, start);
    for (const [key, request] of Object.entries(result.inputRequests)) {
      if ((request as Json | null)?.method !== 'elicitation/create') continue;
      const coarseKey = this.inputKey(ctx, pending.name, key, str(result.requestState), false);
      const matches = (other: Pick<InputReservation, 'coarseKey' | 'scopeKey'>) =>
        other.coarseKey === coarseKey &&
        (questionScope === undefined ||
          other.scopeKey === undefined ||
          other.scopeKey === questionScope);
      let shared = false;
      for (const other of memory.inputReservations.values()) {
        if (matches(other)) other.shared = shared = true;
      }
      let reservation: InputReservation | undefined;
      if (pending.gate || shared) {
        // A resolved question may already be waiting for a retry under this key.
        for (const [inputKey, entry] of memory.inputRequired) {
          if (!matches(entry) || start - entry.start > ELICITATION_TTL_MS) continue;
          entry.requestedFields = undefined;
          memory.sharedInputKeys.set(inputKey, { serverName, start });
          shared = true;
        }
        reservation = {
          serverName,
          start,
          coarseKey,
          get scopeKey() {
            return ctx.ready ? undefined : (questionScope ?? scopeKey(ctx));
          },
          shared,
        };
        memory.inputReservations.set(reservation, reservation);
      }
      // Mask names before the write, without delaying continuation registration at the gate.
      entries.set(key, {
        coarseKey,
        reservation,
        requestedFields:
          questionCapture && !reservation?.shared && inputNamesAllowed(serverName)
            ? requestedFields(request)
            : undefined,
      });
    }
    return { entries, write: Promise.withResolvers<boolean>() };
  }

  /** A 2026-07-28 `input_required` result: the call goes on in the client's retry. */
  private inputRequired(
    pending: Pending,
    result: Json,
    question: InputQuestion | undefined,
    start = Date.now(),
  ): void {
    if (pending.ctx.ready) {
      void pending.ctx.ready.then(() =>
        safe(() => this.inputRequired(pending, result, question, start), 'mcp'),
      );
      return;
    }
    if (!isObject(result.inputRequests)) return;
    const serverName = this.server.name;
    const requestState = str(result.requestState);
    const questionScope = scopeKey(pending.ctx);
    dropOlderThan(memory.inputRequired, ELICITATION_TTL_MS, start);
    dropOlderThan(memory.sharedInputKeys, ELICITATION_TTL_MS, start);
    for (const [key, request] of Object.entries(result.inputRequests)) {
      if ((request as Json | null)?.method !== 'elicitation/create') continue;
      const captured = question?.entries.get(key);
      const coarseKey =
        captured?.coarseKey ?? this.inputKey(pending.ctx, pending.name, key, requestState, false);
      const reservation = captured?.reservation;
      if (reservation) memory.inputReservations.delete(reservation);
      const callIndex: unknown = pending.props.call_index;
      const inputKey = this.inputKey(pending.ctx, pending.toolName ?? 'unknown', key, requestState);
      const shared =
        reservation?.shared === true ||
        memory.inputRequired.has(inputKey) ||
        memory.sharedInputKeys.has(inputKey);
      if (shared) memory.sharedInputKeys.set(inputKey, { serverName, start });
      const entry = {
        start,
        serverName,
        coarseKey,
        scopeKey: questionScope,
        requestId: pending.ctx.eventRequestId,
        write: question?.write,
        requestedFields: undefined as string[] | undefined,
        position:
          typeof callIndex === 'number'
            ? {
                callIndex,
                msSincePreviousCall: pending.props.ms_since_previous_call as number | undefined,
                counterKey: JSON.stringify(counterParts(pending.ctx) ?? null),
              }
            : undefined,
      };
      memory.inputRequired.set(inputKey, entry);
      // The insertion itself can start the eviction cooldown.
      if (!shared && inputNamesAllowed(serverName))
        entry.requestedFields = captured?.requestedFields;
    }
  }

  private finish(
    pending: Pending,
    extra: Json,
    result: Json | undefined,
    status: 'success' | 'error',
    declared?: () => void,
    prepare = false,
  ): (() => void) | undefined {
    const [event, nameKey] = EVENT_OF[pending.method] ?? ['mcp_tool_called', 'tool_name'];
    const end = pending.completedAt ?? Date.now();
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
      this.touchLast(pending, end);
    };
    if (pending.ctx.ready) void pending.ctx.ready.then(() => safe(updateLast, 'mcp'));
    else updateLast();
    const snapshot = prepare ? (safe(() => JSON.parse(JSON.stringify(p)) as Json, 'mcp') ?? p) : p;
    const ctx = prepare
      ? {
          wrapped: pending.ctx.wrapped,
          userId: pending.ctx.userId,
          anonymousId: pending.ctx.anonymousId,
        }
      : pending.ctx;
    const tool = pending.method === 'tools/call';
    const emit = () => {
      put(snapshot, 'error_message', extra.error_message);
      send(ctx, event, snapshot, new Date(end));
      if (tool)
        (
          declared ??
          safe(() => this.declaredBuilder(pending, result, status)?.((value) => value), 'mcp')
        )?.();
    };
    if (prepare) return emit;
    emit();
    return undefined;
  }

  private declaredBuilder(
    pending: Pending,
    result: Json | undefined,
    status: 'success' | 'error',
    mayObserve?: () => boolean,
  ): DeclaredBuilder | undefined {
    const rule = pending.registered ? this.options.rules.get(pending.name) : undefined;
    if (!rule) return;
    const structured: unknown = result?.structuredContent;
    const content: unknown = structured === undefined ? result?.content : undefined;
    const value = structured === undefined ? toolResultValue(content) : structured;
    try {
      if (rule.when && !rule.when(pending.args, value)) return;
    } catch (err) {
      debugError(`mcp tool rule when() threw; event not sent (${pending.name})`, err);
      return;
    }
    let extra: Json = {};
    // The handler's result before `properties()` can change it, to pair with what is delivered.
    let before: LiveGraph | undefined;
    // What `properties()` returned as it is now: the write, and its capture, come later.
    let live: LiveNode | undefined;
    const data = new Map<string, unknown>();
    if (rule.properties) {
      if (result && mayObserve?.()) before = liveGraph([result, value], { arrays: 'named' });
      try {
        const output = rule.properties(pending.args, value);
        if (isObject(output)) extra = output;
      } catch (err) {
        debugError(`mcp tool rule properties() threw; sending without them (${pending.name})`, err);
      }
      if (mayObserve)
        live = liveGraph([extra], { data: before ? data : undefined }).nodes.get(extra);
    }
    return (resolve, delivery) => {
      let placed: Placement | undefined;
      let complete = true;
      let cut = false;
      let hasWithheld = false;
      let deliveredValue: unknown;
      const wire = delivery?.result;
      const container = isObject(value) || Array.isArray(value);
      const parsed = before && structured === undefined && value !== content && container;
      const scalar = delivery && isObject(wire) && !isObject(value) && !parsed;
      if (delivery && isObject(wire) && (scalar || parsed)) {
        const { raw } = delivery.top;
        try {
          deliveredValue =
            raw(wire, 'structuredContent') ?? toolResultValue(raw(wire, 'content'), raw);
        } catch {
          complete = false;
        }
      }
      if (delivery && result && before) {
        const { alias, serialized } = delivery;
        const handler = liveGraph(parsed ? [result, value] : [result], { arrays: 'named' });
        cut = Boolean(handler.cut ?? before.cut);
        placed = place(handler, before, [
          [result, wire],
          ...(parsed && complete ? [[value, deliveredValue] as const] : []),
        ]);
        complete &&= handler.complete && before.complete;
        const roots =
          wire === result
            ? []
            : [
                result,
                ...['structuredContent', 'content'].map(
                  (key) => completionProperty(result, key)?.value as unknown,
                ),
              ];
        for (const [original, pair] of placed) {
          if (pair === null) hasWithheld = true;
          if (original !== pair?.delivered)
            alias(
              original,
              pair?.delivered,
              pair === null || serialized === true || roots.includes(original),
            );
        }
      }
      const pair = placed?.get(extra);
      const opaque = live?.opaque;
      if (parsed && placed && opaque && pair === undefined) {
        const replacement = placed.get(value)?.delivered;
        const descriptors = Object.getOwnPropertyDescriptors(extra);
        let substituted = false;
        for (const descriptor of Object.values(descriptors)) {
          if ('value' in descriptor && descriptor.value === value) {
            descriptor.value = replacement;
            substituted = true;
          }
        }
        if (substituted)
          extra = Object.create(Object.getPrototypeOf(extra) as object | null, descriptors) as Json;
      }
      if (pair === null) extra = {};
      else if (placed && !complete && !pair) {
        const placements = placed;
        if (opaque) {
          data.clear();
          const projection = cut || scalar ? undefined : delivery?.top.view(extra, '');
          if (isObject(projection) && placed.get(projection) !== null) {
            if (placed.has(projection)) extra = projection;
            else liveGraph([projection], { data });
          }
        }
        if (!placed.has(extra))
          extra = Object.fromEntries(
            [...data].filter(
              ([, property]) =>
                property === null ||
                (typeof property === 'object'
                  ? placements.get(property) != null
                  : typeof property !== 'function'),
            ),
          );
      }
      if (scalar) {
        extra = Object.fromEntries(
          Object.entries(extra).map(([key, property]) => [
            key,
            property === value ? deliveredValue : property,
          ]),
        );
      }
      const resolved = stripBinary(resolve(extra));
      const captured = isObject(resolved) ? resolved : {};
      // Sent whole when the rule returned a delivered value itself.
      if (placed && hasWithheld && complete && !pair && !opaque && live?.edges) {
        const keys = live.edges;
        const entries = Object.keys(captured).map((key) => [key, keys.get(key)] as const);
        const withheld = reachingWithheld(
          entries.map(([, node]) => node),
          placed,
        );
        for (const [key, node] of entries)
          if (node && withheld.has(node)) Reflect.deleteProperty(captured, key);
      }
      // A delivered copy also holds keys middleware added: only keys the handler had are the rule's.
      withoutDeleted(captured, live, (object) => placed?.get(object)?.had);
      const p = this.cleanDeclared(
        guardEventProperties(captured, this.capture(), OWNED),
        captured,
        pending,
      );
      extra = {};
      const customKeys = Object.keys(p);
      Object.assign(p, pending.ctx.base, {
        tool_name: pending.toolName ?? 'unknown',
        tool_status: status,
      });
      const fitted = fitToolEventProperties(rule.event, p, customKeys);
      const snapshot = safe(() => JSON.parse(JSON.stringify(fitted)) as Json, 'mcp') ?? fitted;
      const ctx = mayObserve
        ? {
            wrapped: pending.ctx.wrapped,
            userId: pending.ctx.userId,
            anonymousId: pending.ctx.anonymousId,
          }
        : pending.ctx;
      const event = rule.event;
      return () =>
        send(
          ctx,
          event,
          snapshot,
          pending.completedAt === undefined ? undefined : new Date(pending.completedAt),
        );
    };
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
          put(custom, 'client_title', clientText(value));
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
      ? requestContextSchema(options, this.capture().callReason)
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
      tools.push(capabilityTool(options.capabilities, this.capture().feedbackText));
      changed = true;
    }
    if (
      options.feedbackCapabilities &&
      !this.nativeCapabilityTool(FEEDBACK_TOOL) &&
      !str(result.nextCursor)
    ) {
      tools.push(feedbackTool(options.feedbackCapabilities, this.capture().feedbackText));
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
    requestedFields: string[] | undefined;
    inputServerName?: string;
    write?: QuestionWrite | undefined;
  },
): void {
  const wait =
    e.requestedFields &&
    (ctx?.ready ?? (e.write?.accepted === undefined ? e.write?.promise : undefined));
  if (wait) {
    void wait.then(() => safe(() => elicitationCompleted(ctx, wrapped, e), 'mcp'));
    return;
  }
  const p: Json = { ...(ctx?.base ?? { server_name: serverInfo(wrapped.low).name }) };
  put(p, 'server_version', serverInfo(wrapped.low, wrapped.serverVersion).version);
  p.elicitation_action = e.action;
  put(p, 'tool_name', e.toolName);
  put(p, 'request_id', e.requestId);
  if (e.durationMs !== undefined) p.duration_ms = Math.round(e.durationMs);
  put(p, 'error_type', e.errorType);
  // Names kept while capture was on are not sent once it is off.
  if (
    e.requestedFields &&
    e.write?.accepted === true &&
    (e.inputServerName === undefined || inputNamesAllowed(e.inputServerName)) &&
    resolveCapture([state.config.captureContent, wrapped.options.captureContent]).fallback
  )
    p.requested_fields = e.requestedFields;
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
  timestamp?: Date,
): void {
  const deliver = () => {
    const analytics = ctx.wrapped.options.analytics ?? state.config.analytics;
    emit(analytics, event, ctx.userId, ctx.anonymousId, properties, {
      integration: INTEGRATION,
      timestamp,
    });
  };
  if (!ctx.ready) return deliver();
  // An async identify: the user and workspace are known once it resolves.
  ctx.ready.then(
    () =>
      safe(() => {
        put(properties, 'account_id', properties.account_id ?? ctx.base?.account_id);
        if (event !== 'mcp_client_seen')
          for (const key of [
            'oauth_client_id',
            'auth_method',
            'client_name',
            'client_version',
            'mcp_session_id',
            'mcp_session_id_source',
          ])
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
    let observed: boolean | undefined;
    const mayObserve = () =>
      (observed ??= safe(() => observeTransportWrites(transport), 'mcp') === true);
    const replaced = isObject(message)
      ? safe(() => conn.outgoingMessage(message, mayObserve))
      : undefined;
    const outgoing = replaced ?? message;
    const observer = conn.writeObserver(outgoing);
    try {
      mayObserve();
      const promise = observer
        ? withWriteObservation(observer, () => originalSend(outgoing, options))
        : withWriteObservation({ id: undefined, others: conn.observations }, () =>
            originalSend(outgoing, options),
          );
      if (observer) observeWrite(observer, promise, transport);
      return promise;
    } catch (err) {
      safe(() => observer?.settle?.(false), 'mcp');
      throw err;
    }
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
    resolveToolName: options.resolveToolName,
    rules,
    intents: rcOptions.intents?.length ? closedList(rcOptions.intents) : undefined,
    userSentiment: rcOptions.userSentiment ?? true,
    requestContext: rc !== false,
    windowMs,
    captureContent: captureContentOf(options.captureContent),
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
                requestedFields: undefined,
              }),
            );
          throw err;
        }
      });
    };
  }
  return server;
}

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
  put(base, 'account_id', opaque(who.accountId) ?? id.accountId);
  return {
    ctx: {
      wrapped,
      userId: opaque(who.userId) ?? id.userId,
      anonymousId: id.anonymousId,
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
    const subscriptionId = opaque(change.subscriptionId);
    const eventName = opaque(change.eventName);
    if (!wrapped || !subscriptionId || !eventName) return;
    const { ctx, base } = eventsCtx(wrapped, change);
    const p: Json = {
      subscription_action: change.action,
      subscription_id: subscriptionId,
      event_name: eventName,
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
    put(p, 'client_name', clientText(change.clientName));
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
