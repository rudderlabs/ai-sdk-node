// USD per 1M tokens for Claude Haiku 4.5, cache writes per TTL; registered in index.ts and reused by
// its test. https://docs.anthropic.com/en/docs/about-claude/pricing
export const MODEL = 'claude-haiku-4-5';
export const PRICE = {
  inputPerMtok: 1,
  outputPerMtok: 5,
  cachedInputPerMtok: 0.1,
  cacheWritePerMtok: 1.25,
  cacheWrite1hPerMtok: 2,
};
