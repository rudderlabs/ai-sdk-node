import type { PausedInteraction } from '../../src/index.ts';
import { checkedClient, setup as configureTest } from '../helpers.ts';

export const client = checkedClient;
export function setup(emitSpans: boolean): void {
  configureTest({
    emitSpans,
    emitLlmCalls: true,
    captureContent: true,
    redact: false,
    eventRules: {
      tools: {
        lookup: {
          event: 'private_tool_completed',
          properties: (args: unknown, result: unknown) => ({
            private_input: args,
            private_output: result,
          }),
        },
      },
    },
    toolBreakdown: true,
    limits: { maxOpenInteractions: 10000, interactionTtlMs: 60000 },
  });
}
/** Main's legacy snapshots have no token and cannot redirect a pinned object's context. */
export const portable = (value: PausedInteraction | undefined): PausedInteraction => {
  const snapshot: PausedInteraction = JSON.parse(JSON.stringify(value));
  delete snapshot.pause_token;
  return snapshot;
};
export const identity = (id = '1') => ({
  interactionId: id,
  userId: '1',
  anonymousId: '1',
  conversationId: '1',
});
export const attrs = (id: string, secret: string, kind = 'model') => ({
  'rudderstack.interaction_id': id,
  'gen_ai.operation.name': kind === 'model' ? 'chat' : 'execute_tool',
  'gen_ai.provider.name': 'openai',
  'gen_ai.request.model': 'mock',
  'gen_ai.prompt.0.content': `${secret}_INPUT`,
  'gen_ai.completion.0.content': `${secret}_OUTPUT`,
  ...(kind === 'tool'
    ? {
        'gen_ai.tool.name': 'lookup',
        'gen_ai.tool.call.id': secret,
        'gen_ai.tool.call.arguments': `${secret}_INPUT`,
        'gen_ai.tool.call.result': `${secret}_OUTPUT`,
      }
    : {}),
});
