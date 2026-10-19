import { describe, expect, it, vi } from 'vitest';
import {
  aiContext,
  aiInteraction,
  aiTask,
  currentContext,
  flush,
  startInteraction,
  trackAction,
  type TrackMessage,
} from '../src/index.ts';
import { CLIENT_FLUSH_TIMEOUT_MS } from '../src/core/task.ts';
import { checkedClient, FakeAnalytics, setup } from './helpers.ts';

const BACKGROUND = ['account_id', 'on_behalf_of', 'trigger_source', 'task_name'];

describe('background-agent fields', () => {
  it('puts account, owner, trigger source, task and parent on every interaction event', async () => {
    const analytics = setup({ emitLlmCalls: true });
    await aiInteraction(
      {
        userId: 'u',
        accountId: 'acme',
        onBehalfOf: 'alice',
        triggerSource: 'slack',
        taskName: 'triage',
        parentInteractionId: 'p-1',
      },
      (i) => {
        i.recordCall({ provider: 'openai', model: 'm', inputTokens: 1, outputTokens: 1 });
      },
    );
    expect(analytics.names()).toEqual([
      'ai_user_prompt_created',
      'ai_llm_response_received',
      'ai_response_received',
    ]);
    for (const e of analytics.events) {
      expect(e.properties).toMatchObject({
        account_id: 'acme',
        on_behalf_of: 'alice',
        trigger_source: 'slack',
        task_name: 'triage',
        parent_interaction_id: 'p-1',
      });
    }
  });

  it('omits unset and empty values, never null', async () => {
    const analytics = setup();
    await aiInteraction({ userId: 'u', accountId: '', onBehalfOf: undefined }, () => {});
    for (const e of analytics.events) {
      for (const k of [...BACKGROUND, 'parent_interaction_id'])
        expect(e.properties).not.toHaveProperty(k);
    }
  });

  it('takes accountId and onBehalfOf from aiContext; options win', async () => {
    const analytics = setup();
    await aiContext({ accountId: 'ctx-acct', onBehalfOf: 'ctx-owner' }, async () => {
      expect(currentContext()).toMatchObject({ accountId: 'ctx-acct', onBehalfOf: 'ctx-owner' });
      await aiInteraction({ userId: 'u' }, () => {});
      await aiInteraction({ userId: 'u', accountId: 'opt-acct' }, () => {});
    });
    const [first, second] = analytics.named('ai_response_received');
    expect(first!.properties).toMatchObject({ account_id: 'ctx-acct', on_behalf_of: 'ctx-owner' });
    expect(second!.properties).toMatchObject({ account_id: 'opt-acct', on_behalf_of: 'ctx-owner' });
  });

  it('trackAction accepts accountId and onBehalfOf and falls back to the context', () => {
    const analytics = setup();
    trackAction({
      actionType: 'feedback_given',
      interactionId: 'i-1',
      conversationId: 'c-1',
      userId: 'alice',
      accountId: 'acme',
      onBehalfOf: 'alice',
    });
    aiContext({ accountId: 'ctx-acct' }, () =>
      trackAction({ actionType: 'shared', interactionId: 'i-1', conversationId: 'c-1' }),
    );
    const [explicit, fromContext] = analytics.named('ai_user_action');
    expect(explicit!.properties).toMatchObject({ account_id: 'acme', on_behalf_of: 'alice' });
    expect(fromContext!.properties.account_id).toBe('ctx-acct');
    expect(fromContext!.properties).not.toHaveProperty('on_behalf_of');
  });

  it('ignores the SDK-owned names in extra properties', async () => {
    const analytics = setup();
    await aiInteraction({ userId: 'u', accountId: 'acme' }, (i) => {
      i.end({
        extraProperties: {
          account_id: 'spoof',
          on_behalf_of: 'spoof',
          trigger_source: 'spoof',
          task_name: 'spoof',
          parent_interaction_id: 'spoof',
          custom: 1,
        },
      });
    });
    const p = analytics.response();
    expect(p.account_id).toBe('acme');
    expect(p.custom).toBe(1);
    for (const k of ['on_behalf_of', 'trigger_source', 'task_name', 'parent_interaction_id'])
      expect(p).not.toHaveProperty(k);
  });

  it('exposes the fields on the interaction', () => {
    setup();
    const i = startInteraction({ trigger: 'system', accountId: 'a', taskName: 't' });
    expect(i).toMatchObject({ accountId: 'a', taskName: 't', onBehalfOf: undefined });
    i.end();
  });
});

