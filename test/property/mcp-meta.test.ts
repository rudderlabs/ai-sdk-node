// Property tests for the MCP `_meta` join: the only request data the server wrapper reads.

import type { Client } from '@modelcontextprotocol/sdk/client/index.js';
import fc from 'fast-check';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { configure } from '../../src/index.ts';
import { INTERACTION_ID_META, mcpMeta, TRACE_ID_META } from '../../src/internal/mcp-meta.ts';
import { wrapMcpServer } from '../../src/mcp/index.ts';
import { resetMcpMemory } from '../../src/mcp/memory.ts';
import { joinIds, MAX_ID_LENGTH, traceIdFromTraceparent } from '../../src/mcp/util.ts';
import { connectMcp, mcpServer } from '../../bench/support.ts';
import { Collect, runs, specErrors } from './support.ts';

const JOIN_KEYS = new Set([INTERACTION_ID_META, TRACE_ID_META, 'traceparent']);
const hex = (length: number): fc.Arbitrary<string> =>
  fc
    .string({
      unit: fc.nat({ max: 15 }).map((n) => n.toString(16)),
      minLength: length,
      maxLength: length,
    })
    .filter((s) => !/^0+$/.test(s));
const traceparent = fc
  .tuple(hex(32), hex(16), fc.constantFrom('00', '01'))
  .map(([trace, parent, flags]) => ({ trace, value: `00-${trace}-${parent}-${flags}` }));
/** IDs as an agent sends them: non-empty, no surrounding space, within the cap. */
const id = fc.oneof(
  fc.uuid(),
  fc
    .string({ minLength: 1, maxLength: MAX_ID_LENGTH })
    .filter((s) => s.trim() === s && s.length > 0),
);
/** Anything a client could put in `_meta`, sometimes with the keys the join reads. */
const anyMeta = fc
  .tuple(
    fc.dictionary(fc.string(), fc.jsonValue({ maxDepth: 2 }), { maxKeys: 6 }),
    fc.record(
      {
        [INTERACTION_ID_META]: fc.oneof(id, fc.jsonValue({ maxDepth: 1 })),
        [TRACE_ID_META]: fc.oneof(hex(32), fc.jsonValue({ maxDepth: 1 })),
        traceparent: fc.oneof(
          traceparent.map((t) => t.value),
          fc.string(),
        ),
      },
      { requiredKeys: [] },
    ),
  )
  .map(([rest, keys]) => {
    const meta: Record<string, unknown> = { ...rest, ...keys };
    // A typed MCP field: the SDK itself rejects a request whose progressToken is not a string or number.
    delete meta.progressToken;
    return meta;
  });

describe('_meta join', () => {
  it('never throws and returns only bounded, non-empty IDs', () => {
    fc.assert(
      fc.property(fc.oneof(fc.anything(), anyMeta), (meta) => {
        const out = joinIds(meta);
        expect(Object.keys(out).every((k) => k === 'interactionId' || k === 'traceId')).toBe(true);
        for (const value of Object.values(out)) {
          expect(typeof value).toBe('string');
          expect(Array.from(value).length).toBeGreaterThan(0);
          expect(Array.from(value).length).toBeLessThanOrEqual(MAX_ID_LENGTH);
        }
      }),
      runs(500),
    );
  });

  it('reads a trace ID from a traceparent only in the W3C shape', () => {
    fc.assert(
      fc.property(
        fc.oneof(
          fc.string(),
          traceparent.map((t) => t.value),
        ),
        (value) => {
          const trace = traceIdFromTraceparent(value);
          if (trace !== undefined) expect(trace).toMatch(/^(?!0{32})[0-9a-f]{32}$/);
        },
      ),
      runs(500),
    );
  });

  it('reads the trace ID exactly when a traceparent is valid W3C', () => {
    // Each field is valid, uppercase or all zeros; later W3C versions may add fields after the flags.
    const field = (length: number): fc.Arbitrary<string> =>
      fc.oneof(
        hex(length),
        hex(length).map((s) => s.toUpperCase()),
        fc.constant('0'.repeat(length)),
      );
    fc.assert(
      fc.property(
        fc.oneof(fc.constantFrom('00', '01', 'ff', 'FF'), field(2)),
        field(32),
        field(16),
        field(2),
        fc.constantFrom('', '-', '-extra'),
        (version, trace, parent, flags, rest) => {
          // Version 00 is exactly 55 characters; only later versions may add fields. Node.js and Go
          // read 00 with extra fields today (SDK-6930), so that case is left out.
          fc.pre(version !== '00' || rest === '');
          const lower = [version, trace, parent, flags].every((f) => f === f.toLowerCase());
          const valid = lower && version !== 'ff' && !/^0+$/.test(trace) && !/^0+$/.test(parent);
          expect(traceIdFromTraceparent(`${version}-${trace}-${parent}-${flags}${rest}`)).toBe(
            valid ? trace : undefined,
          );
        },
      ),
      runs(500),
    );
  });

  it('prefers a valid traceparent over com.rudderstack/trace_id', () => {
    fc.assert(
      fc.property(traceparent, fc.jsonValue(), (tp, other) => {
        expect(joinIds({ traceparent: tp.value, [TRACE_ID_META]: other }).traceId).toBe(tp.trace);
      }),
      runs(),
    );
  });

  it('round-trips the IDs an agent sends, keeping the keys the caller set', () => {
    fc.assert(
      fc.property(
        id,
        fc.option(hex(32), { nil: undefined }),
        fc
          .dictionary(fc.string(), fc.jsonValue({ maxDepth: 1 }), { maxKeys: 4 })
          .map((d) => Object.fromEntries(Object.entries(d).filter(([k]) => !JOIN_KEYS.has(k)))),
        (interactionId, traceId, existing) => {
          const meta = mcpMeta({ id: interactionId, traceId }, existing)!;
          expect(joinIds(meta)).toEqual(traceId ? { interactionId, traceId } : { interactionId });
          for (const [key, value] of Object.entries(existing)) expect(meta[key]).toEqual(value);
        },
      ),
      runs(),
    );
  });
});

describe('wrapMcpServer with any _meta', () => {
  const analytics = new Collect();
  let client: Client;

  beforeAll(async () => {
    resetMcpMemory();
    configure({ analytics, captureContent: false, emitSpans: false, flushOnExit: false });
    const server = mcpServer('property-mcp');
    wrapMcpServer(server);
    client = await connectMcp(server);
  });
  afterAll(async () => {
    await client.close();
    configure({ analytics: null });
  });

  it('returns the tool result unchanged and sends one conforming mcp_tool_called', async () => {
    await fc.assert(
      fc.asyncProperty(anyMeta, async (meta) => {
        analytics.events.length = 0;
        const result = await client.callTool({
          name: 'lookup_order',
          arguments: { order: 'A-1' },
          _meta: meta,
        });
        expect(result.content).toEqual([{ type: 'text', text: 'A-1: shipped' }]);
        const [called, ...more] = analytics.named('mcp_tool_called');
        expect(more).toEqual([]);
        const { interactionId, traceId } = joinIds(meta);
        // Without one from the client, the server mints its own.
        if (interactionId) expect(called?.interaction_id).toBe(interactionId);
        else expect(called?.interaction_id).toMatch(/^[0-9a-f-]{36}$/);
        expect(called?.trace_id).toBe(traceId);
        expect(specErrors(analytics.events)).toEqual([]);
      }),
      runs(),
    );
  });
});
