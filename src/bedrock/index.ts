import { captureValue, contentProjection } from '../core/capture-value.js';
import { forcedToolName } from '../core/structured-output.js';
import { beginWrapperSpan, finishWrapperSpan, withWrapperSpan } from '../core/span.js';
/** Native Amazon Bedrock Runtime Converse wrapper: `@rudderstack/ai/bedrock`. */
import { ConverseCommand, ConverseStreamCommand } from '@aws-sdk/client-bedrock-runtime';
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
import {
  captureCallContent,
  type GenAiMessage,
  type GenAiPart,
  type GenAiToolCall,
} from '../core/call-content.js';
import {
  blobPart,
  responseOf,
  message,
  messages as keepMessages,
  otherPart,
  reasoningPart,
  textPart,
  toolCallPart,
  toolResponsePart,
  uriPart,
} from '../core/genai-messages.js';
import { state } from '../core/state.js';
import { toolResultOutcome, parseToolValue } from '../core/tool-rules.js';
import type { AnalyticsClient } from '../core/types.js';
import { BaseStreamObserver, wrapStream, type Wrapped } from '../internal/intercept.js';
import {
  bindWrapperMethod,
  isWrapperMethod,
  takeWrapperInvocation,
  withWrapperInvocation,
  wrapperMethod,
} from '../internal/wrapper-invocation.js';

/** Options for {@link wrapBedrock}. */
export interface WrapBedrockOptions extends CallOptions {
  /** RudderStack client for calls through this wrapper when no interaction or context names one. */
  analytics?: AnalyticsClient | undefined;
}

/** A Bedrock Runtime client, or anything with its `send(command)`. */
export interface Sender {
  send(command: unknown, ...args: unknown[]): unknown;
}
interface Usage {
  inputTokens?: number;
  outputTokens?: number;
  cacheReadInputTokens?: number;
  cacheWriteInputTokens?: number;
}
interface ContentBlock {
  text?: string;
  toolUse?: { toolUseId?: string; name?: string; input?: unknown };
  toolResult?: { toolUseId?: string; status?: string; content?: unknown };
}
interface ConverseOutput {
  output?: { message?: { content?: ContentBlock[] } };
  usage?: Usage;
  stopReason?: string;
  $metadata?: { requestId?: string };
  stream?: AsyncIterable<unknown>;
}
interface BedrockStreamEvent {
  contentBlockStart?: {
    contentBlockIndex?: number;
    start?: { toolUse?: { toolUseId?: string; name?: string } };
  };
  contentBlockDelta?: {
    contentBlockIndex?: number;
    delta?: { text?: string; toolUse?: { input?: string } };
  };
  messageStop?: { stopReason?: string };
  metadata?: { usage?: Usage };
}

const PROVIDER = 'aws.bedrock';
const INTEGRATION = 'bedrock' as const;

const FINISH_REASONS: Record<string, string> = {
  end_turn: 'stop',
  stop_sequence: 'stop',
  tool_use: 'tool_calls',
  max_tokens: 'length',
  guardrail_intervened: 'content_filter',
  content_filtered: 'content_filter',
};

/** Converse `stopReason` as a spec `finish_reason`; unknown values pass through. */
function finishReason(stopReason: string | undefined): string | undefined {
  return stopReason === undefined ? undefined : (FINISH_REASONS[stopReason] ?? stopReason);
}

/** Converse usage in spec terms: AWS `inputTokens` excludes cache reads and writes. */
function tokens(usage: Usage) {
  const cached = usage.cacheReadInputTokens ?? 0;
  const written = usage.cacheWriteInputTokens ?? 0;
  return {
    inputTokens: (usage.inputTokens ?? 0) + cached + written,
    outputTokens: usage.outputTokens ?? 0,
    cachedInputTokens: cached,
    cacheWriteTokens: written,
  };
}

