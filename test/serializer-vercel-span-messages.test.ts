/* eslint-disable @typescript-eslint/no-explicit-any -- provider wire shapes */
import { expect, it } from 'vitest';
import { startInteraction } from '../src/index.ts';
import { rudderstackMiddleware } from '../src/vercel-ai-sdk/index.ts';
import { setup } from './helpers.ts';
import { spanAttributes } from './serializer-capture-driver.ts';

// Streamed tool calls land in the chat span's gen_ai.output.messages, so span message
// capture governs them, as on main.
it.each([
  { label: 'messages only', spans: { messages: true }, kept: true },
  { label: 'toolCalls only', spans: { toolCalls: true }, kept: false },
])('Vercel streamed tool calls follow span message capture: $label', async ({ spans, kept }) => {
  const a = setup({
    captureContent: { spans },
    emitLlmCalls: true,
    emitSpans: true,
    redact: false,
  });
  const i = startInteraction({ userId: 'u' });
  let n = 0;
  const call: any = {
    type: 'tool-call',
    toolCallId: 't',
    toolName: 'lookup',
    input: { secret: 'HIDDEN_CANARY' },
    toJSON: () => {
      n++;
      return {
        type: 'tool-call',
        toolCallId: 't',
        toolName: 'lookup',
        input: { public: 'visible' },
      };
    },
  };
  const parts = [
    call,
    {
      type: 'finish',
      finishReason: { unified: 'tool-calls' },
      usage: { inputTokens: { total: 2 }, outputTokens: { total: 1 } },
    },
  ];
  await i.run(async () => {
    const result = (
      await rudderstackMiddleware().wrapStream!({
        model: { provider: 'openai', modelId: 'm' },
        params: { prompt: [] },
        doStream: async () => ({
          stream: new ReadableStream({
            start(c) {
              for (const p of parts) c.enqueue(p);
              c.close();
            },
          }),
        }),
      } as any)
    ).stream as any;
    const received: unknown[] = [];
    for await (const p of result) received.push(p);
    expect(received[0]).toBe(call);
  });
  i.end();
  const output = JSON.stringify(spanAttributes(a)?.['gen_ai.output.messages'] ?? null);
  expect(JSON.stringify(a.events)).not.toContain('HIDDEN_CANARY');
  if (kept) {
    expect(output).toContain('lookup');
    expect(output).toContain('visible');
    expect(output).toContain('"id":"t"');
    expect(n).toBe(1);
  } else {
    expect(output).not.toContain('lookup');
    expect(n).toBe(0);
  }
});
