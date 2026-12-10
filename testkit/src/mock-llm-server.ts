// A local stand-in for the OpenAI (chat, responses, embeddings), Anthropic, Google Gen AI and Bedrock Runtime
// Converse HTTP APIs, so the real provider SDKs (and frameworks built on them) run end to end without keys or
// network access. Gemini requests replay spec/fixtures/cassettes/google-genai.json in order (a model containing
// `rate-limit` gets a 429).
//
// Bedrock (`POST /model/<id>/converse` and `/converse-stream`) replays the synthetic cassette
// spec/fixtures/cassettes/bedrock-converse.json: each route serves its cassette interactions in order.
//
// Deterministic behaviour:
//  * If a tool whose name matches /lookup_?order/i is offered, the conversation has no
//    tool result yet, and the latest user text contains a number of 3+ digits, the
//    model calls that tool with { orderId }.
//  * If the prompt says "one of: a, b, c." the reply is the first label whose first
//    word appears in the text after "Message:" (a tiny intent classifier).
//  * A @rudderstack/ai classifier prompt ("You label one turn") gets JSON: the first intent
//    whose first word appears in the fenced user prompt (else "other"), outcome "resolved".
//  * Otherwise it replies with text (quoting the tool result when there is one).
// The requested model name selects failure modes: `rate-limit` (429), `server-error`
// (500), `insufficient-quota` (429, OpenAI quota exhausted, not retried by LangChain), `bad-request` (400), `overloaded` (529), `hang` (stream starts, never finishes) and `cache`
// (reports cache-read tokens). For Bedrock only `rate-limit` applies (429 ThrottlingException).
// The edge modes shared with the Python mock (spec/fixtures/CASSETTE-FORMAT.md): models
// `mock-unauthorized` (401), `mock-forbidden` (403) and `mock-stream-error` (Anthropic
// mid-stream error), `retry-after: 1` on every 429/529, a thinking block when the request
// enables thinking, and OpenAI reasoning tokens.

import { readFileSync } from 'node:fs';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { createServer as createHttp2Server, type Http2Session } from 'node:http2';
import type { AddressInfo } from 'node:net';
import { crc32 } from 'node:zlib';
import { routeOf } from './cassettes.ts';

export interface RecordedRequest {
  method: string;
  path: string;
  headers: IncomingMessage['headers'];
  body: Record<string, unknown> | undefined;
}

export interface MockLlmServer {
  /** Base URL, e.g. `http://127.0.0.1:1234`. */
  readonly url: string;
  /** For OpenAI clients (`baseURL` / `OPENAI_BASE_URL`): `${url}/v1`. */
  readonly openaiBaseUrl: string;
  /** For Anthropic clients (`baseURL` / `ANTHROPIC_BASE_URL`). */
  readonly anthropicBaseUrl: string;
  /** For Google Gen AI clients (`httpOptions.baseUrl` / `GEMINI_BASE_URL`). */
  readonly googleBaseUrl: string;
  /** For Bedrock Runtime clients (`AWS_ENDPOINT_URL_BEDROCK_RUNTIME`): an HTTP/2 cleartext endpoint. */
  readonly bedrockUrl: string;
  readonly requests: RecordedRequest[];
  /** Queues exact replies for a route; each request takes the next one before the default behaviour applies. */
  script(route: ScriptRoute, ...replies: ScriptedReply[]): void;
  /** Number of queued replies not served yet. */
  pending(): number;
  /** Drops queued replies and recorded requests. */
  reset(): void;
  close(): Promise<void>;
}

export type ScriptRoute =
  'openai.chat' | 'openai.responses' | 'anthropic.messages' | 'google.generate' | 'google.stream';

/** A JSON reply, SSE stream or unanswered request for timeout and abort tests. */
export type ScriptedReply =
  | { status?: number; headers?: Record<string, string>; json: unknown }
  | {
      status?: number;
      headers?: Record<string, string>;
      sse: Array<{ event?: string; data: unknown }>;
      hang_after?: boolean;
      /** Close the connection after the events, mid-body. */
      abort_after?: boolean;
    }
  | {
      status?: number;
      headers?: Record<string, string>;
      /** AWS event-stream messages (Bedrock InvokeModel streams): `:event-type` and JSON payload. */
      eventstream: Array<{ event: string; payload: unknown }>;
    }
  | { hang: true }
  /** Close the connection without answering. */
  | { abort: true };

export interface MockLlmServerOptions {
  port?: number;
  /** Delay between streamed chunks. */
  chunkDelayMs?: number;
}

type Json = Record<string, unknown>;