/** A `toolResult` content list: a single `json` block is its value, a single `text` block is its original text. */
function toolResultValue(content: unknown): unknown {
  if (Array.isArray(content) && content.length === 1) {
    const block = content[0] as { json?: unknown; text?: unknown } | null;
    if (block && typeof block === 'object') {
      if ('json' in block) return block.json;
      if (typeof block.text === 'string') return block.text;
    }
  }
  return content;
}

const isRecord = (v: unknown): v is Record<string, unknown> =>
  v !== null && typeof v === 'object' && !Array.isArray(v);

/** An image, video or document block: its S3 location as a URI, inline bytes as a bare blob. */
function mediaPart(modality: string, block: unknown, mime?: string): GenAiPart[] {
  const source = isRecord(block) && isRecord(block.source) ? block.source : {};
  const s3 = isRecord(source.s3Location) ? source.s3Location : undefined;
  return s3 ? uriPart(modality, s3.uri, mime) : [blobPart(modality, mime)];
}

/** A `toolResult` content as sent: one `json` block is its value, text only a string, else parts. */
function toolResultResponse(content: unknown): unknown {
  if (!Array.isArray(content)) return content;
  const [only] = content as unknown[];
  if (content.length === 1 && isRecord(only) && 'json' in only) return only.json;
  return responseOf(
    content.flatMap((b: unknown) =>
      isRecord(b) && 'json' in b ? [{ type: 'json', content: b.json }] : blockParts(b).parts,
    ),
  );
}

/** One Converse content block as GenAI parts, or a tool result (`response`) to send as its own message. */
function blockParts(block: unknown): { parts: GenAiPart[]; response?: GenAiPart } {
  if (!isRecord(block)) return { parts: [] };
  const key = Object.keys(block)[0] ?? '';
  const format = (v: unknown): string | undefined => (typeof v === 'string' ? v : undefined);
  if (typeof block.text === 'string') return { parts: textPart(block.text) };
  if (isRecord(block.toolUse))
    return {
      parts: toolCallPart(block.toolUse.toolUseId, block.toolUse.name, block.toolUse.input),
    };
  if (isRecord(block.toolResult))
    return {
      parts: [],
      response: toolResponsePart(
        block.toolResult.toolUseId,
        toolResultResponse(block.toolResult.content),
      ),
    };
  if (isRecord(block.reasoningContent))
    return isRecord(block.reasoningContent.reasoningText)
      ? { parts: reasoningPart(block.reasoningContent.reasoningText.text) }
      : { parts: otherPart('reasoningContent') };
  const image = isRecord(block.image) ? block.image : undefined;
  if (image)
    return {
      parts: mediaPart(
        'image',
        image,
        image.format ? `image/${format(image.format) ?? ''}` : undefined,
      ),
    };
  if (isRecord(block.video)) return { parts: mediaPart('video', block.video) };
  if (isRecord(block.document)) return { parts: mediaPart('document', block.document) };
  return { parts: otherPart(key) };
}

/** Content blocks as messages: a tool result is its own `tool` message, in order. */
function contentMessages(role: string, content: unknown): GenAiMessage[] {
  if (!Array.isArray(content)) return [];
  const out: GenAiMessage[] = [];
  let current: GenAiPart[] = [];
  const flush = (): void => {
    if (current.length) out.push(message(role, current));
    current = [];
  };
  for (const block of content) {
    const { parts, response } = blockParts(block);
    if (response) {
      flush();
      out.push(message('tool', [response]));
    } else current.push(...parts);
  }
  flush();
  return out;
}

/** The conversation Converse was sent: system blocks first, then every message. */
function inputMessagesOf(
  input: { system?: unknown; messages?: unknown } | undefined,
): GenAiMessage[] {
  const system = Array.isArray(input?.system)
    ? message(
        'system',
        input.system.flatMap((b: unknown) => blockParts(b).parts),
      )
    : undefined;
  const turns = Array.isArray(input?.messages)
    ? input.messages.flatMap((m: unknown) =>
        isRecord(m)
          ? contentMessages(m.role === 'assistant' ? 'assistant' : 'user', m.content)
          : [],
      )
    : [];
  return keepMessages([system, ...turns]);
}

