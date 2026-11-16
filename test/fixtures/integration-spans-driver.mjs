import crypto from 'node:crypto';
import { syncBuiltinESMExports } from 'node:module';
import { readFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
import { resolve } from 'node:path';
import { setTraceProcessors } from '@openai/agents';

let nextId = 0;
crypto.randomUUID = () => `00000000-0000-4000-8000-${String(++nextId).padStart(12, '0')}`;
syncBuiltinESMExports();
const root = process.argv[2];
const spansOn = process.argv[3]?.startsWith('on');
const load = (entry) => import(pathToFileURL(resolve(root, 'dist', `${entry}.mjs`)));
const { configure, aiInteraction, flush } = await load('index');
const { RudderStackCallbackHandler } = await load('langchain');
const { RudderStackAgentsTraceProcessor, trackedRun } = await load('openai-agents');
const { trackMessages } = await load('claude-agent-sdk');
const { rudderstackMiddleware } = await load('vercel-ai-sdk');
const RealDate = Date;
const now = 1_800_000_000_000;
globalThis.Date = class extends RealDate {
  constructor(...args) {
    super(...(args.length ? args : [now]));
  }
  static now() {
    return now;
  }
};
Object.defineProperty(performance, 'now', { value: () => 0 });
const fixture = JSON.parse(
  readFileSync(new URL('../../spec/fixtures/integration-spans-v0.1.json', import.meta.url)),
);
const results = {};
for (const scenario of fixture.scenarios)
  for (const capture of [false, true]) {
    nextId = 0;
    const events = [];
    const observedRuns = new Map();
    const observeRun = (name, runId) => {
      if (observedRuns.has(name) && observedRuns.get(name) !== runId)
        throw new Error(`Ambiguous framework identity: ${name}`);
      observedRuns.set(name, runId);
    };
    const modelName = (id, fallback = 'm') => (spansOn ? `fixture-model-${id}` : fallback);
    configure({
      analytics: { track: (e) => events.push(e) },
      emitSpans: spansOn,
      emitLlmCalls: true,
      captureContent: capture,
      redact: false,
      flushOnExit: false,
      eventRules: null,
      credits: null,
    });
    const snapshot = () =>
      JSON.stringify(events).replace(
        /("name":"@rudderstack\/ai","version":")[^"]*"/g,
        '$1<sdk-version>"',
      );
    const checkpoints = {};
    await aiInteraction(
      { userId: 'u', interactionId: 'fixture-interaction', conversationId: 'fixture-conversation' },
      async () => {
        const h = new RudderStackCallbackHandler();
        const processor = new RudderStackAgentsTraceProcessor();
        const sdkSpans = new Map();
        const usage = { input_tokens: 2, output_tokens: 1 };
        async function execute() {
          const claudeMessages = [];
          for (const [index, step] of scenario.steps.entries()) {
            const { run_id: id, parent_run_id: parent, operation: op } = step;
            const name = spansOn ? `${step.name}:${id}` : step.name;
            if (spansOn && step.kind === 'start') {
              const spanName =
                scenario.integration === 'langchain'
                  ? op === 'chat'
                    ? `chat ${modelName(id)}`
                    : op === 'retrieval'
                      ? 'retrieval'
                      : name
                  : scenario.integration === 'claude-agent-sdk'
                    ? op === 'chat'
                      ? `chat ${modelName(id)}`
                      : parent
                        ? name
                        : 'Claude query'
                    : scenario.integration === 'vercel-ai-sdk'
                      ? `chat ${modelName(id)}`
                      : name;
              observeRun(spanName, id);
            }
            if (scenario.integration === 'langchain') {
              if (step.kind === 'start') {
                if (op === 'invoke_agent')
                  h.handleChainStart({}, { input: 'private' }, id, parent, [], {}, undefined, name);
                if (op === 'retrieval') h.handleRetrieverStart({}, 'private', id, parent);
                if (op === 'chat')
                  h.handleChatModelStart(
                    {},
                    [[{ role: 'user', content: 'private' }]],
                    id,
                    parent,
                    { invocation_params: { model: modelName(id) } },
                    [],
                    { ls_provider: 'openai' },
                  );
                if (op === 'execute_tool')
                  h.handleToolStart({ name }, '{"query":"private"}', id, parent);
              } else if (step.kind === 'token') h.handleLLMNewToken('private', {}, id);
              else {
                const start = scenario.steps.find((s) => s.kind === 'start' && s.run_id === id);
                if (start.operation === 'invoke_agent') h.handleChainEnd('private', id);
                if (start.operation === 'retrieval')
                  h.handleRetrieverEnd([{ pageContent: 'private' }], id);
                if (start.operation === 'execute_tool')
                  h.handleToolEnd(
                    step.tool_status_error
                      ? { tool_call_id: id, content: 'private', status: 'error' }
                      : 'private',
                    id,
                  );
                if (start.operation === 'chat')
                  h.handleLLMEnd(
                    {
                      generations: [[{ text: 'private' }]],
                      llmOutput: { tokenUsage: { promptTokens: 2, completionTokens: 1 } },
                    },
                    id,
                  );
              }
            } else if (scenario.integration === 'openai-agents') {
              if (step.kind === 'start') {
                const type =
                  op === 'chat'
                    ? 'generation'
                    : op === 'execute_tool'
                      ? 'function'
                      : step.name === 'handoff'
                        ? 'handoff'
                        : 'agent';
                const sdk = {
                  spanId: id,
                  traceId: 'sdk-trace',
                  parentId: parent ?? null,
                  startedAt: new Date().toISOString(),
                  endedAt: null,
                  error: null,
                  spanData: {
                    type,
                    name,
                    model: 'm',
                    input: ['private'],
                    output: [{ id: `response-${id}`, model: 'm', usage }],
                    usage,
                  },
                };
                sdkSpans.set(id, sdk);
                await processor.onSpanStart(sdk);
              } else {
                const sdk = sdkSpans.get(id);
                sdk.endedAt = new Date().toISOString();
                await processor.onSpanEnd(sdk);
              }
            } else if (scenario.integration === 'claude-agent-sdk') {
              if (step.kind === 'start' && op === 'chat') {
                claudeMessages.push({
                  type: 'assistant',
                  parent_tool_use_id: parent === 'root' ? null : parent,
                  message: {
                    id,
                    model: modelName(id, 'claude-sonnet-4-5'),
                    usage,
                    content: [{ type: 'text', text: 'private' }],
                  },
                });
              } else if (step.kind === 'start' && parent) {
                const model = parent === 'root' ? 'model' : 'sub-model';
                claudeMessages.push({
                  type: 'assistant',
                  parent_tool_use_id: parent === 'root' ? null : parent,
                  message: {
                    id: model,
                    model: modelName(model, 'claude-sonnet-4-5'),
                    usage,
                    content: [
                      {
                        type: 'tool_use',
                        id,
                        name: op === 'invoke_agent' ? step.name : name,
                        input: { subagent_type: spansOn ? name : 'worker', prompt: 'private' },
                      },
                    ],
                  },
                });
              } else if (step.kind === 'end' && id !== 'root') {
                const start = scenario.steps.find((s) => s.kind === 'start' && s.run_id === id);
                if (start.operation !== 'chat')
                  claudeMessages.push({
                    type: 'user',
                    parent_tool_use_id: start.parent_run_id === 'root' ? null : start.parent_run_id,
                    message: {
                      content: [{ type: 'tool_result', tool_use_id: id, content: 'private' }],
                    },
                  });
              } else if (step.kind === 'end' && id === 'root') {
                claudeMessages.push({
                  type: 'result',
                  subtype: 'success',
                  is_error: false,
                  session_id: 'session',
                  result: 'private',
                  usage,
                  num_turns: 2,
                  total_cost_usd: 0,
                  duration_ms: 0,
                  modelUsage: {},
                });
              }
            } else if (step.kind === 'end') {
              const middleware = rudderstackMiddleware();
              const start = scenario.steps.find((s) => s.kind === 'start' && s.run_id === id);
              const calls = (start.tool_calls ?? []).map((tool) => ({
                type: 'tool-call',
                toolCallId: tool.id,
                toolName: tool.name,
                input: '{"query":"private"}',
              }));
              const response = {
                content: [{ type: 'text', text: 'private' }, ...calls],
                usage: { inputTokens: 2, outputTokens: 1 },
                finishReason: 'stop',
                response: { id: `response-${id}`, modelId: 'm' },
              };
              const args = {
                model: { provider: 'openai', modelId: modelName(id) },
                params: {
                  prompt: [
                    { role: 'user', content: [{ type: 'text', text: 'private' }] },
                    ...((start.tool_results ?? []).length
                      ? [
                          {
                            role: 'tool',
                            content: start.tool_results.map((tool) => ({
                              type: 'tool-result',
                              toolCallId: tool.id,
                              toolName: tool.name,
                              output: { type: 'text', value: 'private' },
                            })),
                          },
                        ]
                      : []),
                  ],
                },
              };
              if (scenario.execution.streaming) {
                const result = await middleware.wrapStream({
                  ...args,
                  doStream: async () => ({
                    stream: new ReadableStream({
                      start(c) {
                        c.enqueue({ type: 'text-delta', delta: 'private' });
                        for (const call of calls) c.enqueue(call);
                        c.enqueue({ type: 'finish', usage: response.usage, finishReason: 'stop' });
                        c.close();
                      },
                    }),
                  }),
                });
                for await (const _ of result.stream) {
                  /* consume */
                }
              } else await middleware.wrapGenerate({ ...args, doGenerate: async () => response });
            }
            checkpoints[`step${index}`] = snapshot();
          }
          if (scenario.integration === 'claude-agent-sdk') {
            for await (const _ of trackMessages(
              (async function* () {
                yield* claudeMessages;
              })(),
            )) {
              /* consume */
            }
          }
          checkpoints.beforeEnd = snapshot();
        }
        if (scenario.integration === 'openai-agents') {
          setTraceProcessors([]);
          await trackedRun(
            {
              config: { model: 'm' },
              on() {},
              run: async () => {
                await execute();
                return { finalOutput: 'private', rawResponses: [], newItems: [] };
              },
            },
            { name: 'root', model: 'm' },
            'private',
          );
          await processor.onTraceEnd({ traceId: 'sdk-trace' });
        } else await execute();
      },
    );
    checkpoints.beforeFlush = snapshot();
    await flush();
    checkpoints.afterFlush = snapshot();
    if (!spansOn) results[`${scenario.name}/capture=${capture}`] = checkpoints;
    else {
      const emitted = events.filter((e) => e.event === 'ai_otel_span');
      if (process.argv[3] === 'on-swap' && scenario.integration === 'langchain') {
        const siblings = emitted.filter(
          (e) => e.properties.gen_ai.operation_name === 'execute_tool',
        );
        if (siblings.length === 2) {
          const first = emitted.indexOf(siblings[0]);
          const second = emitted.indexOf(siblings[1]);
          [emitted[first], emitted[second]] = [emitted[second], emitted[first]];
        }
      }
      const expected = scenario.expected_spans;
      // Framework identities observed at start are independent of expected emission order.
      const ids = new Map(
        emitted.map((e) => {
          const run = observedRuns.get(e.properties.span_name);
          if (!run) throw new Error(`Unobserved framework span: ${e.properties.span_name}`);
          return [e.properties.span_id, run];
        }),
      );
      results[`${scenario.name}/capture=${capture}`] = {
        events: emitted,
        spans: emitted.map((e) => {
          const p = e.properties;
          const attrs = p.otlp.resourceSpans[0].scopeSpans[0].spans[0].attributes;
          return {
            run_id: ids.get(p.span_id),
            parent_run_id: p.parent_span_id ? ids.get(p.parent_span_id) : null,
            operation: p.gen_ai.operation_name,
            ...(expected.find((s) => s.run_id === ids.get(p.span_id))?.status_code
              ? { status_code: p.status_code }
              : {}),
            source: attrs.find((a) => a.key === 'rudderstack.span_source')?.value.stringValue,
            private_content: JSON.stringify(e).includes('private'),
          };
        }),
      };
    }
  }
process.stdout.write(JSON.stringify(results));
