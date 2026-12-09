// Provider cassettes (spec/fixtures/CASSETTE-FORMAT.md): scrubbing, provider facts, expected
// interaction values, replay through the mock LLM server and a recording proxy.

import { readFileSync } from 'node:fs';
import { createServer, request as httpRequest, type IncomingHttpHeaders } from 'node:http';
import { request as httpsRequest } from 'node:https';
import { StringDecoder } from 'node:string_decoder';
import type { AddressInfo } from 'node:net';
import type { MockLlmServer, ScriptRoute } from './mock-llm-server.ts';
import type { TrackedEvent } from './schema.ts';

export const CASSETTES_DIR = new URL('../../spec/fixtures/cassettes/', import.meta.url);

export interface StreamEvent {
  event?: string;
  payload: unknown;
}

export interface CassetteInteraction {
  request: { method: string; path: string };
  response: {
    status: number;
    headers: Record<string, string>;
    body?: unknown;
    events?: StreamEvent[];
  };
}

export interface Cassette {
  synthetic: boolean;
  description?: string;
  sources?: string[];
  recorded_at?: string;
  interactions: CassetteInteraction[];
}

export interface Usage {
  input: number;
  output: number;
  cached: number;
  cache_write: number;
  reasoning: number;
}

export interface CallFact {
  api: ScriptRoute;
  status: 'success' | 'error';
  model: string | null;
  finish_reason: string | null;
  usage: Usage;
  tools: string[];
}

export interface ExpectedInteraction {
  status: 'success' | 'error';
  model: string | null;
  finish_reason: string | null;
  llm_call_count: number;
  usage: Usage;
  tools: Record<string, number>;
}

type Json = Record<string, unknown>;

/** Reads `spec/fixtures/cassettes/<name>`. */
export function readCassette(name: string): Cassette {
  return JSON.parse(readFileSync(new URL(name, CASSETTES_DIR), 'utf8')) as Cassette;
}

// ---------------------------------------------------------------- scrubbing

const SECRET_KEYS = new Set([
  'api_key',
  'apikey',
  'x_api_key',
  'authorization',
  'proxy_authorization',
  'access_token',
  'refresh_token',
  'secret',
  'client_secret',
  'organization',
  'organization_id',
  'org_id',
  'openai_organization',
  'project',
  'project_id',
  'openai_project',
  'request_id',
  'x_request_id',
]);
const SECRET_PATTERN =
  /sk-[A-Za-z0-9_-]{16,}|org-[A-Za-z0-9]{16,}|proj_[A-Za-z0-9]{16,}|req_[A-Za-z0-9]{16,}/g;
const SECRET_ENV = [
  'OPENAI_API_KEY',
  'ANTHROPIC_API_KEY',
  'AWS_ACCESS_KEY_ID',
  'AWS_SECRET_ACCESS_KEY',
  'AWS_SESSION_TOKEN',
  'GOOGLE_API_KEY',
  'GEMINI_API_KEY',
  'AZURE_OPENAI_API_KEY',
  'AWS_BEARER_TOKEN_BEDROCK',
  'ANTHROPIC_VERTEX_ACCESS_TOKEN',
];
const REDACTED = '<redacted>';

function scrubValue(value: unknown, secrets: string[]): unknown {
  if (typeof value === 'string') {
    let out = value.replace(SECRET_PATTERN, REDACTED);
    for (const s of secrets) out = out.split(s).join(REDACTED);
    return out;
  }
  if (Array.isArray(value)) return value.map((v) => scrubValue(v, secrets));
  if (value && typeof value === 'object') {
    return Object.fromEntries(
      Object.entries(value).map(([k, v]) => [
        k,
        SECRET_KEYS.has(k.toLowerCase().replaceAll('-', '_')) ? REDACTED : scrubValue(v, secrets),
      ]),
    );
  }
  return value;
}

// Response headers a cassette keeps: the LiteLLM proxy's served model and cost.
const KEPT_HEADERS = ['content-type', 'x-litellm-model-name', 'x-litellm-response-cost'];

