import { describe, expect, it } from 'vitest';
import { aiInteraction, aiTask, configure } from '../src/index.ts';
import { setup } from './helpers.ts';

const rules = {
  tools: {
    save_memory: 'memory_captured',
    create_ticket: {
      event: 'ticket_created',
      properties: (args: { priority?: string }, result: { id?: string } | undefined) => ({
        priority: args?.priority,
        ticket: result?.id,
      }),
      when: (_args: unknown, result: { isError?: boolean } | undefined) => !result?.isError,
    },
  },
};

describe('declared tool events', () => {
  it.each([false, true])(
    'sends edited argument and result objects (capture=%s)',
    async (captureContent) => {
      interface Input {
        user: { name: string; ssn?: string };
      }
      const analytics = setup({
        captureContent,
        eventRules: {
          tools: {
            lookup: {
              event: 'lookup_done',
              properties: (args: Input, result: Input) => {
                delete args.user.ssn;
                delete result.user.ssn;
                return { input: args, output: result, user: args.user };
              },
            },
          },
        },
      });
      await aiInteraction({ userId: 'u1', conversationId: 'c1' }, (interaction) => {
        interaction.recordToolCall(1, [
          { id: 't1', name: 'lookup', args: { user: { name: 'Pat', ssn: 'arg secret' } } },
        ]);
        interaction.recordToolResult('t1', {
          result: { user: { name: 'Sam', ssn: 'result secret' } },
        });
      });
      const { input, output, user } = analytics.one('lookup_done').properties;
      expect({ input, output, user }).toEqual({
        input: { user: { name: 'Pat' } },
        output: { user: { name: 'Sam' } },
        user: { name: 'Pat' },
      });
    },
  );

  it('sends a scratch array refilled after the report', async () => {
    const items = ['old'];
    const analytics = setup({
      eventRules: { tools: { lookup: { event: 'lookup_done', properties: () => ({ items }) } } },
    });
    await aiInteraction({ userId: 'u1', conversationId: 'c1' }, (interaction) => {
      interaction.recordToolCall(1, [{ id: 't1', name: 'lookup', args: items }]);
      items.splice(0, items.length, 'new', 'items');
      interaction.recordToolResult('t1', { error: false });
    });
    expect(analytics.one('lookup_done').properties.items).toEqual(['new', 'items']);
  });

  it('keeps report omissions when a rule edits a nested media map', async () => {
    const media: { mime_type?: string; data: string; label: string; added?: string } = {
      mime_type: 'image/png',
      data: 'YWJj',
      label: 'original',
    };
    const args = { media, attachment: { url: 'data:image/png;base64,YWJj' } };
    const analytics = setup({
      eventRules: {
        tools: {
          lookup: {
            event: 'lookup_done',
            properties: () => {
              delete media.mime_type;
              media.label = 'edited';
              args.attachment.url = 'YWJj';
              return { args };
            },
          },
        },
      },
    });
    await aiInteraction({ userId: 'u1', conversationId: 'c1' }, (interaction) => {
      interaction.recordToolCall(1, [{ id: 't1', name: 'lookup', args }]);
      media.added = 'not reported';
      interaction.recordToolResult('t1', { error: false });
    });
    expect(analytics.one('lookup_done').properties.args).toEqual({
      media: { label: 'edited' },
      attachment: { url: 'data:image/png' },
    });
  });

  it('captures a new rule value through its serializer once per pass', async () => {
    let calls = 0;
    const analytics = setup({
      eventRules: {
        tools: {
          lookup: {
            event: 'lookup_done',
            properties: () => {
              const value = { toJSON: () => `capture-${++calls}` };
              return { first: value, second: value };
            },
          },
        },
      },
    });
    await aiInteraction({ userId: 'u1', conversationId: 'c1' }, (interaction) => {
      interaction.recordToolCall(1, [{ id: 't1', name: 'lookup', args: {} }]);
      interaction.recordToolResult('t1', { error: false });
    });
    expect(analytics.one('lookup_done').properties).toMatchObject({
      first: 'capture-1',
      second: 'capture-1',
    });
    expect(calls).toBe(1);
  });

  it.each([
    { sdkVersions: true, padding: 0 },
    { sdkVersions: true, padding: 40_000 },
    { sdkVersions: false, padding: 0 },
    { sdkVersions: false, padding: 40_000 },
  ])(
    'preserves SDK fields when trimming custom properties: %j',
    async ({ sdkVersions, padding }) => {
      const expected = {
        conversation_id: 'c1',
        interaction_id: 'i1',
        feature: 'support',
        surface: 'web',
        account_id: 'acme',
        on_behalf_of: 'owner',
        trigger_source: 'api',
        task_name: 'lookup',
        trigger_event_id: 'e1',
        parent_interaction_id: 'parent',
        trigger: 'user',
        agent_name: 'planner',
        tool_name: 'search',
        tool_call_id: 't1',
        tool_status: 'success',
        tool_duration_ms: 12,
        mcp_server: 'crm',
        result_size_bytes: 6,
      };
      const analytics = setup({
        eventRules: {
          tools: {
            search: {
              event: 'searched',
              properties: () => ({
                ...Object.fromEntries(Object.keys(expected).map((key) => [key, 'custom'])),
                agent_version: 'custom-version',
                variant: 'custom-variant',
                padding: 'x'.repeat(padding),
              }),
            },
          },
        },
      });
      await aiInteraction(
        {
          userId: 'u1',
          conversationId: 'c1',
          interactionId: 'i1',
          feature: 'support',
          surface: 'web',
          accountId: 'acme',
          onBehalfOf: 'owner',
          triggerSource: 'api',
          taskName: 'lookup',
          triggerEventId: 'e1',
          parentInteractionId: 'parent',
          ...(sdkVersions ? { agentVersion: 'v1', variant: 'treatment' } : {}),
        },
        (i) => {
          i.recordToolCall(1, [
            { id: 't1', name: 'search', agentName: 'planner', mcpServer: 'crm' },
          ]);
          i.recordToolResult('t1', { error: false, durationMs: 12, result: 'héllo' });
        },
      );
      expect(analytics.one('searched').properties).toEqual({
        ...expected,
        ...(sdkVersions
          ? { agent_version: 'v1', variant: 'treatment' }
          : padding === 0
            ? { agent_version: 'custom-version', variant: 'custom-variant' }
            : {}),
        ...(padding === 0 ? { padding: '' } : {}),
      });
    },
  );

  it('fires once per call when its outcome is known, with SDK-owned properties', async () => {
    const analytics = setup({ eventRules: rules });
    await aiInteraction(
      { userId: 'u1', conversationId: 'c1', feature: 'support', accountId: 'acct_1' },
      (i) => {
        i.recordToolCall(2, [
          { id: 'call_1', name: 'save_memory', args: { note: 'secret' } },
          { id: 'call_2', name: 'search_kb' },
        ]);
        expect(analytics.named('memory_captured')).toHaveLength(0);
        // the same call seen again (a framework after the wrapper) is not a second event
        i.recordToolCall(1, [{ id: 'call_1', name: 'save_memory' }]);
        i.recordToolResult('call_1', { error: false, durationMs: 12.4 });
        i.recordToolResult('call_1', { error: true });
        expect(analytics.named('memory_captured')).toHaveLength(1);
      },
    );
    const event = analytics.one('memory_captured');
    expect(event.userId).toBe('u1');
    expect(event.properties).toEqual({
      conversation_id: 'c1',
      interaction_id: expect.any(String),
      feature: 'support',
      account_id: 'acct_1',
      trigger: 'user',
      tool_name: 'save_memory',
      tool_call_id: 'call_1',
      tool_status: 'success',
      tool_duration_ms: 12,
    });
    expect(event.properties.interaction_id).toBe(analytics.response().interaction_id);
    expect(event.context.wrapperLibrary).toMatchObject({ integration: 'manual' });
    expect(analytics.names()).toEqual([
      'ai_user_prompt_created',
      'memory_captured',
      'ai_response_received',
    ]);
  });

  it('sends calls with no known outcome at the end, as unknown and without a duration', async () => {
    const analytics = setup({ eventRules: rules });
    await aiInteraction({ userId: 'u1', conversationId: 'c1' }, (i) => {
      i.recordToolCall(2, [
        { id: 'a', name: 'save_memory' },
        { id: 'b', name: 'save_memory', durationMs: 0 },
      ]);
    });
    expect(analytics.names()).toEqual([
      'ai_user_prompt_created',
      'memory_captured',
      'memory_captured',
      'ai_response_received',
    ]);
    for (const e of analytics.named('memory_captured')) {
      expect(e.properties.tool_status).toBe('unknown');
      expect(e.properties).not.toHaveProperty('tool_duration_ms');
    }
  });

  it('adds properties() output, lets SDK-owned keys win and filters with when()', async () => {
    const analytics = setup({
      eventRules: {
        tools: {
          create_ticket: {
            ...rules.tools.create_ticket,
            properties: (args: { priority: string }) => ({
              priority: args.priority,
              tool_status: 'forged',
              interaction_id: 'forged',
              agent_name: 'forged',
            }),
          },
        },
      },
    });
    await aiInteraction({ userId: 'u1', conversationId: 'c1' }, (i) => {
      i.recordToolCall(2, [
        { id: 't1', name: 'create_ticket', args: { priority: 'high' } },
        { id: 't2', name: 'create_ticket', args: { priority: 'low' } },
      ]);
      i.recordToolResult('t1', { result: { id: 'T-1' } });
      i.recordToolResult('t2', { result: { isError: true } });
    });
    const event = analytics.one('ticket_created');
    expect(event.properties).toMatchObject({
      priority: 'high',
      tool_status: 'unknown',
      tool_call_id: 't1',
    });
    expect(event.properties.interaction_id).not.toBe('forged');
    expect(event.properties).not.toHaveProperty('agent_name');
  });

  it('never copies arguments or results unless properties() returns them', async () => {
    const analytics = setup({ eventRules: { tools: { save_memory: 'memory_captured' } } });
    await aiInteraction({ userId: 'u1', conversationId: 'c1' }, (i) => {
      i.recordToolCall(1, [{ id: 'a', name: 'save_memory', args: { note: 'x' } }]);
      i.recordToolResult('a', { error: false, result: { saved: 'y' } });
    });
    expect(JSON.stringify(analytics.one('memory_captured'))).not.toMatch(/"x"|"y"|note|saved/);
  });

  it('sends the event without custom properties when properties() throws, and none when when() throws', async () => {
    const analytics = setup({
      eventRules: {
        tools: {
          a: {
            event: 'a_done',
            properties: () => {
              throw new Error('boom');
            },
          },
          b: {
            event: 'b_done',
            when: () => {
              throw new Error('boom');
            },
            properties: () => ({ extra: 1 }),
          },
        },
      },
    });
    await aiInteraction({ userId: 'u1', conversationId: 'c1' }, (i) => {
      i.recordToolCall(2, [
        { id: '1', name: 'a', error: false },
        { id: '2', name: 'b', error: true },
      ]);
    });
    expect(analytics.one('a_done').properties.tool_status).toBe('success');
    expect(analytics.named('b_done')).toEqual([]);
  });

  it('rejects reserved and invalid rules at configure time, changing nothing', () => {
    const analytics = setup({ eventRules: rules });
    expect(() =>
      configure({ captureContent: true, eventRules: { tools: { x: 'ai_custom' } } }),
    ).toThrow(/reserved/);
    expect(() => configure({ eventRules: { tools: { x: '' } } })).toThrow(/non-empty/);
    expect(() =>
      configure({ eventRules: { tools: { x: { event: 'x', when: 1 as never } } } }),
    ).toThrow(/function/);
    expect(() =>
      configure({ eventRules: { tools: { x: { event: 'x', propertes: () => ({}) } as never } } }),
    ).toThrow(/unknown keys propertes/);
    return aiInteraction({ userId: 'u1', conversationId: 'c1', promptText: 'hi' }, (i) => {
      i.recordToolCall(1, [{ id: 'a', name: 'save_memory', error: false }]);
    }).then(() => {
      expect(analytics.named('memory_captured')).toHaveLength(1);
      expect(analytics.one('ai_user_prompt_created').properties).not.toHaveProperty('prompt_text');
    });
  });

  it('carries the background envelope inside aiTask and omits local ids', async () => {
    const analytics = setup({ eventRules: rules });
    await aiInteraction({ userId: 'u1', conversationId: 'c1' }, () =>
      aiTask('triage', { accountId: 'acct_1', onBehalfOf: 'u1', flush: false }, (task) => {
        task.recordToolCall(1, [
          { id: 'langchain:run-1', localId: true, name: 'save_memory', agentName: 'triager' },
        ]);
        task.recordToolResult('langchain:run-1', { error: false, durationMs: 3 });
      }),
    );
    const event = analytics.one('memory_captured');
    expect(event.anonymousId).toBe('ai_system');
    expect(event.userId).toBeUndefined();
    expect(event.properties).toMatchObject({
      account_id: 'acct_1',
      on_behalf_of: 'u1',
      trigger: 'system',
      trigger_source: 'agent',
      task_name: 'triage',
      agent_name: 'triager',
      parent_interaction_id: expect.any(String),
      tool_status: 'success',
      tool_duration_ms: 3,
    });
    expect(event.properties).not.toHaveProperty('tool_call_id');
  });

  it('sends nothing for tools without a rule, or after the interaction ended', async () => {
    const analytics = setup({ eventRules: rules });
    let late: Parameters<Parameters<typeof aiInteraction>[1]>[0] | undefined;
    await aiInteraction({ userId: 'u1', conversationId: 'c1' }, (i) => {
      late = i;
      i.recordToolCall(1, [{ id: 'x', name: 'search_kb', error: false }]);
    });
    late?.recordToolCall(1, [{ id: 'y', name: 'save_memory', error: false }]);
    expect(analytics.names()).toEqual(['ai_user_prompt_created', 'ai_response_received']);
  });
});
