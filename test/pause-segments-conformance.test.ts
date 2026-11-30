// Shared fixture: which segment counts usage recorded while pause or end delivers events.
import { readFileSync } from 'node:fs';
import { expect, it } from 'vitest';
import {
  startInteraction,
  type Interaction,
  type LlmCall,
  type MessageContext,
  type PausedInteraction,
  type ResponseStatus,
  type ToolCall,
} from '../src/index.ts';
import { setup } from './helpers.ts';

type Step =
  | {
      op: 'record_call';
      source?: 'span' | 'wrapper';
      provider: string;
      model: string;
      input_tokens?: number;
      started_ms?: number;
      ended_ms?: number;
      output_text?: string;
      input_messages?: LlmCall['inputMessages'];
      output_tool_calls?: LlmCall['outputToolCalls'];
      span_id?: string;
      parent_span_id?: string;
      response_id?: string;
      byok?: boolean;
      agent_name?: string;
      fallback_used?: boolean;
      error_type?: string;
      call_purpose?: LlmCall['callPurpose'];
      credits?: number;
    }
  | {
      op: 'record_tool_call';
      calls: Array<{
        id?: string;
        name: string;
        result?: unknown;
        error?: boolean;
        error_type?: string;
        duration_ms?: number;
        local_id?: boolean;
        agent_name?: string;
      }>;
    }
  | {
      op: 'record_tool_result';
      id: string;
      result?: unknown;
      error?: boolean;
      error_type?: string;
      duration_ms?: number;
    }
  | { op: 'on_event'; event: string; steps: Step[] }
  | { op: 'on_redact'; text: string; steps: Step[] }
  | {
      op: 'pause';
      json?: boolean;
      refused?: boolean;
      reason?: string;
      pending_call_overrides?: Record<string, unknown>;
      pending_call_omit?: string[];
      snapshot_match?: Record<string, unknown>;
      pending_call_match?: Record<string, unknown>;
      snapshot_omit?: string[];
      resume_context?: MessageContext;
      resume_capture_content?: boolean;
    }
  | { op: 'resume' }
  | { op: 'end'; status?: ResponseStatus };

interface Case {
  name: string;
  sdks?: string[];
  config: {
    credits?: { per_input_token: number; byok_multiplier: number; on_hook: Step[][] };
    emit_llm_calls?: boolean;
    emit_spans?: boolean;
    capture_content?: boolean;
    tool_breakdown?: boolean;
    max_calls_per_interaction?: number;
    event_rules?: { tools: Record<string, string> };
    context?: MessageContext;
    cookies?: string;
  };
  steps: Step[];
  expected: {
    segments: Array<Record<string, unknown>>;
    call_events: number[];
    call_credits?: Array<number | null>;
    errors?: string[];
    error_reasons?: string[];
    tool_events: Array<Record<string, unknown>>;
    segment_contexts?: Array<Record<string, unknown>>;
    call_event_contexts?: Array<Record<string, unknown>>;
    call_event_properties?: Array<Record<string, unknown>>;
  };
}

/** Each wanted key deep-equals the actual one; `null` means the key is absent. */
function expectKeys(actual: Record<string, unknown> | undefined, want: Record<string, unknown>) {
  for (const [key, value] of Object.entries(want))
    if (value === null) expect(Object.keys(actual ?? {}), key).not.toContain(key);
    else expect(actual?.[key], key).toEqual(value);
}

const fixture = JSON.parse(
  readFileSync(new URL('../spec/fixtures/pause-segments-v0.1.json', import.meta.url), 'utf8'),
) as { cases: Case[] };

