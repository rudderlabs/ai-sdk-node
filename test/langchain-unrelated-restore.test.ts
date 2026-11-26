import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { RunnableLambda, type RunnableConfig } from '@langchain/core/runnables';
import { FakeListChatModel } from '@langchain/core/utils/testing';
import { tool } from '@langchain/core/tools';
import { expect, it } from 'vitest';
import { z } from 'zod';
import { startInteraction, type PausedInteraction } from '../src/index.ts';
import { RudderStackCallbackHandler } from '../src/langchain/index.ts';
import { setup, type Emitted } from './helpers.ts';

// A saved LangChain config continues only into its own interaction, or the interaction restored
// from that interaction's own pause token: another tenant's snapshot with the same public ID never
// claims it.
const json = (value: unknown): PausedInteraction =>
  JSON.parse(JSON.stringify(value)) as PausedInteraction;
const SECRET = 'tenant-a-private-input';
type Kind = 'invoke' | 'stream' | 'chain' | 'tool';

async function lateWork(kind: Kind, config: RunnableConfig | undefined): Promise<void> {
  const model = () => new FakeListChatModel({ responses: ['tenant-a-private-reply'] });
  if (kind === 'invoke') await model().invoke('hi', config);
  else if (kind === 'stream') for await (const _ of await model().stream('hi', config));
  else if (kind === 'chain')
    await RunnableLambda.from(async (_i, c) => model().invoke('hi', c)).invoke('hi', config);
  else await tool(async () => 'ok', { name: 'late-tool', schema: z.object({}) }).invoke({}, config);
}

const callsOf = (e: Emitted | undefined, kind: Kind): number =>
  Number(e?.properties[kind === 'tool' ? 'tool_call_count' : 'llm_call_count'] ?? 0);
const ofUser = (events: Emitted[], userId: string) => events.filter((e) => e.userId === userId);

it.each(
  [false, true].flatMap((emitSpans) =>
    (['open', 'ended', 'paused'] as const).flatMap((phase) =>
      (['invoke', 'stream', 'chain', 'tool'] as const).map((kind) => ({ emitSpans, phase, kind })),
    ),
  ),
)(
  'unrelated restore with the same public ID does not claim a saved config: A $phase $kind spans=$emitSpans',
  async ({ emitSpans, phase, kind }) => {
    const a = setup({ emitSpans, emitLlmCalls: true, captureContent: true });
    const handler = new RudderStackCallbackHandler();
    const original = startInteraction({ userId: 'tenant-a' });
    let config: RunnableConfig | undefined;
    await original.run(() =>
      RunnableLambda.from(async (_i, c) => {
        config = c;
        return 'saved';
      }).invoke(SECRET, { callbacks: [handler], runName: 'saved-parent' }),
    );
    if (phase === 'ended') original.end();
    if (phase === 'paused') original.pause();
    // Tenant B's snapshot, restored from JSON, reuses A's public ID.
    const other = startInteraction({ interactionId: original.id, userId: 'tenant-b' });
    const tenantB = startInteraction({ resume: json(other.pause()) });
    expect(tenantB.resumed).toBe(true);
    await lateWork(kind, config);
    tenantB.end();
    original.end();

    const events = a.events;
    const forB = ofUser(events, 'tenant-b');
    const answerB = forB.find((e) => e.event === 'ai_response_received');
    expect(callsOf(answerB, 'invoke')).toBe(0);
    expect(callsOf(answerB, 'tool')).toBe(0);
    expect(forB.filter((e) => e.event === 'ai_otel_span')).toHaveLength(0);
    expect(JSON.stringify(forB)).not.toContain('tenant-a-private');
    // A keeps its own saved-config work; a closed A drops it.
    const answerA = ofUser(events, 'tenant-a')
      .filter((e) => e.event === 'ai_response_received')
      .at(-1);
    expect(callsOf(answerA, kind)).toBe(phase === 'ended' ? 0 : 1);
    expect(handler.runCount).toBe(0);
  },
);

function needsGcWorker(name: string): boolean {
  if (global.gc) return false;
  execFileSync(
    process.execPath,
    [
      fileURLToPath(new URL('./vitest.mjs', import.meta.resolve('vitest/package.json'))),
      'run',
      '--configLoader',
      'native',
      '--execArgv=--expose-gc',
      'test/langchain-unrelated-restore.test.ts',
      '-t',
      name,
    ],
    { env: process.env, stdio: 'pipe' },
  );
  return true;
}

it('a saved config follows its own pause after the paused original is collected', async ({
  task,
}) => {
  if (needsGcWorker(task.name)) return;
  const a = setup({ emitLlmCalls: true, captureContent: true });
  expect(global.gc, 'run with --execArgv=--expose-gc').toBeTypeOf('function');
  const handler = new RudderStackCallbackHandler();
  const saved = await (async () => {
    const original = startInteraction({ userId: 'tenant-a' });
    let config: RunnableConfig | undefined;
    await original.run(() =>
      RunnableLambda.from(async (_i, c) => {
        config = c;
        return 'saved';
      }).invoke(SECRET, { callbacks: [handler], runName: 'saved-parent' }),
    );
    return { ref: new WeakRef(original), config, snapshot: json(original.pause()) };
  })();
  for (let n = 0; n < 20; n++) {
    await new Promise<void>((resolve) => setImmediate(resolve));
    global.gc!();
    if (!saved.ref.deref()) break;
  }
  expect(saved.ref.deref()).toBeUndefined();

  const own = startInteraction({ resume: saved.snapshot });
  // Another tenant restores later under the same public ID, so it is the newest.
  const otherPause = startInteraction({ interactionId: own.id, userId: 'tenant-b' });
  const tenantB = startInteraction({ resume: json(otherPause.pause()) });
  await lateWork('invoke', saved.config);
  tenantB.end();
  own.end();

  const answerA = ofUser(a.events, 'tenant-a')
    .filter((e) => e.event === 'ai_response_received')
    .at(-1);
  expect(callsOf(answerA, 'invoke')).toBe(1);
  const answerB = ofUser(a.events, 'tenant-b').find((e) => e.event === 'ai_response_received');
  expect(callsOf(answerB, 'invoke')).toBe(0);
  expect(JSON.stringify(ofUser(a.events, 'tenant-b'))).not.toContain('tenant-a-private');
});
