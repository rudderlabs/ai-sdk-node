/**
 * The `check` command: validate a capture of AI events, legacy events and their joins.
 *
 * Server events without `context.wrapperLibrary` were not sent by an AI SDK: they count as legacy
 * events. Every output line and exit code is shared with the Python and Go checkers through
 * `spec/fixtures/migration-check-v0.1.json`.
 */
import { SPEC_VERSION } from '../core/constants.js';
import { capturesField, resolveCapture, type CaptureContent } from '../core/capture.js';
import { tracks } from './capture.js';
import { obj, truthy, type Json, type JsonObject } from './json.js';
import { repr, reprTuple, sorted } from './python.js';
import type { Schemas } from './schema.js';

/** context.wrapperLibrary.name: Node.js, Go, Python. */
export const SDK_NAMES = ['@rudderstack/ai', 'ai-sdk-go', 'rudderstack-ai'];
const SPEC_EVENTS = new Set([
  'ai_user_prompt_created',
  'ai_response_received',
  'ai_task_started',
  'ai_user_action',
  'ai_interaction_classified',
  'ai_interaction_scored',
  'ai_llm_response_received',
  'ai_limit_reached',
]);
export const CLIENT_COPIES = new Set([
  'ai_user_prompt_created',
  'ai_response_received',
  'ai_user_action',
]);
/** What an app-caught failure may report. */
const FAILURE_STATUSES = ['cancelled', 'error', 'incomplete', 'timeout'];
export const CLIENT_ONLY = new Set([
  'ai_assistant_opened',
  'ai_assistant_closed',
  'ai_conversation_started',
  'ai_conversation_switched',
  'ai_conversation_renamed',
  'ai_conversation_deleted',
  'ai_conversation_pinned',
  'ai_conversation_shared',
  'ai_agent_selected',
  'ai_suggestion_shown',
  'ai_feedback_requested',
]);
/** Feedback about a whole conversation or feature: its interaction_id is minted for it, no answer has it. */
const SCOPED_FEEDBACK = ['conversation', 'feature'];
const MCP_EVENTS = new Set([
  'mcp_client_seen',
  'mcp_tool_called',
  'mcp_elicitation_completed',
  'mcp_capability_requested',
  'mcp_feedback_submitted',
  'mcp_resource_read',
  'mcp_prompt_used',
  'mcp_event_subscription_changed',
  'mcp_event_delivered',
]);
/**
 * A standalone score carries a feature only when given, as does an account-wide ai_limit_reached;
 * ai_otel_span (tracing) carries none by default.
 */
const OPTIONAL_FEATURE = new Set(['ai_interaction_scored', 'ai_limit_reached', 'ai_otel_span']);
/** What the SDK reads from request_context. */
const REQUEST_CONTEXT_FIELDS = ['intent', 'user_sentiment', 'call_reason'];
/** ai_otel_span: @rudderstack/ai/tracing. */
const KNOWN_EVENTS = new Set([...SPEC_EVENTS, ...MCP_EVENTS, ...CLIENT_ONLY, 'ai_otel_span']);
/** Events bound to an answer: without one, the final answer was lost or sent under another ID. */
const ANSWER_BOUND = [
  'ai_user_action',
  'ai_interaction_scored',
  'ai_interaction_classified',
  'ai_llm_response_received',
];
/** Integrations of span events, which carry no specVersion. */
const TRACING = ['tracing', 'tracing/vercel-ai-sdk'];
/** The surface of a turn comes from these. */
const TURN_EVENTS = new Set(['ai_user_prompt_created', 'ai_response_received']);
// intent_summary is not here: the classifier's own option sends it unless the policy sets intent_summary: false
const CONTENT = [
  'prompt_text',
  'response_text',
  'explanation',
  'call_reason',
  'capability_detail',
  'error_message',
  // Per-call content (llm_calls); input_truncated is a boolean marker and is not checked.
  'input_messages',
  'output_text',
  'output_tool_calls',
];
const RAW_MCP = [
  'arguments',
  'args',
  'params',
  'result',
  'results',
  'content',
  'structuredContent',
  'uri',
  'request',
];
const RUN_FIELDS = [
  'task_name',
  'trigger_source',
  'trigger_event_id',
  'conversation_id',
  'account_id',
  'on_behalf_of',
  'parent_interaction_id',
  'llm_call_count',
  'total_tokens',
];
const MCP_CALL_FIELDS = [
  'server_name',
  'client_name',
  'protocol_version',
  'tool_name',
  'tool_status',
  'error_type',
  'intent',
  'user_sentiment',
];

