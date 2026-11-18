import { ROOT_CONTEXT } from '@opentelemetry/api';
import { BasicTracerProvider } from '@opentelemetry/sdk-trace-base';
import { describe, expect, it } from 'vitest';
import { Interaction } from '../../src/index.ts';
import { createSpanProcessor } from '../../src/tracing/setup.ts';
import { attrs, client, identity, portable, setup } from './duplicate-id-helpers.ts';

const rows = ['1', '2'].flatMap((id) =>
  (['a', 'b'] as const).flatMap((first) =>
    (['paused', 'ended', 'restored'] as const).flatMap((transition) =>
      (['a', 'b'] as const).flatMap((changed) =>
        (['detached', 'ambient'] as const).flatMap((route) =>
          (['model', 'tool'] as const).flatMap((kind) =>
            [false, true].flatMap((single) =>
              (['before', 'after'] as const).map((phase) => ({
                id,
                first,
                transition,
                changed,
                route,
                kind,
                single,
                phase,
              })),
            ),
          ),
        ),
      ),
    ),
  ),
);

describe.each(['simple', 'batch'] as const)('%s duplicate-ID tenant matrix', (processor) => {
  describe.each([false, true])('emitSpans=%s', (emitSpans) => {
    it.each(rows)(
      'id=$id $first first, $transition $changed, $route $kind, single=$single phase=$phase',
      async (row) => {
        setup(emitSpans);
        const clients = { a: client(), b: client() };
        const owners: Partial<Record<'a' | 'b', Interaction>> = {};
        const all: Interaction[] = [];
        const provider = new BasicTracerProvider({
          spanProcessors: [createSpanProcessor({ processor, productEvents: true })],
        });
        const tracer = provider.getTracer('duplicate-id-matrix');
        const pending: { tenant: 'a' | 'b'; span: ReturnType<typeof tracer.startSpan> }[] = [];
        const startCall = (tenant: 'a' | 'b', owner: Interaction) => {
          const start = () =>
            tracer.startSpan(
              'private call',
              { attributes: attrs(owner.id, `TENANT_${tenant}_PRIVATE`, row.kind) },
              ROOT_CONTEXT,
            );
          pending.push({ tenant, span: row.route === 'ambient' ? owner.run(start) : start() });
        };
        const create = (tenant: 'a' | 'b') => {
          const owner = new Interaction({ ...identity(row.id), analytics: clients[tenant] });
          owners[tenant] = owner;
          all.push(owner);
          return owner;
        };
        create(row.first);
        if (!row.single) create(row.first === 'a' ? 'b' : 'a');
        const begin = () => {
          for (const tenant of ['a', 'b'] as const) {
            const owner = owners[tenant];
            if (owner && !owner.ended) startCall(tenant, owner);
          }
        };
        if (row.phase === 'before') begin();
        const changed = owners[row.single ? row.first : row.changed]!;
        try {
          if (row.transition === 'paused') {
            changed.resume();
            changed.pause();
          }
          if (row.transition === 'ended') changed.end();
          if (row.transition === 'restored') {
            const restored = new Interaction({
              resume: portable(changed.pause()),
              analytics: clients[row.single ? row.first : row.changed],
            });
            all.push(restored);
            restored.end();
            if (row.single) changed.resume();
          }
          if (row.phase === 'after') begin();
          // Completion inside the opposite context must not change pinned ownership.
          for (const { tenant, span } of pending) {
            const opposite = owners[tenant === 'a' ? 'b' : 'a'];
            if (opposite && !opposite.ended) opposite.run(() => span.end());
            else span.end();
          }
          for (const owner of all) owner.end();
          await provider.forceFlush();
          for (const tenant of ['a', 'b'] as const) {
            const events = JSON.stringify(clients[tenant].events);
            expect(events).not.toContain(`TENANT_${tenant === 'a' ? 'b' : 'a'}_PRIVATE`);
            const original = owners[tenant];
            const delivered =
              original !== undefined &&
              (row.single ||
                row.route === 'ambient' ||
                (row.phase === 'after' && row.transition === 'ended')) &&
              !(row.transition === 'ended' && original === changed);
            expect(events.includes(`TENANT_${tenant}_PRIVATE`)).toBe(delivered);
            const responses = clients[tenant].named('ai_response_received');
            const key = row.kind === 'model' ? 'llm_call_count' : 'tool_call_count';
            expect(
              responses.reduce((count, event) => count + Number(event.properties[key]), 0),
            ).toBe(delivered ? 1 : 0);
            for (const event of clients[tenant].events) {
              expect(event.userId).toBe('1');
              expect(event.anonymousId).toBe('1');
              expect(event.properties.conversation_id).toBe('1');
              expect(event.properties.interaction_id).toBe(row.id);
            }
          }
        } finally {
          for (const { span } of pending) span.end();
          for (const owner of all) owner.end();
          await provider.shutdown();
        }
      },
    );
  });
});

describe.each(['simple', 'batch'] as const)('%s ID added after start', (processor) => {
  describe.each([false, true])('emitSpans=%s', (emitSpans) => {
    it.each([0, 1, 2])('requires one end owner (owners=%s)', async (count) => {
      setup(emitSpans);
      const clients = [client(), client()];
      const provider = new BasicTracerProvider({
        spanProcessors: [createSpanProcessor({ processor, productEvents: true })],
      });
      const span = provider.getTracer('late-id').startSpan('initially plain', {}, ROOT_CONTEXT);
      const owners = clients
        .slice(0, count)
        .map((analytics) => new Interaction({ ...identity('late-id'), analytics }));
      try {
        for (const owner of owners) owner.pause();
        span.setAttributes(attrs('late-id', 'LATE_PRIVATE'));
        span.end();
        for (const owner of owners) owner.end();
        await provider.forceFlush();
        expect(clients[0]!.named('ai_llm_response_received')).toHaveLength(count === 1 ? 1 : 0);
        expect(clients[1]!.named('ai_llm_response_received')).toHaveLength(0);
      } finally {
        span.end();
        for (const owner of owners) owner.end();
        await provider.shutdown();
      }
    });
  });
});
