// The middleware against every supported AI SDK major: v5 (LanguageModelV2, flat usage),
// v6 (LanguageModelV3) and v7 (LanguageModelV4, both nested usage). `ai-v5` and `ai-v6` are
// npm aliases; the peer-version CI job swaps them, and `ai`, for the lowest and latest releases.
import { readFileSync } from 'node:fs';
import * as v7 from 'ai';
import * as v5 from 'ai-v5';
import { MockLanguageModelV2 } from 'ai-v5/test';
import * as v6 from 'ai-v6';
import { MockLanguageModelV3 } from 'ai-v6/test';
import { convertArrayToReadableStream, MockLanguageModelV4 } from 'ai/test';
import { describe, expect, it } from 'vitest';
import { aiInteraction } from '../src/index.ts';
import { rudderstackMiddleware } from '../src/vercel-ai-sdk/index.ts';
import { setup } from './helpers.ts';

interface Tokens {
  /** Input tokens including cache reads and writes. */
  input: number;
  cacheRead: number;
  cacheWrite: number;
  /** Output tokens including reasoning. */
  output: number;
  reasoning: number;
}

/* eslint-disable @typescript-eslint/no-explicit-any -- each major has its own model types */
interface Sdk {
  pkg: string;
  major: number;
  ai: any;
  Mock: any;
  /** Provider-level usage in this major's shape. */
  usage: (t: Tokens) => unknown;
  stop: unknown;
  toolCalls: unknown;
}

const nested = (t: Tokens) => ({
  inputTokens: {
    total: t.input,
    noCache: t.input - t.cacheRead - t.cacheWrite,
    cacheRead: t.cacheRead,
    cacheWrite: t.cacheWrite,
  },
  outputTokens: { total: t.output, text: t.output - t.reasoning, reasoning: t.reasoning },
});

const SDKS: Sdk[] = [
  {
    pkg: 'ai-v5',
    major: 5,
    ai: v5,
    Mock: MockLanguageModelV2,
    // LanguageModelV2Usage has no cache-write field: Anthropic reports it in provider metadata.
    usage: (t) => ({
      inputTokens: t.input,
      outputTokens: t.output,
      totalTokens: t.input + t.output,
      reasoningTokens: t.reasoning,
      cachedInputTokens: t.cacheRead,
    }),
    stop: 'stop',
    toolCalls: 'tool-calls',
  },
  {
    pkg: 'ai-v6',
    major: 6,
    ai: v6,
    Mock: MockLanguageModelV3,
    usage: nested,
    stop: { unified: 'stop', raw: 'stop' },
    toolCalls: { unified: 'tool-calls', raw: 'tool_calls' },
  },
  {
    pkg: 'ai',
    major: 7,
    ai: v7,
    Mock: MockLanguageModelV4,
    usage: nested,
    stop: { unified: 'stop', raw: 'stop' },
    toolCalls: { unified: 'tool-calls', raw: 'tool_calls' },
  },
];

const PRICE = {
  inputPerMtok: 1,
  outputPerMtok: 2,
  cachedInputPerMtok: 0.1,
  cacheWritePerMtok: 1.25,
};
const cost = (t: Tokens) =>
  ((t.input - t.cacheRead - t.cacheWrite) * PRICE.inputPerMtok +
    t.cacheRead * PRICE.cachedInputPerMtok +
    t.cacheWrite * PRICE.cacheWritePerMtok +
    t.output * PRICE.outputPerMtok) /
  1e6;

const apiError = (ai: any, statusCode: number) =>
  new ai.APICallError({
    message: `status ${statusCode}`,
    url: 'x',
    requestBodyValues: {},
    statusCode,
    isRetryable: statusCode >= 500,
  });

/** A fallback model that sends the same call options to `secondary` when `primary` throws. */
const fallback = (primary: any, secondary: any) => ({
  specificationVersion: primary.specificationVersion,
  provider: 'fallback',
  modelId: 'fallback',
  supportedUrls: {},
  doGenerate: async (params: unknown) => {
    try {
      return await primary.doGenerate(params);
    } catch {
      return secondary.doGenerate(params);
    }
  },
  doStream: async (params: unknown) => {
    try {
      return await primary.doStream(params);
    } catch {
      return secondary.doStream(params);
    }
  },
});

