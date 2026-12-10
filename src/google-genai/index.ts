import { AsyncLocalStorage } from 'node:async_hooks';
import { captureValue, contentProjection } from '../core/capture-value.js';
import { forcedToolName } from '../core/structured-output.js';
import { toolResultOutcome } from '../core/tool-rules.js';
import { beginWrapperSpan, finishWrapperSpan, withWrapperSpan } from '../core/span.js';
import {
  isWrapperMethod,
  takeWrapperInvocation,
  withWrapperInvocation,
  wrapperMethod,
} from '../internal/wrapper-invocation.js';
/**
 * Google Gen AI client wrapper: `@rudderstack/ai/google-genai`.
 *
 * Token normalisation (spec v0.4), from `GenerateContentResponseUsageMetadata`:
 * `totalTokenCount = promptTokenCount + toolUsePromptTokenCount + candidatesTokenCount +
 * thoughtsTokenCount`, and `promptTokenCount` already includes `cachedContentTokenCount`. Input is
 * prompt + tool-use prompt, output is candidates + thoughts, and thoughts are also reported as
 * reasoning tokens, so input + output equals Google's total and nothing is priced twice.
 *
 * @packageDocumentation
 */
import { safe } from '../core/debug.js';
import {
  errorTypeForError,
  markRecorded,
  statusForErrorType,
  wasRecorded,
} from '../core/errors.js';
import {
  callOptions,
  currentCallDetails,
  interactionForCall,
  withCallDetails,
  type CallOptions,
  type CallDetails,
  type Interaction,
} from '../core/interaction.js';
import { captureCallContent, type GenAiMessage, type GenAiToolCall } from '../core/call-content.js';
import { toolCallId } from '../core/genai-messages.js';
import { inputMessagesOf, isRecord } from '../internal/google-genai-content.js';
import {
  usageOf,
  finishReasonOf,
  type Usage,
  type UsageMetadata,
} from '../internal/google-genai-normalization.js';
import { state } from '../core/state.js';
import type { AnalyticsClient } from '../core/types.js';
import {
  BaseStreamObserver,
  wrapStream,
  type StreamEnd,
  type Wrapped,
} from '../internal/intercept.js';

export interface WrapGoogleGenAIOptions extends CallOptions {
  /** RudderStack client for calls made through this wrapper when no interaction or context names one. */
  analytics?: AnalyticsClient | undefined;
  /** Provider label sent as `provider`. Defaults to `gcp.gemini`, or `gcp.vertex_ai` for a Vertex AI client. */
  provider?: string | undefined;
}

interface PartialArg {
  jsonPath?: string;
  stringValue?: string;
  numberValue?: number;
  boolValue?: boolean;
  nullValue?: string;
}
interface FunctionCall {
  id?: string;
  name?: string;
  args?: unknown;
  partialArgs?: PartialArg[];
  willContinue?: boolean;
}
interface Part {
  text?: string;
  thought?: boolean;
  functionCall?: FunctionCall;
  executableCode?: unknown;
  functionResponse?: { id?: string; name?: string; response?: Record<string, unknown> };
}
interface Content {
  role?: string;
  parts?: Part[];
}
interface GenResponse {
  responseId?: string;
  modelVersion?: string;
  usageMetadata?: UsageMetadata;
  candidates?: Array<{ finishReason?: string; content?: Content }>;
  promptFeedback?: { blockReason?: string };
  automaticFunctionCallingHistory?: Content[];
}
const INTEGRATION = 'google-genai' as const;

const partsOf = (content: Content | undefined): Part[] => content?.parts ?? [];
const responseParts = (response: GenResponse): Part[] =>
  (response.candidates ?? []).flatMap((c) => partsOf(c.content));

/** Gemini's hosted code execution tool: each `executableCode` part is one call it ran. */
const CODE_EXECUTION = 'code_execution';

const hasCall = (parts: Part[]): boolean => parts.some((p) => p.functionCall);

/** Answer text, without thought summaries. */
const textOf = (parts: Part[]): string =>
  (parts ?? []).map((p) => (typeof p?.text === 'string' && !p.thought ? p.text : '')).join('');

