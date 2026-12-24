/**
 * `@rudderstack/ai`: automatic RudderStack AI events (spec v0.4).
 *
 * Integrations live in sub-paths: `@rudderstack/ai/openai`, `/anthropic`, `/bedrock`,
 * `/google-genai`, `/openai-agents`, `/vercel-ai-sdk`, `/langchain`, `/claude-agent-sdk` and
 * `/mcp` (MCP servers); request middleware in `/middleware`; OpenTelemetry spans in `/tracing`.
 *
 * @packageDocumentation
 */
export {
  trackAction,
  trackLimitReached,
  type TrackActionOptions,
  type TrackLimitReachedOptions,
} from './core/actions.js';
export {
  configure,
  // eslint-disable-next-line @typescript-eslint/no-deprecated -- 0.2.0 export, removed in 1.0
  isCaptureContentEnabled,
  type ConfigureOptions,
  type Limits,
} from './core/config.js';
export type { CaptureContent, CaptureContentPolicy, SpanCapturePolicy } from './core/capture.js';
export { LIBRARY_NAME, SPEC_VERSION, SYSTEM_ANONYMOUS_ID } from './core/constants.js';
export {
  aiContext,
  currentContext,
  currentInteraction,
  type AiContextValues,
} from './core/context.js';
export {
  RudderStackAiError,
  type ErrorInfo,
  type ErrorKind,
  type OnErrorFn,
} from './core/debug.js';
export { classifyError, errorTypeForError, statusForError, type ErrorType } from './core/errors.js';
/* eslint-disable @typescript-eslint/no-deprecated -- resolveInteractionForCall: 0.2.0 export, removed in 1.0 */
export {
  Interaction,
  aiInteraction,
  resolveInteractionForCall,
  startInteraction,
  type CallOptions,
  type EndOptions,
  type InteractionOptions,
  type InteractionUsage,
  type InteractionUsageEntry,
  type LlmCall,
  type PausedInteraction,
  type PauseOptions,
  type StartInteractionOptions,
  type ToolCall,
  type ToolResult,
} from './core/interaction.js';
/* eslint-enable @typescript-eslint/no-deprecated */
export type { CookieInput, RequestLike } from './core/cookies.js';
export { maskText, type RedactFn } from './core/redact.js';
export type { EventRules, ToolEventRule } from './core/tool-rules.js';
export { aiTask, flush, shutdown, type FlushOptions, type TaskOptions } from './core/task.js';
export {
  trackClassification,
  type TrackClassificationOptions,
  type ClassifierOptions,
  type ClassifyFn,
  type ClassifyResult,
  type ClassifyTurn,
  type TurnMessage,
} from './core/classify.js';
export {
  clearPrices,
  estimateCost,
  registerPrice,
  registerPrices,
  type CostOptions,
  type CreditCall,
  type CreditsFn,
  type ModelPrice,
  type TokenPrice,
} from './core/pricing.js';
export {
  trackScore,
  type EvaluateFn,
  type EvaluationTurn,
  type Evaluator,
  type Score,
  type TrackScoreOptions,
} from './core/score.js';
export type {
  ActionType,
  AnalyticsClient,
  AttachmentType,
  BlockReason,
  Confidence,
  Integration,
  MessageContext,
  PauseReason,
  ResponseStatus,
  ServiceTier,
  Surface,
  TrackMessage,
  Trigger,
} from './core/types.js';
export { VERSION } from './version.js';

export { span, type SpanOptions, type SpanHandle } from './core/span.js';
export { joinInteraction, type JoinInteractionOptions } from './core/join.js';