let counter = 0;
const nextId = (prefix: string): string =>
  `${prefix}${Date.now().toString(36)}${(++counter).toString(36)}${Math.random().toString(36).slice(2, 8)}`;
const tokens = (value: unknown): number =>
  Math.max(1, Math.ceil(JSON.stringify(value ?? '').length / 4));
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const words = (text: string): string[] => text.match(/\S+\s*/g) ?? [text];

/** Text of a message content (string, or an array of text/tool-result parts). */
function textOf(content: unknown): string {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  return content
    .map((part: Json) => {
      if (typeof part === 'string') return part;
      if (typeof part.text === 'string') return part.text;
      if (part.type === 'tool_result') return textOf(part.content);
      return '';
    })
    .join(' ');
}

const stripReminders = (text: string): string =>
  text.replace(/<system-reminder>[\s\S]*?<\/system-reminder>/g, ' ');

interface Plan {
  kind: 'text' | 'tool';
  text: string;
  toolName?: string;
  toolArgs?: Json;
}

interface Conversation {
  lastUserText: string;
  allText: string;
  toolResult: string | undefined;
  toolNames: string[];
}

function plan(conv: Conversation): Plan {
  const tool = conv.toolNames.find((n) => /lookup_?order/i.test(n));
  const orderId = stripReminders(conv.lastUserText).match(/\b(\d{3,})\b/)?.[1];
  if (tool && orderId && conv.toolResult === undefined) {
    return { kind: 'tool', text: '', toolName: tool, toolArgs: { orderId } };
  }
  if (conv.allText.includes('You label one turn')) {
    const intents = JSON.parse(
      conv.allText.match(/intent: exactly one of (\[.*?\])/)?.[1] ?? '[]',
    ) as string[];
    const prompt = (
      conv.allText.match(/<user_prompt>([\s\S]*?)<\/user_prompt>/)?.[1] ?? ''
    ).toLowerCase();
    const intent = intents.find((i) => prompt.includes(i.split('_')[0] ?? i)) ?? 'other';
    const reply: Json = { intent, outcome: 'resolved' };
    if (conv.allText.includes('"intent_summary"'))
      reply.intent_summary = 'The user asked about an order.';
    return { kind: 'text', text: JSON.stringify(reply) };
  }
  const labels = conv.allText.match(/one of: ([\w, ]+)\./)?.[1];
  if (labels) {
    const message = (conv.allText.split('Message:').at(-1) ?? '').toLowerCase();
    const options = labels
      .split(',')
      .map((l) => l.trim())
      .filter(Boolean);
    const label =
      options.find((l) => message.includes(l.split('_')[0] ?? l)) ?? options.at(-1) ?? 'other';
    return { kind: 'text', text: label };
  }
  if (conv.toolResult !== undefined) {
    return { kind: 'text', text: `Here is what I found: ${conv.toolResult.slice(0, 200)}` };
  }
  return { kind: 'text', text: 'Thanks for reaching out. How can I help with your order today?' };
}

function failure(
  model: string,
): { status: number; type: string; message: string; code?: string } | undefined {
  if (model.includes('insufficient-quota'))
    return {
      status: 429,
      type: 'insufficient_quota',
      code: 'insufficient_quota',
      message:
        'You exceeded your current quota, please check your plan and billing details. (mock)',
    };
  if (model.includes('rate-limit'))
    return { status: 429, type: 'rate_limit_error', message: 'Rate limit reached (mock)' };
  if (model.includes('server-error'))
    return { status: 500, type: 'api_error', message: 'Internal error (mock)' };
  if (model.includes('bad-request'))
    return { status: 400, type: 'invalid_request_error', message: 'Bad request (mock)' };
  if (model.includes('overloaded'))
    return { status: 529, type: 'overloaded_error', message: 'Overloaded (mock)' };
  return undefined;
}

// No TypeScript parameter properties: this file must run under Node's type stripping.
class Sse {
  readonly res: ServerResponse;
  readonly delayMs: number;
  constructor(
    res: ServerResponse,
    delayMs: number,
    status = 200,
    headers: Record<string, string> = {},
  ) {
    this.res = res;
    this.delayMs = delayMs;
    res.writeHead(status, {
      'content-type': 'text/event-stream',
      'cache-control': 'no-cache',
      connection: 'keep-alive',
      ...throttled(status),
      ...headers,
    });
  }
  async send(data: unknown, event?: string): Promise<void> {
    if (this.res.destroyed) return;
    this.res.write(
      `${event ? `event: ${event}\n` : ''}data: ${typeof data === 'string' ? data : JSON.stringify(data)}\n\n`,
    );
    if (this.delayMs) await sleep(this.delayMs);
  }
  end(): void {
    if (!this.res.destroyed) this.res.end();
  }
}