/**
 * A function response's outcome: Google's convention is an `error` key for a failure. A response
 * without the call's ID (MCP tools leave it out) takes it from `calls`, those answered, by name.
 */
function recordFunctionResponses(
  interaction: Interaction,
  parts: Part[],
  calls: FunctionCall[] = [],
): void {
  const identified = new Set(
    parts.flatMap((p) => (p.functionResponse?.id ? [p.functionResponse.id] : [])),
  );
  const unanswered = calls.filter((c) => !c.id || !identified.has(c.id));
  for (const part of parts) {
    const fr = part.functionResponse;
    if (!fr) continue;
    let id = fr.id;
    const answered = id ? -1 : unanswered.findIndex((c) => c.name === fr.name);
    if (answered >= 0) id = unanswered.splice(answered, 1)[0]?.id;
    const response = fr.response ?? {};
    const error = response.error != null;
    interaction.recordToolResult(
      id,
      toolResultOutcome({
        error,
        result: error ? response.error : 'output' in response ? response.output : response,
      }),
      fr.name,
    );
  }
}

/** The `parts` of request contents: a string, a part, a content, or an array of those. */
function requestParts(value: unknown): Part[] {
  if (Array.isArray(value)) return value.flatMap(requestParts);
  if (!value || typeof value !== 'object') return [];
  const record = value as Content & Part;
  return Array.isArray(record.parts) ? record.parts : [record];
}

/**
 * The model turns automatic function calling ran before the final response: the trailing
 * (model `functionCall`, user `functionResponse`) pairs of its history. Earlier turns are the
 * caller's own contents (chat history included) and were counted when they happened.
 */
function afcTurns(response: GenResponse): Array<[Content, Content]> {
  const history = response.automaticFunctionCallingHistory ?? [];
  const turns: Array<[Content, Content]> = [];
  for (let i = history.length - 2; i >= 0; i -= 2) {
    const call = history[i];
    const result = history[i + 1];
    if (!call || !result || !partsOf(call).some((p) => p.functionCall)) break;
    if (!partsOf(result).some((p) => p.functionResponse)) break;
    turns.unshift([call, result]);
  }
  return turns;
}

function recordResponse(
  provider: string,
  interaction: Interaction,
  response: GenResponse,
  requestedModel: string | undefined,
  startedAt: number,
): void {
  const usage = usageOf(response.usageMetadata);
  const turns = afcTurns(response);
  const parts = responseParts(response);
  const calls = [...turns.flatMap(([call]) => partsOf(call)), ...parts].flatMap((p) =>
    p.functionCall
      ? [{ id: p.functionCall.id, name: p.functionCall.name, args: p.functionCall.args }]
      : p.executableCode
        ? [{ id: undefined, name: CODE_EXECUTION, args: undefined }]
        : [],
  );
  // Content is read through the serializers of the Content objects holding it, as streamed.
  const source = {
    calls: turns.map(([call]) => call),
    answers: (response.candidates ?? []).map((c) => c.content),
  };
  // With automatic function calling the output is the final text and every call it made, as streamed.
  const outputToolCalls: GenAiToolCall[] | undefined = interaction.capturesWrapperContent
    ? contentProjection(source, (view) =>
        [...view.calls, ...view.answers].flatMap(partsOf).flatMap((p) =>
          p?.functionCall?.name
            ? [
                {
                  ...toolCallId(p.functionCall.id),
                  name: p.functionCall.name,
                  arguments: p.functionCall.args,
                },
              ]
            : p?.executableCode
              ? [{ name: CODE_EXECUTION }]
              : [],
        ),
      )
    : undefined;
  const recorded = interaction.recordCall({
    integration: INTEGRATION,
    provider,
    model: response.modelVersion ?? requestedModel,
    requestedModel,
    ...(usage ?? {}),
    // Automatic function calling made more requests; only the last one's usage is returned.
    callCount: turns.length + 1,
    usageKnown: usage !== undefined && turns.length === 0,
    responseId: response.responseId,
    finishReason: finishReasonOf(response, hasCall(parts)),
    startedAt,
    outputText: contentProjection(
      source,
      (view) => textOf(view.answers.flatMap(partsOf)) || undefined,
    ),
    outputToolCalls,
  });
  if (!recorded) return;
  if (calls.length) interaction.recordToolCall(calls.length, calls);
  for (const [call, result] of turns)
    recordFunctionResponses(
      interaction,
      partsOf(result),
      partsOf(call).flatMap((p) => (p.functionCall ? [p.functionCall] : [])),
    );
}

