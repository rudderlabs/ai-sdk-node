import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { CallToolRequestSchema, ListToolsRequestSchema } from '@modelcontextprotocol/sdk/types.js';
import { afterEach, describe, expect, it } from 'vitest';
import {
  configure,
  isCaptureContentEnabled,
  startInteraction,
  trackAction,
  trackClassification,
  trackScore,
  type CaptureContent,
  type ConfigureOptions,
} from '../src/index.ts';
import { wrapMcpServer, type WrapMcpServerOptions } from '../src/mcp/index.ts';
import { resetMcpMemory } from '../src/mcp/memory.ts';
import { rearmWarning } from '../src/core/debug.ts';
import { captureWarnings, setup } from './helpers.ts';

/* eslint-disable @typescript-eslint/no-explicit-any -- raw JSON-RPC requests and results */
/* eslint-disable @typescript-eslint/no-deprecated -- the low-level Server and isCaptureContentEnabled */

describe('captureContent option validation', () => {
  it.each([{ answer: true }, { spans: { urls: true } }, { callReason: 'yes' }, { spans: 'all' }])(
    'configure rejects %j and changes nothing',
    (value) => {
      setup({ captureContent: true });
      expect(() => configure({ captureContent: value as never })).toThrow(TypeError);
      expect(isCaptureContentEnabled()).toBe(true);
    },
  );

  it('rejects an invalid MCP policy object', () => {
    setup();
    expect(() =>
      wrapMcpServer(new Server({ name: 's', version: '1' }), {
        captureContent: { x: 1 } as never,
      }),
    ).toThrow(TypeError);
  });

  it.each([
    ['false', true],
    ['', false],
    [0, false],
    [1, true],
    [[], true],
  ] as const)('a non-object %j is read with Boolean() as before: on %s', async (value, on) => {
    rearmWarning('capture-content-coerced');
    const warnings = await captureWarnings(() => {
      const analytics = setup({ captureContent: value as never });
      expect(isCaptureContentEnabled()).toBe(on);
      const i = startInteraction({ userId: 'u', promptText: 'hi' });
      i.end();
      expect(analytics.one('ai_user_prompt_created').properties.prompt_text === 'hi').toBe(on);
      const inner = startInteraction({ userId: 'u', captureContent: value as never });
      expect(inner.captureContent).toBe(on);
    });
    expect(warnings.some((w) => w.includes('captureContent'))).toBe(true);
  });
});

describe('captureContent per feature, interaction events', () => {
  it('answerText gates prompt_text and response_text, not feedback_text', () => {
    const analytics = setup({ captureContent: { default: false, answerText: true } });
    const i = startInteraction({ userId: 'u', promptText: 'refund for jane@example.com' });
    i.end({ responseText: 'done' });
    trackAction({
      actionType: 'feedback_given',
      interactionId: i.id,
      conversationId: i.conversationId,
      userId: 'u',
      actionDetails: { feedbackType: 'thumbs', feedbackValue: 1, feedback_text: 'great' },
    });
    expect(analytics.one('ai_user_prompt_created').properties.prompt_text).toBe(
      'refund for [email]',
    );
    expect(analytics.one('ai_response_received').properties.response_text).toBe('done');
    expect(analytics.one('ai_user_action').properties.action_details).not.toHaveProperty(
      'feedback_text',
    );
  });

  it('custom properties follow their own flag', () => {
    const analytics = setup({ captureContent: { callReason: true } });
    const i = startInteraction({ userId: 'u' });
    i.end({
      extraProperties: { call_reason: 'kept', response_text: 'dropped', errorMessage: 'dropped' },
    });
    const p = analytics.one('ai_response_received').properties;
    expect(p.call_reason).toBe('kept');
    expect(p).not.toHaveProperty('response_text');
    expect(p).not.toHaveProperty('errorMessage');
  });

  it('scoreExplanation gates explanation, using the current interaction', () => {
    const analytics = setup({ captureContent: true });
    const i = startInteraction({ userId: 'u', captureContent: { scoreExplanation: false } });
    i.run(() =>
      trackScore({
        interactionId: i.id,
        conversationId: i.conversationId,
        evaluationName: 'helpful',
        scoreValue: 1,
        evaluator: 'code',
        explanation: 'because',
      }),
    );
    trackScore({
      interactionId: i.id,
      conversationId: i.conversationId,
      evaluationName: 'helpful',
      scoreValue: 1,
      evaluator: 'code',
      explanation: 'because',
    });
    const [inside, outside] = analytics.named('ai_interaction_scored');
    expect(inside!.properties).not.toHaveProperty('explanation');
    expect(outside!.properties.explanation).toBe('because');
  });

  it.each([
    [false, true],
    [{ default: false }, true],
    [{ intentSummary: false }, false],
    [{ default: true, intentSummary: false }, false],
  ] as const)('intent_summary with captureContent %j sent: %s', (captureContent, sent) => {
    const analytics = setup({
      captureContent: captureContent as CaptureContent,
    });
    trackClassification({
      interactionId: '11111111-1111-4111-8111-111111111111',
      conversationId: 'c',
      intent: 'refund',
      outcome: 'resolved',
      intentSummary: 'Wants a refund.',
    });
    const p = analytics.one('ai_interaction_classified').properties;
    if (sent) expect(p.intent_summary).toBe('Wants a refund.');
    else expect(p).not.toHaveProperty('intent_summary');
  });

  it.each([
    [{ default: true, llmCalls: false }, false, true],
    [{ default: false, llmCalls: true }, true, false],
  ] as const)('llmCalls %j: call content %s, answer text %s', (captureContent, calls, answer) => {
    const analytics = setup({ emitLlmCalls: true, captureContent });
    const i = startInteraction({ userId: 'u' });
    i.recordCall({
      provider: 'openai',
      model: 'gpt-4o-mini',
      inputTokens: 1,
      outputTokens: 1,
      inputMessages: [{ role: 'user', parts: [{ type: 'text', content: 'hi' }] }],
      outputText: 'hello',
    });
    i.end({ responseText: 'hello' });
    const call = analytics.one('ai_llm_response_received').properties;
    expect(call.output_text === 'hello').toBe(calls);
    expect('input_messages' in call).toBe(calls);
    expect(analytics.one('ai_response_received').properties.response_text === 'hello').toBe(answer);
  });

  it('an http-only span policy still counts as capturing content', () => {
    setup({ captureContent: { spans: { http: true } } });
    expect(isCaptureContentEnabled()).toBe(true);
    expect(startInteraction({ userId: 'u' }).captureContent).toBe(true);
  });

  it('an interaction resolves its policy when it starts', () => {
    setup({ captureContent: { answerText: true } });
    const i = startInteraction({ userId: 'u', captureContent: { default: false } });
    configure({ captureContent: true });
    expect(i.captureContent).toBe(false);
    expect(
      startInteraction({ userId: 'u', captureContent: { llmCalls: false } }).captureContent,
    ).toBe(true);
  });
});

