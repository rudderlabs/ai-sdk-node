#!/usr/bin/env node
import { spawn } from 'node:child_process';
import { createServer } from 'node:http';
import { gunzipSync } from 'node:zlib';

const example = process.argv[2];
if (!example) {
  console.error('usage: node scripts/validate-live-example.mjs <example>');
  process.exit(2);
}

function fail(message) {
  console.error(message);
  process.exitCode = 1;
}

function assert(condition, message) {
  if (!condition) throw new Error(message);
}

async function readBody(req) {
  const chunks = [];
  for await (const chunk of req) chunks.push(chunk);
  const raw = Buffer.concat(chunks);
  return req.headers['content-encoding'] === 'gzip' ? gunzipSync(raw) : raw;
}

async function startDataPlane() {
  const events = [];
  const waiters = new Set();
  const server = createServer((req, res) => {
    void (async () => {
      try {
        const body = await readBody(req);
        if (req.method === 'POST' && req.url?.startsWith('/v1/batch')) {
          const parsed = JSON.parse(body.toString('utf8'));
          events.push(...(parsed.batch ?? []));
          for (const waiter of waiters) waiter();
        }
        res.writeHead(200, { 'content-type': 'application/json' }).end('{}');
      } catch (error) {
        res.writeHead(400).end(error instanceof Error ? error.message : String(error));
      }
    })();
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  return {
    events,
    url: `http://127.0.0.1:${address.port}`,
    waitFor(predicate, timeoutMs = 30_000) {
      return new Promise((resolve, reject) => {
        const check = () => {
          if (!predicate(events)) return;
          cleanup();
          resolve(events);
        };
        const timer = setTimeout(() => {
          cleanup();
          reject(
            new Error(
              `timed out waiting for live events; got ${events.map((e) => e.event).join(', ')}`,
            ),
          );
        }, timeoutMs);
        const cleanup = () => {
          clearTimeout(timer);
          waiters.delete(check);
        };
        waiters.add(check);
        check();
      });
    },
    close() {
      return new Promise((resolve) => {
        server.closeAllConnections();
        server.close(resolve);
      });
    },
  };
}

function runExample(dataPlane) {
  const child = spawn('npm', ['start'], {
    cwd: new URL(`../examples/${example}/`, import.meta.url),
    env: {
      ...process.env,
      RUDDERSTACK_WRITE_KEY: 'live-validation-test',
      RUDDERSTACK_DATA_PLANE_URL: dataPlane.url,
      RUDDERSTACK_AI_DEBUG: '1',
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let output = '';
  child.stdout.on('data', (chunk) => {
    output += chunk.toString('utf8');
    process.stdout.write(chunk);
  });
  child.stderr.on('data', (chunk) => {
    output += chunk.toString('utf8');
    process.stderr.write(chunk);
  });
  return new Promise((resolve, reject) => {
    child.on('error', reject);
    child.on('exit', (code) => {
      if (code === 0) resolve(output);
      else reject(new Error(`${example} exited ${String(code)}\n${output}`));
    });
  });
}

const numeric = (value) => typeof value === 'number' && Number.isFinite(value);
const positive = (value) => numeric(value) && value > 0;
const wrapper = (event) => event.context?.wrapperLibrary ?? {};

function eventNamed(events, name) {
  return events.filter((event) => event.event === name);
}

function validateAiResponse(event, expected) {
  assert(event, `missing ai_response_received for ${example}`);
  const props = event.properties ?? {};
  const ctx = wrapper(event);
  assert(ctx.name === '@rudderstack/ai', 'missing wrapperLibrary.name');
  assert(
    ctx.integration === expected.integration,
    `integration ${String(ctx.integration)} != ${expected.integration}`,
  );
  assert(
    props.response_status === 'success',
    `unexpected response_status ${String(props.response_status)}`,
  );
  assert(
    typeof props.conversation_id === 'string' && props.conversation_id.length > 0,
    'missing conversation_id',
  );
  assert(
    typeof props.interaction_id === 'string' && props.interaction_id.length > 0,
    'missing interaction_id',
  );
  assert(positive(props.llm_call_count), 'llm_call_count was not positive');
  assert(positive(props.total_input_tokens), 'total_input_tokens was not positive');
  assert(positive(props.total_output_tokens), 'total_output_tokens was not positive');
  assert(positive(props.total_tokens), 'total_tokens was not positive');
  assert(
    typeof props.primary_model === 'string' && props.primary_model.length > 0,
    'missing primary_model',
  );
  assert(
    typeof props.primary_provider === 'string' && props.primary_provider.length > 0,
    'missing primary_provider',
  );
  assert(
    typeof props.finish_reason === 'string' && props.finish_reason.length > 0,
    'missing finish_reason',
  );
  if (expected.feature)
    assert(
      props.feature === expected.feature,
      `feature ${String(props.feature)} != ${expected.feature}`,
    );
  if (expected.tool) {
    assert(positive(props.tool_call_count), 'tool_call_count was not positive');
    const breakdown = props.tool_breakdown;
    if (breakdown !== undefined) {
      assert(Array.isArray(breakdown), 'tool_breakdown was not an array');
      assert(
        breakdown.some((entry) => entry.tool_name === expected.tool && positive(entry.call_count)),
        `missing tool_breakdown entry for ${expected.tool}`,
      );
    }
  }
}

function validateSpan(event, expectedIntegration) {
  assert(event, `missing ai_otel_span for ${example}`);
  const props = event.properties ?? {};
  const ctx = wrapper(event);
  assert(ctx.name === '@rudderstack/ai', 'missing wrapperLibrary.name');
  assert(
    ctx.integration === expectedIntegration,
    `integration ${String(ctx.integration)} != ${expectedIntegration}`,
  );
  assert(typeof props.trace_id === 'string' && props.trace_id.length > 0, 'missing trace_id');
  assert(typeof props.span_id === 'string' && props.span_id.length > 0, 'missing span_id');
  assert(typeof props.span_name === 'string' && props.span_name.length > 0, 'missing span_name');
  assert(typeof props.gen_ai === 'object' && props.gen_ai !== null, 'missing gen_ai payload');
}

const validators = {
  openai(events) {
    validateAiResponse(eventNamed(events, 'ai_response_received')[0], {
      integration: 'openai',
      feature: 'openai_example',
    });
    assert(eventNamed(events, 'ai_user_prompt_created').length === 1, 'missing prompt event');
    assert(eventNamed(events, 'ai_user_action').length === 1, 'missing feedback action event');
  },
  'openai-agents-sdk'(events) {
    validateAiResponse(eventNamed(events, 'ai_response_received')[0], {
      integration: 'openai-agents',
      feature: 'openai_agents_example',
      tool: 'lookup_order',
    });
    assert(eventNamed(events, 'ai_user_prompt_created').length === 1, 'missing prompt event');
  },
  anthropic(events) {
    validateAiResponse(eventNamed(events, 'ai_response_received')[0], {
      integration: 'anthropic',
      feature: 'anthropic_example',
    });
    assert(eventNamed(events, 'ai_user_prompt_created').length === 1, 'missing prompt event');
  },
  'vercel-ai-sdk'(events) {
    validateAiResponse(eventNamed(events, 'ai_response_received')[0], {
      integration: 'vercel-ai-sdk',
      feature: 'vercel_example',
      tool: 'lookup_order',
    });
  },
  langchain(events) {
    validateAiResponse(eventNamed(events, 'ai_response_received')[0], {
      integration: 'langchain',
      feature: 'langchain_example',
      tool: 'lookup_order',
    });
  },
  'claude-agent-sdk'(events) {
    validateAiResponse(eventNamed(events, 'ai_response_received')[0], {
      integration: 'claude-agent-sdk',
      feature: 'claude_agent_example',
      tool: 'mcp__support__lookup_order',
    });
    assert(eventNamed(events, 'ai_user_prompt_created').length === 1, 'missing prompt event');
  },
  'background-agent'(events) {
    const responses = eventNamed(events, 'ai_response_received');
    assert(responses.length >= 2, 'missing background task response events');
    for (const response of responses) validateAiResponse(response, { integration: 'anthropic' });
  },
  'tracing-openai-instrumentation'(events) {
    validateSpan(eventNamed(events, 'ai_otel_span')[0], 'tracing');
  },
  'tracing-vercel-ai-sdk'(events) {
    const spans = eventNamed(events, 'ai_otel_span');
    assert(spans.length >= 1, 'missing span events');
    for (const span of spans) validateSpan(span, 'tracing/vercel-ai-sdk');
  },
};

try {
  const validate = validators[example];
  if (!validate) throw new Error(`no live validator for ${example}`);
  const dataPlane = await startDataPlane();
  try {
    await runExample(dataPlane);
    await dataPlane.waitFor((events) => events.length > 0);
    validate(dataPlane.events);
    console.log(`validated ${dataPlane.events.length} RudderStack event(s) for ${example}`);
  } finally {
    await dataPlane.close();
  }
} catch (error) {
  fail(error instanceof Error ? error.message : String(error));
}