function sendJson(
  res: ServerResponse,
  status: number,
  body: unknown,
  headers: Record<string, string> = {},
): void {
  res.writeHead(status, { 'content-type': 'application/json', ...throttled(status), ...headers });
  res.end(JSON.stringify(body));
}

const throttled = (status: number): Record<string, string> =>
  status === 429 || status === 529 ? { 'retry-after': '1' } : {};

// Fixed auth failures for `mock-unauthorized` / `mock-forbidden`, shaped per provider.
function authFailure(model: unknown, anthropic: boolean): [number, Json] | undefined {
  if (model === 'mock-unauthorized')
    return anthropic
      ? [
          401,
          {
            type: 'error',
            error: { type: 'authentication_error', message: 'invalid x-api-key (mock)' },
          },
        ]
      : [
          401,
          {
            error: {
              message: 'Incorrect API key provided (mock)',
              type: 'invalid_request_error',
              code: 'invalid_api_key',
            },
          },
        ];
  if (model === 'mock-forbidden')
    return anthropic
      ? [403, { type: 'error', error: { type: 'permission_error', message: 'Forbidden (mock)' } }]
      : [
          403,
          {
            error: {
              message: 'Forbidden (mock)',
              type: 'invalid_request_error',
              code: 'permission_denied',
            },
          },
        ];
  return undefined;
}

// ---------------------------------------------------------------- OpenAI chat completions

function openaiChatConversation(body: Json): Conversation {
  const messages = (body.messages as Json[] | undefined) ?? [];
  const lastUser = [...messages].reverse().find((m) => m.role === 'user');
  const tool = [...messages].reverse().find((m) => m.role === 'tool');
  const lastIsTool = messages.at(-1)?.role === 'tool';
  return {
    lastUserText: textOf(lastUser?.content),
    allText: messages.map((m) => textOf(m.content)).join('\n'),
    toolResult: lastIsTool || tool ? textOf(tool?.content) : undefined,
    toolNames: ((body.tools as Json[] | undefined) ?? []).map((t) =>
      String((t.function as Json | undefined)?.name ?? t.name ?? ''),
    ),
  };
}

async function openaiChat(body: Json, res: ServerResponse, delayMs: number): Promise<void> {
  const model = String(body.model ?? 'gpt-mock');
  const fail = failure(model);
  if (fail)
    return sendJson(res, fail.status, {
      error: { message: fail.message, type: fail.type, code: fail.code ?? fail.type },
    });
  const p = plan(openaiChatConversation(body));
  const id = nextId('chatcmpl-');
  const promptTokens = tokens(body.messages);
  const completionTokens = p.kind === 'tool' ? 12 : tokens(p.text);
  const usage = {
    prompt_tokens: promptTokens,
    completion_tokens: completionTokens,
    total_tokens: promptTokens + completionTokens,
    completion_tokens_details: { reasoning_tokens: 4 },
    prompt_tokens_details: {
      cached_tokens: model.includes('cache') ? Math.floor(promptTokens / 2) : 0,
    },
  };
  const toolCall =
    p.kind === 'tool'
      ? {
          id: nextId('call_'),
          type: 'function',
          function: { name: p.toolName, arguments: JSON.stringify(p.toolArgs) },
        }
      : undefined;
  const finish = p.kind === 'tool' ? 'tool_calls' : 'stop';
  const base = {
    id,
    created: Math.floor(Date.now() / 1000),
    model: `${model}-2026-01-01`,
    system_fingerprint: 'fp_mock',
  };
  if (!body.stream) {
    return sendJson(res, 200, {
      ...base,
      object: 'chat.completion',
      choices: [
        {
          index: 0,
          finish_reason: finish,
          logprobs: null,
          message: {
            role: 'assistant',
            content: p.kind === 'tool' ? null : p.text,
            refusal: null,
            ...(toolCall ? { tool_calls: [toolCall] } : {}),
          },
        },
      ],
      usage,
    });
  }
  const sse = new Sse(res, delayMs);
  const withUsage = Boolean((body.stream_options as Json | undefined)?.include_usage);
  // With include_usage the API sends `usage: null` on every chunk but the last.
  const chunk = (delta: Json, finishReason: string | null = null) => ({
    ...base,
    object: 'chat.completion.chunk',
    choices: [{ index: 0, delta, finish_reason: finishReason, logprobs: null }],
    ...(withUsage ? { usage: null } : {}),
  });
  await sse.send(chunk({ role: 'assistant', content: '', refusal: null }));
  if (model.includes('hang')) return; // never finishes; the client aborts
  if (toolCall) {
    await sse.send(
      chunk({
        tool_calls: [
          {
            index: 0,
            id: toolCall.id,
            type: 'function',
            function: { name: toolCall.function.name, arguments: '' },
          },
        ],
      }),
    );
    await sse.send(
      chunk({ tool_calls: [{ index: 0, function: { arguments: toolCall.function.arguments } }] }),
    );
  } else {
    for (const w of words(p.text)) await sse.send(chunk({ content: w }));
  }
  await sse.send(chunk({}, finish));
  if (withUsage) await sse.send({ ...base, object: 'chat.completion.chunk', choices: [], usage });
  await sse.send('[DONE]');
  sse.end();
}

