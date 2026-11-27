import { ROOT_CONTEXT } from '@opentelemetry/api';
import { BasicTracerProvider } from '@opentelemetry/sdk-trace-base';
import { describe, expect, it, vi } from 'vitest';
import { attrs } from './duplicate-id-helpers.ts';

interface Sent {
  event: string;
  properties?: Record<string, unknown>;
}
interface Sink {
  events: Sent[];
  track(e: Sent): void;
}
const sink = (): Sink => ({
  events: [],
  track(e) {
    this.events.push(e);
  },
});

// SDK-7017 path 4, kept as a documented limit (docs/tracing.md Known limits): an older copy
// loaded first keeps one interaction per ID and state, so the current copy never sees the
// overwritten twin A and treats the same-ID tenant it does see as A's unique owner.
// it.fails: these pass while the leak reproduces; one that starts failing means the limit closed.
describe.each(['simple', 'batch'] as const)(
  '%s known limit: older copy hid a same-state twin (S4)',
  (processor) => {
    it.fails.each(
      (['open', 'paused'] as const).flatMap((status) =>
        (['visible', 'ended'] as const).flatMap((twin) =>
          (['model', 'tool'] as const).map((kind) => ({ status, twin, kind })),
        ),
      ),
    )('both $status, B $twin at load, $kind', async ({ status, twin, kind }) => {
      vi.resetModules();
      const key = Symbol.for('@rudderstack/ai.state');
      const shared = globalThis as typeof globalThis & Record<symbol, unknown>;
      const previous = shared[key];
      const exitListeners = new Set(process.listeners('beforeExit'));
      Reflect.deleteProperty(shared, key);
      const old = await import('../fixtures/legacy-sdk/index.mjs');
      old.configure({
        analytics: sink(),
        emitLlmCalls: true,
        captureContent: true,
        redact: false,
        classifier: null,
        flushOnExit: false,
        toolBreakdown: true,
        eventRules: {
          tools: {
            lookup: {
              event: 'private_tool_completed',
              properties: (args: unknown, result: unknown) => ({ args, result }),
            },
          },
        },
      });
      const ids = { interactionId: '1', userId: '1', anonymousId: '1', conversationId: '1' };
      const [ca, cb, cc] = [sink(), sink(), sink()];
      // B overwrites A in the older copy's per-ID map.
      const a = new old.Interaction({ ...ids, analytics: ca });
      if (status === 'paused') a.pause();
      const b = new old.Interaction({ ...ids, analytics: cb });
      if (status === 'paused') b.pause();
      if (twin === 'ended') b.end();
      const { createSpanProcessor } = await import('../../src/tracing/setup.ts');
      const current = await import('../../src/index.ts');
      const provider = new BasicTracerProvider({
        spanProcessors: [createSpanProcessor({ processor, productEvents: true })],
      });
      // With B ended before load, a later tenant C of the current copy is the one that sees it.
      const c = twin === 'ended' ? new current.Interaction({ ...ids, analytics: cc }) : undefined;
      const other = twin === 'ended' ? cc : cb;
      try {
        provider
          .getTracer('legacy-hidden-twin')
          .startSpan(
            'A detached private',
            { attributes: attrs('1', 'A_PRIVATE', kind) },
            ROOT_CONTEXT,
          )
          .end();
        await provider.forceFlush();
        a.end();
        b.end();
        c?.end();
        await provider.forceFlush();
        const countKey = kind === 'model' ? 'llm_call_count' : 'tool_call_count';
        expect(JSON.stringify(other.events), 'another tenant received A').not.toContain(
          'A_PRIVATE',
        );
        expect(
          other.events
            .filter((e) => e.event === 'ai_response_received')
            .reduce((n, e) => n + Number(e.properties?.[countKey]), 0),
          "another tenant counted A's call",
        ).toBe(0);
      } finally {
        a.end();
        b.end();
        c?.end();
        await provider.shutdown();
        for (const listener of process.listeners('beforeExit'))
          if (!exitListeners.has(listener)) process.removeListener('beforeExit', listener);
        shared[key] = previous;
        vi.resetModules();
      }
    });
  },
);