function recordToolResults(interaction: Interaction, messages: unknown): void {
  if (!Array.isArray(messages)) return;
  for (const message of messages) {
    const content = (message as { content?: unknown } | null)?.content;
    if (!Array.isArray(content)) continue;
    for (const block of content as Array<ContentBlock | null>) {
      const result = block?.toolResult;
      if (result?.toolUseId) {
        const blocks: unknown = result.content;
        const first: unknown = Array.isArray(blocks) && blocks.length === 1 ? blocks[0] : undefined;
        const json = isRecord(first) && 'json' in first;
        interaction.recordToolResult(
          result.toolUseId,
          toolResultOutcome(
            {
              error: result.status === 'error',
              result: toolResultValue(result.content),
            },
            json ? { decoded: true } : { parseResult: true },
          ),
        );
      }
    }
  }
}

function recordResponse(
  interaction: Interaction,
  output: ConverseOutput,
  model: string | undefined,
  startedAt: number,
): void {
  const blocks = output.output?.message?.content ?? [];
  const tools = blocks
    .filter((block) => block.toolUse)
    .map((block) => ({
      id: block.toolUse?.toolUseId,
      name: block.toolUse?.name,
      args: block.toolUse?.input,
    }));
  const outputToolCalls: GenAiToolCall[] | undefined = interaction.capturesWrapperContent
    ? contentProjection(blocks, (blocks) =>
        (blocks ?? []).flatMap((block) =>
          block?.toolUse?.name
            ? [{ name: block.toolUse.name, arguments: parseToolValue(block.toolUse.input) }]
            : [],
        ),
      )
    : undefined;
  const recorded = interaction.recordCall({
    provider: PROVIDER,
    integration: INTEGRATION,
    model,
    ...tokens(output.usage ?? {}),
    finishReason: finishReason(output.stopReason),
    responseId: output.$metadata?.requestId,
    usageKnown: output.usage != null,
    startedAt,
    outputText: contentProjection(
      blocks,
      (blocks) => (blocks ?? []).map((block) => block?.text ?? '').join('') || undefined,
    ),
    outputToolCalls,
  });
  if (recorded && tools.length) interaction.recordToolCall(tools.length, tools);
}

class ConverseStreamObserver extends BaseStreamObserver {
  // Only `messageStop` completes the answer; a stream that ends without it was cut off.
  override incomplete = true;

  override onChunk(raw: unknown): boolean {
    const event = raw as BedrockStreamEvent;
    const start = event.contentBlockStart;
    const tool = start?.start?.toolUse;
    if (tool) {
      this.noteTool(String(start.contentBlockIndex), tool.toolUseId, tool.name);
      this.noteProjectedTool(String(start.contentBlockIndex), start.start, (view) =>
        view?.toolUse ? { name: view.toolUse.name } : undefined,
      );
    }
    const block = event.contentBlockDelta;
    if (block) {
      this.noteFirstToken();
      this.noteProjectedText(block.delta, (delta) => delta?.text);
      this.noteProjectedToolArgs(
        String(block.contentBlockIndex),
        block.delta,
        (view) => view?.toolUse?.input,
      );
      this.noteToolArgs(String(block.contentBlockIndex), block.delta?.toolUse?.input);
    }
    if (event.messageStop) {
      this.finishReason = finishReason(event.messageStop.stopReason);
      this.incomplete = false;
      this.terminalObserved = true;
    }
    const usage = event.metadata?.usage;
    if (usage) Object.assign(this, tokens(usage));
    return true;
  }
}