/** Returns a copy of `input` safe to commit; `env` stands in for the process environment. */
export function scrub<T extends { interactions: unknown[] }>(
  input: T,
  env: Record<string, string | undefined>,
): T {
  const secrets = SECRET_ENV.map((name) => env[name]).filter(
    (v): v is string => typeof v === 'string' && v.length >= 8,
  );
  return {
    ...input,
    interactions: (input.interactions as Array<{ request: Json; response: Json }>).map(
      ({ request, response }) => {
        const headers = Object.entries((response.headers as Json | undefined) ?? {})
          .map(([name, v]) => [name.toLowerCase(), v] as const)
          .filter(([name]) => KEPT_HEADERS.includes(name));
        const out: Json = { status: response.status, headers: Object.fromEntries(headers) };
        if ('body' in response) out.body = scrubValue(response.body, secrets);
        if ('events' in response) out.events = scrubValue(response.events, secrets);
        return {
          request: { method: request.method, path: String(request.path).split('?')[0] },
          response: out,
        };
      },
    ),
  };
}

// ---------------------------------------------------------------- provider facts

const num = (v: unknown): number => (typeof v === 'number' && Number.isFinite(v) ? v : 0);
const obj = (v: unknown): Json | undefined =>
  v && typeof v === 'object' && !Array.isArray(v) ? (v as Json) : undefined;
const str = (v: unknown): string | null => (typeof v === 'string' ? v : null);
const list = (v: unknown): Json[] => (Array.isArray(v) ? (v as Json[]) : []);

// Anthropic Messages on Amazon Bedrock (InvokeModel) and Google Vertex AI (rawPredict); Vertex's
// token counter is the `count-tokens` model, not a model call.
const BEDROCK_INVOKE = /\/model\/[^/]+\/invoke(-with-response-stream)?$/;
const VERTEX_PREDICT = /\/publishers\/anthropic\/models\/([^/:]+):(rawPredict|streamRawPredict)$/;

/** Maps a path to its model route; other routes (`/embeddings`, `/models`, ...) are not model calls. */
export function routeOf(path: string): ScriptRoute | undefined {
  const p = path.split('?')[0]!;
  if (p.endsWith('/chat/completions')) return 'openai.chat';
  if (p.endsWith('/responses')) return 'openai.responses';
  if (p.endsWith('/messages') || BEDROCK_INVOKE.test(p)) return 'anthropic.messages';
  const vertex = VERTEX_PREDICT.exec(p);
  if (vertex && vertex[1] !== 'count-tokens') return 'anthropic.messages';
  if (p.endsWith(':generateContent')) return 'google.generate';
  if (p.endsWith(':streamGenerateContent')) return 'google.stream';
  return undefined;
}

/** A Bedrock `chunk` message carries one Anthropic stream event, base64 JSON in `bytes`. */
function bedrockChunk(event: StreamEvent): StreamEvent {
  const bytes = obj(event.payload)?.bytes;
  if (event.event !== 'chunk' || typeof bytes !== 'string') return event;
  const payload = JSON.parse(Buffer.from(bytes, 'base64').toString('utf8')) as Json;
  return { event: String(payload.type), payload };
}

function chatUsage(u: Json | undefined): Usage {
  return {
    input: num(u?.prompt_tokens),
    output: num(u?.completion_tokens),
    cached: num(obj(u?.prompt_tokens_details)?.cached_tokens),
    cache_write: 0,
    reasoning: num(obj(u?.completion_tokens_details)?.reasoning_tokens),
  };
}

function responsesUsage(u: Json | undefined): Usage {
  return {
    input: num(u?.input_tokens),
    output: num(u?.output_tokens),
    cached: num(obj(u?.input_tokens_details)?.cached_tokens),
    cache_write: 0,
    reasoning: num(obj(u?.output_tokens_details)?.reasoning_tokens),
  };
}

function anthropicUsage(u: Json | undefined): Usage {
  const read = num(u?.cache_read_input_tokens);
  const write = num(u?.cache_creation_input_tokens);
  return {
    input: num(u?.input_tokens) + read + write,
    output: num(u?.output_tokens),
    cached: read,
    cache_write: write,
    reasoning: num(obj(u?.output_tokens_details)?.thinking_tokens),
  };
}

