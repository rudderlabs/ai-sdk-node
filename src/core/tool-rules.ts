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
export function toolResultValue(content: unknown): unknown {
  if (typeof content === 'string') return parseToolValue(content);
  if (Array.isArray(content) && content.length === 1) {
    const block = content[0] as { type?: unknown; text?: unknown } | null;
    if (block?.type === 'text' && typeof block.text === 'string') return parseToolValue(block.text);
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