const closers: Array<() => Promise<void>> = [];
afterEach(async () => {
  await Promise.all(closers.splice(0).map((close) => close()));
  resetMcpMemory();
});

async function mcp(options: WrapMcpServerOptions, config: ConfigureOptions = {}) {
  const analytics = setup(config);
  const low = new Server({ name: 'policy-mcp', version: '1.0.0' }, { capabilities: { tools: {} } });
  low.setRequestHandler(CallToolRequestSchema, () => ({
    isError: true,
    content: [{ type: 'text', text: 'Warehouse timed out for jane@example.com' }],
  }));
  low.setRequestHandler(ListToolsRequestSchema, () => ({
    tools: [{ name: 'lookup', inputSchema: { type: 'object' } }],
  }));
  wrapMcpServer(low, { requestContext: true, feedbackRequests: {}, ...options });
  const [client, transport] = InMemoryTransport.createLinkedPair();
  const replies = new Map<number, (message: any) => void>();
  client.onmessage = (message: any) => replies.get(message.id)?.(message);
  await client.start();
  await low.connect(transport);
  closers.push(
    () => client.close(),
    () => low.close(),
  );
  let nextId = 0;
  async function rpc(method: string, params: Record<string, unknown>) {
    const id = ++nextId;
    const reply = new Promise<any>((resolve) => replies.set(id, resolve));
    await client.send({ jsonrpc: '2.0', id, method, params } as any);
    const message = await reply;
    await new Promise((resolve) => setImmediate(resolve));
    return message;
  }
  return { analytics, rpc };
}

describe('captureContent per feature, MCP', () => {
  it.each([
    [
      'callReason only',
      { default: false, callReason: true },
      { callReason: true, errorMessage: false, feedbackText: false },
    ],
    [
      'errorMessage off',
      { default: true, errorMessage: false },
      { callReason: true, errorMessage: false, feedbackText: true },
    ],
    [
      'feedbackText only',
      { feedbackText: true },
      { callReason: false, errorMessage: false, feedbackText: true },
    ],
  ] as const)('%s', async (_, captureContent, on) => {
    const { analytics, rpc } = await mcp({ captureContent });
    const listed = (await rpc('tools/list', {})).result.tools as any[];
    const lookup = listed.find((t) => t.name === 'lookup');
    const feedback = listed.find((t) => t.name === 'submit_feedback');
    expect('call_reason' in lookup.inputSchema.properties.request_context.properties).toBe(
      on.callReason,
    );
    expect('feedback' in feedback.inputSchema.properties).toBe(on.feedbackText);
    await rpc('tools/call', {
      name: 'lookup',
      arguments: { request_context: { call_reason: 'Checking the refund' } },
    });
    const called = analytics.one('mcp_tool_called').properties;
    expect(called.call_reason === 'Checking the refund').toBe(on.callReason);
    expect(called.error_message === 'Warehouse timed out for [email]').toBe(on.errorMessage);
  });

  it('an MCP policy key falls through to configure()', async () => {
    const { analytics, rpc } = await mcp(
      { captureContent: { callReason: false } },
      {
        captureContent: { errorMessage: true },
      },
    );
    await rpc('tools/call', {
      name: 'lookup',
      arguments: { request_context: { call_reason: 'x' } },
    });
    const called = analytics.one('mcp_tool_called').properties;
    expect(called).not.toHaveProperty('call_reason');
    expect(called.error_message).toBe('Warehouse timed out for [email]');
  });
});
