/* eslint-disable @typescript-eslint/no-explicit-any */
/**
 * OpenAI Agents SDK integration: `@rudderstack/ai/openai-agents-sdk`.
 *
 * @packageDocumentation
 */
import {
  Runner,
  StreamedRunResult,
  type Agent,
  type AgentInputItem,
  type AgentOutputType,
  type NonStreamRunOptions,
  type RunResult,
  type RunState,
  type StreamRunOptions,
} from '@openai/agents';
import { currentInteraction } from '../core/context.js';
import { safe, warnOnce } from '../core/debug.js';
import { errorTypeForError, statusForError } from '../core/errors.js';
import {
  nonEmpty,
  startInteraction,
  type Interaction,
  type StartInteractionOptions,
} from '../core/interaction.js';
import { parseToolValue } from '../core/tool-rules.js';
import type { AnalyticsClient } from '../core/types.js';

const INTEGRATION = 'openai-agents' as const;
// @openai/agents 0.20.x default for non-schema function tools when execute() throws.
const DEFAULT_TOOL_ERROR_OUTPUT = 'An error occurred while running the tool. Please try again.';

type AnyAgent = Agent<any, AgentOutputType>;
type AnyRunResult = RunResult<any, AnyAgent> | StreamedRunResult<any, AnyAgent>;
type RawResponse = AnyRunResult['rawResponses'][number];
type RunItem = AnyRunResult['newItems'][number];
type RunInput<TContext, TAgent extends Agent<any, any>> =
  string | AgentInputItem[] | RunState<TContext, TAgent>;

/** Tracking options for {@link trackedRun}. */
export interface OpenAIAgentsTrackingOptions extends Omit<
  StartInteractionOptions,
  'analytics' | 'adapterAnalytics' | 'emitPrompt'
> {
  /** RudderStack client used when no interaction or context names one. */
  analytics?: AnalyticsClient | undefined;
  /** Report into this interaction instead of the active one. */
  interaction?: Interaction | undefined;
  /** Provider label for custom model providers and compatible endpoints. */
  provider?: string | undefined;
  /** Existing runner whose configuration and lifecycle listeners should be retained. */
  runner?: Runner | undefined;
}

const num = (value: unknown): number =>
  typeof value === 'number' && Number.isFinite(value) ? value : 0;

function inputText(input: string | AgentInputItem[] | RunState<any, AnyAgent>): string | undefined {
  if (typeof input === 'string') return input;
  if (!Array.isArray(input)) return undefined;
  const item = input.at(-1) as { role?: string; content?: unknown } | undefined;
  if (item?.role !== 'user') return undefined;
  if (typeof item.content === 'string') return item.content;
  if (!Array.isArray(item.content)) return undefined;
  const parts = item.content.flatMap((part) => {
    const value = part as { type?: string; text?: unknown };
    return value.type === 'input_text' && typeof value.text === 'string' ? [value.text] : [];
  });
  return parts.length ? parts.join('') : undefined;
}

function usageDetail(usage: RawResponse['usage'], key: string): number {
  return usage.inputTokensDetails.reduce((total, entry) => total + num(entry[key]), 0);
}

function responseModel(response: RawResponse, requested: string | undefined): string | undefined {
  const data = response.providerData as { model?: unknown } | undefined;
  return nonEmpty(data?.model) ?? requested;
}

function responseFinishReason(response: RawResponse): string | undefined {
  const data = response.providerData as
    | {
        status?: unknown;
        incomplete_details?: { reason?: unknown } | null;
        choices?: Array<{ finish_reason?: unknown }>;
      }
    | undefined;
  return (
    nonEmpty(data?.choices?.[0]?.finish_reason) ??
    (data?.status === 'completed'
      ? 'stop'
      : (nonEmpty(data?.incomplete_details?.reason) ?? nonEmpty(data?.status)))
  );
}

function rawItemKey(value: unknown): string | undefined {
  const item = value as
    { callId?: unknown; call_id?: unknown; id?: unknown; type?: unknown } | undefined;
  const id = nonEmpty(item?.callId) ?? nonEmpty(item?.call_id) ?? nonEmpty(item?.id);
  const type = typeof item?.type === 'string' ? item.type : '';
  return id ? `${type}:${id}` : undefined;
}

function responseAgent(response: RawResponse, items: readonly RunItem[]): string | undefined {
  const keys = new Set(
    response.output.map(rawItemKey).filter((key): key is string => key !== undefined),
  );
  for (const item of items) {
    const key = rawItemKey(item.rawItem);
    if (key && keys.has(key)) return nonEmpty((item as { agent?: { name?: unknown } }).agent?.name);
  }
  return undefined;
}

function recordResponses(
  interaction: Interaction,
  responses: readonly RawResponse[],
  items: readonly RunItem[],
  requestedModel: string | undefined,
  provider: string,
): void {
  for (const response of responses) {
    interaction.recordCall({
      integration: INTEGRATION,
      provider,
      model: responseModel(response, requestedModel),
      inputTokens: response.usage.inputTokens,
      outputTokens: response.usage.outputTokens,
      cachedInputTokens: usageDetail(response.usage, 'cached_tokens'),
      cacheWriteTokens: usageDetail(response.usage, 'cache_write_tokens'),
      responseId: response.responseId,
      finishReason: responseFinishReason(response),
      agentName: responseAgent(response, items),
      usageKnown: true,
    });
  }
}