// ---------------------------------------------------------------- OpenAI embeddings

function openaiEmbeddings(body: Json, res: ServerResponse): void {
  const inputs = Array.isArray(body.input) ? body.input : [body.input];
  const promptTokens = tokens(inputs);
  sendJson(res, 200, {
    object: 'list',
    model: String(body.model ?? 'text-embedding-mock'),
    data: inputs.map((input, index) => ({
      object: 'embedding',
      index,
      embedding: [0.1, 0.2, String(input).length / 100],
    })),
    usage: { prompt_tokens: promptTokens, total_tokens: promptTokens },
  });
}

// ---------------------------------------------------------------- OpenAI responses

function openaiResponsesConversation(body: Json): Conversation {
  const input = body.input;
  const items: Json[] =
    typeof input === 'string'
      ? [{ role: 'user', content: input }]
      : ((input as Json[] | undefined) ?? []);
  const lastUser = [...items].reverse().find((m) => m.role === 'user');
  const toolOutput = [...items].reverse().find((m) => m.type === 'function_call_output');
  return {
    lastUserText: textOf(lastUser?.content),
    allText: [textOf(body.instructions), ...items.map((m) => textOf(m.content))].join('\n'),
    toolResult: toolOutput ? String(toolOutput.output ?? '') : undefined,
    toolNames: ((body.tools as Json[] | undefined) ?? []).map((t) => String(t.name ?? '')),
  };
}

async function openaiResponses(body: Json, res: ServerResponse, delayMs: number): Promise<void> {
  const model = String(body.model ?? 'gpt-mock');
  const fail = failure(model);
  if (fail)
    return sendJson(res, fail.status, {
      error: { message: fail.message, type: fail.type, code: fail.code ?? fail.type },
    });
  const p = plan(openaiResponsesConversation(body));
  const id = nextId('resp_');
  const inputTokens = tokens(body.input);
  const outputTokens = p.kind === 'tool' ? 12 : tokens(p.text);
  const usage = {
    input_tokens: inputTokens,
    input_tokens_details: {
      cached_tokens: model.includes('cache') ? Math.floor(inputTokens / 2) : 0,
    },
    output_tokens: outputTokens,
    output_tokens_details: { reasoning_tokens: 4 },
    total_tokens: inputTokens + outputTokens,
  };
  const itemId = nextId(p.kind === 'tool' ? 'fc_' : 'msg_');
  const item =
    p.kind === 'tool'
      ? {
          type: 'function_call',
          id: itemId,
          call_id: nextId('call_'),
          name: p.toolName,
          arguments: JSON.stringify(p.toolArgs),
          status: 'completed',
        }
      : {
          type: 'message',
          id: itemId,
          role: 'assistant',
          status: 'completed',
          content: [{ type: 'output_text', text: p.text, annotations: [], logprobs: [] }],
        };
  const response = (status: string, output: Json[], withUsage: boolean) => ({
    id,
    object: 'response',
    created_at: Math.floor(Date.now() / 1000),
    status,
    model: `${model}-2026-01-01`,
    output,
    output_text: status === 'completed' && p.kind === 'text' ? p.text : '',
    parallel_tool_calls: true,
    tool_choice: 'auto',
    tools: body.tools ?? [],
    temperature: 1,
    top_p: 1,
    error: null,
    incomplete_details: null,
    instructions: body.instructions ?? null,
    metadata: {},
    usage: withUsage ? usage : null,
  });
  if (!body.stream) return sendJson(res, 200, response('completed', [item], true));
  const sse = new Sse(res, delayMs);
  let seq = 0;
  const send = (e: Json) => sse.send({ ...e, sequence_number: seq++ }, String(e.type));
  await send({ type: 'response.created', response: response('in_progress', [], false) });
  if (model.includes('hang')) return;
  if (p.kind === 'tool') {
    await send({
      type: 'response.output_item.added',
      output_index: 0,
      item: { ...item, arguments: '', status: 'in_progress' },
    });
    await send({
      type: 'response.function_call_arguments.delta',
      item_id: itemId,
      output_index: 0,
      delta: item.arguments,
    });
    await send({
      type: 'response.function_call_arguments.done',
      item_id: itemId,
      output_index: 0,
      arguments: item.arguments,
      name: p.toolName,
    });
  } else {
    await send({
      type: 'response.output_item.added',
      output_index: 0,
      item: { ...item, status: 'in_progress', content: [] },
    });
    await send({
      type: 'response.content_part.added',
      item_id: itemId,
      output_index: 0,
      content_index: 0,
      part: { type: 'output_text', text: '', annotations: [] },
    });
    for (const w of words(p.text)) {
      await send({
        type: 'response.output_text.delta',
        item_id: itemId,
        output_index: 0,
        content_index: 0,
        delta: w,
        logprobs: [],
      });
    }
    await send({
      type: 'response.output_text.done',
      item_id: itemId,
      output_index: 0,
      content_index: 0,
      text: p.text,
      logprobs: [],
    });
    await send({
      type: 'response.content_part.done',
      item_id: itemId,
      output_index: 0,
      content_index: 0,
      part: { type: 'output_text', text: p.text, annotations: [] },
    });
  }
  await send({ type: 'response.output_item.done', output_index: 0, item });
  await send({ type: 'response.completed', response: response('completed', [item], true) });
  sse.end();
}