describe('aiTask', () => {
  it('runs a system interaction with no prompt event and returns the result', async () => {
    const analytics = setup();
    const result = await aiTask('alert-triage', { accountId: 'acme', onBehalfOf: 'alice' }, (i) => {
      i.recordCall({ provider: 'openai', model: 'm', inputTokens: 1, outputTokens: 1 });
      return 42;
    });
    expect(result).toBe(42);
    expect(analytics.names()).toEqual(['ai_response_received']);
    const e = analytics.one('ai_response_received');
    expect(e.userId).toBeUndefined();
    expect(e.anonymousId).toBe('ai_system');
    expect(e.properties).toMatchObject({
      trigger: 'system',
      task_name: 'alert-triage',
      account_id: 'acme',
      on_behalf_of: 'alice',
    });
    expect(e.properties).not.toHaveProperty('trigger_source');
    expect(e.properties).not.toHaveProperty('parent_interaction_id');
  });

  it('chains a nested task to the current interaction and inherits its conversation', async () => {
    const analytics = setup();
    let parentId = '';
    await aiTask(
      'parent',
      { accountId: 'acme', conversationId: 'conv-1', triggerSource: 'schedule' },
      (p) => {
        parentId = p.id;
        return aiTask('child', {}, () => {});
      },
    );
    const [child, parent] = analytics.named('ai_response_received');
    expect(parent!.properties).toMatchObject({ task_name: 'parent', trigger_source: 'schedule' });
    expect(child!.properties).toMatchObject({
      task_name: 'child',
      parent_interaction_id: parentId,
      conversation_id: 'conv-1',
      trigger_source: 'agent',
      account_id: 'acme',
    });
  });

  it('inherits a minted parent conversation too', async () => {
    const analytics = setup();
    await aiTask('parent', {}, () => aiTask('child', {}, () => {}));
    const [child, parent] = analytics.named('ai_response_received');
    expect(child!.properties.conversation_id).toBe(parent!.properties.conversation_id);
  });

  it('never makes the user of an enclosing interaction the actor of a task', async () => {
    const analytics = setup();
    await aiInteraction({ userId: 'alice', conversationId: 'c' }, () =>
      aiTask('summarise', { onBehalfOf: 'alice' }, () => {}),
    );
    const task = analytics.named('ai_response_received')[0]!;
    expect(task.properties.task_name).toBe('summarise');
    expect(task.userId).toBeUndefined();
    expect(task.anonymousId).toBe('ai_system');
    const outer = analytics.named('ai_response_received')[1]!;
    expect(outer.userId).toBe('alice');
  });

  it('uses an explicit parent and trigger source; null opts out of chaining', async () => {
    const analytics = setup();
    await aiTask('parent', { conversationId: 'conv-1' }, async () => {
      await aiTask(
        'explicit',
        { parentInteractionId: 'upstream', triggerSource: 'queue' },
        () => {},
      );
      await aiTask('optout', { parentInteractionId: null }, () => {});
    });
    const [explicit, optout] = analytics.named('ai_response_received');
    expect(explicit!.properties).toMatchObject({
      parent_interaction_id: 'upstream',
      trigger_source: 'queue',
    });
    expect(explicit!.properties.conversation_id).not.toBe('conv-1');
    expect(optout!.properties).not.toHaveProperty('parent_interaction_id');
    expect(optout!.properties).not.toHaveProperty('trigger_source');
    expect(optout!.properties.conversation_id).not.toBe('conv-1');
  });

  it('defaults trigger_source to agent for an explicit parent outside any interaction', async () => {
    const analytics = setup();
    await aiTask('child', { parentInteractionId: 'upstream' }, () => {});
    expect(analytics.response()).toMatchObject({
      parent_interaction_id: 'upstream',
      trigger_source: 'agent',
    });
  });

  it('propagates errors unchanged and marks the answer failed', async () => {
    const analytics = setup();
    const err = new Error('boom');
    await expect(aiTask('t', {}, () => Promise.reject(err))).rejects.toBe(err);
    expect(analytics.response()).toMatchObject({ response_status: 'error', task_name: 't' });
  });

  it('flushes the client after success and after an error; flush: false skips it', async () => {
    setup({ global: false });
    const analytics = Object.assign(checkedClient(), { flush: vi.fn(async () => {}) });
    await aiTask('t', { analytics }, () => {});
    expect(analytics.flush).toHaveBeenCalledTimes(1);
    await expect(
      aiTask('t', { analytics }, () => {
        throw new Error('x');
      }),
    ).rejects.toThrow('x');
    expect(analytics.flush).toHaveBeenCalledTimes(2);
    await aiTask('t', { analytics, flush: false }, () => {});
    expect(analytics.flush).toHaveBeenCalledTimes(2);
  });

  it('flushes after the response event is sent and awaits it', async () => {
    setup({ global: false });
    const order: string[] = [];
    let resolved = false;
    const analytics = new (class extends FakeAnalytics {
      override track(m: TrackMessage) {
        order.push(m.event);
        super.track(m);
      }
      flush() {
        order.push('flush');
        return new Promise<void>((r) =>
          setTimeout(() => {
            resolved = true;
            r();
          }, 5),
        );
      }
    })();
    await aiTask('t', { analytics }, () => {});
    expect(order).toEqual(['ai_response_received', 'flush']);
    expect(resolved).toBe(true);
  });

  it('never throws from flush, sync or async', async () => {
    setup({ global: false });
    const rejecting = Object.assign(checkedClient(), {
      flush: () => Promise.reject(new Error('net')),
    });
    const throwing = Object.assign(checkedClient(), {
      flush: () => {
        throw new Error('sync');
      },
    });
    await expect(aiTask('t', { analytics: rejecting }, () => 1)).resolves.toBe(1);
    await expect(aiTask('t', { analytics: throwing }, () => 2)).resolves.toBe(2);
  });

  it('stops waiting for a client flush that never settles: aiTask returns, flush() is false', async () => {
    setup({ global: false });
    const hung = Object.assign(checkedClient(), { flush: () => new Promise<void>(() => {}) });
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    try {
      const task = aiTask('t', { analytics: hung }, () => 'done');
      await vi.advanceTimersByTimeAsync(CLIENT_FLUSH_TIMEOUT_MS);
      await expect(task).resolves.toBe('done');
      const flushed = flush({ timeoutMs: 0 });
      await vi.advanceTimersByTimeAsync(CLIENT_FLUSH_TIMEOUT_MS);
      await expect(flushed).resolves.toBe(false);
    } finally {
      vi.useRealTimers();
    }
  });

  it('works with a client that has no flush', async () => {
    const analytics = setup();
    await expect(aiTask('t', {}, () => 'ok')).resolves.toBe('ok');
    expect(analytics.names()).toEqual(['ai_response_received']);
  });
});