interface RawToolItem {
  type?: unknown;
  name?: unknown;
  arguments?: unknown;
  input?: unknown;
  output?: unknown;
  status?: unknown;
  callId?: unknown;
  call_id?: unknown;
  id?: unknown;
}

const TOOL_CALL_ITEMS = new Set([
  'tool_call_item',
  'handoff_call_item',
  'tool_search_call_item',
  'tool_approval_item',
]);
const TOOL_OUTPUT_ITEMS = new Set([
  'tool_call_output_item',
  'handoff_output_item',
  'tool_search_output_item',
]);

function callId(item: RunItem): string | undefined {
  const raw = item.rawItem as RawToolItem | undefined;
  return nonEmpty(raw?.callId) ?? nonEmpty(raw?.call_id) ?? nonEmpty(raw?.id);
}

function rawToolName(raw: RawToolItem | undefined, item: RunItem): string | undefined {
  const named =
    nonEmpty(raw?.name) ??
    nonEmpty((item as { name?: unknown; toolName?: unknown }).name) ??
    nonEmpty((item as { name?: unknown; toolName?: unknown }).toolName);
  if (named) return named;
  const rawType = nonEmpty(raw?.type);
  if (!rawType) return undefined;
  if (rawType === 'tool_search_call' || rawType === 'tool_search_output') return 'tool_search';
  if (rawType.endsWith('_call')) return rawType.slice(0, -'_call'.length);
  if (rawType.endsWith('_output')) return rawType.slice(0, -'_output'.length);
  if (rawType.endsWith('_result')) return rawType.slice(0, -'_result'.length);
  return rawType;
}

function outputText(value: unknown): string | undefined {
  if (typeof value === 'string') return value;
  const output = value as { type?: unknown; text?: unknown } | undefined;
  return output?.type === 'text' ? nonEmpty(output.text) : undefined;
}

function rawToolOutput(raw: RawToolItem | undefined): unknown {
  const output = raw?.output;
  return parseToolValue(outputText(output) ?? output);
}

function toolErrored(raw: RawToolItem | undefined): boolean {
  if (raw?.status === 'incomplete' || raw?.status === 'failed') return true;
  // In @openai/agents 0.20.x, a default function-tool execute() throw is converted into this
  // completed function_call_result with no public failure bit. Preserve that SDK contract here so
  // tool_breakdown/error_count reflects the real local execution failure.
  return (
    raw?.type === 'function_call_result' && outputText(raw.output) === DEFAULT_TOOL_ERROR_OUTPUT
  );
}

function recordTools(interaction: Interaction, items: readonly RunItem[]): void {
  for (const item of items) {
    const raw = item.rawItem as RawToolItem | undefined;
    const agentName = nonEmpty((item as { agent?: { name?: unknown } }).agent?.name);
    if (TOOL_CALL_ITEMS.has(item.type)) {
      interaction.recordToolCall(1, [
        {
          id: callId(item),
          name: rawToolName(raw, item),
          args: parseToolValue(raw?.arguments ?? raw?.input),
          error: raw?.status === 'incomplete' || raw?.status === 'failed',
          agentName,
        },
      ]);
    } else if (TOOL_OUTPUT_ITEMS.has(item.type)) {
      interaction.recordToolResult(callId(item), {
        error: toolErrored(raw),
        result: (item as { output?: unknown }).output ?? rawToolOutput(raw),
      });
    }
  }
}

function requestedModel(agent: AnyAgent, runner: Runner): string | undefined {
  const configured = runner.config.model;
  if (typeof configured === 'string') return configured;
  return typeof agent.model === 'string' ? agent.model : undefined;
}

function resolveInteraction(
  tracking: OpenAIAgentsTrackingOptions,
  input: string | AgentInputItem[] | RunState<any, AnyAgent>,
): { interaction: Interaction; owned: boolean } {
  const {
    interaction: given,
    analytics,
    provider: _provider,
    runner: _runner,
    ...options
  } = tracking;
  const active = given ?? currentInteraction();
  if (active && !active.ended) {
    active.adoptAnalytics(analytics);
    active.integration ??= INTEGRATION;
    active.keepPrompt(inputText(input));
    return { interaction: active, owned: false };
  }
  const interaction = startInteraction({
    classify: false,
    ...options,
    promptText: options.promptText ?? inputText(input),
    adapterAnalytics: analytics,
  });
  interaction.integration ??= INTEGRATION;
  return { interaction, owned: true };
}

function recordResult(
  interaction: Interaction,
  result: AnyRunResult,
  model: string | undefined,
  provider: string,
  baseline: { responses: number; items: number },
): string | undefined {
  const responses = result.rawResponses.slice(baseline.responses);
  const items = result.newItems.slice(baseline.items);
  recordResponses(interaction, responses, items, model, provider);
  recordTools(interaction, items);
  const finalOutput = typeof result.finalOutput === 'string' ? result.finalOutput : undefined;
  interaction.keepAnswer(finalOutput);
  return finalOutput;
}