// ---------------------------------------------------------------- Anthropic messages

function anthropicConversation(body: Json): Conversation {
  const messages = (body.messages as Json[] | undefined) ?? [];
  const last = messages.at(-1);
  const lastBlocks = Array.isArray(last?.content) ? (last.content as Json[]) : [];
  const toolResultBlock = lastBlocks.find((b) => b.type === 'tool_result');
  const anyToolResult = messages.some(
    (m) => Array.isArray(m.content) && (m.content as Json[]).some((b) => b.type === 'tool_result'),
  );
  const lastUserText =
    [...messages]
      .reverse()
      .filter((m) => m.role === 'user')
      .map((m) =>
        textOf(
          Array.isArray(m.content)
            ? (m.content as Json[]).filter((b) => b.type === 'text')
            : m.content,
        ),
      )
      .find((t) => stripReminders(t).trim()) ?? '';
  return {
    lastUserText,
    allText: [textOf(body.system), ...messages.map((m) => textOf(m.content))].join('\n'),
    toolResult: toolResultBlock ? textOf(toolResultBlock.content) : anyToolResult ? '' : undefined,
    toolNames: ((body.tools as Json[] | undefined) ?? []).map((t) => String(t.name ?? '')),
  };
}

async function anthropicMessages(body: Json, res: ServerResponse, delayMs: number): Promise<void> {
  const model = String(body.model ?? 'claude-mock');
  const fail = failure(model);
  if (fail)
    return sendJson(res, fail.status, {
      type: 'error',
      error: { type: fail.type, message: fail.message },
    });
  const p = plan(anthropicConversation(body));
  const id = nextId('msg_');
  const cached = model.includes('cache');
  const usage = {
    input_tokens: Math.min(tokens(body.messages), 4000),
    output_tokens: p.kind === 'tool' ? 12 : tokens(p.text),
    cache_read_input_tokens: cached ? 1000 : 0,
    cache_creation_input_tokens: cached ? 200 : 0,
    // As the API reports cache writes per TTL; `1h` in the model name writes the 1-hour cache.
    cache_creation: {
      ephemeral_5m_input_tokens: cached && !model.includes('1h') ? 200 : 0,
      ephemeral_1h_input_tokens: cached && model.includes('1h') ? 200 : 0,
    },
  };
  const toolBlock =
    p.kind === 'tool'
      ? { type: 'tool_use', id: nextId('toolu_'), name: p.toolName, input: p.toolArgs }
      : undefined;
  const thinking =
    (body.thinking as Json | undefined)?.type === 'enabled'
      ? { type: 'thinking', thinking: 'I should answer concisely.', signature: 'mock-signature' }
      : undefined;
  const content = [
    ...(thinking ? [thinking] : []),
    ...(toolBlock ? [toolBlock] : [{ type: 'text', text: p.text }]),
  ];
  const stopReason = toolBlock ? 'tool_use' : 'end_turn';
  const message = {
    id,
    type: 'message',
    role: 'assistant',
    model,
    content,
    stop_reason: stopReason,
    stop_sequence: null,
    usage,
  };
  if (!body.stream) return sendJson(res, 200, message);
  const sse = new Sse(res, delayMs);
  const send = (e: Json) => sse.send(e, String(e.type));
  await send({
    type: 'message_start',
    message: { ...message, content: [], stop_reason: null, usage: { ...usage, output_tokens: 1 } },
  });
  await send({ type: 'ping' });
  if (model.includes('hang')) return;
  if (model === 'mock-stream-error') {
    await send({
      type: 'error',
      error: { type: 'overloaded_error', message: 'Overloaded (mock)' },
    });
    return sse.end();
  }
  let contentIndex = 0;
  if (thinking) {
    await send({
      type: 'content_block_start',
      index: contentIndex,
      content_block: { type: 'thinking', thinking: '', signature: '' },
    });
    await send({
      type: 'content_block_delta',
      index: contentIndex,
      delta: { type: 'thinking_delta', thinking: thinking.thinking },
    });
    await send({
      type: 'content_block_delta',
      index: contentIndex,
      delta: { type: 'signature_delta', signature: thinking.signature },
    });
    await send({ type: 'content_block_stop', index: contentIndex++ });
  }
  if (toolBlock) {
    await send({
      type: 'content_block_start',
      index: contentIndex,
      content_block: { ...toolBlock, input: {} },
    });
    await send({
      type: 'content_block_delta',
      index: contentIndex,
      delta: { type: 'input_json_delta', partial_json: JSON.stringify(toolBlock.input) },
    });
  } else {
    await send({
      type: 'content_block_start',
      index: contentIndex,
      content_block: { type: 'text', text: '' },
    });
    for (const w of words(p.text))
      await send({
        type: 'content_block_delta',
        index: contentIndex,
        delta: { type: 'text_delta', text: w },
      });
  }
  await send({ type: 'content_block_stop', index: contentIndex });
  await send({
    type: 'message_delta',
    delta: { stop_reason: stopReason, stop_sequence: null },
    // Cumulative, as the API sends it: input and cache counts repeat, output is final.
    usage: {
      input_tokens: usage.input_tokens,
      cache_read_input_tokens: usage.cache_read_input_tokens,
      cache_creation_input_tokens: usage.cache_creation_input_tokens,
      output_tokens: usage.output_tokens,
    },
  });
  await send({ type: 'message_stop' });
  sse.end();
}

