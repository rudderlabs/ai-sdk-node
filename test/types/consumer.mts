// An ESM app's view of the package: `npm run check:types` type-checks this file against the built
// dist/*.d.mts. Every entry point is loaded, so a public type that uses a stripped @internal member fails here.
import { startInteraction } from '@rudderstack/ai';

export * as index from '@rudderstack/ai';
export * as openai from '@rudderstack/ai/openai';
export * as openaiAgents from '@rudderstack/ai/openai-agents';
export * as anthropic from '@rudderstack/ai/anthropic';
export * as bedrock from '@rudderstack/ai/bedrock';
export * as googleAdk from '@rudderstack/ai/google-adk';
export * as googleGenai from '@rudderstack/ai/google-genai';
export * as vercelAiSdk from '@rudderstack/ai/vercel-ai-sdk';
export * as langchain from '@rudderstack/ai/langchain';
export * as claudeAgentSdk from '@rudderstack/ai/claude-agent-sdk';
export * as mastra from '@rudderstack/ai/mastra';
export * as mcp from '@rudderstack/ai/mcp';
export * as middleware from '@rudderstack/ai/middleware';
export * as tracing from '@rudderstack/ai/tracing';
export * as tracingVercelAiSdk from '@rudderstack/ai/tracing/vercel-ai-sdk';
export * as testing from '@rudderstack/ai/testing';

const interaction = startInteraction();
interaction.recordToolCall(1, [{ id: 'call_1', name: 'search' }]);
interaction.recordToolResult('call_1', { durationMs: 5 });
interaction.recordToolResult('call_1', {});