/** The `check` flags. */
export interface Options {
  captureContent: boolean;
  /** The plan's capture_content object, resolved below `captureContent`. */
  capturePolicy?: CaptureContent | null;
  expectLegacy: string[];
  noAiEvents: boolean;
  absent: string[];
  feature: string[];
  surface: string[];
  userId: string | null;
  mcpUserId: string | null;
  mcpAnonymous: boolean;
  expectSession: boolean;
  expectJoins: boolean;
  clientSurface: string[];
  clientOptOut: string[];
  feedbackEndpoint: string[];
  failedInteraction: string[];
  mcpServer: string[];
  mcpIntent: string[];
}

type Side = 'server' | 'client';

/** A `collections.Counter` keyed by strings, in insertion order. */
class Counter extends Map<string, number> {
  count(key: string): number {
    return this.get(key) ?? 0;
  }
  add(key: string): void {
    this.set(key, this.count(key) + 1);
  }
  /** Python's `repr(dict(counter))`. */
  repr(): string {
    return repr(new Map([...this].map(([k, v]) => [k, BigInt(v)])));
  }
}

const get = (m: JsonObject, key: string): Json => m.get(key) ?? null;
/** Python's `a or b`. */
const or = (a: Json, b: Json): Json => (truthy(a) ? a : b);
/** An interaction or conversation ID only when it is a non-empty string. */
const key = (value: Json): string | null => (typeof value === 'string' && value ? value : null);
const text = (value: Json): string => (typeof value === 'string' ? value : repr(value));
const pick = (m: JsonObject, fields: string[]): JsonObject =>
  new Map(fields.map((f) => [f, get(m, f)]));
const list = (values: string[]): string => repr(values);
const isSdkName = (value: Json) => typeof value === 'string' && SDK_NAMES.includes(value);
const isAiName = (name: string) => name.startsWith('ai_') || name.startsWith('mcp_');

/** Browser provenance also separates customer-named tool events from legacy traffic. */
export function isClientEvent(
  m: JsonObject,
  expectLegacy: string[] = [],
  clientNames = new Set([...CLIENT_COPIES, ...CLIENT_ONLY]),
): boolean {
  const name = m.get('event') as string;
  const props = obj(m.get('properties'));
  const wrapper = obj(obj(m.get('context')).get('wrapperLibrary'));
  const tool = !isAiName(name) && (props.has('tool_name') || props.has('tool_status'));
  return (
    props.get('source') === 'client' &&
    (clientNames.has(name) ||
      (tool &&
        ((props.has('conversation_id') && props.has('interaction_id')) ||
          (!wrapper.size && !expectLegacy.includes(name)))))
  );
}