// Gemini bills thinking tokens as output and tool-use prompt tokens as input; `promptTokenCount`
// already includes the cached tokens.
function geminiUsage(u: Json | undefined): Usage {
  const thoughts = num(u?.thoughtsTokenCount);
  return {
    input: num(u?.promptTokenCount) + num(u?.toolUsePromptTokenCount),
    output: num(u?.candidatesTokenCount) + thoughts,
    cached: num(u?.cachedContentTokenCount),
    cache_write: 0,
    reasoning: thoughts,
  };
}

/** Folds Gemini payloads (one body, or a stream's chunks) into `fact`. */
function geminiFact(fact: CallFact, payloads: Array<Json | undefined>): void {
  for (const payload of payloads) {
    if (!payload) continue;
    if (obj(payload.error)) {
      fact.status = 'error';
      break;
    }
    fact.model ??= str(payload.modelVersion);
    const candidate = list(payload.candidates)[0];
    if (candidate?.finishReason != null) fact.finish_reason = str(candidate.finishReason);
    // A stream's usageMetadata is a running total: the last one is the call's.
    if (payload.usageMetadata != null) fact.usage = geminiUsage(obj(payload.usageMetadata));
    for (const part of list(obj(candidate?.content)?.parts)) {
      const name = obj(part.functionCall)?.name;
      if (typeof name === 'string') fact.tools.push(name);
    }
  }
}

function responsesFact(fact: CallFact, response: Json | undefined): void {
  if (!response) return;
  if (obj(response.error)) fact.status = 'error';
  fact.model = str(response.model);
  const output = list(response.output);
  const calls = output.filter((item) => item.type === 'function_call');
  fact.tools = calls.map((item) => String(item.name));
  const reason = obj(response.incomplete_details)?.reason;
  fact.finish_reason = calls.length
    ? 'tool_calls'
    : response.status === 'completed'
      ? 'stop'
      : response.status === 'incomplete' && reason === 'max_output_tokens'
        ? 'length'
        : str(response.status);
  fact.usage = responsesUsage(obj(response.usage));
}

function callFact(api: ScriptRoute, response: CassetteInteraction['response']): CallFact {
  const fact = bodyFact(api, response);
  // The LiteLLM proxy names the served deployment in a header; its body has the requested alias.
  const served = response.headers['x-litellm-model-name'];
  if (api.startsWith('openai.') && served) fact.model = served;
  return fact;
}

