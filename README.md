# @rudderstack/ai

[![CI](https://github.com/rudderlabs/ai-sdk-node/actions/workflows/ci.yml/badge.svg?branch=main)](https://github.com/rudderlabs/ai-sdk-node/actions/workflows/ci.yml) [![npm](https://img.shields.io/npm/v/@rudderstack/ai)](https://www.npmjs.com/package/@rudderstack/ai)

AI product events for Node.js backends. Each answer produces RudderStack track events for the prompt and answer totals, and your app can add feedback (`trackAction`) and scores, all sent through your RudderStack Node.js client under the [AI events spec v0.4](spec/ai-events-v0.4.schema.json).

## What it is

```
your app ─ provider wrapper / framework handler ─ aiInteraction() ─ your RudderStack client ─ RudderStack ─ warehouse, destinations
```

See [Tracing](docs/tracing.md#choose-a-setup) for product analytics and observability.

## Install

```sh
npm install --save-exact @rudderstack/ai @rudderstack/rudder-sdk-node
```

`@rudderstack/rudder-sdk-node` requires 3.0.16 or a later 3.x release as an optional peer. Versions outside that range cause npm `ERESOLVE`; upgrade an older one in the same command.

Install the framework you use; [supported optional peers](docs/integrations.md#compatibility) are listed with their integrations.

## Quickstart

```ts
import Analytics from '@rudderstack/rudder-sdk-node';
import OpenAI from 'openai';
import { aiInteraction, configure, flush, trackAction } from '@rudderstack/ai';
import { wrapOpenAI } from '@rudderstack/ai/openai';

configure({
  analytics: new Analytics(process.env.RUDDERSTACK_WRITE_KEY!, {
    dataPlaneUrl: process.env.RUDDERSTACK_DATA_PLANE_URL!,
  }),
});
const openai = wrapOpenAI(new OpenAI());

// One aiInteraction per user turn: every model call inside it adds up into one answer.
const { answer, interactionId } = await aiInteraction(
  { userId, conversationId, feature: 'support_bot' },
  async (interaction) => {
    const res = await openai.responses.create({ model: 'gpt-4.1-mini', input: question });
    return { answer: res.output_text, interactionId: interaction.id }; // send the ID to the client
  },
);

// Later, from your feedback endpoint:
trackAction({
  userId,
  interactionId,
  conversationId,
  actionType: 'feedback_given',
  actionDetails: { feedback_type: 'thumbs', feedback_value: 1 },
});

await flush(); // scripts, workers and serverless handlers: before exiting
```

This sends `ai_user_prompt_created`, `ai_user_action` and `ai_response_received` (models, tokens, latency, status, cost when [priced](docs/configuration.md#cost)). Set up [cost column types](docs/configuration.md#warehouse-column-types) before warehouse loading.

See [interactions](docs/integrations.md#interactions) for streaming and [client events](docs/client-events.md) for feedback and client joins. Runnable apps for every integration are in [`examples/`](examples).

For streaming, return the stream from the callback:

```ts
const openai = wrapOpenAI(new OpenAI()); // a tracked view; the original client is not modified

const stream = await aiInteraction({ userId, conversationId }, () =>
  openai.chat.completions.create({ model: 'gpt-4.1-mini', messages, stream: true }),
);
for await (const chunk of stream) send(chunk); // the interaction ends when the stream does
```

## Integrations

| Integration             | Entry point                        | Page                                                  |
| ----------------------- | ---------------------------------- | ----------------------------------------------------- |
| OpenAI                  | `@rudderstack/ai/openai`           | [Setup](docs/integrations.md#openai)                  |
| OpenAI Agents SDK       | `@rudderstack/ai/openai-agents`    | [Setup](docs/integrations.md#openai-agents-sdk)       |
| Gateways and routers    | `@rudderstack/ai/openai`           | [Setup](docs/integrations.md#gateways-and-routers)    |
| Anthropic               | `@rudderstack/ai/anthropic`        | [Setup](docs/integrations.md#anthropic)               |
| Google Gen AI           | `@rudderstack/ai/google-genai`     | [Setup](docs/integrations.md#google-gen-ai)           |
| Google ADK              | `@rudderstack/ai/google-adk`       | [Setup](docs/integrations.md#google-adk)              |
| Amazon Bedrock          | `@rudderstack/ai/bedrock`          | [Setup](docs/integrations.md#amazon-bedrock)          |
| Vercel AI SDK           | `@rudderstack/ai/vercel-ai-sdk`    | [Setup](docs/integrations.md#vercel-ai-sdk)           |
| LangChain and LangGraph | `@rudderstack/ai/langchain`        | [Setup](docs/integrations.md#langchain-and-langgraph) |
| Claude Agent SDK        | `@rudderstack/ai/claude-agent-sdk` | [Setup](docs/integrations.md#claude-agent-sdk)        |
| Mastra                  | `@rudderstack/ai/mastra`           | [Setup](docs/integrations.md#mastra)                  |
| MCP servers             | `@rudderstack/ai/mcp`              | [Setup](docs/mcp.md#setup)                            |
| Request middleware      | `@rudderstack/ai/middleware`       | [Setup](docs/integrations.md#request-middleware)      |
| OpenTelemetry           | `@rudderstack/ai/tracing`          | [Setup](docs/tracing.md#choose-a-setup)               |
| Other frameworks        | `@rudderstack/ai`                  | [Setup](docs/integrations.md#other-frameworks)        |

## Documentation

| Page                                   | What it covers                                                        |
| -------------------------------------- | --------------------------------------------------------------------- |
| [configuration](docs/configuration.md) | Options, identity, tasks, pause/resume, flush, cost and errors        |
| [integrations](docs/integrations.md)   | Provider wrappers, framework handlers, manual calls and compatibility |
| [events](docs/events.md)               | Event properties, tool events, classification and scores              |
| [privacy](docs/privacy.md)             | Capture policy, masking, custom properties and serializers            |
| [migration](docs/migration.md)         | Capture checks, comparisons and upgrade notes                         |
| [mcp](docs/mcp.md)                     | Server setup, protocol revisions, joins, feedback and limits          |
| [tracing](docs/tracing.md)             | OpenTelemetry setup, SDK spans, product events and privacy            |
| [client-events](docs/client-events.md) | Browser and mobile copies, joins, feedback and engagement             |
| [performance](docs/performance.md)     | Budgets, measurements, load and property tests                        |

## Compatibility

Node.js 24 or later; ESM and CommonJS builds with type declarations.

See [supported packages and CI versions](docs/integrations.md#compatibility) and [cross-SDK differences](docs/integrations.md#cross-sdk-differences).

The [AI events spec v0.4](spec/ai-events-v0.4.schema.json), [client schema](spec/ai-client-events-v0.2.schema.json) and [span schema](spec/ai-otel-span-v0.1.schema.json) define the event formats.

## Contributing, security and license

See [CONTRIBUTING.md](CONTRIBUTING.md) and [RELEASING.md](RELEASING.md). Report security issues as described in [SECURITY.md](SECURITY.md).

[MIT](LICENSE.md)
