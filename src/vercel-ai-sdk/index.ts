/**
 * Vercel AI SDK language model middleware: `@rudderstack/ai/vercel-ai-sdk`.
 *
 * Targets AI SDK v7 (middleware `specificationVersion: 'v4'`, nested usage).
 *
 * @packageDocumentation
 */
import type { LanguageModelMiddleware } from 'ai';
import { safe } from '../core/debug.js';
import {
  errorTypeForError,
  markRecorded,
  statusForErrorType,
  wasRecorded,
} from '../core/errors.js';
import { resolveInteractionForCall, type Interaction } from '../core/interaction.js';
import type { AnalyticsClient } from '../core/types.js';

/** Options for {@link rudderstackMiddleware}. */
export interface RudderStackMiddlewareOptions {
  /** RudderStack client for calls through this model when no interaction or context names one. */
  analytics?: AnalyticsClient | undefined;
  /** Label for this model's `usage_breakdown` entries, for example `planner` or `writer`. */
  agentName?: string | undefined;
}

/** Spec v0.2 token fields derived from AI SDK usage. */
export interface NormalisedUsage {
  inputTokens: number;
  outputTokens: number;
  cachedInputTokens: number;
  cacheWriteTokens: number;
}

const INTEGRATION = 'vercel-ai-sdk' as const;
const num = (v: unknown): number => (typeof v === 'number' && Number.isFinite(v) ? v : 0);

/**
 * Normalises AI SDK usage to spec v0.2 token fields. Accepts the v7 nested shape
 * (`inputTokens.total`, `cacheRead`, `cacheWrite`) and the older flat shape.
 * Returns `undefined` when the provider reported no usage: unknown, not zero, so the
 * call is never priced at $0.
 */
export function normaliseUsage(usage: unknown): NormalisedUsage | undefined {
  if (!usage || typeof usage !== 'object') return undefined;
  const {
    inputTokens: input,
    outputTokens: output,
    cachedInputTokens,
  } = usage as Record<string, unknown>;
  if (input && typeof input === 'object') {
    const i = input as Record<string, unknown>;
    const o = (output ?? {}) as Record<string, unknown>;
    if ([i.total, i.noCache, o.total].every((v) => typeof v !== 'number')) return undefined;
    const read = num(i.cacheRead);
    const write = num(i.cacheWrite);
    const total = typeof i.total === 'number' ? i.total : num(i.noCache) + read + write;
    return {
      inputTokens: num(total),
      outputTokens: num(o.total),
      cachedInputTokens: read,
      cacheWriteTokens: write,
    };
  }
  if (typeof input !== 'number' && typeof output !== 'number') return undefined;
  return {
    inputTokens: num(input),
    outputTokens: num(output),
    cachedInputTokens: num(cachedInputTokens),
    cacheWriteTokens: 0,
  };
}

const finishReasonOf = (fr: unknown): string | undefined => {
  if (fr && typeof fr === 'object') {
    const { unified, raw } = fr as { unified?: string; raw?: string };
    return unified ?? raw;
  }
  return typeof fr === 'string' ? fr : undefined;
};

// 'anthropic.messages' -> 'anthropic', 'openai.responses' -> 'openai'
// AI SDK provider IDs whose first segment is not the OpenTelemetry gen_ai.provider.name.
const PROVIDERS: Array<[prefix: string, name: string]> = [
  ['google.generative-ai', 'gcp.gemini'],
  ['google.vertex', 'gcp.vertex_ai'],
  ['amazon-bedrock', 'aws.bedrock'],
  ['azure', 'azure.ai.openai'],
];
const providerOf = (model: { provider?: unknown }): string | undefined => {
  if (typeof model.provider !== 'string' || !model.provider) return undefined;
  const id = model.provider;
  const known = PROVIDERS.find(([prefix]) => id === prefix || id.startsWith(`${prefix}.`));
  return known ? known[1] : id.split('.')[0];
};

interface ModelInfo {
  provider?: unknown;
  modelId?: unknown;
}

/**
 * Language model middleware that reports every model call, including each step of a
 * multi-step tool loop and any extra calls (a router, a classifier) in the same
 * interaction.
 *
 * @example
 * ```ts
 * import { streamText, wrapLanguageModel } from 'ai';
 * import { openai } from '@ai-sdk/openai';
 * import { aiInteraction } from '@rudderstack/ai';
 * import { rudderstackMiddleware } from '@rudderstack/ai/vercel-ai-sdk';
 *
 * const model = wrapLanguageModel({ model: openai('gpt-4o-mini'), middleware: rudderstackMiddleware({ analytics }) });
 *
 * export const POST = (req: Request) =>
 *   aiInteraction({ userId, conversationId }, () => streamText({ model, messages }).toUIMessageStreamResponse());
 * ```
 */