function objectRecord(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === 'object'
    ? (value as Record<string, unknown>)
    : undefined;
}

function stateData(value: unknown): {
  responses: readonly RawResponse[];
  items: readonly RunItem[];
} {
  const input = objectRecord(value);
  const data = objectRecord(objectRecord(input?.state) ?? input);
  if (!data) return { responses: [], items: [] };

  // @openai/agents 0.20.x has no public RunState accessor for the raw model responses and
  // generated RunItems already present on a resumed state. Keep the private-field dependency in
  // this checked boundary, and keep the peer range pinned to <0.21.0 until a public API exists.
  const responses = data._modelResponses;
  const items = data._generatedItems;
  if (responses === undefined && items === undefined) return { responses: [], items: [] };
  if (!Array.isArray(responses) || !Array.isArray(items)) {
    warnOnce(
      'openai-agents-runstate-shape',
      '@openai/agents RunState shape changed; resumed-run delta accounting was skipped',
    );
    return { responses: [], items: [] };
  }
  return { responses: responses as RawResponse[], items: items as RunItem[] };
}

function fail(
  interaction: Interaction,
  owned: boolean,
  error: unknown,
  model: string | undefined,
  provider: string,
  baseline: { responses: number; items: number },
): void {
  const state = stateData(error);
  const responses = state.responses.slice(baseline.responses);
  const items = state.items.slice(baseline.items);
  if (responses.length) recordResponses(interaction, responses, items, model, provider);
  recordTools(interaction, items);
  if (owned)
    interaction.end({ status: statusForError(error), errorType: errorTypeForError(error) });
  else interaction.hintOutcome(statusForError(error), errorTypeForError(error));
}

function observeStream(
  result: StreamedRunResult<any, AnyAgent>,
  interaction: Interaction,
  owned: boolean,
  model: string | undefined,
  provider: string,
  baseline: { responses: number; items: number },
  closeStream: () => void,
): void {
  void result.completed.then(
    () =>
      safe(() => {
        try {
          const responseText = recordResult(interaction, result, model, provider, baseline);
          if (owned)
            interaction.end(
              result.cancelled
                ? { status: 'cancelled', errorType: 'cancelled', responseText }
                : { responseText },
            );
          else if (result.cancelled) interaction.hintOutcome('cancelled', 'cancelled');
        } finally {
          closeStream();
        }
      }),
    (error: unknown) =>
      safe(() => {
        try {
          fail(interaction, owned, error, model, provider, baseline);
        } finally {
          closeStream();
        }
      }),
  );
}

export function trackedRun<TAgent extends Agent<any, any>, TContext = unknown>(
  agent: TAgent,
  input: RunInput<TContext, TAgent>,
  options?: NonStreamRunOptions<TContext, TAgent>,
  tracking?: OpenAIAgentsTrackingOptions,
): Promise<RunResult<TContext, TAgent>>;
export function trackedRun<TAgent extends Agent<any, any>, TContext = unknown>(
  agent: TAgent,
  input: RunInput<TContext, TAgent>,
  options: StreamRunOptions<TContext, TAgent>,
  tracking?: OpenAIAgentsTrackingOptions,
): Promise<StreamedRunResult<TContext, TAgent>>;
/**
 * Runs an OpenAI Agents SDK workflow and reports its provider usage, tools and agent names.
 * Inside `aiInteraction()` it joins the active interaction; otherwise it opens one interaction.
 * A supplied `runner` retains its configuration and hooks. Streaming results are returned unchanged;
 * tracking observes `completed` and never consumes the caller's event stream.
 */
export function trackedRun<TAgent extends Agent<any, any>, TContext = unknown>(
  agent: TAgent,
  input: RunInput<TContext, TAgent>,
  options?: NonStreamRunOptions<TContext, TAgent> | StreamRunOptions<TContext, TAgent>,
  tracking: OpenAIAgentsTrackingOptions = {},
): Promise<RunResult<TContext, TAgent> | StreamedRunResult<TContext, TAgent>> {
  const { interaction, owned } = resolveInteraction(tracking, input as never);
  const runner = tracking.runner ?? new Runner();
  const provider = nonEmpty(tracking.provider) ?? 'openai';
  const model = requestedModel(agent, runner);
  const previous = stateData(input);
  const baseline = { responses: previous.responses.length, items: previous.items.length };
  interaction.callStarted(INTEGRATION);
  return interaction.run(async () => {
    try {
      const result = await runner.run(agent, input, options as never);
      if (result instanceof StreamedRunResult)
        observeStream(
          result as StreamedRunResult<any, AnyAgent>,
          interaction,
          owned,
          model,
          provider,
          baseline,
          interaction.streamOpened(),
        );
      else
        safe(() => {
          const responseText = recordResult(
            interaction,
            result as AnyRunResult,
            model,
            provider,
            baseline,
          );
          if (owned) interaction.end({ responseText });
        });
      return result;
    } catch (error) {
      safe(() => fail(interaction, owned, error, model, provider, baseline));
      throw error;
    }
  });
}
