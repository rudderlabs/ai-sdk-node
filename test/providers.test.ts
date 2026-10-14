// The shared provider table (spec/fixtures/providers-v0.1.json); the Python SDK checks the same file.
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import {
  normalizeProvider,
  PROVIDER_ALIASES,
  ROUTERS,
  routedModel,
  routedProvider,
} from '../src/core/provider-normalization.ts';
import { aiSdkProviderName } from '../src/internal/ai-sdk-provider.ts';

const fixture = JSON.parse(
  readFileSync(new URL('../spec/fixtures/providers-v0.1.json', import.meta.url), 'utf8'),
) as {
  aliases: Record<string, string>;
  routers: string[];
  cases: Array<{ input: string; expected: string }>;
  router_cases: Array<{ provider: string; model: string; expected: string }>;
  requested_model_cases: Array<{
    requested: string;
    served: string | null;
    expected: string | null;
  }>;
};

describe('provider table', () => {
  it('loads directly with Node native TypeScript support', () => {
    execFileSync(
      process.execPath,
      ['--input-type=module', '--eval', "await import('./src/core/provider-normalization.ts')"],
      { cwd: fileURLToPath(new URL('..', import.meta.url)) },
    );
  });

  it('embeds the shared table', () => {
    expect(PROVIDER_ALIASES).toEqual(fixture.aliases);
    expect([...ROUTERS]).toEqual(fixture.routers);
  });

  it.each(fixture.cases)('normalises $input', ({ input, expected }) => {
    expect(normalizeProvider(input)).toBe(expected);
  });

  it.each(fixture.router_cases)(
    'reports $provider $model under $expected',
    ({ provider, model, expected }) => {
      expect(routedProvider(provider, model)).toBe(expected);
    },
  );

  it.each(fixture.requested_model_cases)(
    'requested $requested, served $served',
    ({ requested, served, expected }) => {
      expect(routedModel(requested, served) ?? null).toBe(expected);
    },
  );

  it('keeps the AI SDK provider names main sends', () => {
    expect(aiSdkProviderName('google.generative-ai.chat')).toBe('gcp.gemini');
    expect(aiSdkProviderName('google.vertex.chat')).toBe('gcp.vertex_ai');
    expect(aiSdkProviderName('vertex.anthropic.messages')).toBe('vertex');
    expect(aiSdkProviderName('amazon-bedrock')).toBe('aws.bedrock');
    expect(aiSdkProviderName('azure.responses')).toBe('azure.ai.openai');
    expect(aiSdkProviderName('mistral.chat')).toBe('mistral');
    expect(aiSdkProviderName('gateway')).toBe('gateway');
  });
});