describe.each(SDKS)('AI SDK v$major ($pkg)', (sdk) => {
  const { ai, Mock } = sdk;
  const tracked = (model: unknown) =>
    ai.wrapLanguageModel({ model, middleware: rudderstackMiddleware() as never });
  const tokens: Tokens =
    sdk.major === 5
      ? { input: 1000, cacheRead: 400, cacheWrite: 0, output: 50, reasoning: 30 }
      : { input: 1000, cacheRead: 400, cacheWrite: 100, output: 50, reasoning: 30 };
  const ok = (text = 'ok') => ({
    content: [{ type: 'text', text }],
    finishReason: sdk.stop,
    usage: sdk.usage(tokens),
    warnings: [],
  });

  it('is the major it claims to be', () => {
    const { version } = JSON.parse(
      readFileSync(new URL(`../node_modules/${sdk.pkg}/package.json`, import.meta.url), 'utf8'),
    ) as { version: string };
    expect(Number(version.split('.')[0])).toBe(sdk.major);
  });

  it('records tokens, cache reads and writes, reasoning and cost from generateText', async () => {
    const analytics = setup({ prices: { 'mock-model': PRICE } });
    const model = new Mock({ modelId: 'mock-model', doGenerate: ok() });
    await aiInteraction({ userId: 'u' }, () =>
      ai.generateText({ model: tracked(model), prompt: 'x' }),
    );
    const p = analytics.response();
    expect(p).toMatchObject({
      response_status: 'success',
      llm_call_count: 1,
      total_input_tokens: tokens.input,
      total_output_tokens: tokens.output,
      total_cached_input_tokens: tokens.cacheRead,
    });
    expect(p.total_cost_usd).toBeCloseTo(cost(tokens), 12);
  });

  it('fails an answer the content filter stopped, and leaves one cut at length incomplete', async () => {
    const analytics = setup();
    const finish = (reason: string) =>
      new Mock({
        doGenerate: {
          ...ok(),
          finishReason: sdk.major === 5 ? reason : { unified: reason, raw: reason },
        },
      });
    for (const reason of ['content-filter', 'length'])
      await aiInteraction({ userId: 'u' }, () =>
        ai.generateText({ model: tracked(finish(reason)), prompt: 'x' }),
      );
    expect(analytics.named('ai_response_received').map((e) => e.properties)).toEqual([
      expect.objectContaining({
        response_status: 'error',
        error_type: 'content_filter',
        finish_reason: 'content_filter',
      }),
      expect.objectContaining({
        response_status: 'incomplete',
        error_type: 'length',
        finish_reason: 'length',
      }),
    ]);
  });

  it('records a streamed call with its tool calls', async () => {
    const analytics = setup({ prices: { 'mock-model': PRICE } });
    const model = new Mock({
      modelId: 'mock-model',
      doStream: async () => ({
        stream: convertArrayToReadableStream([
          { type: 'stream-start', warnings: [] },
          { type: 'response-metadata', id: 'r1', modelId: 'mock-model' },
          { type: 'tool-call', toolCallId: 'c1', toolName: 'lookupOrder', input: '{"id":"1"}' },
          { type: 'finish', finishReason: sdk.toolCalls, usage: sdk.usage(tokens) },
        ]),
      }),
    });
    await aiInteraction({ userId: 'u' }, async () => {
      await ai.streamText({ model: tracked(model), prompt: 'x' }).consumeStream();
    });
    const p = analytics.response();
    expect(p).toMatchObject({
      llm_call_count: 1,
      tool_call_count: 1,
      total_input_tokens: tokens.input,
      total_output_tokens: tokens.output,
      total_cached_input_tokens: tokens.cacheRead,
    });
    expect(p.total_cost_usd).toBeCloseTo(cost(tokens), 12);
  });

  it.each([
    ['one middleware for both models', true],
    ['a middleware per model', false],
  ])(
    'records the failed primary and the fallback that answered, each once (%s)',
    async (_, shared) => {
      const analytics = setup({ prices: { secondary: PRICE } });
      const primary = new Mock({
        modelId: 'primary',
        doGenerate: async () => {
          throw apiError(ai, 503);
        },
      });
      const secondary = new Mock({ modelId: 'secondary', doGenerate: ok() });
      const middleware = rudderstackMiddleware();
      const wrap = (m: unknown) =>
        shared ? ai.wrapLanguageModel({ model: m, middleware: middleware as never }) : tracked(m);
      const model = fallback(wrap(primary), wrap(secondary));
      const result = await aiInteraction({ userId: 'u' }, () =>
        ai.generateText({ model, prompt: 'x', maxRetries: 0 }),
      );
      expect(result.text).toBe('ok');
      const p = analytics.response();
      expect(p).toMatchObject({
        response_status: 'success',
        llm_call_count: 2,
        total_input_tokens: tokens.input,
        total_output_tokens: tokens.output,
      });
      expect(p.total_cost_usd).toBeCloseTo(cost(tokens), 12);
      const breakdown = p.usage_breakdown as Array<Record<string, unknown>>;
      expect(breakdown.map((e) => [e.model, e.call_count])).toEqual([
        ['primary', 1],
        ['secondary', 1],
      ]);
    },
  );

  it('records a stream fallback the same way', async () => {
    const analytics = setup();
    const primary = new Mock({
      modelId: 'primary',
      doStream: async () => {
        throw apiError(ai, 503);
      },
    });
    const secondary = new Mock({
      modelId: 'secondary',
      doStream: async () => ({
        stream: convertArrayToReadableStream([
          { type: 'stream-start', warnings: [] },
          { type: 'text-start', id: 't' },
          { type: 'text-delta', id: 't', delta: 'ok' },
          { type: 'text-end', id: 't' },
          { type: 'finish', finishReason: sdk.stop, usage: sdk.usage(tokens) },
        ]),
      }),
    });
    const middleware = rudderstackMiddleware();
    const wrap = (m: unknown) =>
      ai.wrapLanguageModel({ model: m, middleware: middleware as never });
    const model = fallback(wrap(primary), wrap(secondary));
    await aiInteraction({ userId: 'u' }, async () => {
      await ai.streamText({ model, prompt: 'x', maxRetries: 0 }).consumeStream();
    });
    expect(analytics.response()).toMatchObject({
      response_status: 'success',
      llm_call_count: 2,
      total_input_tokens: tokens.input,
    });
  });

  it('still counts a call retried to success once', async () => {
    const analytics = setup();
    let attempts = 0;
    const model = new Mock({
      modelId: 'mock-model',
      doGenerate: async () => {
        if (++attempts < 2) throw apiError(ai, 529);
        return ok();
      },
    });
    await aiInteraction({ userId: 'u' }, () =>
      ai.generateText({ model: tracked(model), prompt: 'x', maxRetries: 1 }),
    );
    expect(attempts).toBe(2);
    expect(analytics.response()).toMatchObject({ response_status: 'success', llm_call_count: 1 });
  });

  it('keeps the tools seen before a mid-stream error part', async () => {
    const analytics = setup({ toolBreakdown: true });
    const model = new Mock({
      doStream: async () => ({
        stream: convertArrayToReadableStream([
          { type: 'stream-start', warnings: [] },
          { type: 'tool-call', toolCallId: 'c1', toolName: 'lookupOrder', input: '{"id":"1"}' },
          { type: 'error', error: apiError(ai, 500) },
        ]),
      }),
    });
    await aiInteraction({ userId: 'u' }, async () => {
      await ai
        .streamText({ model: tracked(model), prompt: 'x', maxRetries: 0, onError: () => {} })
        .consumeStream();
    });
    const p = analytics.response();
    expect(p).toMatchObject({
      response_status: 'error',
      error_type: 'api_error',
      llm_call_count: 1,
      tool_call_count: 1,
    });
    expect(p.tool_breakdown).toEqual([
      expect.objectContaining({ tool_name: 'lookupOrder', call_count: 1 }),
    ]);
  });
});

