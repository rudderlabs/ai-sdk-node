// In-process fakes shared by the benchmarks and the load test: an OpenAI endpoint behind the
// client's own `fetch` option and an MCP server over in-memory transports. No sockets, so the
// numbers are the SDK's work and the provider SDK's, not the network's.

import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import OpenAI from 'openai';
import { z } from 'zod';
import type { TrackMessage } from '../src/index.ts';

/** A RudderStack client that drops every event, so only the SDK's own work is measured. */
export const nullAnalytics = { track(_message: TrackMessage): void {} };

const MODEL = 'gpt-4.1-mini-2025-04-14';
const encoder = new TextEncoder();

/** A 4 KB user prompt with an email address and a phone number for masking to find. */
export const LONG_PROMPT = `${'Where is my order? '.repeat(100)}Reach me at jane.doe@example.com or +1 415 555 0100. ${'Thanks. '.repeat(260)}`;
const LONG_ANSWER = 'Your order ships tomorrow. '.repeat(150);
const CONTACT = 'Reach me at jane.doe@example.com or +1 415 555 0100. ';

/** Like {@link LONG_PROMPT} for CJK text with fullwidth punctuation, which NFKC folds. */
export const CJK_TEXT = `${'我的订单在哪里？请尽快回复，谢谢。'.repeat(100)}${CONTACT}${'谢谢（再次）。'.repeat(300)}`;
/** Like {@link LONG_PROMPT} for emoji with ZWJ sequences, which hold format characters. */
export const EMOJI_TEXT = `${'Where is my order? 👩‍💻👍🏽 '.repeat(100)}${CONTACT}${'Thanks 👨‍👩‍👧 '.repeat(260)}`;

function completion(content: string): string {
  return JSON.stringify({
    id: 'chatcmpl-bench',
    object: 'chat.completion',
    created: 1760400000,
    model: MODEL,
    choices: [
      {
        index: 0,
        message: { role: 'assistant', content, refusal: null },
        finish_reason: 'stop',
        logprobs: null,
      },
    ],
    usage: { prompt_tokens: 12, completion_tokens: 5, total_tokens: 17 },
  });
}

const TOOL_CALL = JSON.stringify({
  id: 'chatcmpl-bench-tool',
  object: 'chat.completion',
  created: 1760400000,
  model: MODEL,
  choices: [
    {
      index: 0,
      message: {
        role: 'assistant',
        content: null,
        refusal: null,
        tool_calls: [
          {
            id: 'call_bench',
            type: 'function',
            function: { name: 'lookup_order', arguments: '{"order":"A-1"}' },
          },
        ],
      },
      finish_reason: 'tool_calls',
      logprobs: null,
    },
  ],
  usage: { prompt_tokens: 20, completion_tokens: 8, total_tokens: 28 },
});

/** One SSE event per element: a role chunk, `chunks` content chunks, the finish and usage chunks, `[DONE]`. */
export function chatStreamEvents(chunks: number): Uint8Array[] {
  const base = {
    id: 'chatcmpl-bench',
    object: 'chat.completion.chunk',
    created: 1760400000,
    model: MODEL,
  };
  const data = [
    {
      ...base,
      choices: [{ index: 0, delta: { role: 'assistant', content: '' }, finish_reason: null }],
    },
    ...Array.from({ length: chunks }, () => ({
      ...base,
      choices: [{ index: 0, delta: { content: 'token ' }, finish_reason: null }],
    })),
    { ...base, choices: [{ index: 0, delta: {}, finish_reason: 'stop' }] },
    {
      ...base,
      choices: [],
      usage: { prompt_tokens: 12, completion_tokens: chunks, total_tokens: 12 + chunks },
    },
  ];
  return [...data.map((d) => `data: ${JSON.stringify(d)}\n\n`), 'data: [DONE]\n\n'].map((s) =>
    encoder.encode(s),
  );
}

function sse(events: Uint8Array[]): Response {
  let i = 0;
  const body = new ReadableStream<Uint8Array>({
    pull(controller) {
      if (i < events.length) controller.enqueue(events[i++]!);
      else controller.close();
    },
  });
  return new Response(body, { headers: { 'content-type': 'text/event-stream' } });
}

export interface FakeOpenAIOptions {
  /** Content chunks per streamed answer. */
  streamChunks?: number;
  /** Answer with the 4 KB text (or this text) instead of a short one. */
  longAnswer?: boolean | string;
  /** Fail every `failEvery`th request with HTTP 429. */
  failEvery?: number;
}

/**
 * An OpenAI client whose `fetch` answers in process: a tool call when tools are offered and no tool
 * result is in the conversation yet, else text; streamed when the request asks for it.
 */
export function fakeOpenAI({
  streamChunks = 100,
  longAnswer = false,
  failEvery,
}: FakeOpenAIOptions = {}): OpenAI {
  const text = completion(
    typeof longAnswer === 'string'
      ? longAnswer
      : longAnswer
        ? LONG_ANSWER
        : 'Your order ships tomorrow.',
  );
  const stream = chatStreamEvents(streamChunks);
  let requests = 0;
  const fetch = async (_url: unknown, init?: { body?: unknown }): Promise<Response> => {
    requests += 1;
    if (failEvery && requests % failEvery === 0) {
      return new Response('{"error":{"message":"rate limited","type":"rate_limit_error"}}', {
        status: 429,
        headers: { 'content-type': 'application/json' },
      });
    }
    const body = JSON.parse(String(init?.body)) as {
      stream?: boolean;
      tools?: unknown[];
      messages?: Array<{ role: string }>;
    };
    if (body.stream) return sse(stream);
    const wantsTool = body.tools?.length && !body.messages?.some((m) => m.role === 'tool');
    return new Response(wantsTool ? TOOL_CALL : text, {
      headers: { 'content-type': 'application/json' },
    });
  };
  return new OpenAI({ apiKey: 'bench', baseURL: 'http://bench.invalid/v1', maxRetries: 0, fetch });
}

export const chatParams = {
  model: 'gpt-4.1-mini',
  messages: [{ role: 'user' as const, content: 'Where is my order?' }],
};

/** An MCP server with one `lookup_order` tool. */
export function mcpServer(name = 'bench-mcp'): McpServer {
  const server = new McpServer({ name, version: '1.0.0' });
  server.registerTool(
    'lookup_order',
    { description: 'Order status', inputSchema: { order: z.string() } },
    ({ order }) => ({ content: [{ type: 'text', text: `${order}: shipped` }] }),
  );
  return server;
}

/** Auth info the client transport attaches to every request, so `identify` sees a user per call. */
export interface AuthBox {
  auth?: { token: string; clientId: string; scopes: string[]; extra?: Record<string, unknown> };
}

/** A real MCP client connected to `server` over linked in-memory transports. */
export async function connectMcp(server: McpServer, box: AuthBox = {}): Promise<Client> {
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  const send = clientTransport.send.bind(clientTransport);
  clientTransport.send = (message, options) =>
    send(message, box.auth ? { ...options, authInfo: box.auth } : options);
  await server.connect(serverTransport);
  const client = new Client({ name: 'bench-client', version: '1.0.0' });
  await client.connect(clientTransport);
  return client;
}
