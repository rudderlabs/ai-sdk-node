import { expect, it } from 'vitest';
import { startInteraction, span } from '../src/index.ts';
import { setup } from './helpers.ts';
it('base contract: manual spans have no event API and snapshots contain no call content', () => {
  setup({ captureContent: true, emitLlmCalls: true, emitSpans: true });
  const i = startInteraction({ userId: 'u' });
  i.run(() =>
    span({ name: 'lookup', operation: 'retrieval' }, (handle) => {
      expect(Object.keys(handle).sort()).toEqual(['end', 'setAttributes', 'spanId', 'traceId']);
    }),
  );
  i.recordCall({
    provider: 'openai',
    model: 'm',
    inputMessages: [{ role: 'user', parts: [{ type: 'text', content: 'visible' }] }],
    outputToolCalls: [{ name: 'lookup', arguments: { public: 'visible' } }],
  });
  const snapshot = i.pause();
  expect(snapshot).toBeDefined();
  expect(JSON.stringify(snapshot)).not.toContain('visible');
  i.end();
});
it('base contract: redaction includes tool names, manual tools have no spans, and custom.error is ignored', async () => {
  const inputs: string[] = [];
  const a = setup({
    captureContent: true,
    emitLlmCalls: true,
    emitSpans: true,
    redact: (text) => {
      inputs.push(text);
      return text;
    },
  });
  const i = startInteraction({ userId: 'u' });
  i.recordCall({
    provider: 'openai',
    model: 'm',
    outputToolCalls: [{ name: 'lookup', arguments: { text: 'reader@example.com' } }],
  });
  i.pause();
  expect(inputs).toEqual(['lookup', '[email]']);
  i.recordToolCall(1, [{ id: 't', name: 'lookup' }]);
  i.recordToolResult('t', { result: { ok: true }, error: false });
  expect(a.named('ai_otel_span')).toHaveLength(0);
  const { fixtureToSpan } = await import('./tracing/helpers.ts');
  const { spanErrorType } = await import('../src/tracing/product-events.ts');
  const traced = fixtureToSpan({
    traceId: '1'.repeat(32),
    spanId: '2'.repeat(16),
    name: 'chat',
    kind: 'client',
    startTimeUnixNano: '1000000000',
    endTimeUnixNano: '2000000000',
    attributes: { 'custom.error': 'context_limit' },
  });
  expect(spanErrorType(traced)).toBe('api_error');
  i.end();
});
it('base contract: pending arguments remain original and rules see later mutations', () => {
  class Args {
    id = 7;
    getId() {
      return this.id;
    }
  }
  const args = new Args();
  const a = setup({
    eventRules: {
      tools: {
        lookup: {
          event: 'looked_up',
          properties: (input) => {
            expect(input).toBe(args);
            return { id: input.getId() };
          },
        },
      },
    },
  });
  const i = startInteraction({ userId: 'u' });
  i.recordToolCall(1, [{ id: 't', name: 'lookup', args }]);
  args.id = 8;
  i.recordToolResult('t', { result: 'done', error: false });
  i.end();
  expect(a.one('looked_up').properties.id).toBe(8);
});