// ---------------------------------------------------------------- Google Gen AI

interface GoogleCassetteInteraction {
  request: { method: string; path: string };
  response: { status: number; body?: unknown; events?: Array<{ payload: unknown }> };
}
// Gemini replies replay this cassette, shared byte for byte with rudderstack-ai (Python).
const GOOGLE_CASSETTE = JSON.parse(
  readFileSync(new URL('../../spec/fixtures/cassettes/google-genai.json', import.meta.url), 'utf8'),
) as { interactions: GoogleCassetteInteraction[] };

/** The next cassette interaction for the route, in order; a 404 once they are used up. */
async function googleGenerateContent(
  path: string,
  stream: boolean,
  turns: Map<ScriptRoute, number>,
  res: ServerResponse,
  delayMs: number,
): Promise<void> {
  const model = path.split('/').at(-1)?.split(':')[0] ?? '';
  if (model.includes('rate-limit'))
    return sendJson(res, 429, {
      error: { code: 429, message: 'slow down', status: 'RESOURCE_EXHAUSTED' },
    });
  const route: ScriptRoute = stream ? 'google.stream' : 'google.generate';
  const n = turns.get(route) ?? 0;
  turns.set(route, n + 1);
  const interaction = GOOGLE_CASSETTE.interactions.filter(
    (i) => (i.request.path.split('?')[0] ?? '').endsWith(':streamGenerateContent') === stream,
  )[n];
  if (!interaction)
    return sendJson(res, 404, {
      error: { code: 404, message: 'mock: no Google cassette interaction left' },
    });
  const { status, body, events } = interaction.response;
  if (!events) return sendJson(res, status, body);
  const sse = new Sse(res, delayMs);
  for (const event of events) await sse.send(event.payload);
  sse.end();
}

// ---------------------------------------------------------------- Bedrock Runtime Converse

interface CassetteInteraction {
  request: { method: string; path: string };
  response: {
    status: number;
    headers: Record<string, string>;
    body?: unknown;
    events?: Array<{ event: string; payload: unknown }>;
  };
}

type BedrockRoute = 'converse' | 'converse-stream';

const BEDROCK_PATH = /^\/model\/([^/]+)\/(converse|converse-stream)$/;

