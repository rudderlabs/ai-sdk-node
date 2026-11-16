/**
 * The message shape passed to {@link AnalyticsClient.track}. It matches what
 * `@rudderstack/rudder-sdk-node` accepts. This package always sets `properties`,
 * `context` and `timestamp`, plus `userId` and/or `anonymousId`; they are optional
 * here so existing clients' `track()` signatures are assignable.
 */
export interface TrackMessage {
  event: string;
  userId?: string;
  anonymousId?: string;
  properties?: Record<string, unknown>;
  context?: Record<string, unknown>;
  timestamp?: Date;
}

/**
 * Your existing RudderStack client, such as `new Analytics(writeKey, { dataPlaneUrl })`
 * from `@rudderstack/rudder-sdk-node`. Anything with a compatible `track()` works.
 * This package never creates a client of its own.
 */
export interface AnalyticsClient {
  track(message: TrackMessage): unknown;
  /** Sends queued events now. `aiTask` calls it (and awaits it) when the task ends. */
  flush?(callback?: (error?: unknown) => void): unknown;
}

/**
 * The adapter that produced an event, sent as `context.wrapperLibrary.integration`.
 * `manual` means no adapter recorded a model call (for example `trackAction`); `mcp` means an MCP
 * server wrapped with `wrapMcpServer`; `tracing` and
 * `tracing/vercel-ai-sdk` mean calls came from OpenTelemetry spans (`productEvents`).
 */
export type Integration =
  | 'openai'
  | 'openai-agents'
  | 'anthropic'
  | 'bedrock'
  | 'google-adk'
  | 'google-genai'
  | 'vercel-ai-sdk'
  | 'langchain'
  | 'claude-agent-sdk'
  | 'claude-managed-agents'
  | 'mastra'
  | 'mcp'
  | 'manual'
  | 'tracing'
  | 'tracing/vercel-ai-sdk';

/**
 * Final status of an answer, sent as `response_status`. `paused`: the run waits for something
 * outside it (see {@link PauseReason}). `incomplete`: it stopped at a cap (max turns, max output
 * tokens, a budget); `error_type` names the cap. `blocked`: the app declined to answer on purpose
 * (see {@link BlockReason}).
 */
export type ResponseStatus =
  'success' | 'error' | 'timeout' | 'cancelled' | 'paused' | 'incomplete' | 'blocked';

/** What a `paused` run waits for, sent as `pause_reason`. */
export type PauseReason = 'approval' | 'human_input' | 'deferred_tool' | 'auth_required' | 'other';

/** Why a `blocked` answer was declined, sent as `block_reason`. */
export type BlockReason = 'guardrail' | 'policy' | 'unsupported' | 'skipped' | 'other';

/** How confident the agent was in its answer, sent as `confidence`. Set by the app. */
export type Confidence = 'low' | 'medium' | 'high';

/** Where the user met the AI, sent as `surface`. Set by the app: the SDK cannot tell. */
export type Surface =
  | 'web'
  | 'mobile'
  | 'slack'
  | 'teams'
  | 'email'
  | 'chatgpt_app'
  | 'claude_app'
  | 'ide'
  | 'api'
  | 'other';

/** The tier that served a model call, sent as `service_tier`. */
export type ServiceTier = 'batch' | 'flex' | 'standard' | 'fast' | 'other';

/** Kinds of files attached to a prompt, sent as `attachment_types`. */
export type AttachmentType = 'image' | 'audio' | 'video' | 'pdf' | 'file';

/** Who started the interaction: a person (`user`) or the app itself (`system`). */
export type Trigger = 'user' | 'system';

/** Standard `ai_user_action` action types. */
export type ActionType =
  | 'feedback_given'
  | 'feedback_retracted'
  | 'feedback_dismissed'
  | 'copied_response'
  | 'shared'
  | 'exported'
  | 'reported'
  | 'regenerated'
  | 'accepted'
  | 'rejected'
  | 'edited'
  | 'reverted'
  | 'clicked_through';

/** Extra message context merged into every event, such as `{ app: { build: '7' } }`. */
export type MessageContext = Record<string, unknown>;
