import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import type { SDKMessage, SDKResultMessage } from '@anthropic-ai/claude-agent-sdk';
import { describe, expect, it, vi } from 'vitest';
import {
  aiInteraction,
  classifyError,
  configure,
  startInteraction,
  trackAction,
} from '../src/index.ts';
import { trackMessages, usageSnapshot } from '../src/claude-agent-sdk/index.ts';
import titleFixture from '../spec/fixtures/claude-title-call-v0.1.json' with { type: 'json' };
import errors from '../spec/fixtures/classify-errors-v0.1.json' with { type: 'json' };
import { setup } from './helpers.ts';

function turn(): SDKMessage[] {
  const session_id = randomUUID();
  return structuredClone(titleFixture.messages).map((m) => ({ ...m, session_id })) as SDKMessage[];
}

async function* stream(items: SDKMessage[], error?: Error): AsyncGenerator<SDKMessage> {
  yield* items;
  if (error) throw error;
}

async function consume(messages: AsyncIterable<SDKMessage>): Promise<SDKMessage[]> {
  const seen = [];
  for await (const message of messages) seen.push(message);
  return seen;
}

describe('SDK-6031 Claude usage lifecycle', () => {
  it('calls the snapshot callback at stream close after unfinished-turn cleanup', async () => {
    const analytics = setup();
    const snapshot = vi.fn((_value: unknown) =>
      analytics.named('ai_response_received').map((event) => event.properties),
    );
    const tracked = trackMessages(stream([turn()[0]!]), { userId: 'u', onUsageSnapshot: snapshot });
    await tracked.next();
    expect(snapshot).not.toHaveBeenCalled();
    await tracked.next();
    expect(snapshot).toHaveBeenCalledExactlyOnceWith(null);
    expect(snapshot.mock.results[0]!.value).toMatchObject([
      { response_status: 'error', llm_call_count: 1 },
    ]);
  });
  it('delivers the latest snapshot once and supports saving it as the next baseline', async () => {
    const analytics = setup();
    const items = turn();
    const first = items[1] as SDKResultMessage;
    const second = structuredClone(first);
    second.total_cost_usd *= 2;
    for (const row of Object.values(second.modelUsage)) {
      row.inputTokens *= 2;
      row.outputTokens *= 2;
      row.costUSD *= 2;
    }
    const snapshot = vi.fn();
    await consume(
      trackMessages(stream([...items, items[0]!, second]), {
        userId: 'u',
        onUsageSnapshot: snapshot,
      }),
    );
    expect(snapshot).toHaveBeenCalledExactlyOnceWith(usageSnapshot(second));
    // A different session simulates another process receiving the saved snapshot.
    const next = structuredClone(second);
    next.session_id = randomUUID();
    next.total_cost_usd += first.total_cost_usd;
    for (const [model, row] of Object.entries(next.modelUsage)) {
      row.inputTokens += first.modelUsage[model]!.inputTokens;
      row.outputTokens += first.modelUsage[model]!.outputTokens;
      row.costUSD += first.modelUsage[model]!.costUSD;
    }
    await consume(
      trackMessages(stream([next]), {
        userId: 'u',
        usageBaseline: snapshot.mock.calls[0]![0] as ReturnType<typeof usageSnapshot>,
      }),
    );
    expect(analytics.named('ai_response_received').at(-1)!.properties.total_cost_usd).toBeCloseTo(
      first.total_cost_usd,
    );
  });

  it('keeps a fresh result snapshot when the consumer stops immediately after that result', async () => {
    setup();
    const items = turn();
    const snapshot = vi.fn();
    for await (const message of trackMessages(stream(items), {
      userId: 'u',
      onUsageSnapshot: snapshot,
    })) {
      if (message.type === 'result') break;
    }
    expect(snapshot).toHaveBeenCalledExactlyOnceWith(usageSnapshot(items[1] as SDKResultMessage));
  });

  it.each(['empty', 'early', 'throw', 'later-turn', 'throw-after-result'])(
    'deletes the baseline once on %s',
    async (mode) => {
      setup();
      const snapshot = vi.fn();
      const items = turn();
      const error = new Error('stream failed');
      const source =
        mode === 'empty'
          ? []
          : mode === 'later-turn'
            ? [...items, items[0]!]
            : mode === 'throw-after-result'
              ? items
              : [items[0]!];
      const tracked = trackMessages(stream(source, mode.startsWith('throw') ? error : undefined), {
        userId: 'u',
        onUsageSnapshot: snapshot,
      });
      if (mode === 'early') {
        for await (const _ of tracked) break;
      } else if (mode.startsWith('throw')) await expect(consume(tracked)).rejects.toBe(error);
      else await consume(tracked);
      expect(snapshot).toHaveBeenCalledExactlyOnceWith(null);
    },
  );

  it.each([true, false])('contains snapshot callback failure (fresh result: %s)', async (fresh) => {
    const onError = vi.fn();
    const analytics = setup({ onError });
    const error = new Error('save failed');
    const items = fresh ? turn() : [];
    const callback = vi.fn(() => {
      throw error;
    });
    expect(
      await consume(trackMessages(stream(items), { userId: 'u', onUsageSnapshot: callback })),
    ).toEqual(items);
    expect(callback).toHaveBeenCalledTimes(1);
    expect(onError).toHaveBeenCalledWith(error, {
      kind: 'user_callback',
      where: 'claude-agent-sdk.onUsageSnapshot',
    });
    expect(analytics.response().response_status).toBe(fresh ? 'success' : 'error');
  });

  it('requires an interaction, warns once and passes streams through', async () => {
    const analytics = setup();
    const warning = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      for (let i = 0; i < 2; i++) {
        configure({ classifier: null }); // Node keeps these warn-once keys armed across configure.
        const items = turn();
        const snapshot = vi.fn();
        expect(
          await consume(
            trackMessages(stream(items), { requireInteraction: true, onUsageSnapshot: snapshot }),
          ),
        ).toEqual(items);
        expect(snapshot).toHaveBeenCalledExactlyOnceWith(
          usageSnapshot(items[1] as SDKResultMessage),
        );
      }
      expect(analytics.names()).toEqual([]);
      expect(
        warning.mock.calls.filter(([m]) => String(m).includes('requireInteraction')),
      ).toHaveLength(1);
    } finally {
      warning.mockRestore();
    }
    await aiInteraction({ userId: 'u' }, () =>
      consume(trackMessages(stream(turn()), { requireInteraction: true })),
    );
    const interaction = startInteraction({ userId: 'u' });
    await consume(trackMessages(stream(turn()), { interaction, requireInteraction: true }));
    interaction.end();
    expect(analytics.named('ai_response_received')).toHaveLength(2);
  });

  it('treats an ended explicit interaction as absent', async () => {
    const analytics = setup();
    const interaction = startInteraction({ userId: 'u' });
    interaction.end({ status: 'success' });
    await consume(trackMessages(stream(turn()), { interaction, requireInteraction: true }));
    expect(analytics.named('ai_response_received')).toHaveLength(1);
  });
});

