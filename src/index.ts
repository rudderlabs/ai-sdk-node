/**
 * `@rudderstack/ai`: automatic RudderStack AI events (spec v0.2).
 *
 * Integrations live in sub-paths: `@rudderstack/ai/openai`, `/anthropic`,
 * `/vercel-ai-sdk`, `/langchain` and `/claude-agent-sdk`; request middleware in `/middleware`.
 *
 * @packageDocumentation
 */
export { trackAction, type TrackActionOptions } from './core/actions.js';
export { configure, isCaptureContentEnabled, type ConfigureOptions } from './core/config.js';
export { LIBRARY_NAME, SPEC_VERSION, SYSTEM_ANONYMOUS_ID } from './core/constants.js';
export {
  aiContext,
  currentContext,
  currentInteraction,
  type AiContextValues,
} from './core/context.js';
export { errorTypeForError, statusForError } from './core/errors.js';
export {
  Interaction,
  aiInteraction,
  resolveInteractionForCall,
  startInteraction,
  type EndOptions,
  type InteractionOptions,
  type LlmCall,
  type StartInteractionOptions,
  type ToolCall,
  type ToolResult,
} from './core/interaction.js';
export type { RedactFn } from './core/redact.js';
export type { EventRules, ToolEventRule } from './core/tool-rules.js';
export { aiTask, flush, shutdown, type TaskOptions } from './core/task.js';
export type {
  ClassifierOptions,
  ClassifyFn,
  ClassifyResult,
  ClassifyTurn,
  TurnMessage,
} from './core/classify.js';
export {
  clearPrices,
  estimateCost,
  registerPrice,
  registerPrices,
  type ModelPrice,
} from './core/pricing.js';
export type {
  ActionType,
  AnalyticsClient,
  Integration,
  MessageContext,
  ResponseStatus,
  TrackMessage,
  Trigger,
} from './core/types.js';
export { VERSION } from './version.js';
