// USD per 1M tokens for Claude Haiku 4.5 on each cloud; registered in index.ts and reused by its test.
// Check your cloud's price list: Bedrock and Vertex AI bill Anthropic models themselves.
export const MODEL = 'claude-haiku-4-5';
export const PRICE = {
  inputPerMtok: 1,
  outputPerMtok: 5,
  cachedInputPerMtok: 0.1,
  cacheWritePerMtok: 1.25,
};
