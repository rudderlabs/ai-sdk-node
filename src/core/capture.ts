/** Content capture policy: `captureContent` as a boolean or a per-feature object. */
import { warnOnce } from './debug.js';
import { state } from './state.js';

/** Which kinds of span content the tracing exporter and SDK spans keep (masked). */
export interface SpanCapturePolicy {
  /** Kinds not set here: message and tool-call content. Not URLs: `http` must be set itself. */
  default?: boolean | undefined;
  /** Prompt/completion text, system instructions, retrieval, error text and message/choice events. */
  messages?: boolean | undefined;
  /** `gen_ai.tool.call.arguments` and `gen_ai.tool.call.result`. */
  toolCalls?: boolean | undefined;
  /** `url.path`, and `url.full` / `http.url` / `http.target` without the query string. Off unless set. */
  http?: boolean | undefined;
}

/**
 * Per-feature capture: a feature key beats `default`; a key not set falls through to the level
 * above (global, then interaction, MCP wrapper or tracing exporter). Masking and caps always apply.
 */
export interface CaptureContentPolicy {
  /** Features not set at this level. */
  default?: boolean | undefined;
  /** `prompt_text` and `response_text`. */
  answerText?: boolean | undefined;
  /** Per-call `input_messages`, `output_text` and `output_tool_calls` on `ai_llm_response_received`. */
  llmCalls?: boolean | undefined;
  /** Span content; a boolean sets every kind except `http`. */
  spans?: boolean | SpanCapturePolicy | undefined;
  /** `feedback_text` and `capability_detail`. */
  feedbackText?: boolean | undefined;
  /** Score `explanation`. */
  scoreExplanation?: boolean | undefined;
  /**
   * `intent_summary`. Only this key gates it (`default` and a boolean `captureContent` do not):
   * unset keeps it sent whenever the classifier or `trackClassification` provides one.
   */
  intentSummary?: boolean | undefined;
  /** MCP `call_reason`. */
  callReason?: boolean | undefined;
  /** MCP `error_message`. */
  errorMessage?: boolean | undefined;
}

/** `captureContent` at any level: `true`/`false` set every feature, an object sets some. */
export type CaptureContent = boolean | CaptureContentPolicy;

const FEATURES = [
  'answerText',
  'llmCalls',
  'feedbackText',
  'scoreExplanation',
  'callReason',
  'errorMessage',
] as const;
type Feature = (typeof FEATURES)[number];
const POLICY_KEYS = new Set(['default', 'spans', 'intentSummary', ...FEATURES]);
const SPAN_KEYS = new Set(['default', 'messages', 'toolCalls', 'http']);

/** The policy in force for one interaction, MCP request or exported span. */
export interface ResolvedCapture {
  readonly answerText: boolean;
  readonly llmCalls: boolean;
  readonly feedbackText: boolean;
  readonly scoreExplanation: boolean;
  readonly callReason: boolean;
  readonly errorMessage: boolean;
  /** `undefined`: not set at any level, so `intent_summary` is sent as before the policy. */
  readonly intentSummary: boolean | undefined;
  /** The `default` chain alone, for custom properties named `intent_summary`. */
  readonly fallback: boolean;
  readonly spans: {
    readonly messages: boolean;
    readonly toolCalls: boolean;
    readonly http: boolean;
  };
  /** Any text feature on: the old boolean meaning. */
  readonly any: boolean;
}

const isObject = (v: unknown): v is Record<string, unknown> =>
  typeof v === 'object' && v !== null && !Array.isArray(v);

function checkKeys(value: Record<string, unknown>, keys: Set<string>, where: string): void {
  for (const [key, v] of Object.entries(value)) {
    if (!keys.has(key)) throw new TypeError(`${where}.${key} is not a captureContent option`);
    if (key === 'spans' && where === 'captureContent') continue;
    if (v !== undefined && typeof v !== 'boolean')
      throw new TypeError(`${where}.${key} must be a boolean`);
  }
}

/**
 * `captureContent` as one level (`undefined` = not set). An object is validated (a `TypeError` for
 * an unknown key or a non-boolean value); anything else is coerced with `Boolean()`, as before the
 * object form, with a warning when it was not a boolean.
 */
export function captureContentOf(value: unknown): CaptureContent | undefined {
  if (value === undefined || value === null) return undefined;
  if (!isObject(value)) {
    if (typeof value !== 'boolean')
      warnOnce(
        'capture-content-coerced',
        `captureContent ${typeof value} read as ${String(Boolean(value))}; pass a boolean or an object`,
      );
    return Boolean(value);
  }
  checkKeys(value, POLICY_KEYS, 'captureContent');
  const spans = value.spans;
  if (spans !== undefined && typeof spans !== 'boolean') {
    if (!isObject(spans))
      throw new TypeError('captureContent.spans must be a boolean or an object');
    checkKeys(spans, SPAN_KEYS, 'captureContent.spans');
  }
  return value;
}