function bedrockCassette(): Record<BedrockRoute, CassetteInteraction[]> {
  const cassette = JSON.parse(
    readFileSync(
      new URL('../../spec/fixtures/cassettes/bedrock-converse.json', import.meta.url),
      'utf8',
    ),
  ) as { interactions: CassetteInteraction[] };
  const byRoute: Record<BedrockRoute, CassetteInteraction[]> = {
    converse: [],
    'converse-stream': [],
  };
  for (const i of cassette.interactions)
    byRoute[i.request.path.endsWith('/converse-stream') ? 'converse-stream' : 'converse'].push(i);
  return byRoute;
}

/** One AWS event-stream message: prelude, prelude CRC, string headers, JSON payload, message CRC. */
function eventStreamFrame(event: string, payload: unknown): Buffer {
  const headers = Buffer.concat(
    [
      [':event-type', event],
      [':content-type', 'application/json'],
      [':message-type', 'event'],
    ].map(([name, value]) => {
      const n = Buffer.from(name!, 'utf8');
      const v = Buffer.from(value!, 'utf8');
      const h = Buffer.alloc(1 + n.length + 1 + 2 + v.length);
      h.writeUInt8(n.length, 0);
      n.copy(h, 1);
      h.writeUInt8(7, 1 + n.length); // string
      h.writeUInt16BE(v.length, 2 + n.length);
      v.copy(h, 4 + n.length);
      return h;
    }),
  );
  const body = Buffer.from(JSON.stringify(payload), 'utf8');
  const total = 12 + headers.length + body.length + 4;
  const prelude = Buffer.alloc(12);
  prelude.writeUInt32BE(total, 0);
  prelude.writeUInt32BE(headers.length, 4);
  prelude.writeUInt32BE(crc32(prelude.subarray(0, 8)), 8);
  const message = Buffer.concat([prelude, headers, body]);
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(message), 0);
  return Buffer.concat([message, crc]);
}

function bedrockReply(
  modelId: string,
  interaction: CassetteInteraction | undefined,
  res: ServerResponse,
): void {
  if (modelId.includes('rate-limit')) {
    res.writeHead(429, {
      'content-type': 'application/json',
      'x-amzn-ErrorType': 'ThrottlingException',
    });
    res.end(JSON.stringify({ message: 'Too many requests, please wait before trying again.' }));
    return;
  }
  if (!interaction)
    return sendJson(res, 404, { message: 'mock: no Bedrock cassette interaction left' });
  const { status, headers, body, events } = interaction.response;
  res.writeHead(status, headers);
  if (events) res.end(Buffer.concat(events.map((e) => eventStreamFrame(e.event, e.payload))));
  else res.end(JSON.stringify(body));
}

// ---------------------------------------------------------------- server

async function readBody(req: IncomingMessage): Promise<Record<string, unknown> | undefined> {
  const chunks: Buffer[] = [];
  for await (const c of req) chunks.push(c as Buffer);
  if (!chunks.length) return undefined;
  try {
    return JSON.parse(Buffer.concat(chunks).toString('utf8')) as Record<string, unknown>;
  } catch {
    return undefined;
  }
}

