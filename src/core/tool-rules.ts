/**
 * Declared tool events (`configure({ eventRules: { tools } })`): each rule turns calls of one
 * tool into a track event the customer names.
 */

// Tool arguments and results have whatever shape the tool defines, so rules read them untyped.
/* eslint-disable @typescript-eslint/no-explicit-any */

/** One tool rule: the event a call of the tool becomes, its extra properties and a filter. */
export interface ToolEventRule {
  /** The event name, for example `ticket_created`. Names starting with `ai_` or `mcp_` are reserved. */
  event: string;
  /**
   * Extra properties from the call's arguments and result (as far as the integration saw them;
   * `undefined` otherwise). SDK-owned property names are ignored. If it throws, or its output would
   * take the event over the 30,000-byte properties budget, the event is sent without them.
   */
  properties?: ((args: any, result: any) => Record<string, unknown> | null | undefined) | undefined;
  /** Send the event only when this returns true. If it throws, the event is not sent. */
  when?: ((args: any, result: any) => unknown) | undefined;
}

/** Rules for {@link ConfigureOptions.eventRules}. */
export interface EventRules {
  /** Tool name to the event name, or to a full {@link ToolEventRule}. */
  tools?: Record<string, string | ToolEventRule> | undefined;
}

const RULE_KEYS = new Set(['event', 'properties', 'when']);

/** Validates and normalises `eventRules.tools`. Throws on a rule that can never be sent. */
export function toolRules(rules: EventRules | null | undefined): Map<string, ToolEventRule> {
  const out = new Map<string, ToolEventRule>();
  for (const [tool, value] of Object.entries(rules?.tools ?? {})) {
    const rule: ToolEventRule = typeof value === 'string' ? { event: value } : { ...value };
    if (typeof rule.event !== 'string' || rule.event === '')
      throw new TypeError(`eventRules.tools.${tool}: event must be a non-empty string`);
    if (rule.event.startsWith('ai_') || rule.event.startsWith('mcp_'))
      throw new TypeError(
        `eventRules.tools.${tool}: event names starting with ai_ or mcp_ are reserved (${rule.event})`,
      );
    for (const fn of ['properties', 'when'] as const) {
      if (rule[fn] !== undefined && typeof rule[fn] !== 'function')
        throw new TypeError(`eventRules.tools.${tool}.${fn} must be a function`);
    }
    // A misspelt key would silently drop the customer's filter or properties.
    const unknown = Object.keys(rule).filter((k) => !RULE_KEYS.has(k));
    if (unknown.length)
      throw new TypeError(`eventRules.tools.${tool}: unknown keys ${unknown.join(', ')}`);
    out.set(tool, rule);
  }
  return out;
}

/**
 * An Anthropic `tool_result` content as rules see it: a string or a single text block is parsed
 * like an OpenAI tool output (JSON text becomes its value); other content (several blocks,
 * images) stays as sent.
 */
export function toolResultValue(content: unknown, read?: ResultReader): unknown {
  return parseToolValue(toolResultContent(content, read));
}

type ResultReader = (owner: object, key: string | number) => unknown;

/** Unwraps a single text block without parsing the original tool output. */
export function toolResultContent(
  content: unknown,
  read: ResultReader = (owner, key) => (owner as Record<string | number, unknown>)[key],
): unknown {
  if (Array.isArray(content) && read(content, 'length') === 1) {
    const block = read(content, 0) as object | null | undefined;
    if (block != null && read(block, 'type') === 'text' && typeof read(block, 'text') === 'string')
      return read(block, 'text');
  }
  return content;
}

/** A JSON-encoded tool argument or result, parsed; anything else as is. */
export function parseToolValue(value: unknown): unknown {
  if (typeof value !== 'string') return value;
  try {
    return JSON.parse(value) as unknown;
  } catch {
    return value;
  }
}

// Bound output inspection even when content capture is disabled.
const TOOL_OUTPUT_PARSE_LIMIT = 65536;

/** The one vendor output convention wrappers read, without replacing framework failures. */
export function toolResultOutcome<
  T extends { result?: unknown; error?: boolean | undefined; errorType?: string | undefined },
>(outcome: T, options: { parseResult?: boolean; decoded?: boolean } = {}): T {
  // Wrappers needing a decoded result classify that same value, never a second decode.
  const parseResult = options.parseResult === true;
  // An already decoded value (such as a Bedrock json block) is a JSON string, not JSON text.
  if (options.decoded === true && typeof outcome.result === 'string') return outcome;
  // The decoded result callbacks receive keeps its unbounded shape; only the check's own parse is capped.
  if (parseResult && typeof outcome.result === 'string')
    outcome = { ...outcome, result: parseToolValue(outcome.result) };
  if (outcome.error) return outcome;
  let value = outcome.result;
  if (typeof value === 'string') {
    if (parseResult || value.length > TOOL_OUTPUT_PARSE_LIMIT) return outcome;
    const trimmed = value.trimStart();
    if (!trimmed.startsWith('{') || !trimmed.includes('successful')) return outcome;
    try {
      value = JSON.parse(trimmed) as unknown;
    } catch {
      return outcome;
    }
  }
  if (value === null || typeof value !== 'object') return outcome;
  const prototype: unknown = Object.getPrototypeOf(value);
  if (prototype !== Object.prototype && prototype !== null) return outcome;
  if (
    !Object.hasOwn(value, 'successful') ||
    (value as { successful?: unknown }).successful !== false
  )
    return outcome;
  return { ...outcome, error: true, errorType: 'api_error', outputFailure: true };
}