type Level = CaptureContent | undefined;

/** First set value walking from the most specific level up. */
function walk(
  levels: readonly Level[],
  pick: (level: CaptureContent) => boolean | undefined,
): boolean | undefined {
  for (let i = levels.length - 1; i >= 0; i--) {
    const level = levels[i];
    if (level === undefined) continue;
    const v = pick(level);
    if (v !== undefined) return v;
  }
  return undefined;
}

const feature = (f: Feature) => (level: CaptureContent) =>
  typeof level === 'boolean' ? level : (level[f] ?? level.default);

function spanKind(kind: 'messages' | 'toolCalls') {
  return (level: CaptureContent): boolean | undefined => {
    if (typeof level === 'boolean') return level;
    const spans = level.spans;
    if (typeof spans === 'boolean') return spans;
    return spans?.[kind] ?? spans?.default ?? level.default;
  };
}

const httpKind = (level: CaptureContent): boolean | undefined =>
  typeof level === 'boolean' || typeof level.spans !== 'object' ? undefined : level.spans.http;

/**
 * Resolves `captureContent` levels, most general first (`[global, interaction]`,
 * `[global, mcpWrapper]`, `[global, exporter]`): per key, the level's key, else its `default`, else
 * the level above; nothing set means off. `intentSummary` and `spans.http` count only where set.
 */
export function resolveCapture(raw: readonly unknown[]): ResolvedCapture {
  // Any non-object value is read with Boolean(), as before the object form.
  const levels: Level[] = raw.map((l) =>
    l === undefined || l === null
      ? undefined
      : isObject(l)
        ? (l as CaptureContentPolicy)
        : Boolean(l),
  );
  const get = (f: Feature) => walk(levels, feature(f)) ?? false;
  const answerText = get('answerText');
  const llmCalls = get('llmCalls');
  const feedbackText = get('feedbackText');
  const scoreExplanation = get('scoreExplanation');
  const callReason = get('callReason');
  const errorMessage = get('errorMessage');
  const spans = {
    messages: walk(levels, spanKind('messages')) ?? false,
    toolCalls: walk(levels, spanKind('toolCalls')) ?? false,
    http: walk(levels, httpKind) ?? false,
  };
  const intentSummary = walk(levels, (l) => (typeof l === 'boolean' ? undefined : l.intentSummary));
  return {
    answerText,
    llmCalls,
    feedbackText,
    scoreExplanation,
    callReason,
    errorMessage,
    intentSummary,
    fallback: walk(levels, (l) => (typeof l === 'boolean' ? l : l.default)) ?? false,
    spans,
    any:
      answerText ||
      llmCalls ||
      feedbackText ||
      scoreExplanation ||
      callReason ||
      errorMessage ||
      intentSummary === true ||
      spans.messages ||
      spans.toolCalls ||
      spans.http,
  };
}

/** Span content kinds kept, as resolved. */
export type SpanCapture = ResolvedCapture['spans'];

/** `false` for every feature (no level set). */
export const NO_CAPTURE: ResolvedCapture = resolveCapture([]);

/** Content property name (snake_case) to the policy that gates it. */
export function capturesField(capture: ResolvedCapture, field: string): boolean {
  switch (field) {
    case 'prompt_text':
    case 'response_text':
      return capture.answerText;
    case 'feedback_text':
    case 'capability_detail':
      return capture.feedbackText;
    case 'explanation':
      return capture.scoreExplanation;
    case 'intent_summary':
      return capture.intentSummary ?? capture.fallback;
    case 'call_reason':
      return capture.callReason;
    case 'error_message':
      return capture.errorMessage;
    case 'input_messages':
    case 'output_text':
    case 'output_tool_calls':
      return capture.llmCalls;
    default:
      return capture.any;
  }
}

/** The policy for code running now: the current interaction's, else the global setting. */
export function currentCapture(): ResolvedCapture {
  return (
    state.interactionStore.getStore()?.capture ?? resolveCapture([state.config.captureContent])
  );
}

/**
 * Throws the `TypeError` of an invalid `captureContent` object in caller options, at the call site
 * and before any tracking starts (later resolution runs inside the SDK's guards).
 */
export function checkCaptureContent(options: { captureContent?: unknown } | undefined): void {
  let value: unknown;
  try {
    value = options?.captureContent;
  } catch {
    return; // Unreadable options stay contained, as everywhere else.
  }
  captureContentOf(value);
}
