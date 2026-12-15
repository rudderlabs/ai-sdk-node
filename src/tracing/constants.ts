/** Default RudderStack track event name, one event per exported span. */
export const DEFAULT_EVENT_NAME = 'ai_otel_span';

/** Version of the `ai_otel_span` event schema (`spec/ai-otel-span-v0.1.schema.json`). */
export const SCHEMA_VERSION = '0.1';

/** `context.wrapperLibrary.integration` of span events from the generic OpenTelemetry setup. */
export const TRACING_INTEGRATION = 'tracing';

/** Span attribute the span processor sets from the AI context's anonymous id. */
export const ANONYMOUS_ID_ATTRIBUTE = 'rudderstack.anonymous_id';

/**
 * Traceloop (OpenLLMetry) association-property keys its span processor stamps on spans; identity
 * falls back to them (prefix from opentelemetry-semconv-ai's `TRACELOOP_ASSOCIATION_PROPERTIES`).
 */
export const TRACELOOP_USER_ID_ATTRIBUTE = 'traceloop.association.properties.user_id';
export const TRACELOOP_SESSION_ID_ATTRIBUTE = 'traceloop.association.properties.session_id';

/** Span attribute the span processor sets to the active interaction's id. */
export const INTERACTION_ID_ATTRIBUTE = 'rudderstack.interaction_id';

/**
 * Default serialized-event budget in UTF-8 bytes. A conservative size cap chosen by the SDK; the
 * headroom covers fields the RudderStack client adds (`context.library`, `channel`, `_metadata`…).
 */
export const DEFAULT_MAX_EVENT_BYTES = 32_000;

/** Suffix appended to attribute values shortened to fit `maxEventBytes`. */
export const TRUNCATION_SUFFIX = '...[truncated]';

/** Truncation never shortens a value below this many UTF-8 bytes (before the suffix). */
export const MIN_TRUNCATED_VALUE_BYTES = 256;

/**
 * Attribute keys that hold prompt/completion or error text, removed unless `captureContent` is true.
 * Covers exception text, GenAI semconv, OpenInference and Vercel AI SDK keys. Must stay identical
 * to the Python SDK's `CONTENT_ATTRIBUTE_KEYS`.
 */
export const CONTENT_ATTRIBUTE_KEYS: readonly string[] = [
  // Exception text is content in every attribute location, including non-exception events.
  'exception.message',
  'exception.stacktrace',
  // OpenTelemetry GenAI semantic conventions
  'gen_ai.input.messages',
  'gen_ai.output.messages',
  'gen_ai.system_instructions',
  'gen_ai.tool.call.arguments',
  'gen_ai.tool.call.result',
  'gen_ai.retrieval.documents',
  'gen_ai.retrieval.query.text',
  'anthropic.tool_result.content',
  // OpenInference
  'input.value',
  'output.value',
  'llm.prompt_template.template',
  'llm.prompt_template.variables',
  'reranker.query',
  // Vercel AI SDK
  'ai.response.text',
  'ai.response.object',
  'ai.response.reasoning',
  'ai.response.toolCalls',
  'ai.response.files',
  'ai.response.providerMetadata',
  'ai.toolCall.args',
  'ai.toolCall.result',
  'ai.request.text',
  'ai.value',
  'ai.values',
  'ai.embedding',
  'ai.embeddings',
  'ai.documents',
  'ai.ranking',
  'ai.decision.state',
  'ai.decision.questions',
  'ai.decision.answers',
  // OpenLLMetry (Traceloop) workflow and task spans
  'traceloop.entity.input',
  'traceloop.entity.output',
  // Pydantic AI (instrumentation v1–v5; tool keys before v3, gen_ai.tool.call.* after)
  'pydantic_ai.all_messages',
  'all_messages_events',
  'final_result',
  'tool_arguments',
  'tool_response',
  'pydantic_ai.tool.deferral.metadata',
  'pydantic_ai.decision.state',
  'pydantic_ai.decision.questions',
  'pydantic_ai.decision.route_questions',
  'pydantic_ai.decision.answers',
  'model_request_parameters',
  'model_settings',
  'embedding_settings',
  // Tool descriptions and schemas (GenAI semconv: opt-in, may be sensitive)
  'gen_ai.tool.definitions',
  // Mirascope ops: request and response messages, traced call arguments and outputs, annotations
  'mirascope.response.messages',
  'mirascope.response.content',
  'mirascope.trace.arg_values',
  'mirascope.trace.output',
  'mirascope.annotation.reasoning',
  // Vercel AI SDK snake_case tool calls (Eve)
  'ai.response.tool_calls',
];