describe('AI SDK v5 provider usage quirks', () => {
  const tracked = (model: unknown) =>
    v5.wrapLanguageModel({ model: model as never, middleware: rudderstackMiddleware() as never });

  it('adds Anthropic cache reads and writes to its uncached input tokens', async () => {
    const analytics = setup({ prices: { 'claude-x': PRICE } });
    // @ai-sdk/anthropic 2.x: inputTokens excludes the cache; writes are in provider metadata.
    const model = new MockLanguageModelV2({
      provider: 'anthropic.messages',
      modelId: 'claude-x',
      doGenerate: {
        content: [{ type: 'text', text: 'ok' }],
        finishReason: 'stop',
        usage: { inputTokens: 500, outputTokens: 50, totalTokens: 550, cachedInputTokens: 400 },
        providerMetadata: { anthropic: { cacheCreationInputTokens: 100 } },
        warnings: [],
      },
    });
    await aiInteraction({ userId: 'u' }, () =>
      v5.generateText({ model: tracked(model), prompt: 'x' }),
    );
    const p = analytics.response();
    expect(p).toMatchObject({ total_input_tokens: 1000, total_cached_input_tokens: 400 });
    expect(p.total_cost_usd).toBeCloseTo(
      cost({ input: 1000, cacheRead: 400, cacheWrite: 100, output: 50, reasoning: 0 }),
      12,
    );
  });

  it('adds reasoning tokens a provider reported outside the output tokens', async () => {
    const analytics = setup();
    // @ai-sdk/google 2.x: outputTokens is candidatesTokenCount; totalTokens includes thoughts.
    const model = new MockLanguageModelV2({
      provider: 'google.generative-ai',
      doGenerate: {
        content: [{ type: 'text', text: 'ok' }],
        finishReason: 'stop',
        usage: { inputTokens: 10, outputTokens: 5, reasoningTokens: 20, totalTokens: 35 },
        warnings: [],
      },
    });
    await aiInteraction({ userId: 'u' }, () =>
      v5.generateText({ model: tracked(model), prompt: 'x' }),
    );
    expect(analytics.response()).toMatchObject({ total_input_tokens: 10, total_output_tokens: 25 });
  });

  it('adds Gemini reasoning when totalTokens also counts tool-use prompt tokens', async () => {
    const analytics = setup();
    // Gemini totalTokenCount = prompt + candidates + thoughts + toolUsePrompt (grounding).
    const model = new MockLanguageModelV2({
      provider: 'google.generative-ai',
      doGenerate: {
        content: [{ type: 'text', text: 'ok' }],
        finishReason: 'stop',
        usage: { inputTokens: 10, outputTokens: 5, reasoningTokens: 20, totalTokens: 42 },
        warnings: [],
      },
    });
    await aiInteraction({ userId: 'u' }, () =>
      v5.generateText({ model: tracked(model), prompt: 'x' }),
    );
    expect(analytics.response()).toMatchObject({ total_input_tokens: 10, total_output_tokens: 25 });
  });
});
/* eslint-enable @typescript-eslint/no-explicit-any */