it.each(fixture.cases.filter((c) => !c.sdks || c.sdks.includes('node')))(
  '$name',
  ({ config, steps, expected }) => {
    const errors: string[] = [];
    const errorReasons: Array<string | undefined> = [];
    let attempts = 0;
    const redactors: Array<{ text: string; steps: Step[] }> = [];
    const analytics = setup({
      onError: (_error, info) => {
        errors.push(info.kind);
        errorReasons.push(info.reason);
      },
      credits: config.credits
        ? (call) => {
            const steps = config.credits!.on_hook[attempts++];
            if (steps) run(steps);
            return (
              call.inputTokens *
              config.credits!.per_input_token *
              (call.byok ? config.credits!.byok_multiplier : 1)
            );
          }
        : null,
      redact: (text) => {
        const hook = redactors.findIndex((h) => h.text === text);
        if (hook >= 0) run(redactors.splice(hook, 1)[0]!.steps);
        return text;
      },
      emitLlmCalls: config.emit_llm_calls ?? false,
      emitSpans: config.emit_spans ?? false,
      captureContent: config.capture_content ?? false,
      toolBreakdown: config.tool_breakdown ?? false,
      ...(config.event_rules ? { eventRules: config.event_rules } : {}),
      // Limits outlive setup(): reset them for the cases that set none.
      limits: config.max_calls_per_interaction
        ? { maxCallsPerInteraction: config.max_calls_per_interaction }
        : null,
    });
    // A restoring request may carry cookies too: restore must ignore them.
    const cookies = config.cookies ? { cookies: config.cookies, identityFromCookies: true } : {};
    let interaction: Interaction = startInteraction({
      userId: 'u',
      ...(config.context ? { context: config.context } : {}),
      ...cookies,
    });
    const hooks: Array<{ event: string; steps: Step[] }> = [];
    const track = analytics.track.bind(analytics);
    analytics.track = (message) => {
      track(message);
      const hook = hooks.findIndex((h) => h.event === message.event);
      if (hook >= 0) run(hooks.splice(hook, 1)[0]!.steps);
    };
    const run = (list: Step[]) => {
      for (const step of list) {
        if (step.op === 'record_call') {
          const call: LlmCall = {
            provider: step.provider,
            model: step.model,
            integration: step.source === 'span' ? 'tracing' : 'openai',
            inputTokens: step.input_tokens,
            startedAt: step.started_ms,
            endedAt: step.ended_ms,
            outputText: step.output_text,
            inputMessages: step.input_messages,
            outputToolCalls: step.output_tool_calls,
            responseId: step.response_id,
            byok: step.byok,
            agentName: step.agent_name,
            fallbackUsed: step.fallback_used,
            errorType: step.error_type,
            callPurpose: step.call_purpose,
            credits: step.credits,
          };
          if (step.span_id)
            call.spanSource = {
              traceId: 'trace',
              spanId: step.span_id,
              parentSpanId: step.parent_span_id,
              requestModel: step.model,
              start: step.started_ms ?? 0,
              end: step.ended_ms ?? 0,
              usage: step.input_tokens !== undefined,
              output: step.output_text !== undefined,
              error: false,
              llm: true,
              ancestors: [],
            };
          interaction.recordCall(call);
        } else if (step.op === 'record_tool_call') {
          const calls: ToolCall[] = step.calls.map((c) => ({
            id: c.id,
            name: c.name,
            agentName: c.agent_name,
            ...(c.result === undefined ? {} : { result: c.result }),
            ...(c.error === undefined ? {} : { error: c.error }),
            ...(c.error_type === undefined ? {} : { errorType: c.error_type }),
            ...(c.duration_ms === undefined ? {} : { durationMs: c.duration_ms }),
            ...(c.local_id === undefined ? {} : { localId: c.local_id }),
          }));
          interaction.recordToolCall(calls.length, calls);
        } else if (step.op === 'record_tool_result')
          interaction.recordToolResult(step.id, {
            ...(step.result === undefined ? {} : { result: step.result }),
            ...(step.error === undefined ? {} : { error: step.error }),
            ...(step.error_type === undefined ? {} : { errorType: step.error_type }),
            ...(step.duration_ms === undefined ? {} : { durationMs: step.duration_ms }),
          });
        else if (step.op === 'on_event') hooks.push({ event: step.event, steps: step.steps });
        else if (step.op === 'on_redact') redactors.push({ text: step.text, steps: step.steps });
        else if (step.op === 'pause') {
          const snapshot = interaction.pause();
          if (step.refused) {
            expect(snapshot).toBeUndefined();
            expect(interaction.paused).toBe(false);
          }
          if (step.json && snapshot) {
            const stored = JSON.parse(JSON.stringify(snapshot)) as PausedInteraction;
            if (step.snapshot_match)
              expectKeys(stored as unknown as Record<string, unknown>, step.snapshot_match);
            if (step.pending_call_match) {
              expect(stored.pending_calls).toHaveLength(1);
              expectKeys(stored.pending_calls![0], step.pending_call_match);
            }
            if (step.pending_call_overrides || step.pending_call_omit) {
              expect(stored.pending_calls).toHaveLength(1);
              const pending = stored.pending_calls![0]!;
              Object.assign(pending, step.pending_call_overrides);
              for (const key of step.pending_call_omit ?? []) Reflect.deleteProperty(pending, key);
            }
            for (const key of step.snapshot_omit ?? []) Reflect.deleteProperty(stored, key);
            interaction = startInteraction({
              resume: stored,
              ...(step.resume_context ? { context: step.resume_context } : {}),
              ...(step.resume_capture_content === undefined
                ? {}
                : { captureContent: step.resume_capture_content }),
              ...cookies,
            });
          }
        } else if (step.op === 'resume') interaction.resume();
        else interaction.end(step.status ? { status: step.status } : {});
      }
    };
    run(steps);
    const segments = analytics.named('ai_response_received').map((e) => e.properties);
    expect(segments).toHaveLength(expected.segments.length);
    expected.segments.forEach((want, n) => expect(segments[n]).toMatchObject(want));
    const callEvents = analytics.named('ai_llm_response_received');
    expect(callEvents.map((e) => e.properties.input_tokens)).toEqual(expected.call_events);
    const contexts = analytics.named('ai_response_received').map((e) => e.context);
    expected.segment_contexts?.forEach((want, n) => expectKeys(contexts[n], want));
    expected.call_event_contexts?.forEach((want, n) => expectKeys(callEvents[n]?.context, want));
    expected.call_event_properties?.forEach((want, n) =>
      expectKeys(callEvents[n]?.properties, want),
    );
    expect(errors).toEqual(expected.errors ?? []);
    if (expected.error_reasons) expect(errorReasons).toEqual(expected.error_reasons);
    if (expected.call_credits) {
      expect(
        analytics.named('ai_llm_response_received').map((e) => e.properties.credits ?? null),
      ).toEqual(expected.call_credits);
      if (expected.call_credits.includes(null))
        for (const segment of segments) expect(segment.total_credits).toBeUndefined();
    }
    const tools = analytics.events.filter(
      (m) => m.event !== undefined && !m.event.startsWith('ai_'),
    );
    expect(
      tools.map((m) => ({
        event: m.event,
        tool_call_id: m.properties?.tool_call_id ?? null,
        tool_status: m.properties?.tool_status ?? null,
      })),
    ).toEqual(expected.tool_events);
  },
);
