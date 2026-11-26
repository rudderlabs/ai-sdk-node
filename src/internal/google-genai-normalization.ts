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

/** STOP with a tool becomes tool_calls; blocked prompts become content_filter; unknown values pass through. */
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