describe('SDK-6031 custom content properties', () => {
  it.each([
    'prompt_text',
    'response_text',
    'feedback_text',
    'intent_summary',
    'explanation',
    'call_reason',
    'capability_detail',
  ])('drops %s and warns once without content capture', async (key) => {
    const analytics = setup();
    const warning = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      for (let i = 0; i < 2; i++)
        await aiInteraction({ userId: 'u' }, (interaction) => {
          configure({ classifier: null });
          interaction.end({
            status: 'success',
            extraProperties: { [key]: 'private', label: 'kept' },
          });
        });
      for (const event of analytics.named('ai_response_received')) {
        expect(event.properties).not.toHaveProperty(key);
        expect(event.properties.label).toBe('kept');
      }
      expect(
        warning.mock.calls.filter(([m]) => String(m).includes(`custom property ${key} `)),
      ).toHaveLength(1);
      await aiInteraction({ userId: 'u', captureContent: true }, (interaction) => {
        interaction.end({ status: 'success', extraProperties: { [key]: 'private' } });
      });
      expect(
        warning.mock.calls.filter(([m]) => String(m).includes(`custom property ${key} `)),
      ).toHaveLength(1);
    } finally {
      warning.mockRestore();
    }
  });

  it('drops content from tool properties and action details', async () => {
    const analytics = setup({
      eventRules: {
        tools: {
          search: {
            event: 'searched',
            properties: () => ({ feedback_text: 'private', explanation: 'private', label: 'kept' }),
          },
        },
      },
    });
    await aiInteraction({ userId: 'u' }, (interaction) => {
      interaction.recordToolCall(1, [{ id: 'tool', name: 'search' }]);
      interaction.recordToolResult('tool', { error: false, result: 'ok' });
    });
    expect(analytics.one('searched').properties).toMatchObject({ label: 'kept' });
    expect(analytics.one('searched').properties).not.toHaveProperty('feedback_text');
    expect(analytics.one('searched').properties).not.toHaveProperty('explanation');
    trackAction({
      userId: 'u',
      interactionId: 'i',
      conversationId: 'c',
      actionType: 'feedback_given',
      actionDetails: { feedback_text: 'private', response_text: 'private', feedback_value: 1 },
    });
    expect(analytics.one('ai_user_action').properties.action_details).toEqual({
      feedback_value: 1,
    });
  });
});

