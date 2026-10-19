import { fileURLToPath } from 'node:url';
import {
  assertEventsConform,
  mockEnv,
  runExample,
  startMockDataPlane,
  startMockLlmServer,
  type MockDataPlane,
  type MockLlmServer,
  type ScriptedReply,
} from '@internal/testkit';
import { afterAll, beforeAll, expect, it } from 'vitest';
import packageJson from '../../../package.json' with { type: 'json' };
import { checkJoin, ready } from './expected.ts';

const cwd = fileURLToPath(new URL('..', import.meta.url));
const WORKSPACES = ['ws_1', 'ws_2'];
let llm: MockLlmServer;
let dataPlane: MockDataPlane;
beforeAll(async () => {
  [llm, dataPlane] = await Promise.all([startMockLlmServer(), startMockDataPlane()]);
});
afterAll(() => Promise.all([llm.close(), dataPlane.close()]));

const completion = (n: number, message: object, finish: string): ScriptedReply => ({
  json: {
    id: `chatcmpl-mcp-${n}`,
    object: 'chat.completion',
    created: 1760400000 + n,
    model: 'gpt-4.1-mini-2025-04-14',
    choices: [{ index: 0, message: { role: 'assistant', ...message }, finish_reason: finish }],
    usage: { prompt_tokens: 400 + n, completion_tokens: 20, total_tokens: 420 + n },
  },
});

/** Per question: the model calls the server's list_destinations, filling request_context, then answers. */
const replies = WORKSPACES.flatMap((workspace, i) => [
  completion(
    2 * i,
    {
      content: null,
      tool_calls: [
        {
          id: `call_mcp_${i}`,
          type: 'function',
          function: {
            name: 'list_destinations',
            arguments: JSON.stringify({
              workspace_id: workspace,
              request_context: { intent: 'debug_delivery', user_sentiment: 'neutral' },
            }),
          },
        },
      ],
    },
    'tool_calls',
  ),
  completion(2 * i + 1, { content: `${workspace} sends to warehouse and crm.` }, 'stop'),
]);

it('joins each answer to its MCP tool call on interaction_id and trace_id', async () => {
  llm.script('openai.chat', ...replies);
  const run = runExample('src/index.ts', { cwd, env: mockEnv(llm, dataPlane) });
  expect(await run.exited, run.output()).toBe(0);
  expect(llm.pending()).toBe(0);
  const events = await dataPlane.waitFor(ready);
  assertEventsConform(events, packageJson.version);
  const count = (name: string) => events.filter((e) => e.event === name).length;
  expect([
    count('ai_user_prompt_created'),
    count('ai_response_received'),
    count('mcp_tool_called'),
  ]).toEqual([2, 2, 2]);
  checkJoin(events);
  const answers = events.filter((e) => e.event === 'ai_response_received');
  answers.forEach((answer, i) => {
    expect(answer.userId).toBe('user_42');
    expect(answer.properties).toMatchObject({
      response_status: 'success',
      feature: 'workspace_assistant',
      llm_call_count: 2,
      tool_call_count: 1,
      total_input_tokens: 801 + 4 * i,
      total_output_tokens: 40,
      primary_model: 'gpt-4.1-mini',
      primary_provider: 'openai',
      finish_reason: 'stop',
      response_text: `${WORKSPACES[i]} sends to warehouse and crm.`,
      tool_breakdown: [expect.objectContaining({ tool_name: 'list_destinations', call_count: 1 })],
    });
  });
  for (const call of events.filter((e) => e.event === 'mcp_tool_called')) {
    expect(call.properties).toMatchObject({
      argument_keys: ['workspace_id'],
      intent: 'debug_delivery',
      user_sentiment: 'neutral',
      result_paginated: true,
      result_content_types: ['text', 'structured'],
      // Counted per the agent's interaction_id: each answer's first call.
      call_index: 0,
    });
    // The server never sends the tool arguments.
    expect(JSON.stringify(call)).not.toContain('ws_');
  }
});