function bodyFact(api: ScriptRoute, response: CassetteInteraction['response']): CallFact {
  const fact: CallFact = {
    api,
    status: response.status >= 400 ? 'error' : 'success',
    model: null,
    finish_reason: null,
    usage: { input: 0, output: 0, cached: 0, cache_write: 0, reasoning: 0 },
    tools: [],
  };
  if (api.startsWith('google.')) {
    geminiFact(fact, response.events?.map((e) => obj(e.payload)) ?? [obj(response.body)]);
    return fact;
  }
  if (!response.events) {
    const body = obj(response.body);
    if (!body) return fact;
    if (obj(body.error)) fact.status = 'error';
    if (api === 'openai.responses') {
      responsesFact(fact, body);
    } else if (api === 'openai.chat') {
      const choice = list(body.choices)[0];
      fact.model = str(body.model);
      fact.finish_reason = str(choice?.finish_reason);
      fact.usage = chatUsage(obj(body.usage));
      fact.tools = list(obj(choice?.message)?.tool_calls).map((c) => String(obj(c.function)?.name));
    } else {
      fact.model = str(body.model);
      fact.finish_reason = str(body.stop_reason);
      fact.usage = anthropicUsage(obj(body.usage));
      fact.tools = list(body.content)
        .filter((b) => b.type === 'tool_use')
        .map((b) => String(b.name));
    }
    return fact;
  }
  const payloads = response.events
    .map(bedrockChunk)
    .map((e) => ({ event: e.event, payload: obj(e.payload) }));
  if (api === 'openai.responses') {
    const done = payloads.find(({ payload }) =>
      ['response.completed', 'response.incomplete', 'response.failed'].includes(
        String(payload?.type),
      ),
    );
    if (payloads.some(({ payload }) => obj(payload?.error))) fact.status = 'error';
    responsesFact(fact, obj(done?.payload?.response));
    return fact;
  }
  if (api === 'openai.chat') {
    for (const { payload } of payloads) {
      if (!payload) continue;
      if (obj(payload.error)) {
        fact.status = 'error';
        break;
      }
      // Azure's first chunk (prompt_filter_results) has an empty model.
      if (fact.model === null && payload.model) fact.model = str(payload.model);
      const choice = list(payload.choices)[0];
      if (choice?.finish_reason != null) fact.finish_reason = str(choice.finish_reason);
      if (payload.usage != null) fact.usage = chatUsage(obj(payload.usage));
      for (const call of list(obj(choice?.delta)?.tool_calls)) {
        const name = obj(call.function)?.name;
        if (typeof name === 'string') fact.tools.push(name);
      }
    }
    return fact;
  }
  let usage: Json = {};
  for (const { event, payload } of payloads) {
    if (!payload) continue;
    if (event === 'error' || payload.type === 'error') {
      fact.status = 'error';
      break;
    }
    if (payload.type === 'message_start') {
      const message = obj(payload.message);
      fact.model = str(message?.model);
      usage = { ...obj(message?.usage) };
    } else if (payload.type === 'message_delta') {
      const reason = obj(payload.delta)?.stop_reason;
      if (reason != null) fact.finish_reason = str(reason);
      for (const [k, v] of Object.entries(obj(payload.usage) ?? {})) if (v != null) usage[k] = v;
    } else if (payload.type === 'content_block_start') {
      const block = obj(payload.content_block);
      if (block?.type === 'tool_use') fact.tools.push(String(block.name));
    }
  }
  fact.usage = anthropicUsage(usage);
  return fact;
}

/** One fact per model call in the cassette, in order. */
export function providerFacts(cassette: Cassette): CallFact[] {
  return cassette.interactions.flatMap(({ request, response }) => {
    const api = routeOf(request.path);
    return api ? [callFact(api, response)] : [];
  });
}

/**
 * Splits `calls` among the `ai_response_received` events (in emission order) by their
 * `llm_call_count` and returns each interaction's expected values.
 */
export function expectedInteractions(
  calls: CallFact[],
  responses: TrackedEvent[],
): ExpectedInteraction[] {
  let next = 0;
  const out = responses.map((response, i) => {
    const count = num(response.properties?.llm_call_count);
    if (next + count > calls.length)
      throw new Error(
        `llm_call_count: response ${i} takes ${count} call(s), only ${calls.length - next} left in the cassette`,
      );
    const taken = calls.slice(next, (next += count));
    const lastOk = taken.findLast((c) => c.status === 'success');
    const usage: Usage = { input: 0, output: 0, cached: 0, cache_write: 0, reasoning: 0 };
    const tools: Record<string, number> = {};
    for (const c of taken) {
      for (const k of Object.keys(usage) as Array<keyof Usage>) usage[k] += c.usage[k];
      for (const t of c.tools) tools[t] = (tools[t] ?? 0) + 1;
    }
    return {
      status: taken.at(-1)?.status ?? 'success',
      model: lastOk?.model ?? null,
      finish_reason: lastOk?.finish_reason ?? null,
      llm_call_count: count,
      usage,
      tools,
    };
  });
  if (next !== calls.length)
    throw new Error(
      `llm_call_count: the responses take ${next} call(s), the cassette has ${calls.length}`,
    );
  return out;
}

// ---------------------------------------------------------------- replay