const UNSAFE_KEYS = new Set(['__proto__', 'constructor', 'prototype']);

/** Sets a streamed argument at a `$.a.b` path; strings that continue are appended. */
function applyPartialArg(args: Record<string, unknown>, partial: PartialArg): void {
  const keys = partial.jsonPath?.startsWith('$.') ? partial.jsonPath.slice(2).split('.') : [];
  // A path through an object's prototype would write onto every object (prototype pollution).
  if (!keys.length || keys.some((k) => k === '' || UNSAFE_KEYS.has(k))) return;
  const value =
    partial.stringValue ??
    partial.numberValue ??
    partial.boolValue ??
    (partial.nullValue !== undefined ? null : undefined);
  if (value === undefined) return;
  let target = args;
  for (const key of keys.slice(0, -1)) {
    const next = Object.hasOwn(target, key) ? target[key] : undefined;
    target =
      next && typeof next === 'object' ? (next as Record<string, unknown>) : (target[key] = {});
  }
  const leaf = keys[keys.length - 1] ?? '';
  const current = Object.hasOwn(target, leaf) ? target[leaf] : undefined;
  target[leaf] = typeof value === 'string' && typeof current === 'string' ? current + value : value;
}

/** What @google/genai did for one call: the generation requests it sent, and the tools it ran. */
class Sent {
  count = 0;
  /** Function calls the call's tools answered. */
  calls: FunctionCall[] = [];
  seen = new WeakSet<FunctionCall>();
  /** Each `callTool`'s calls and the parts Google sent for them. */
  answers: Array<{ calls: FunctionCall[]; parts: Part[] }> = [];

  recordResults(interaction: Interaction): void {
    for (const { calls, parts } of this.answers)
      safe(() => recordFunctionResponses(interaction, parts, calls), 'google-genai');
  }
}

/** The call whose requests are being sent; none while its tools run, so theirs aren't its rounds. */
const sending = new AsyncLocalStorage<Sent | undefined>();
const TRACKED = Symbol('rudderstack.google-genai.requests');

/**
 * Counts each request a tracked `generateContent` sends: automatic function calling sends one per
 * round (patched once per API client class). Streams need none: they yield every round's chunks.
 */
function trackRequests(models: unknown): void {
  const client = isRecord(models) ? models.apiClient : undefined;
  const proto: unknown = isRecord(client) ? Object.getPrototypeOf(client) : undefined;
  if (!isRecord(proto) || proto === Object.prototype || Object.hasOwn(proto, TRACKED)) return;
  const descriptor = Object.getOwnPropertyDescriptor(proto, 'unaryApiCall');
  const original: unknown = descriptor?.value;
  if (typeof original !== 'function') return;
  Object.defineProperty(proto, 'unaryApiCall', {
    ...descriptor,
    value: function (this: unknown, ...args: unknown[]): unknown {
      safe(() => {
        const sent = sending.getStore();
        const [url, init, , , , signal] = args as [unknown, RequestInit?, ...unknown[]];
        // A request whose signal already aborted is rejected before it is sent.
        const aborted = ((signal as AbortSignal | undefined) ?? init?.signal)?.aborted;
        if (sent && !aborted && /:generateContent(\?|$)/.test(String(url))) sent.count += 1;
      }, 'google-genai');
      return (original as Method).apply(this, args);
    },
  });
  Object.defineProperty(proto, TRACKED, { value: true });
}