/** Supported output content, shared with the privacy content key list above. */
export const OUTPUT_ATTRIBUTE_KEYS: readonly string[] = CONTENT_ATTRIBUTE_KEYS.filter(
  (name) =>
    name.startsWith('ai.response.') ||
    [
      'gen_ai.output.messages',
      'gen_ai.tool.call.result',
      'output.value',
      'ai.toolCall.result',
      'ai.value',
      'ai.values',
      'ai.embedding',
      'ai.embeddings',
      'ai.ranking',
      'ai.decision.answers',
      'traceloop.entity.output',
      'pydantic_ai.all_messages',
      'all_messages_events',
      'final_result',
      'tool_response',
      'pydantic_ai.decision.answers',
      'mirascope.response.messages',
      'mirascope.response.content',
      'mirascope.trace.output',
      'mirascope.annotation.reasoning',
    ].includes(name),
);

/**
 * Generic attribute keys that are content only on spans from the named instrumentation scope.
 * Identical to the Python SDK's `SCOPED_CONTENT_ATTRIBUTE_KEYS`.
 */
export const SCOPED_CONTENT_ATTRIBUTE_KEYS: Readonly<Record<string, readonly string[]>> = {
  // Pydantic AI image generation prompts and embedding inputs
  'pydantic-ai': ['prompt', 'inputs'],
  // Mirascope's native error text (its default tracer names); handled like exception.message
  'mirascope.llm': ['error.message'],
  'mirascope.ops': ['error.message'],
  // Eve agent spans: the session title and a channel's delivered input come from the user's message
  'eve.agent': ['agent.session.title', 'agent.channel.delivery.input'],
};

/** Attribute key prefixes (plain `startsWith`) that hold content. Identical to the Python SDK. */
export const CONTENT_ATTRIBUTE_PREFIXES: readonly string[] = [
  // Legacy GenAI semconv: gen_ai.prompt.0.content, gen_ai.completion.0.content, ...
  'gen_ai.prompt',
  'gen_ai.completion',
  // OpenInference
  'llm.input_messages',
  'llm.output_messages',
  'llm.prompts',
  'retrieval.documents',
  'embedding.embeddings',
  'reranker.input_documents',
  'reranker.output_documents',
  // Vercel AI SDK: ai.prompt, ai.prompt.messages, ai.prompt.tools, ai.prompt.toolChoice
  'ai.prompt',
];

/** Supported output content prefixes, shared with the privacy content prefix list. */
export const OUTPUT_ATTRIBUTE_PREFIXES: readonly string[] = CONTENT_ATTRIBUTE_PREFIXES.filter(
  (prefix) =>
    [
      'gen_ai.completion',
      'llm.output_messages',
      'embedding.embeddings',
      'reranker.output_documents',
    ].includes(prefix),
);

/**
 * Attribute key prefixes that are never exported, whatever `captureContent` says: the Vercel AI SDK
 * records every per-call request header (`Authorization`, API keys) under `ai.request.headers.`,
 * and HTTP instrumentations record headers under `http.request.header.` / `http.response.header.`.
 * Identical to the Python SDK.
 */
export const ALWAYS_STRIPPED_ATTRIBUTE_PREFIXES: readonly string[] = [
  'ai.request.headers.',
  'http.request.header.',
  'http.response.header.',
];

/**
 * Attribute keys that are never exported: the client's address, user agent and full URLs (with
 * `exportAllSpans`, HTTP server spans carry them). `http.route` stays. Identical to the Python SDK.
 */
export const ALWAYS_STRIPPED_ATTRIBUTE_KEYS: readonly string[] = [
  'client.address',
  'http.client_ip',
  'net.peer.ip',
  'network.peer.address',
  'user_agent.original',
  'http.user_agent',
  'url.full',
  'url.path',
  'url.query',
  'http.url',
  'http.target',
];

/** Span event names that carry content and are dropped unless `captureContent` is true. */
export const CONTENT_EVENT_NAMES: readonly string[] = [
  'gen_ai.choice',
  'gen_ai.client.inference.operation.details',
];

/** Span events named `gen_ai.<role>.message` (user, system, assistant, tool) carry content too. */
export const CONTENT_EVENT_NAME_PATTERN = /^gen_ai\..+\.message$/;

/**
 * Content attribute keys of the `toolCalls` span kind (`captureContent.spans.toolCalls`): tool
 * arguments and results. Every other content key and content event is the `messages` kind.
 * Identical in every SDK (`span-content-keys-v0.1.json` `toolCallAttributeKeys`).
 */
export const TOOL_CALL_CONTENT_ATTRIBUTE_KEYS: readonly string[] = [
  'gen_ai.tool.call.arguments',
  'gen_ai.tool.call.result',
  'anthropic.tool_result.content',
  'ai.toolCall.args',
  'ai.toolCall.result',
  'tool_arguments',
  'tool_response',
];

/**
 * Always-stripped keys kept with `captureContent.spans.http`: `url.path` as is, and the full URLs
 * with the query string (and fragment) cut. Identical in every SDK (`httpAttributeKeys`).
 */
export const HTTP_URL_ATTRIBUTE_KEYS: readonly string[] = [
  'url.path',
  'url.full',
  'http.url',
  'http.target',
];
