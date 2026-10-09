import { defineConfig } from 'tsdown';

export default defineConfig({
  entry: {
    index: 'src/index.ts',
    openai: 'src/openai/index.ts',
    anthropic: 'src/anthropic/index.ts',
    'vercel-ai-sdk': 'src/vercel-ai-sdk/index.ts',
    langchain: 'src/langchain/index.ts',
    'claude-agent-sdk': 'src/claude-agent-sdk/index.ts',
  },
  format: ['esm', 'cjs'],
  platform: 'node',
  target: 'node24',
  dts: true,
  sourcemap: true,
  clean: true,
  // Provider SDKs are optional peers: never bundle them.
  external: [/^openai/, /^@anthropic-ai\//, /^ai$/, /^@ai-sdk\//, /^@langchain\//],
});
