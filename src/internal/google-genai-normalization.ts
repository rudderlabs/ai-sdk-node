import { geminiFinishReason } from '../core/provider-normalization.js';

export interface UsageMetadata {
  promptTokenCount?: number;
  candidatesTokenCount?: number;
  thoughtsTokenCount?: number;
  cachedContentTokenCount?: number;
  toolUsePromptTokenCount?: number;
}
export interface Usage {
  inputTokens: number;
  outputTokens: number;
  reasoningTokens: number | undefined;
  cachedInputTokens: number;
}

const count = (v: unknown): number =>
  typeof v === 'number' && Number.isFinite(v) && v > 0 ? Math.round(v) : 0;

export function usageOf(usage: UsageMetadata | undefined): Usage | undefined {
  if (!usage) return undefined;
  const thoughts = usage.thoughtsTokenCount;
  return {
    inputTokens: count(usage.promptTokenCount) + count(usage.toolUsePromptTokenCount),
    outputTokens: count(usage.candidatesTokenCount) + count(thoughts),
    reasoningTokens: typeof thoughts === 'number' ? count(thoughts) : undefined,
    cachedInputTokens: count(usage.cachedContentTokenCount),
  };
}

/**
 * Gemini's `finishReason` as a spec `finish_reason`; unknown values pass through. Gemini says
 * `STOP` for a function call too, so a call in the parts makes it `tool_calls`. A blocked
 * prompt (no candidates, a `promptFeedback.blockReason`) is `content_filter`.
 */
export function finishReasonOf(
  response: {
    candidates?: Array<{ finishReason?: string }>;
    promptFeedback?: { blockReason?: string };
  },
  calledTool: boolean,
): string | undefined {
  const raw = response.candidates?.[0]?.finishReason;
  if (raw === undefined) return response.promptFeedback?.blockReason ? 'content_filter' : undefined;
  if (raw === 'STOP' && calledTool) return 'tool_calls';
  return geminiFinishReason(raw);
}