export function rudderstackMiddleware(
  options: RudderStackMiddlewareOptions = {},
): LanguageModelMiddleware {
  const { analytics, agentName } = options;

  const record = (
    interaction: Interaction,
    model: ModelInfo,
    r: {
      usage?: unknown;
      finishReason?: unknown;
      responseId?: string | undefined;
      modelId?: string | undefined;
      toolCallIds: string[];
      cancelled: boolean;
    },
  ): void => {
    const u = normaliseUsage(r.usage);
    const recorded = interaction.recordCall({
      integration: INTEGRATION,
      provider: providerOf(model),
      model: r.modelId ?? (typeof model.modelId === 'string' ? model.modelId : undefined),
      ...(u ?? {}),
      agentName,
      responseId: r.responseId,
      finishReason: finishReasonOf(r.finishReason),
      // a stream closed before it finished is a cancelled call: tokens kept, unpriced
      errorType: r.cancelled ? 'cancelled' : undefined,
      usageKnown: u !== undefined && !r.cancelled,
    });
    if (recorded && r.toolCallIds.length) {
      interaction.recordToolCall(r.toolCallIds.length, r.toolCallIds);
    }
  };

  const recordError = (
    interaction: Interaction,
    ephemeral: boolean,
    model: ModelInfo,
    err: unknown,
  ): void => {
    safe(() => {
      const errorType = errorTypeForError(err);
      if (wasRecorded(err)) {
        // a provider wrapper underneath already recorded this failed call
        if (ephemeral) interaction.end({ status: statusForErrorType(errorType), errorType });
        return;
      }
      markRecorded(err);
      interaction.recordCall({
        integration: INTEGRATION,
        provider: providerOf(model),
        model: typeof model.modelId === 'string' ? model.modelId : undefined,
        agentName,
        errorType,
      });
      if (ephemeral) interaction.end({ status: statusForErrorType(errorType), errorType });
    });
  };

  return {
    specificationVersion: 'v4',

    async wrapGenerate({ doGenerate, model }) {
      const [interaction, ephemeral] = resolveInteractionForCall({ analytics });
      let result: Awaited<ReturnType<typeof doGenerate>>;
      try {
        result = await doGenerate();
      } catch (err) {
        recordError(interaction, ephemeral, model, err);
        throw err;
      }
      safe(() => {
        const toolCallIds = (result.content ?? []).flatMap((c) =>
          c.type === 'tool-call' ? [c.toolCallId] : [],
        );
        record(interaction, model, {
          usage: result.usage,
          finishReason: result.finishReason,
          responseId: result.response?.id,
          modelId: result.response?.modelId,
          toolCallIds,
          cancelled: false,
        });
        if (ephemeral) interaction.end();
      });
      return result;
    },

    async wrapStream({ doStream, model }) {
      const [interaction, ephemeral] = resolveInteractionForCall({ analytics });
      let result: Awaited<ReturnType<typeof doStream>>;
      try {
        result = await doStream();
      } catch (err) {
        recordError(interaction, ephemeral, model, err);
        throw err;
      }
      const seen: {
        usage?: unknown;
        finishReason?: unknown;
        responseId?: string;
        modelId?: string;
        toolCallIds: string[];
      } = {
        toolCallIds: [],
      };
      let done = false;
      const finish = (cancelled: boolean): void => {
        if (done) return;
        done = true;
        safe(() => {
          record(interaction, model, { ...seen, cancelled });
          if (ephemeral) interaction.end();
        });
      };
      // The AI SDK does not always cancel the model stream when its consumer goes away:
      // if the interaction ends first, this call counts as cancelled rather than vanishing.
      interaction.onBeforeEnd(() => finish(true));
      type StreamPart = typeof result.stream extends ReadableStream<infer P> ? P : never;
      // `cancel` is part of the Streams spec and Node's TransformStream; the DOM lib types lag behind.
      const transformer: Transformer<StreamPart, StreamPart> & {
        cancel(): void;
      } = {
        transform(part, controller) {
          safe(() => {
            switch (part.type) {
              case 'response-metadata':
                if (part.id) seen.responseId = part.id;
                if (part.modelId) seen.modelId = part.modelId;
                break;
              case 'text-delta':
              case 'reasoning-delta':
              case 'tool-input-start':
                interaction.markFirstToken();
                break;
              case 'tool-call':
                seen.toolCallIds.push(part.toolCallId);
                break;
              case 'finish':
                seen.usage = part.usage;
                seen.finishReason = part.finishReason;
                break;
              case 'error':
                if (!done) {
                  done = true;
                  recordError(interaction, ephemeral, model, part.error);
                }
                break;
              default:
            }
          });
          controller.enqueue(part);
        },
        flush() {
          finish(false);
        },
        cancel() {
          finish(true);
        },
      };
      return {
        ...result,
        stream: result.stream.pipeThrough(new TransformStream(transformer)),
      };
    },
  };
}
