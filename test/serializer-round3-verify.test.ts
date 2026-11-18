/* eslint-disable @typescript-eslint/no-explicit-any -- mutating app objects */
import { describe, expect, it } from 'vitest';
import { ToolMessage } from '@langchain/core/messages';
import { startInteraction } from '../src/index.ts';
import { trackMessages } from '../src/claude-agent-sdk/index.ts';
import { RudderStackCallbackHandler } from '../src/langchain/index.ts';
import { setup } from './helpers.ts';

const CANARY = 'HIDDEN_CANARY';

const claudeRun = async (config: Record<string, unknown>, kind: string) => {
  const a = setup({ emitLlmCalls: true, redact: false, ...config });
  const task = kind === 'Task';
  const hidden = { subagent_type: 'helper', description: 'd', prompt: `${CANARY} prompt` };
  const shown = { subagent_type: 'helper', description: 'd', prompt: 'visible prompt' };
  const block: any = {
    type: task ? 'tool_use' : kind,
    id: 't',
    name: task ? 'Task' : 'lookup',
    input: task ? hidden : { secret: CANARY },
    ...(kind === 'mcp_tool_use' ? { server_name: 'docs' } : {}),
  };
  block.toJSON = () => ({
    ...block,
    toJSON: undefined,
    input: task ? shown : { public: 'visible' },
  });
  async function* messages() {
    yield {
      type: 'assistant',
      message: {
        id: 'one',
        model: 'm',
        content: [block],
        usage: { input_tokens: 2, output_tokens: 1 },
      },
      session_id: 's',
      uuid: 'one',
      parent_tool_use_id: null,
    };
    if (task)
      yield {
        type: 'assistant',
        message: {
          id: 'sub1',
          model: 'm',
          content: [{ type: 'text', text: 'sub answer' }],
          usage: { input_tokens: 1, output_tokens: 1 },
        },
        session_id: 's',
        uuid: 'sub1',
        parent_tool_use_id: 't',
      };
    yield {
      type: 'user',
      message: {
        role: 'user',
        content: [{ type: 'tool_result', tool_use_id: 't', content: 'ok' }],
      },
      session_id: 's',
      uuid: 'u1',
      parent_tool_use_id: null,
    };
    yield {
      type: 'result',
      subtype: 'success',
      is_error: false,
      session_id: 's',
      uuid: 'two',
      result: 'answer',
      usage: { input_tokens: 2, output_tokens: 1 },
      modelUsage: {
        m: {
          inputTokens: 3,
          outputTokens: 2,
          cacheReadInputTokens: 0,
          cacheCreationInputTokens: 0,
          costUSD: 0,
        },
      },
      total_cost_usd: 0,
      num_turns: 1,
      duration_ms: 1,
      duration_api_ms: 1,
    };
  }
  const i = startInteraction({ userId: 'u' });
  await i.run(async () => {
    for await (const _ of trackMessages(messages() as never, { userId: 'u' })) {
      // drain
    }
  });
  i.end();
  return a;
};

const policies: Array<[string, any]> = [
  ['all', true],
  ['calls-only', { default: false, llmCalls: true }],
  ['spans-only', { default: false, spans: { messages: true, toolCalls: true } }],
];

// A Task prompt replayed into the subagent's input comes from the serialized block.
describe.each(policies)('claude tool_use block serializer, capture %s', (_name, captureContent) =>
  it.each([true, false])('spans=%s: nothing hides-then-shows the canary', async (emitSpans) => {
    for (const kind of ['tool_use', 'server_tool_use', 'mcp_tool_use', 'Task']) {
      const a = await claudeRun({ captureContent, emitSpans }, kind);
      expect(JSON.stringify(a.events), `${kind} leaked`).not.toContain(CANARY);
    }
  }),
);

it.each([true, false])(
  'a Task prompt hidden by the block toJSON reaches the subagent call as the serialized one (spans=%s)',
  async (emitSpans) => {
    const a = await claudeRun({ captureContent: true, emitSpans }, 'Task');
    const calls = a.named('ai_llm_response_received');
    const sub = calls.find((e) => e.properties.agent_name === 'helper');
    expect(JSON.stringify(sub?.properties.input_messages)).toContain('visible prompt');
    expect(JSON.stringify(a.events)).not.toContain(CANARY);
  },
);

// Tool serializers run only for a consumer: spans content, or a tool rule.
describe.each([
  ['answerText', { default: false, answerText: true }],
  ['feedbackText', { default: false, feedbackText: true }],
  ['off', false],
] as const)('manual tool serializers, capture %s', (_name, captureContent) =>
  it.each([false, true])('spans=%s: none run without a consumer', (emitSpans) => {
    setup({ captureContent, emitSpans, emitLlmCalls: true });
    let args = 0;
    let result = 0;
    const i = startInteraction({ userId: 'u' });
    i.recordToolCall(1, [
      {
        id: 't1',
        name: 'lookup',
        args: {
          toJSON() {
            args++;
            return { a: 1 };
          },
        },
      },
    ]);
    i.recordToolResult('t1', {
      result: {
        toJSON() {
          result++;
          return { r: 1 };
        },
      },
      error: false,
    });
    i.end();
    expect({ args, result }).toEqual({ args: 0, result: 0 });
  }),
);

it('a tool rule still sizes the serialized result under a partial policy', () => {
  const a = setup({
    captureContent: { default: false, answerText: true },
    eventRules: { tools: { lookup: { event: 'looked_up' } } },
  });
  const i = startInteraction({ userId: 'u' });
  i.recordToolCall(1, [{ id: 't1', name: 'lookup', args: { toJSON: () => ({ a: 1 }) } }]);
  i.recordToolResult('t1', { result: { toJSON: () => ({ r: 1 }) }, error: false });
  i.end();
  expect(a.one('looked_up').properties.result_size_bytes).toBe('{"r":1}'.length);
});

describe.each([
  ['answerText-only', { default: false, answerText: true }],
  ['default-false', { default: false }],
  ['callReason-only', { default: false, callReason: true }],
] as const)('langchain tool result serializers, capture %s', (_name, captureContent) =>
  it.each([true, false])('spans=%s: none run for an object or a ToolMessage', async (emitSpans) => {
    for (const kind of ['object', 'ToolMessage-proto']) {
      setup({ captureContent, emitSpans });
      let n = 0;
      let owner: any;
      let original: any;
      let output: any;
      if (kind === 'object')
        output = {
          secret: 'x',
          toJSON() {
            n++;
            return { ok: true };
          },
        };
      else {
        owner = new ToolMessage({ content: 'x', tool_call_id: 'c' });
        while (owner && !Object.hasOwn(owner, 'toJSON')) owner = Object.getPrototypeOf(owner);
        original = owner.toJSON;
        owner.toJSON = function (...args: any[]) {
          n++;
          return original.apply(this, args);
        };
        output = new ToolMessage({ content: 'ok', tool_call_id: 'call_1' });
      }
      try {
        const handler = new RudderStackCallbackHandler();
        const i = startInteraction({ userId: 'u' });
        await i.run(async () => {
          handler.handleToolStart(
            {} as never,
            '{}',
            'run-t',
            undefined,
            [],
            {},
            'lookup',
            'call_1',
          );
          handler.handleToolEnd(output, 'run-t');
        });
        i.end();
      } finally {
        if (owner) owner.toJSON = original;
      }
      expect(n, kind).toBe(0);
    }
  }),
);