/** Queues every model call of `cassette` as an exact reply of the mock LLM server, in order. */
export function replayCassette(llm: MockLlmServer, cassette: Cassette): void {
  for (const { request, response } of cassette.interactions) {
    const route = routeOf(request.path);
    if (!route) continue;
    const headers = { 'content-type': 'application/json', ...response.headers };
    llm.script(
      route,
      response.events && headers['content-type'].includes(EVENT_STREAM)
        ? {
            status: response.status,
            headers,
            eventstream: response.events.map(({ event, payload }) => ({
              event: event ?? '',
              payload,
            })),
          }
        : response.events
          ? {
              status: response.status,
              headers,
              sse: response.events.map(({ event, payload }) =>
                event ? { event, data: payload } : { data: payload },
              ),
            }
          : { status: response.status, headers, json: response.body },
    );
  }
}

// ---------------------------------------------------------------- recording

/** Parses a server-sent event stream into `{ event?, payload }` entries. */
export function parseSse(text: string): StreamEvent[] {
  return text.split(/\r?\n\r?\n/).flatMap((block) => {
    let event: string | undefined;
    const data: string[] = [];
    for (const line of block.split(/\r?\n/)) {
      if (line.startsWith('event:')) event = line.slice(6).trim();
      else if (line.startsWith('data:')) data.push(line.slice(5).replace(/^ /, ''));
    }
    if (!data.length) return [];
    const raw = data.join('\n');
    return [event ? { event, payload: parseJson(raw) } : { payload: parseJson(raw) }];
  });
}

export const EVENT_STREAM = 'application/vnd.amazon.eventstream';

/** Parses an AWS event stream into `{ event: <:event-type>, payload }` entries. */
export function parseEventStream(body: Buffer): StreamEvent[] {
  const out: StreamEvent[] = [];
  for (let at = 0; at + 16 <= body.length;) {
    const total = body.readUInt32BE(at);
    const headersEnd = at + 12 + body.readUInt32BE(at + 4);
    let event: string | undefined;
    for (let h = at + 12; h < headersEnd;) {
      const name = body.toString('utf8', h + 1, h + 1 + body[h]!);
      h += 1 + body[h]!;
      const type = body[h++]!;
      if (type !== 7) throw new Error(`event stream: header type ${type} is not supported`);
      const length = body.readUInt16BE(h);
      const value = body.toString('utf8', h + 2, h + 2 + length);
      h += 2 + length;
      if (name === ':event-type') event = value;
    }
    const raw = body.toString('utf8', headersEnd, at + total - 4);
    out.push(event ? { event, payload: parseJson(raw) } : { payload: parseJson(raw) });
    at += total;
  }
  return out;
}

function parseJson(raw: string): unknown {
  try {
    return JSON.parse(raw);
  } catch {
    return raw;
  }
}

export interface RecordingProxy {
  /** Base URL to give the client instead of the upstream. */
  readonly url: string;
  /** The scrubbed recording so far. */
  cassette(): Cassette;
  /** Resolves once every forwarded request is recorded (an aborted stream is read to its end). */
  idle(): Promise<void>;
  close(): Promise<void>;
}

export interface RecordingProxyOptions {
  /** Upstream base URL, or a function choosing it from the request path. */
  upstream: string | ((path: string) => string);
  /** JSON merged into request bodies whose path ends with `pathSuffix`; never recorded. */
  bodyOverride?: { pathSuffix: string; body: Json };
  /**
   * Suffixes each OpenAI-style completion ID with the call's index. Ollama draws them from 999
   * values, and two calls of one interaction sharing an ID count as one model call. Made for
   * Ollama's uncompressed UTF-8 JSON and SSE: it holds each response's text until a newline or
   * its end.
   */
  uniqueCompletionIds?: boolean;
}