/** A stand-in for `target` whose reads go through `get`; unlike a proxy of it, valid when frozen. */
function view<T extends object>(target: T, get: (prop: PropertyKey) => unknown): T {
  return new Proxy(Object.create(Object.getPrototypeOf(target) as object | null) as T, {
    get: (_, prop) => get(prop),
    set: (_, prop, value) => Reflect.set(target, prop, value),
    deleteProperty: (_, prop) => Reflect.deleteProperty(target, prop),
    has: (_, prop) => Reflect.has(target, prop),
    ownKeys: () => Reflect.ownKeys(target),
    getOwnPropertyDescriptor: (_, prop) => {
      const descriptor = Reflect.getOwnPropertyDescriptor(target, prop);
      return descriptor && { ...descriptor, configurable: true };
    },
  });
}

/**
 * `params` whose tools run outside the call, so the requests they make aren't its rounds, and
 * note what its callable tools answered. Views, not copies: the SDK writes back into `params`.
 */
function ownTools(params: unknown, chatConfig: unknown, sent: Sent): unknown {
  if (!isRecord(params)) return params;
  const tool = (target: object): object => {
    // Read only when a call fails, so the app's declaration isn't read more than Google reads it.
    let declared: unknown;
    return view(target, (prop) => {
      const value: unknown = Reflect.get(target, prop, target);
      if (typeof value !== 'function') return value;
      return (...args: unknown[]) =>
        sending.run(undefined, () => {
          if (prop === 'tool')
            return Promise.resolve((value as Method).apply(target, args)).then(
              (declaration: unknown) => {
                declared = declaration;
                return declaration;
              },
            );
          if (prop !== 'callTool') return (value as Method).apply(target, args);
          const calls = args[0] as FunctionCall[];
          safe(() => {
            // Non-streaming AFC passes the same model calls to every callable tool.
            for (const call of calls) {
              if (sent.seen.has(call)) continue;
              sent.seen.add(call);
              sent.calls.push(call);
            }
          }, 'google-genai');
          const fail = (error: unknown): never => {
            safe(() => {
              const message = error instanceof Error ? error.message : String(error);
              const names = new Set(
                (isRecord(declared) && Array.isArray(declared.functionDeclarations)
                  ? declared.functionDeclarations
                  : []
                ).map((fn: unknown) => (isRecord(fn) ? fn.name : undefined)),
              );
              sent.answers.push({
                calls,
                parts: calls.flatMap(({ id, name }) =>
                  name && names.has(name)
                    ? [
                        {
                          functionResponse: {
                            ...(id && { id }),
                            name,
                            response: { error: message },
                          },
                        },
                      ]
                    : [],
                ),
              });
            }, 'google-genai');
            throw error;
          };
          let result: unknown;
          try {
            result = (value as Method).apply(target, args);
          } catch (error) {
            return fail(error);
          }
          return Promise.resolve(result).then((parts: unknown) => {
            // Google spreads what callTool returns as soon as it resolves. Spread it once here, as
            // Google does, and hand Google the copy, so the parts recorded are the ones sent. An
            // error from the spread is the tool's, as it would be in Google's spread.
            const copy: Part[] = [];
            try {
              copy.push(...(parts as Part[]));
            } catch (error) {
              return fail(error);
            }
            sent.answers.push({ calls, parts: copy });
            return copy;
          }, fail);
        });
    });
  };
  const config = params.config ?? chatConfig;
  if (!isRecord(config) || !Array.isArray(config.tools) || !config.tools.some(isRecord))
    return params;
  const tools = config.tools.map((t: unknown) => (isRecord(t) ? tool(t) : t));
  const own = view(config, (prop) =>
    prop === 'tools' ? tools : Reflect.get(config, prop, config),
  );
  return view(params, (prop) => (prop === 'config' ? own : Reflect.get(params, prop, params)));
}

/**
 * Gemini stream usage is a running total for the request: the last value wins, never a sum.
 * Automatic function calling streams several requests in a row; a chunk with content after one
 * that carried a finish reason starts the next request, whose usage is added to the earlier ones.
 * Older SDK versions don't stream the requests that called a function; those come from the
 * history on later chunks, their calls counted and their usage unknown.
 */