/** Starts the mock LLM server on 127.0.0.1 (a random port unless `port` is given). */
export async function startMockLlmServer(
  options: MockLlmServerOptions = {},
): Promise<MockLlmServer> {
  const requests: RecordedRequest[] = [];
  const delayMs = options.chunkDelayMs ?? 0;
  const scripts = new Map<ScriptRoute, ScriptedReply[]>();
  const cassetteTurns = new Map<ScriptRoute, number>();
  const cassette = bedrockCassette();
  // Replayed in order per route; once used up, a route answers 404.
  const bedrockCursor: Record<BedrockRoute, number> = { converse: 0, 'converse-stream': 0 };
  const handle = (req: IncomingMessage, res: ServerResponse): void => {
    void (async () => {
      const path = (req.url ?? '/').split('?')[0] ?? '/';
      const body = await readBody(req);
      requests.push({ method: req.method ?? 'GET', path, headers: req.headers, body });
      const auth = authFailure(body?.model, /\/messages(\/count_tokens)?$/.test(path));
      if (auth) return sendJson(res, ...auth);
      const route = req.method === 'POST' ? routeOf(path) : undefined;
      const scripted = route ? scripts.get(route)?.shift() : undefined;
      if (scripted) {
        if ('hang' in scripted) return; // never answer
        if ('abort' in scripted) return void req.socket.destroy();
        if ('json' in scripted)
          return sendJson(res, scripted.status ?? 200, scripted.json, scripted.headers);
        if ('eventstream' in scripted) {
          res.writeHead(scripted.status ?? 200, scripted.headers);
          return res.end(
            Buffer.concat(scripted.eventstream.map((e) => eventStreamFrame(e.event, e.payload))),
          );
        }
        const sse = new Sse(res, delayMs, scripted.status, scripted.headers);
        for (const e of scripted.sse) await sse.send(e.data, e.event);
        if (scripted.hang_after) return; // keep the stream open: the client aborts mid-stream
        if (scripted.abort_after) {
          res.flushHeaders();
          return void res.socket?.end();
        }
        return sse.end();
      }
      try {
        const bedrock = req.method === 'POST' ? BEDROCK_PATH.exec(path) : null;
        if (bedrock) {
          // A literal key, never the request's own text, indexes the cursor.
          const route: BedrockRoute = bedrock[2] === 'converse' ? 'converse' : 'converse-stream';
          const modelId = decodeURIComponent(bedrock[1]!);
          // A throttled request does not use up a cassette interaction.
          const next = modelId.includes('rate-limit')
            ? undefined
            : cassette[route][bedrockCursor[route]++];
          return bedrockReply(modelId, next, res);
        }
        if (req.method === 'POST' && path.endsWith('/chat/completions'))
          return await openaiChat(body ?? {}, res, delayMs);
        if (req.method === 'POST' && path.endsWith('/embeddings'))
          return openaiEmbeddings(body ?? {}, res);
        if (req.method === 'POST' && path.endsWith('/responses'))
          return await openaiResponses(body ?? {}, res, delayMs);
        if (req.method === 'POST' && path.endsWith('/messages/count_tokens'))
          return sendJson(res, 200, { input_tokens: tokens(body?.messages) });
        if (req.method === 'POST' && path.endsWith('/messages'))
          return await anthropicMessages(body ?? {}, res, delayMs);
        if (req.method === 'POST' && path.endsWith(':generateContent'))
          return await googleGenerateContent(path, false, cassetteTurns, res, delayMs);
        if (req.method === 'POST' && path.endsWith(':streamGenerateContent'))
          return await googleGenerateContent(path, true, cassetteTurns, res, delayMs);
        if (req.method === 'GET' && path.endsWith('/models'))
          return sendJson(res, 200, { object: 'list', data: [], has_more: false });
        if (req.method === 'HEAD' || (req.method === 'GET' && path === '/'))
          return sendJson(res, 200, {});
        sendJson(res, 404, {
          error: { type: 'not_found_error', message: `mock: no route for ${req.method} ${path}` },
        });
      } catch (err) {
        // Log the cause here; the client only needs a generic provider-shaped 500.
        console.error('mock-llm-server:', err);
        if (!res.headersSent)
          sendJson(res, 500, { error: { type: 'api_error', message: 'mock: internal error' } });
        else res.end();
      }
    })();
  };
  const server = createServer(handle);
  // The Bedrock Runtime client only speaks HTTP/2 (cleartext h2 to an http:// endpoint): same routes.
  const h2 = createHttp2Server((req, res) =>
    handle(req as unknown as IncomingMessage, res as unknown as ServerResponse),
  );
  const sessions = new Set<Http2Session>();
  h2.on('session', (session) => {
    sessions.add(session);
    session.on('close', () => sessions.delete(session));
  });
  await new Promise<void>((resolve) => h2.listen(0, '127.0.0.1', resolve));
  await new Promise<void>((resolve) => server.listen(options.port ?? 0, '127.0.0.1', resolve));
  const { port } = server.address() as AddressInfo;
  const url = `http://127.0.0.1:${port}`;
  return {
    url,
    openaiBaseUrl: `${url}/v1`,
    anthropicBaseUrl: url,
    googleBaseUrl: url,
    bedrockUrl: `http://127.0.0.1:${(h2.address() as AddressInfo).port}`,
    requests,
    script(route, ...replies) {
      scripts.set(route, [...(scripts.get(route) ?? []), ...replies]);
    },
    pending: () => [...scripts.values()].reduce((n, queue) => n + queue.length, 0),
    reset() {
      scripts.clear();
      cassetteTurns.clear();
      bedrockCursor.converse = 0;
      bedrockCursor['converse-stream'] = 0;
      requests.length = 0;
    },
    close: () =>
      new Promise<void>((resolve) => {
        server.closeAllConnections();
        for (const session of sessions) session.destroy();
        let open = 2;
        const closed = () => {
          if (--open === 0) resolve();
        };
        server.close(closed);
        h2.close(closed);
      }),
  };
}