interface ErrorFixture {
  name?: string;
  message?: string;
  status?: number;
  code?: string;
  errno?: number;
  error?: { code?: string };
  body?: { message?: string; error?: { code?: string; message?: string } };
  cause?: ErrorFixture;
  lastError?: ErrorFixture;
}
function exception(value: ErrorFixture): Error {
  const { cause, lastError, ...attributes } = value;
  return Object.assign(
    new Error(value.message ?? 'failure', cause ? { cause: exception(cause) } : undefined),
    attributes,
    lastError ? { lastError: exception(lastError) } : {},
  );
}

describe('public classifyError parity', () => {
  it.each(['ENOENT', 'ERR_INVALID_ARG_TYPE'])(
    'keeps a native Node %s error as app_error without a provider call',
    async (code) => {
      const analytics = setup();
      let error: unknown;
      try {
        readFileSync(code === 'ENOENT' ? `/nonexistent-${randomUUID()}` : (null as never));
      } catch (caught) {
        error = caught;
      }
      expect(error).toMatchObject({ code });
      expect(classifyError(error)).toBe('app_error');
      await expect(
        aiInteraction({ userId: 'u' }, () => {
          throw error;
        }),
      ).rejects.toBe(error);
      expect(analytics.response()).toMatchObject({ error_type: 'app_error', llm_call_count: 0 });
    },
  );

  it('bounds cyclic cause and retry chains', () => {
    const a = new Error('a');
    const b = new Error('b', { cause: a });
    Object.assign(a, { cause: b, lastError: b });
    Object.assign(b, { lastError: a });
    expect(classifyError(a)).toBe('app_error');
  });
  it('preserves the type an adapter recorded for the original error and its cause', async () => {
    const analytics = setup();
    const error = new Error('CLI failed');
    expect(classifyError(error)).toBe('app_error');
    await expect(consume(trackMessages(stream([], error), { userId: 'u' }))).rejects.toBe(error);
    expect(analytics.response().error_type).toBe('api_error');
    expect(classifyError(error)).toBe('api_error');
    expect(classifyError(new Error('wrapper', { cause: error }))).toBe('api_error');
  });
  it.each(errors.cases)('$name -> $expected', async ({ error: fields, expected }) => {
    const analytics = setup();
    const error = exception(fields);
    expect(classifyError(error)).toBe(expected);
    await expect(
      aiInteraction({ userId: 'u' }, () => {
        throw error;
      }),
    ).rejects.toBe(error);
    expect(analytics.response().error_type).toBe(expected);
  });
});