class GoogleStreamObserver extends BaseStreamObserver {
  override incomplete = state.config.emitSpans;
  automaticFunctionCalling = false;
  #done: Usage | undefined;
  #current: Usage | undefined;
  #requests = 1;
  #requestFinished = false;
  #requestCalledTool = false;
  #open: string | undefined;
  #historyTurns: Array<[Content, Content]> = [];
  sent: Sent | undefined;

  protected override recordToolResults(): void {
    this.sent?.recordResults(this.interaction);
  }

  override onChunk(raw: unknown): boolean {
    const chunk = raw as GenResponse;
    // A usage-only chunk after the finish still belongs to the finished request.
    if (this.#requestFinished && responseParts(chunk).length) {
      this.#done = sumUsage(this.#done, this.#current);
      this.#current = undefined;
      this.#requests += 1;
      this.#requestFinished = false;
      this.terminalObserved = false;
      this.incomplete = !!this.details?.wrapperSpan;
      this.#requestCalledTool = false;
    }
    this.model = chunk.modelVersion ?? this.model;
    this.responseId = chunk.responseId ?? this.responseId;
    this.#current = usageOf(chunk.usageMetadata) ?? this.#current;
    const parts = responseParts(chunk);
    // The output arrived before any serializer runs.
    if (parts.some((p) => (typeof p.text === 'string' && p.text !== '') || p.functionCall))
      this.noteFirstToken();
    // Captured text and tools are read through the serializer of the Content holding the part.
    for (const { content } of chunk.candidates ?? []) {
      this.noteProjectedText(content, (view) => textOf(partsOf(view)));
      partsOf(content).forEach((part, index) => {
        if (part.functionCall) this.#noteCall(part.functionCall, content, index);
        else if (part.executableCode)
          this.noteTool(String(this.tools.size), undefined, CODE_EXECUTION);
      });
    }
    if (hasCall(parts)) this.#requestCalledTool = true;
    const reason = finishReasonOf(chunk, this.#requestCalledTool);
    if (reason) {
      this.finishReason = reason;
      this.#requestFinished = true;
      this.terminalObserved = !(this.automaticFunctionCalling && this.#requestCalledTool);
      this.incomplete = !!this.details?.wrapperSpan && !this.terminalObserved;
    }
    const turns = afcTurns(chunk);
    if (turns.length > this.#historyTurns.length) this.#historyTurns = turns;
    const total = sumUsage(this.#done, this.#current);
    if (total) {
      this.inputTokens = total.inputTokens;
      this.outputTokens = total.outputTokens;
      this.reasoningTokens = total.reasoningTokens;
      this.cachedInputTokens = total.cachedInputTokens;
    }
    this.callCount = this.#requests;
    return true;
  }

  override finish(end: StreamEnd, err?: unknown): void {
    const unseen = this.#historyTurns.length + 1 - this.callCount;
    if (unseen > 0) {
      for (const [content] of this.#historyTurns.slice(0, unseen))
        partsOf(content).forEach((part, index) => {
          if (!part.functionCall) return;
          const key = `history:${String(this.tools.size)}`;
          this.noteTool(key, part.functionCall.id, part.functionCall.name, part.functionCall.args);
          this.noteProjectedTool(key, content, (view) => {
            const call = partsOf(view)[index]?.functionCall;
            return call ? { ...toolCallId(call.id), name: call.name, args: call.args } : undefined;
          });
        });
      this.callCount += unseen;
      this.usageComplete = false;
    }
    super.finish(end, err);
  }

  // Vertex can stream one call's arguments over several parts (`willContinue`); the parts after
  // the first carry no name and continue it. Every other functionCall part is its own call.
  #noteCall(call: FunctionCall, content: Content | undefined, index: number): void {
    const key = this.#open && !call.name ? this.#open : String(this.tools.size);
    const tool = this.tools.get(key);
    let args = call.args;
    if (args === undefined && call.partialArgs?.length) {
      const prior = tool?.args;
      const merged = prior && typeof prior === 'object' ? (prior as Record<string, unknown>) : {};
      for (const partial of call.partialArgs) applyPartialArg(merged, partial);
      args = merged;
    }
    this.noteProjectedTool(key, content, (view) => {
      const projected = partsOf(view)[index]?.functionCall;
      if (!projected) return undefined;
      let args = projected.args;
      if (args === undefined && projected.partialArgs?.length) {
        const prior = this.capturedTools.get(key)?.args;
        const merged =
          prior && typeof prior === 'object' ? { ...(prior as Record<string, unknown>) } : {};
        for (const partial of projected.partialArgs) applyPartialArg(merged, partial);
        args = merged;
      }
      return {
        ...toolCallId(projected.id),
        name: projected.name ?? this.capturedTools.get(key)?.name,
        args,
      };
    });
    this.noteTool(key, call.id, call.name, args);
    this.#open = call.willContinue ? key : undefined;
  }
}

function sumUsage(a: Usage | undefined, b: Usage | undefined): Usage | undefined {
  if (!a || !b) return a ?? b;
  return {
    inputTokens: a.inputTokens + b.inputTokens,
    outputTokens: a.outputTokens + b.outputTokens,
    reasoningTokens:
      a.reasoningTokens === undefined && b.reasoningTokens === undefined
        ? undefined
        : (a.reasoningTokens ?? 0) + (b.reasoningTokens ?? 0),
    cachedInputTokens: a.cachedInputTokens + b.cachedInputTokens,
  };
}

type Method = (...args: unknown[]) => unknown;

/**
 * Returns a tracked view of an `@google/genai` client, for the Gemini API or Vertex AI. The
 * original client is not modified; `wrapped.unwrapped` returns it. To count the requests automatic
 * function calling sends, the first wrap also patches `@google/genai`'s internal generation methods.
 *
 * Tracks `models.generateContent`, `models.generateContentStream` and the `sendMessage` /
 * `sendMessageStream` of chats from `chats.create`, including function calls (parallel ones and
 * automatic function calling). `embedContent` and every other method pass through untracked.
 */
export function wrapGoogleGenAI<T extends object>(
  client: T,
  options: WrapGoogleGenAIOptions = {},
): Wrapped<T> {
  const provider =
    options.provider ??
    ((client as { vertexai?: unknown }).vertexai === true ? 'gcp.vertex_ai' : 'gcp.gemini');
  const details = callOptions(options);
  safe(() => trackRequests((client as { models?: unknown }).models), 'google-genai');

  const tracked = (original: Method, owner: object, stream: boolean, chatModel?: string): Method =>
    wrapperMethod((...args: unknown[]) => {
      const invocation = takeWrapperInvocation();
      const inherited = currentCallDetails();
      const scopedDetails: CallDetails = {
        ...details,
        ...Object.fromEntries(
          Object.entries(inherited ?? {}).filter(([, value]) => value !== undefined),
        ),
      };
      if (state.untracked.getStore()) return original.apply(owner, args);
      const startedAt = Date.now();
      // Anything the SDK cannot do here sends the call untracked.
      const resolved = safe(() => {
        const params = (args[0] ?? {}) as Record<string, unknown>;
        scopedDetails.forcedToolName = safe(() => {
          const chatConfig = (owner as { config?: unknown }).config;
          // Chat sends params.config ?? this.config; a send override replaces the whole config.
          const config = params.config ?? chatConfig;
          return forcedToolName({
            toolConfig: params.toolConfig ?? (isRecord(config) ? config.toolConfig : undefined),
          });
        }, 'google-genai');
        const model = typeof params.model === 'string' ? params.model : chatModel;
        const request = params.contents ?? params.message;
        const [interaction, ephemeral] = invocation
          ? [invocation.interaction, invocation.ephemeral]
          : interactionForCall({
              analytics: options.analytics,
              integration: INTEGRATION,
            });
        const wrapperSpan = invocation
          ? invocation.wrapperSpan
          : beginWrapperSpan(interaction, startedAt, { provider, integration: INTEGRATION, model });
        const capturedValues = new WeakMap<object, unknown>();
        const captureInput = (): GenAiMessage[] => {
          const config = (isRecord(params.config) ? params.config : undefined) ?? {};
          const chat = owner as { getHistory?: (curated: boolean) => unknown; config?: unknown };
          // A chat sends its curated history before the new message.
          const history = chat.getHistory?.(true);
          const chatConfig = isRecord(chat.config) ? chat.config : {};
          return interaction.captureCallback(() =>
            captureValue(
              contentProjection(
                [config.systemInstruction ?? chatConfig.systemInstruction, history, request],
                (sources) => inputMessagesOf(...sources),
              ),
              undefined,
              [],
              capturedValues,
            ),
          );
        };
        const inputMessages = interaction.capturesWrapperContent
          ? wrapperSpan
            ? safe(captureInput, 'google-genai')
            : captureInput()
          : undefined;
        return {
          model,
          request,
          interaction,
          ephemeral,
          inputMessages,
          wrapperSpan,
          capturedValues,
        };
      }, 'google-genai');
      if (!resolved) return original.apply(owner, args);
      const { model, request, interaction, ephemeral, inputMessages, wrapperSpan, capturedValues } =
        resolved;
      const callDetails: CallDetails = inputMessages
        ? { ...scopedDetails, inputMessages }
        : scopedDetails;
      callDetails.capturedValues = capturedValues;
      callDetails.wrapperSpan = wrapperSpan;
      if (state.config.emitSpans && isWrapperMethod(original))
        return withWrapperSpan(callDetails.wrapperSpan, () =>
          withCallDetails({ ...callDetails, wrapperSpan: undefined }, () =>
            withWrapperInvocation(
              { interaction, ephemeral, wrapperSpan: callDetails.wrapperSpan },
              () => original.apply(owner, args),
            ),
          ),
        );
      safe(() => {
        interaction.keepMessages(request);
        recordFunctionResponses(interaction, requestParts(request));
      }, 'google-genai');
      const sent = new Sent();
      const callArgs =
        safe(
          () => [ownTools(args[0], (owner as { config?: unknown }).config, sent), ...args.slice(1)],
          'google-genai',
        ) ?? args;
      const fail = (error: unknown): never => {
        safe(() => {
          const errorType = errorTypeForError(error);
          if (callDetails.wrapperSpan) callDetails.wrapperSpan.error = error;
          if (wasRecorded(error)) {
            finishWrapperSpan(
              callDetails.wrapperSpan,
              interaction,
              {
                integration: INTEGRATION,
                provider,
                model,
                errorType,
                startedAt,
                usageKnown: false,
              },
              interaction.capturesWrapperContent ? captureCallContent(callDetails) : undefined,
            );
            return;
          }
          // Every request sent is a call, with the function calls of the rounds before the failed one.
          const recorded = withCallDetails(callDetails, () =>
            interaction.recordCall({
              integration: INTEGRATION,
              provider,
              model,
              errorType,
              startedAt,
              callCount: Math.max(1, sent.count),
              errorCount: 1,
            }),
          );
          if (recorded && sent.calls.length)
            withCallDetails(callDetails, () => {
              interaction.recordToolCall(
                sent.calls.length,
                sent.calls.map((c) => ({ id: c.id, name: c.name, args: c.args })),
              );
              sent.recordResults(interaction);
            });
          markRecorded(error, errorType);
          if (ephemeral) interaction.end({ status: statusForErrorType(errorType), errorType });
        }, 'google-genai');
        throw error;
      };
      let pending: unknown;
      try {
        pending = withWrapperSpan(callDetails.wrapperSpan, () =>
          withCallDetails({ ...callDetails, wrapperSpan: undefined }, () =>
            sending.run(sent, () => original.apply(owner, callArgs)),
          ),
        );
      } catch (error) {
        return fail(error);
      }
      return Promise.resolve(pending).then((result) => {
        if (stream && result && typeof result === 'object') {
          // The caller's stream, untracked, when it cannot be observed.
          return (
            safe(() => {
              try {
                const observer = new GoogleStreamObserver(
                  provider,
                  INTEGRATION,
                  interaction,
                  ephemeral,
                  model,
                  model,
                );
                observer.startedAt = startedAt;
                observer.details = callDetails;
                observer.sent = sent;
                const params = (args[0] ?? {}) as { config?: unknown };
                const requestConfig = params.config;
                const chatConfig = (owner as { config?: unknown }).config;
                const config = isRecord(requestConfig)
                  ? requestConfig
                  : isRecord(chatConfig)
                    ? chatConfig
                    : {};
                if (wrapperSpan) {
                  const afc = isRecord(config.automaticFunctionCalling)
                    ? config.automaticFunctionCalling
                    : {};
                  const maxCalls = afc.maximumRemoteCalls;
                  observer.automaticFunctionCalling =
                    !afc.disable &&
                    (maxCalls === undefined ||
                      (typeof maxCalls === 'number' &&
                        Number.isInteger(maxCalls) &&
                        maxCalls > 0)) &&
                    Array.isArray(config.tools) &&
                    config.tools.some(
                      (tool: unknown) => isRecord(tool) && typeof tool.callTool === 'function',
                    );
                }
                return wrapStream(
                  result,
                  observer,
                  interaction,
                  undefined,
                  config.abortSignal as AbortSignal | undefined,
                );
              } catch (error) {
                if (callDetails.wrapperSpan) callDetails.wrapperSpan.error = error;
                finishWrapperSpan(callDetails.wrapperSpan, interaction, {
                  provider,
                  integration: INTEGRATION,
                  model,
                  startedAt,
                  usageKnown: false,
                  errorType: errorTypeForError(error),
                });
                throw error;
              }
            }, 'google-genai') ?? result
          );
        }
        safe(() => {
          try {
            withCallDetails(callDetails, () =>
              recordResponse(provider, interaction, result as GenResponse, model, startedAt),
            );
            if (ephemeral) interaction.end();
          } catch (error) {
            if (callDetails.wrapperSpan) callDetails.wrapperSpan.error = error;
            finishWrapperSpan(callDetails.wrapperSpan, interaction, {
              provider,
              integration: INTEGRATION,
              model,
              startedAt,
              usageKnown: false,
              errorType: errorTypeForError(error),
            });
            throw error;
          }
        }, 'google-genai');
        return result;
      }, fail);
    });

  const proxy = (target: object, methods: Record<string, (value: Method) => unknown>): object =>
    new Proxy(target, {
      get(obj, prop) {
        const value: unknown = Reflect.get(obj, prop, obj);
        if (typeof value !== 'function') return value;
        const wrap = typeof prop === 'string' ? methods[prop] : undefined;
        return wrap ? wrap(value as Method) : (value as Method).bind(obj);
      },
    });

  const wrapChat = (chat: object, model: string | undefined): object =>
    proxy(chat, {
      sendMessage: (fn) => tracked(fn, chat, false, model),
      sendMessageStream: (fn) => tracked(fn, chat, true, model),
    });

  const resources = new WeakMap<object, object>();
  const resource = (value: object, wrap: (value: object) => object): object => {
    let cached = resources.get(value);
    if (!cached) resources.set(value, (cached = wrap(value)));
    return cached;
  };

  return new Proxy(client, {
    get(target, prop) {
      if (prop === 'unwrapped') return client;
      const value: unknown = Reflect.get(target, prop, target);
      if (prop === 'models' && value && typeof value === 'object')
        return resource(value, (models) =>
          proxy(models, {
            generateContent: (fn) => tracked(fn, models, false),
            generateContentStream: (fn) => tracked(fn, models, true),
          }),
        );
      if (prop === 'chats' && value && typeof value === 'object')
        return resource(value, (chats) =>
          proxy(chats, {
            create:
              (fn) =>
              (...args: unknown[]): object => {
                const chat = fn.apply(chats, args) as object;
                // An unreadable model or chat leaves the chat untracked.
                return (
                  safe(() => {
                    const params = (args[0] ?? {}) as { model?: unknown };
                    const model = typeof params.model === 'string' ? params.model : undefined;
                    return chat && typeof chat === 'object' ? wrapChat(chat, model) : chat;
                  }, 'google-genai') ?? chat
                );
              },
          }),
        );
      return typeof value === 'function' ? (value as Method).bind(target) : value;
    },
  }) as Wrapped<T>;
}