/** Starts a proxy on 127.0.0.1 that forwards to `upstream`, streams replies back and records them. */
export async function startRecordingProxy(options: RecordingProxyOptions): Promise<RecordingProxy> {
  const upstreamOf = (path: string) =>
    new URL(typeof options.upstream === 'string' ? options.upstream : options.upstream(path));
  const interactions: Array<CassetteInteraction | undefined> = [];
  let inFlight = 0;
  let waiters: Array<() => void> = [];
  const settle = () => {
    inFlight--;
    if (inFlight) return;
    for (const resolve of waiters) resolve();
    waiters = [];
  };
  const server = createServer((req, res) => {
    inFlight++;
    void (async () => {
      const slot = interactions.push(undefined) - 1;
      const path = req.url ?? '/';
      const upstream = upstreamOf(path);
      const basePath = upstream.pathname.replace(/\/$/, '');
      const send = upstream.protocol === 'https:' ? httpsRequest : httpRequest;
      const chunks: Buffer[] = [];
      for await (const c of req) chunks.push(c as Buffer);
      let body = Buffer.concat(chunks);
      const override = options.bodyOverride;
      if (override && path.split('?')[0]!.endsWith(override.pathSuffix) && body.length) {
        body = Buffer.from(
          JSON.stringify({ ...(JSON.parse(body.toString('utf8')) as Json), ...override.body }),
        );
      }
      const headers: IncomingHttpHeaders = {
        ...req.headers,
        host: upstream.host,
        'accept-encoding': 'identity',
      };
      if (body.length) headers['content-length'] = String(body.length);
      const upstreamReq = send(
        new URL(basePath + path, upstream),
        { method: req.method, headers },
        (upstreamRes) => {
          const resHeaders = { ...upstreamRes.headers };
          // Whole lines only, so an ID split across chunks is still rewritten.
          let rewrite: ((text: string) => string) | undefined;
          let pending = '';
          const decoder = new StringDecoder('utf8');
          if (options.uniqueCompletionIds) {
            delete resHeaders['content-length'];
            rewrite = (text) =>
              text.replace(/("id":\s*"(?:chat)?cmpl-[^"]*)"/g, `$1-${String(slot)}"`);
          }
          res.writeHead(upstreamRes.statusCode ?? 502, resHeaders);
          const received: Buffer[] = [];
          const forward = (c: Buffer) => {
            received.push(c);
            // A client that went away (an aborted stream) does not cut the recording.
            if (!res.destroyed) res.write(c);
          };
          upstreamRes.on('data', (c: Buffer) => {
            if (!rewrite) {
              forward(c);
              return;
            }
            const text = pending + decoder.write(c);
            const cut = text.lastIndexOf('\n') + 1;
            pending = text.slice(cut);
            if (cut) forward(Buffer.from(rewrite(text.slice(0, cut))));
          });
          upstreamRes.on('end', () => {
            if (rewrite) {
              pending += decoder.end();
              if (pending) forward(Buffer.from(rewrite(pending)));
            }
            res.end();
            const raw = Buffer.concat(received);
            const text = raw.toString('utf8');
            const contentType = String(upstreamRes.headers['content-type'] ?? '');
            const response: CassetteInteraction['response'] = {
              status: upstreamRes.statusCode ?? 0,
              headers: Object.fromEntries(
                KEPT_HEADERS.flatMap((name) => {
                  const value = upstreamRes.headers[name];
                  return typeof value === 'string' ? [[name, value]] : [];
                }),
              ),
            };
            response.headers['content-type'] = contentType;
            if (contentType.includes('text/event-stream')) response.events = parseSse(text);
            else if (contentType.includes(EVENT_STREAM)) response.events = parseEventStream(raw);
            else response.body = parseJson(text);
            interactions[slot] = {
              request: { method: req.method ?? 'GET', path },
              response,
            };
            settle();
          });
        },
      );
      upstreamReq.on('error', (err) => {
        console.error('recording proxy:', err);
        if (!res.headersSent) res.writeHead(502);
        res.end();
        settle();
      });
      upstreamReq.end(body);
    })();
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address() as AddressInfo;
  return {
    url: `http://127.0.0.1:${port}`,
    cassette: () =>
      scrub(
        {
          synthetic: false,
          recorded_at: new Date().toISOString(),
          interactions: interactions.filter((i): i is CassetteInteraction => i !== undefined),
        },
        process.env,
      ),
    idle: () =>
      inFlight ? new Promise<void>((resolve) => waiters.push(resolve)) : Promise.resolve(),
    close: () =>
      new Promise<void>((resolve) => {
        server.closeAllConnections();
        server.close(() => resolve());
      }),
  };
}
