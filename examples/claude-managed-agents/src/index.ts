import Anthropic from '@anthropic-ai/sdk';
import Analytics from '@rudderstack/rudder-sdk-node';
import { configure, registerPrice } from '@rudderstack/ai';
import { trackSessionEvents } from '@rudderstack/ai/claude-managed-agents';

function requireEnv(name: string): string {
  const value = process.env[name];
  if (!value) throw new Error(`Missing ${name}. Copy .env.example to .env and fill it in.`);
  return value;
}
const analytics = new Analytics(requireEnv('RUDDERSTACK_WRITE_KEY'), {
  dataPlaneUrl: requireEnv('RUDDERSTACK_DATA_PLANE_URL'),
});
requireEnv('ANTHROPIC_API_KEY');
// Reads ANTHROPIC_API_KEY and ANTHROPIC_BASE_URL.
const anthropic = new Anthropic();
const model = process.env.ANTHROPIC_MODEL ?? 'claude-haiku-5-5';
// Content is opt-in and off by default in the library. Register the rates you pay.
configure({ captureContent: true, toolBreakdown: true, flushOnExit: false });
registerPrice(model, {
  provider: 'anthropic',
  inputPerMtok: 0.1,
  outputPerMtok: 0.5,
  cachedInputPerMtok: 0.01,
  cacheWritePerMtok: 0.125,
});

// Agents and environments are created once and reused; set the IDs to skip creating them.
const environmentId =
  process.env.MANAGED_ENVIRONMENT_ID ??
  (
    await anthropic.beta.environments.create({
      name: 'rudderstack-ai-example',
      config: {
        type: 'cloud',
        networking: { type: 'limited', allow_package_managers: false, allow_mcp_servers: false },
      },
    })
  ).id;
const agentId =
  process.env.MANAGED_AGENT_ID ??
  (
    await anthropic.beta.agents.create({
      name: 'rudderstack-ai-example',
      model,
      system: 'Be brief. Follow the steps exactly.',
      tools: [
        {
          type: 'agent_toolset_20260401',
          default_config: { enabled: false, permission_policy: { type: 'always_allow' } },
          configs: [{ name: 'bash', enabled: true }],
        },
        {
          type: 'custom',
          name: 'get_weather',
          description: 'Current weather for a city.',
          input_schema: {
            type: 'object',
            properties: { city: { type: 'string' } },
            required: ['city'],
          },
        },
      ],
    })
  ).id;

const session = await anthropic.beta.sessions.create({
  agent: agentId,
  environment_id: environmentId,
  title: 'rudderstack-ai example',
});
// Open the stream before sending, so no event is missed.
const stream = await anthropic.beta.sessions.events.stream(session.id);
await anthropic.beta.sessions.events.send(session.id, {
  events: [
    {
      type: 'user.message',
      content: [
        {
          type: 'text',
          text: 'Step 1: run `echo hi` with bash. Step 2: call get_weather for Paris. Step 3: reply with one word describing the weather.',
        },
      ],
    },
  ],
});
try {
  let settled = false;
  for await (const event of trackSessionEvents(stream, {
    session,
    analytics,
    anonymousId: '3f2b8c1e-7a4d-4e9b-b6c5-0d1e2f3a4b5c',
    feature: 'managed_agents_example',
  })) {
    if (event.type === 'agent.message')
      for (const block of event.content) if (block.type === 'text') console.log(block.text);
    if (event.type === 'agent.custom_tool_use')
      await anthropic.beta.sessions.events.send(session.id, {
        events: [
          {
            type: 'user.custom_tool_result',
            custom_tool_use_id: event.id,
            content: [{ type: 'text', text: 'Sunny, 21 C' }],
          },
        ],
      });
    if (event.type === 'session.status_idle' && event.stop_reason.type !== 'requires_action') {
      settled = true;
      if (event.stop_reason.type !== 'end_turn') process.exitCode = 1;
      break;
    }
    if (event.type === 'session.status_terminated') {
      settled = true;
      process.exitCode = 1;
      break;
    }
  }
  if (!settled) {
    console.error('The stream ended before the session went idle');
    process.exitCode = 1;
  }
  const done = await anthropic.beta.sessions.retrieve(session.id);
  console.log(`Session list cost: ${done.usage.list_cost?.amount ?? '0'} cents`);
} catch {
  // Provider errors can contain credentials. Product events contain the classified error_type.
  console.error('AI request failed');
  process.exitCode = 1;
} finally {
  await analytics.flush();
}
