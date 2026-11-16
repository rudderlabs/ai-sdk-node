import { defineConfig } from 'tsdown';

export default defineConfig([
  {
    entry: {
      index: 'src/index.ts',
      openai: 'src/openai/index.ts',
      'openai-agents': 'src/openai-agents/index.ts',
      anthropic: 'src/anthropic/index.ts',
      bedrock: 'src/bedrock/index.ts',
      'google-adk': 'src/google-adk/index.ts',
      'google-genai': 'src/google-genai/index.ts',
      'vercel-ai-sdk': 'src/vercel-ai-sdk/index.ts',
      langchain: 'src/langchain/index.ts',
      'claude-agent-sdk': 'src/claude-agent-sdk/index.ts',
      'claude-managed-agents': 'src/claude-managed-agents/index.ts',
      mastra: 'src/mastra/index.ts',
      mcp: 'src/mcp/index.ts',
      middleware: 'src/middleware/index.ts',
      tracing: 'src/tracing/index.ts',
      'tracing-vercel-ai-sdk': 'src/tracing/vercel-ai-sdk/index.ts',
      testing: 'src/testing/index.ts',
    },
    format: ['esm', 'cjs'],
    platform: 'node',
    target: 'node24',
    dts: true,
    sourcemap: true,
    clean: true,
    // Provider SDKs, the MCP SDK and OpenTelemetry are optional peers: never bundle them.
    deps: {
      neverBundle: [
        /^openai/,
        /^@openai\/agents/,
        /^@anthropic-ai\//,
        /^@aws-sdk\//,
        /^@google\/(genai|adk)/,
        /^ai$/,
        /^@ai-sdk\//,
        /^@langchain\//,
        /^@mastra\//,
        /^@opentelemetry\//,
        /^@modelcontextprotocol\//,
      ],
    },
  },
  // The `rudderstack-ai` bin (npx @rudderstack/ai check): its own ESM bundle, imported by no entry.
  {
    entry: { cli: 'src/cli.ts' },
    format: ['esm'],
    platform: 'node',
    target: 'node24',
    dts: false,
    sourcemap: true,
    clean: false,
  },
]);