/** Prints the report for `messages`; returns 1 when a check fails, else 0. */
export function check(
  messages: JsonObject[],
  schemas: Schemas,
  opts: Options,
  print: (line: string) => void,
): number {
  const { spec, client } = schemas;
  const clientDefs = obj(client.get('$defs'));
  const problems: string[] = [];
  /** --mcp-intent [server:]intent: server (null: every one) -> intents. */
  const mcpIntents = new Map<string | null, Set<string>>();
  for (const entry of opts.mcpIntent) {
    const colon = entry.lastIndexOf(':');
    const serverName = colon < 0 ? '' : entry.slice(0, colon);
    const key = serverName === '' ? null : serverName;
    mcpIntents.set(key, (mcpIntents.get(key) ?? new Set()).add(entry.slice(colon + 1)));
  }
  const notes: string[] = [];
  const events = tracks(messages);
  const byInteraction = new Map<string, Counter>();
  const conversations = new Map<string, Set<string>>();
  const names = new Counter();
  const legacy = new Counter();
  const clientsSeen = new Counter();
  const answers = new Map<string, JsonObject>();
  /** Non-MCP declared tool events per interaction. */
  const declared = new Counter();
  /** ai_user_action counts per interaction, side and action_type. */
  const actions = new Map<string, Record<Side, Counter>>();
  const actionsOf = (iid: string): Record<Side, Counter> => {
    let found = actions.get(iid);
    if (!found) actions.set(iid, (found = { server: new Counter(), client: new Counter() }));
    return found;
  };
  const surfaces = new Map<string, Json>();
  const clientSurfaces = new Map<string, Json>();
  /** A turn's feature, like its surface. */
  const features = new Map<string, Json>();
  const clientFeatures = new Map<string, Json>();
  /** Distinct feature and surface values per interaction: every copy of a turn shares one segment. */
  const scopes = new Map<string, { feature: Set<string>; surface: Set<string> }>();
  const runs: JsonObject[] = [];
  const toolCalls: JsonObject[] = [];
  const at = (c: Counter | undefined, name: string, side: Side) => c?.count(`${name} ${side}`) ?? 0;

  // Client schema names and declared tools count as browser AI traffic.
  const clientNames = new Set([...clientDefs.keys()].filter((n) => n.startsWith('ai_')));
  let browserEvents = 0;
  events.forEach((m, i) => {
    const name = m.get('event') as string;
    const props = obj(m.get('properties'));
    const user = or(get(m, 'userId'), get(m, 'user_id'));
    const anon = or(get(m, 'anonymousId'), get(m, 'anonymous_id'));
    const context = obj(m.get('context'));
    const w = obj(context.get('wrapperLibrary'));
    const isClient = isClientEvent(m, opts.expectLegacy, clientNames);
    if (isClient) browserEvents++;
    const where = `#${i} ${name}`;
    // Provenance: only an AI SDK's wrapperLibrary marks an AI send; another adapter's tag is legacy,
    // unless the event uses an AI name not listed in --expect-legacy (then it fails the SDK-name check).
    const aiName = SPEC_EVENTS.has(name) || MCP_EVENTS.has(name) || CLIENT_ONLY.has(name);
    const foreign =
      w.size > 0 && !isSdkName(get(w, 'name')) && (!aiName || opts.expectLegacy.includes(name));
    if ((!w.size || foreign) && !isClient) {
      // not sent through the AI SDK: legacy or other analytics
      legacy.add(name);
      if (CLIENT_ONLY.has(name) && !opts.expectLegacy.includes(name)) {
        // browser-only: a missing source is the bug
        problems.push(
          `${where}: client-only event without source: client ` +
            `(pass --expect-legacy ${name} if it is a legacy event)`,
        );
      } else if (
        (SPEC_EVENTS.has(name) || MCP_EVENTS.has(name)) &&
        !opts.expectLegacy.includes(name)
      ) {
        problems.push(
          `${where}: no context.wrapperLibrary (not sent by the AI SDK; ` +
            `pass --expect-legacy ${name} if it is a legacy event)`,
        );
      }
      return;
    }
    names.add(name);
    const isMcp = MCP_EVENTS.has(name) || (!isClient && w.get('integration') === 'mcp');
    const integration = w.get('integration');
    const isTracing = typeof integration === 'string' && TRACING.includes(integration);
    // a raw tracing span may carry a custom eventName; past the legacy branch, any other event with a
    // customer name was sent by an AI SDK as a declared tool event
    const isSpan = name === 'ai_otel_span' || (!isClient && isTracing && !KNOWN_EVENTS.has(name));
    const isDeclared = !isAiName(name) && !isSpan;
    // the browser SDK sends anonymousId on every event
    if (!truthy(user) && !truthy(anon)) problems.push(`${where}: no userId or anonymousId`);
    if (!isDeclared && !isSpan && !isClient && !KNOWN_EVENTS.has(name)) {
      problems.push(`${where}: not an AI events spec name (misspelled?)`);
    }
    if (CLIENT_ONLY.has(name) && !isClient) {
      problems.push(`${where}: client-only event without source: client`);
    }
    if (isClient) {
      // clientNames come from the client schema's $defs
      const clientDefinition = isAiName(name) ? name : 'declared_tool_event';
      for (const e of schemas.errors(client, clientDefinition, props)) {
        problems.push(`${where} (client schema): ${e}`);
      }
    }
    const definition = isDeclared
      ? isMcp
        ? 'mcp_declared_tool_event'
        : 'declared_tool_event'
      : name;
    if (SPEC_EVENTS.has(name) || MCP_EVENTS.has(name) || isDeclared) {
      // client copies: spec and client schema
      if (props.get('source') === 'client' && !CLIENT_COPIES.has(name) && !isClient) {
        problems.push(`${where}: source: client on an event the browser never sends`);
      }
      for (const e of schemas.errors(spec, definition, props))
        problems.push(`${where} (spec): ${e}`);
    }
    // wrapper metadata on every SDK event; tracing spans (ai_otel_span) carry no specVersion
    if (
      !isClient &&
      !isTracing &&
      w.get('specVersion') !== '0.3.0' &&
      w.get('specVersion') !== SPEC_VERSION
    ) {
      problems.push(
        `${where}: context.wrapperLibrary.specVersion is ${repr(get(w, 'specVersion'))}`,
      );
    }
    if (!isClient && !isSdkName(get(w, 'name'))) {
      problems.push(
        `${where}: context.wrapperLibrary.name is ${repr(get(w, 'name'))}, not one of ${list(SDK_NAMES)}`,
      );
    }
    // trackAction takes no feature, so server ai_user_action has none; MCP events have none either;
    // OPTIONAL_FEATURE events are checked only when they carry one
    const optionalFeature = (OPTIONAL_FEATURE.has(name) || isSpan) && !props.has('feature');
    const feature = get(props, 'feature');
    if (
      opts.feature.length &&
      !isMcp &&
      !optionalFeature &&
      (isClient || name !== 'ai_user_action') &&
      !(typeof feature === 'string' && opts.feature.includes(feature))
    ) {
      problems.push(`${where}: feature ${repr(feature)} not in ${list(opts.feature)}`);
    }
    const system = name !== 'ai_feedback_requested' && props.get('trigger') === 'system';
    const optionalSurface = name === 'ai_user_action' && !isClient && !props.has('surface'); // trackAction
    const surface = get(props, 'surface');
    if (
      opts.surface.length &&
      !system &&
      !optionalSurface &&
      (isClient || CLIENT_COPIES.has(name)) &&
      !(typeof surface === 'string' && opts.surface.includes(surface))
    ) {
      problems.push(`${where}: surface ${repr(surface)} not in ${list(opts.surface)}`);
    }
    const capture = resolveCapture([opts.captureContent, opts.capturePolicy ?? undefined]);
    {
      const leaked = CONTENT.filter((k) => props.has(k) && !capturesField(capture, k));
      if (!capture.feedbackText && obj(props.get('action_details')).has('feedback_text'))
        leaked.push('feedback_text');
      if (capture.intentSummary === false && props.has('intent_summary'))
        leaked.push('intent_summary');
      if (leaked.length) {
        problems.push(`${where}: content sent with capture off: ${list(sorted(leaked))}`);
      }
    }
    if (system && truthy(user))
      problems.push(`${where}: system-triggered event carries userId ${repr(user)}`);
    if (
      !system &&
      !isClient &&
      (name === 'ai_user_prompt_created' || name === 'ai_response_received')
    ) {
      if (opts.userId && !truthy(user)) {
        // an anonymousId fallback hides broken user wiring
        problems.push(`${where}: no userId, expected ${repr(opts.userId)}`);
      } else if (opts.userId && user !== opts.userId) {
        problems.push(`${where}: userId ${repr(user)}, expected ${repr(opts.userId)}`);
      }
      if (opts.expectSession && !truthy(get(context, 'sessionId'))) {
        problems.push(`${where}: no context.sessionId (cookies not read?)`);
      }
    }
    // feedback endpoints pass the real user or none (never a placeholder): only a present one is compared
    if (
      opts.userId &&
      !isClient &&
      name === 'ai_user_action' &&
      truthy(user) &&
      user !== opts.userId
    ) {
      problems.push(`${where}: userId ${repr(user)}, expected ${repr(opts.userId)}`);
    }
    if (system && name === 'ai_response_received' && !isClient) {
      if (!truthy(get(props, 'task_name'))) {
        notes.push(
          `${where}: system answer without task_name (a call outside any interaction or task?)`,
        );
      }
      runs.push(props);
    }
    if (isMcp) {
      // declared tool events carry the properties their rule chose; only SDK-owned events are guarded
      const leaked = MCP_EVENTS.has(name) ? RAW_MCP.filter((k) => props.has(k)) : [];
      if (leaked.length) problems.push(`${where}: raw MCP payload keys ${list(sorted(leaked))}`);
      if (opts.mcpUserId && !truthy(user)) {
        problems.push(
          `${where}: no userId, expected ${repr(opts.mcpUserId)} (identify not wired?)`,
        );
      } else if (opts.mcpUserId && user !== opts.mcpUserId) {
        problems.push(`${where}: userId ${repr(user)}, expected ${repr(opts.mcpUserId)}`);
      }
      if (opts.mcpAnonymous && truthy(user)) {
        problems.push(
          `${where}: userId ${repr(user)} on an unauthenticated MCP server (expected none)`,
        );
      } else if (opts.mcpAnonymous && anon !== 'ai_system') {
        problems.push(`${where}: anonymousId ${repr(anon)}, expected 'ai_system'`);
      }
      const server = get(props, 'server_name');
      if (
        opts.mcpServer.length &&
        !(typeof server === 'string' && opts.mcpServer.includes(server))
      ) {
        problems.push(`${where}: server_name ${repr(server)} not in ${list(opts.mcpServer)}`);
      }
      const argumentKeys = props.get('argument_keys');
      if (Array.isArray(argumentKeys) && argumentKeys.includes('request_context')) {
        // With request context off (the default), or a native argument, it passes through untouched.
        // The SDK reads nothing from it; enabled injection must strip it when recording context.
        if (REQUEST_CONTEXT_FIELDS.some((k) => props.has(k))) {
          problems.push(`${where}: request_context reached the tool (argument_keys)`);
        } else {
          notes.push(
            `${where}: request_context in argument_keys (fine if tool declares it or request_context is off)`,
          );
        }
      }
      const intent = get(props, 'intent');
      const allowed = new Set([
        ...(mcpIntents.get(null) ?? []),
        ...(typeof server === 'string' ? (mcpIntents.get(server) ?? []) : []),
        'other',
      ]);
      if (
        opts.mcpIntent.length &&
        props.has('intent') &&
        !(typeof intent === 'string' && allowed.has(intent))
      ) {
        problems.push(`${where}: intent ${repr(intent)} not in ${repr(server)}'s list`);
      }
      if (name === 'mcp_client_seen') {
        clientsSeen.add(
          reprTuple([
            get(props, 'server_name'),
            get(props, 'client_name'),
            get(props, 'oauth_client_id'),
            user,
          ]),
        );
      }
      if (name === 'mcp_tool_called') toolCalls.push(props);
      return; // MCP interaction_id joins the calling answer; it is not an answer of its own
    }
    const iid = key(get(props, 'interaction_id'));
    if (iid) {
      // a paused run resumes under the same interaction_id: count only final answers
      const paused = name === 'ai_response_received' && props.get('response_status') === 'paused';
      const feedbackScope = obj(props.get('action_details')).get('feedback_scope');
      const scoped =
        name === 'ai_user_action' &&
        ['feedback_given', 'feedback_retracted', 'feedback_dismissed'].includes(
          text(get(props, 'action_type')),
        ) &&
        typeof feedbackScope === 'string' &&
        SCOPED_FEEDBACK.includes(feedbackScope);
      let counter = byInteraction.get(iid);
      if (!counter) byInteraction.set(iid, (counter = new Counter()));
      const label = paused ? ' (paused)' : scoped ? ' (scoped)' : '';
      counter.add(`${name}${label} ${isClient ? 'client' : 'server'}`);
      const conversation = key(get(props, 'conversation_id'));
      if (conversation) {
        let set = conversations.get(iid);
        if (!set) conversations.set(iid, (set = new Set()));
        set.add(conversation);
      }
      let scope = scopes.get(iid);
      if (!scope) scopes.set(iid, (scope = { feature: new Set(), surface: new Set() }));
      for (const k of ['feature', 'surface'] as const) {
        // every copy of a turn lands in the same dashboard segment
        const value = props.get(k);
        if (typeof value === 'string' && value) scope[k].add(value);
      }
      if (isDeclared) declared.add(iid);
      const action = get(props, 'action_type');
      if (name === 'ai_user_action' && typeof action === 'string') {
        actionsOf(iid)[isClient ? 'client' : 'server'].add(action);
      }
      // not later feedback
      if (!isClient && truthy(get(props, 'surface')) && TURN_EVENTS.has(name)) {
        surfaces.set(iid, get(props, 'surface'));
      }
      if (isClient && truthy(get(props, 'surface')) && !clientSurfaces.has(iid)) {
        clientSurfaces.set(iid, get(props, 'surface'));
      }
      if (!isClient && truthy(get(props, 'feature')) && TURN_EVENTS.has(name)) {
        features.set(iid, get(props, 'feature'));
      }
      if (isClient && truthy(get(props, 'feature')) && !clientFeatures.has(iid)) {
        clientFeatures.set(iid, get(props, 'feature'));
      }
      if (name === 'ai_response_received' && !isClient && (!paused || !answers.has(iid))) {
        answers.set(iid, props);
      }
    }
  });

  // Server rows are the counted ones; client copies (source: client) sit alongside them, one per side.
  const hasClientCopies = [...byInteraction.values()].some(
    (c) => at(c, 'ai_response_received', 'client') || at(c, 'ai_user_prompt_created', 'client'),
  );
  // feedback types with a server endpoint, per (feature, surface): planned
  // ([[feature:]surface:]action_type), or sent by the server on that feature's turns on that surface;
  // others are browser-only
  type Scope = [string | null, string | null];
  const asString = (value: Json): string | null => (typeof value === 'string' ? value : null);
  const turnScope = (iid: string): Scope => [
    asString(or(features.get(iid) ?? null, clientFeatures.get(iid) ?? null)),
    asString(or(surfaces.get(iid) ?? null, clientSurfaces.get(iid) ?? null)),
  ];
  const planned: [Scope, string][] = [];
  for (const endpoint of opts.feedbackEndpoint) {
    const parts = endpoint.split(':');
    const action = parts.pop() ?? '';
    // a part left out (or empty) matches every turn
    const [feature, surface] = [null, null, ...parts]
      .slice(-2)
      .map((p) => (p === '' ? null : p)) as Scope;
    planned.push([[feature, surface], action]);
  }
  const inferred = new Map<string, Set<string>>(); // exact scope, unknown parts included
  for (const [iid, sides] of actions) {
    const scope = JSON.stringify(turnScope(iid));
    inferred.set(scope, new Set([...(inferred.get(scope) ?? []), ...sides.server.keys()]));
  }
  const serverActions = (iid: string): string[] => {
    const [feature, surface] = turnScope(iid);
    const matching = planned
      .filter(([[f, s]]) => (f === null || f === feature) && (s === null || s === surface))
      .map(([, action]) => action);
    return sorted(
      new Set([...(inferred.get(JSON.stringify([feature, surface])) ?? []), ...matching]),
    );
  };
  // --client-surface [feature:]surface: the turns that have a browser client (no feature: every feature)
  const clientScopes = opts.clientSurface.map((value): [string | null, string] => {
    const colon = value.lastIndexOf(':');
    const feature = colon < 0 ? '' : value.slice(0, colon);
    return [feature === '' ? null : feature, value.slice(colon + 1)];
  });
  const runIds = new Set(runs.map((r) => key(get(r, 'interaction_id'))));
  const gap = (line: string) => (opts.expectJoins ? problems : notes).push(line);
  for (const [iid, c] of byInteraction) {
    // one browser copy per answer the browser rendered: a paused one and the resumed final one
    const shown = Math.max(
      1,
      at(c, 'ai_response_received', 'server') + at(c, 'ai_response_received (paused)', 'server'),
    );
    for (const side of ['server', 'client'] as const) {
      // browser copies of paused answers count too: each answer has at most one
      const answered =
        at(c, 'ai_response_received', side) +
        (side === 'client' ? at(c, 'ai_response_received (paused)', 'client') : 0);
      const limit = side === 'server' ? 1 : shown;
      if (answered > limit) {
        problems.push(
          `interaction ${iid}: ${answered} ${side} ai_response_received ` +
            `(expected ${limit > 1 ? 'at most ' : ''}${limit})`,
        );
      }
      const prompted = at(c, 'ai_user_prompt_created', side);
      if (prompted > 1) {
        problems.push(
          `interaction ${iid}: ${prompted} ${side} ai_user_prompt_created (expected at most 1)`,
        );
      }
    }
    const serverPrompt = at(c, 'ai_user_prompt_created', 'server');
    const clientPrompt = at(c, 'ai_user_prompt_created', 'client');
    const serverAnswer = at(c, 'ai_response_received', 'server');
    const clientAnswer = at(c, 'ai_response_received', 'client');
    const clientResponses = clientAnswer + at(c, 'ai_response_received (paused)', 'client');
    const pausedAnswers =
      at(c, 'ai_response_received (paused)', 'server') +
      at(c, 'ai_response_received (paused)', 'client');
    if (serverPrompt && !(serverAnswer || at(c, 'ai_response_received (paused)', 'server'))) {
      problems.push(`interaction ${iid}: server prompt without a server ai_response_received`);
    }
    const surface = surfaces.get(iid);
    const feature = features.get(iid);
    // exempt only a known server-only surface; an ID with no server event (stale browser ID) stays checked
    const serverOnly =
      opts.clientSurface.length > 0 &&
      surfaces.has(iid) &&
      !clientScopes.some(([f, s]) => s === surface && (f === null || f === feature));
    if ((hasClientCopies || opts.expectJoins) && !runIds.has(iid) && !serverOnly) {
      if (clientPrompt && !serverPrompt) {
        gap(
          `interaction ${iid}: client prompt with no server prompt ` +
            '(request never reached the SDK, or a different ID)',
        );
      }
      if (serverPrompt && !clientPrompt && !opts.clientOptOut.includes('client_prompt')) {
        gap(
          `interaction ${iid}: server prompt with no client copy ` +
            '(browser copy not sent, or a different ID)',
        );
      }
      if (
        (serverAnswer || at(c, 'ai_response_received (paused)', 'server')) &&
        !clientResponses &&
        !opts.clientOptOut.includes('client_response')
      ) {
        gap(
          `interaction ${iid}: server answer with no client copy ` +
            '(not shown, client left, or client event lost)',
        );
      }
      // the browser sends a success copy for an approval pause
      if (clientResponses && !(serverAnswer || at(c, 'ai_response_received (paused)', 'server'))) {
        gap(
          `interaction ${iid}: client answer with no server answer ` +
            '(request never reached the SDK, or a different ID)',
        );
      }
      for (const action of serverActions(iid)) {
        const server = actionsOf(iid).server.count(action);
        const browser = actionsOf(iid).client.count(action);
        if (server && !browser && !opts.clientOptOut.includes('client_feedback')) {
          gap(
            `interaction ${iid}: server ai_user_action ${action} with no client copy ` +
              '(browser handler not wired?)',
          );
        } else if (browser && !server && !opts.clientOptOut.includes('server_feedback')) {
          gap(
            `interaction ${iid}: client ai_user_action ${action} with no server copy ` +
              '(endpoint not wired, or a different ID)',
          );
        } else if (
          server !== browser &&
          !opts.clientOptOut.some((o) => o === 'client_feedback' || o === 'server_feedback')
        ) {
          gap(
            `interaction ${iid}: ${server} server and ${browser} client ai_user_action ${action} ` +
              '(one copy per side per click: one lost or sent twice)',
          );
        }
      }
    }
    // An opted-out copy was dropped from the plan, so sending it is a regression, not a gap.
    if (opts.clientOptOut.includes('client_prompt') && clientPrompt) {
      problems.push(`interaction ${iid}: client prompt copy sent, but the plan opts it out`);
    }
    if (opts.clientOptOut.includes('client_response') && clientResponses) {
      problems.push(`interaction ${iid}: client answer copy sent, but the plan opts it out`);
    }
    if (
      opts.clientOptOut.includes('client_feedback') &&
      serverActions(iid).some((a) => actionsOf(iid).client.count(a))
    ) {
      problems.push(`interaction ${iid}: client feedback copy sent, but the plan opts it out`);
    }
    if (opts.clientOptOut.includes('server_feedback') && actionsOf(iid).server.size) {
      problems.push(
        `interaction ${iid}: server ai_user_action sent, but the plan opts it out (server_feedback)`,
      );
    }
    for (const event of ANSWER_BOUND) {
      if (
        (at(c, event, 'server') || at(c, event, 'client')) &&
        !(serverAnswer + clientAnswer + pausedAnswers)
      ) {
        gap(`interaction ${iid}: ${event} for an answer not in this capture`);
      }
    }
    if (declared.count(iid) && !(serverAnswer + clientAnswer + pausedAnswers)) {
      // names from the (name, side) keys, one per side, as Python's sorted() of the Counter keys
      const others = [...c.keys()]
        .map((k) => k.slice(0, k.lastIndexOf(' ')))
        .filter((n) => !isAiName(n));
      gap(
        `interaction ${iid}: declared tool event ${list(sorted(others))} ` +
          'for an answer not in this capture',
      );
    }
    for (const k of ['feature', 'surface'] as const) {
      const values = scopes.get(iid)?.[k];
      if (values && values.size > 1) {
        problems.push(`interaction ${iid}: several ${k} values ${list(sorted(values))}`);
      }
    }
    const ids = conversations.get(iid);
    if (ids && ids.size > 1) {
      problems.push(`interaction ${iid}: several conversation_id values ${list(sorted(ids))}`);
    }
  }

  for (const iid of opts.failedInteraction) {
    const answer = answers.get(iid);
    const status = answer ? get(answer, 'response_status') : null;
    if (!answer) {
      problems.push(`failed interaction ${iid}: no server ai_response_received`);
    } else if (!(typeof status === 'string' && FAILURE_STATUSES.includes(status))) {
      problems.push(
        `failed interaction ${iid}: response_status ${repr(status)}, ` +
          `expected one of ${list(FAILURE_STATUSES)}`,
      );
    } else if (!truthy(get(answer, 'error_type'))) {
      problems.push(
        `failed interaction ${iid}: no error_type (end it with a status and error type)`,
      );
    }
  }

  for (const r of runs) {
    const parent = get(r, 'parent_interaction_id');
    const parentId = key(parent);
    if (truthy(parent) && !(parentId !== null && byInteraction.has(parentId))) {
      notes.push(
        `task ${text(get(r, 'task_name'))}: parent_interaction_id ${text(parent)} not in this capture`,
      );
    }
    print(`run: ${repr(pick(r, RUN_FIELDS))}`);
  }

  for (const [seen, count] of clientsSeen) {
    if (count > 1) {
      notes.push(
        `mcp_client_seen ${seen}: ${count} times in one window (several processes, or a restart?)`,
      );
    }
  }
  for (const t of toolCalls) {
    const iid = key(get(t, 'interaction_id'));
    const joined = iid !== null && answers.has(iid); // the calling answer, not any event sharing the ID
    print(`mcp call: ${repr(pick(t, MCP_CALL_FIELDS))} ${joined ? 'joined' : ''}`);
  }
  if (toolCalls.length) {
    const named = toolCalls.filter((t) => truthy(get(t, 'client_name'))).length;
    print(`mcp client_name: on ${named} of ${toolCalls.length} tool calls`);
  }

  for (const name of opts.expectLegacy) {
    if (!legacy.count(name)) {
      problems.push(`legacy event ${name} was not sent (it must keep sending during migration)`);
    }
  }
  for (const name of opts.absent) {
    // legacy provenance only: an AI event may share the legacy event's name
    if (legacy.count(name)) {
      problems.push(`legacy ${name} sent ${legacy.count(name)} times; its switch is off`);
    }
  }
  // browser AI events carry no wrapperLibrary: trackAi must follow the switch too
  const wrapper = (m: JsonObject) => obj(obj(m.get('context')).get('wrapperLibrary'));
  const sdkEvents = events.filter((m) => isSdkName(get(wrapper(m), 'name'))).length;
  if (opts.noAiEvents && sdkEvents) {
    problems.push(`${sdkEvents} AI SDK events sent with the AI events switch off`);
  }
  if (opts.noAiEvents && browserEvents) {
    problems.push(
      `${browserEvents} browser AI events sent with the AI events switch off (trackAi not gated on it)`,
    );
  }
  if (opts.expectJoins && !opts.noAiEvents && !answers.size) {
    // browser events alone hide the server side
    problems.push('no server ai_response_received captured (--expect-joins needs the server side)');
  }
  if (!opts.noAiEvents && !sdkEvents && !browserEvents) {
    // a silent recorder must not pass
    problems.push('no AI events captured (recorder not wired, or the AI events switch is off)');
  }

  const sdks = new Counter();
  for (const m of events) {
    if (obj(m.get('properties')).get('source') !== 'client' && wrapper(m).size) {
      sdks.add(repr(get(wrapper(m), 'name')));
    }
  }
  print(`events: ${names.repr()}`);
  print(`legacy or other events (no wrapperLibrary): ${legacy.repr()}`);
  print(`sdks: {${[...sdks].map(([k, v]) => `${k}: ${v}`).join(', ')}}`);
  print(`interactions: ${byInteraction.size}`);
  for (const n of notes) print(`note: ${n}`);
  for (const p of problems) print(`FAIL: ${p}`);
  print(`RESULT: ${problems.length ? 'FAIL' : 'PASS'}`);
  return problems.length ? 1 : 0;
}