/**
 * Returns a tracked view of an AWS SDK v3 Bedrock Runtime client. `send()` of a
 * `ConverseCommand` or `ConverseStreamCommand` is tracked, and so are the aggregated
 * `BedrockRuntime` client's `converse()` and `converseStream()`. Callback-style `send` and
 * every other command pass through untracked; the original client is unchanged.
 */
export function wrapBedrock<T extends Sender>(
  client: T,
  options: WrapBedrockOptions = {},
): Wrapped<T> {
  // eslint-disable-next-line @typescript-eslint/unbound-method -- the helper binds send and preserves its wrapper marker
  const send = bindWrapperMethod(client.send, client);
  const details = callOptions(options);
  const trackedSend = wrapperMethod((command: unknown, ...args: unknown[]): unknown => {
    const invocation = takeWrapperInvocation();
    const inherited = currentCallDetails();
    const scopedDetails = {
      ...details,
      ...Object.fromEntries(
        Object.entries(inherited ?? {}).filter(([, value]) => value !== undefined),
      ),
    };
    const streaming = command instanceof ConverseStreamCommand;
    if (
      (!streaming && !(command instanceof ConverseCommand)) ||
      typeof args.at(-1) === 'function' ||
      state.untracked.getStore()
    )
      return send(command, ...args);
    const startedAt = Date.now();
    // Anything the SDK cannot do here sends the command untracked.
    const resolved = safe(() => {
      const input = (
        command as { input?: { modelId?: unknown; messages?: unknown; system?: unknown } }
      ).input;
      const model = typeof input?.modelId === 'string' ? input.modelId : undefined;
      const [interaction, ephemeral] = invocation
        ? [invocation.interaction, invocation.ephemeral]
        : interactionForCall({
            analytics: options.analytics,
            integration: INTEGRATION,
          });
      const wrapperSpan = invocation
        ? invocation.wrapperSpan
        : beginWrapperSpan(interaction, startedAt, {
            provider: PROVIDER,
            integration: INTEGRATION,
            model,
          });
      const capturedValues = new WeakMap<object, unknown>();
      const inputMessages = interaction.capturesWrapperContent
        ? safe(
            () =>
              interaction.captureCallback(() =>
                captureValue<GenAiMessage[]>(
                  contentProjection(
                    { system: input?.system, messages: input?.messages },
                    inputMessagesOf,
                  ),
                  undefined,
                  [],
                  capturedValues,
                ),
              ),
            'bedrock',
          )
        : undefined;
      return { input, model, interaction, ephemeral, inputMessages, wrapperSpan, capturedValues };
    }, 'bedrock');
    if (!resolved) return send(command, ...args);
    const { input, model, interaction, ephemeral, inputMessages, wrapperSpan, capturedValues } =
      resolved;
    // The command's own messages become the call's `input_messages`; the caller's are never changed.
    const callDetails: CallDetails = inputMessages
      ? { ...scopedDetails, inputMessages }
      : scopedDetails;
    callDetails.forcedToolName = forcedToolName(input);
    callDetails.capturedValues = capturedValues;
    callDetails.wrapperSpan = wrapperSpan;
    if (state.config.emitSpans && isWrapperMethod(send))
      return withWrapperSpan(callDetails.wrapperSpan, () =>
        withCallDetails({ ...callDetails, wrapperSpan: undefined }, () =>
          withWrapperInvocation(
            { interaction, ephemeral, wrapperSpan: callDetails.wrapperSpan },
            () => send(command, ...args),
          ),
        ),
      );
    safe(() => {
      recordToolResults(interaction, input?.messages);
      interaction.keepMessages(input?.messages);
    }, 'bedrock');
    // Open from the start, so an answer whose handler returns the stream stays open until it is read.
    const close = streaming ? safe(() => interaction.streamOpened(), 'bedrock') : undefined;
    const fail = (error: unknown): never => {
      safe(() => close?.(), 'bedrock');
      safe(() => {
        const errorType = errorTypeForError(error);
        if (callDetails.wrapperSpan) callDetails.wrapperSpan.error = error;
        if (wasRecorded(error)) {
          finishWrapperSpan(
            callDetails.wrapperSpan,
            interaction,
            {
              provider: PROVIDER,
              integration: INTEGRATION,
              model,
              errorType,
              startedAt,
              usageKnown: false,
            },
            interaction.capturesWrapperContent ? captureCallContent(callDetails) : undefined,
          );
          return;
        }
        withCallDetails(callDetails, () =>
          interaction.recordCall({
            provider: PROVIDER,
            integration: INTEGRATION,
            model,
            errorType,
            startedAt,
          }),
        );
        markRecorded(error, errorType);
        if (ephemeral) interaction.end({ status: statusForErrorType(errorType), errorType });
      }, 'bedrock');
      throw error;
    };
    const observe = (result: unknown): unknown => {
      const output = (result ?? {}) as ConverseOutput;
      // The caller's output is returned as is whatever tracking does; a stream that cannot be
      // observed (or swapped in, on a frozen output) stays untracked.
      const extractionFailed = (error: unknown): void => {
        if (callDetails.wrapperSpan) callDetails.wrapperSpan.error = error;
        finishWrapperSpan(callDetails.wrapperSpan, interaction, {
          provider: PROVIDER,
          integration: INTEGRATION,
          model,
          startedAt,
          usageKnown: false,
          errorType: errorTypeForError(error),
        });
      };
      const tracked = safe(() => {
        try {
          if (!streaming || !output.stream) return false;
          const stream = output.stream;
          if (!close) return false;
          output.stream = stream; // throws on a frozen output, before anything is observed
          const observer = new ConverseStreamObserver(
            PROVIDER,
            INTEGRATION,
            interaction,
            ephemeral,
            model,
          );
          observer.startedAt = startedAt;
          observer.details = callDetails;
          observer.responseId = output.$metadata?.requestId;
          const wrapped = wrapStream(
            stream,
            observer,
            interaction,
            close,
            (args[0] as { abortSignal?: AbortSignal } | undefined)?.abortSignal,
          );
          output.stream = wrapped;
          return true;
        } catch (error) {
          extractionFailed(error);
          throw error;
        }
      }, 'bedrock');
      if (tracked) return result;
      safe(() => close?.(), 'bedrock');
      if (streaming && safe(() => output.stream, 'bedrock')) return result;
      safe(() => {
        try {
          withCallDetails(callDetails, () => recordResponse(interaction, output, model, startedAt));
          if (ephemeral) interaction.end();
        } catch (error) {
          if (callDetails.wrapperSpan) callDetails.wrapperSpan.error = error;
          finishWrapperSpan(callDetails.wrapperSpan, interaction, {
            provider: PROVIDER,
            integration: INTEGRATION,
            model,
            startedAt,
            usageKnown: false,
            errorType: errorTypeForError(error),
          });
          throw error;
        }
      }, 'bedrock');
      return result;
    };
    let pending: unknown;
    try {
      pending = withWrapperSpan(callDetails.wrapperSpan, () =>
        withCallDetails({ ...callDetails, wrapperSpan: undefined }, () => send(command, ...args)),
      );
    } catch (error) {
      return fail(error);
    }
    return Promise.resolve(pending).then(observe, fail);
  });
  return new Proxy(client, {
    get(target, property, receiver) {
      if (property === 'unwrapped') return client;
      if (property === 'send') return trackedSend;
      const value: unknown = Reflect.get(target, property, target);
      if (typeof value !== 'function') return value;
      // The aggregated client's converse()/converseStream() call `this.send`: run them on the proxy.
      const self: object =
        property === 'converse' || property === 'converseStream' ? (receiver as object) : target;
      return (value as (...args: unknown[]) => unknown).bind(self);
    },
  }) as Wrapped<T>;
}

export type { Wrapped };
