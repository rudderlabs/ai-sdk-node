import { schemaErrors, spanSchemaErrors, type TrackedEvent } from '@internal/testkit';
import { afterEach, expect, vi } from 'vitest';
import { interactionOwners, state } from '../src/core/state.ts';
import {
  clearPrices,
  configure,
  type ConfigureOptions,
  type ErrorInfo,
  type TrackMessage,
  VERSION,
} from '../src/index.ts';

/** A message as this package emits it: properties and context are always set. */
export type Emitted = TrackMessage & Required<Pick<TrackMessage, 'properties' | 'context'>>;

/** In-memory RudderStack client. Every client created by `setup()` is schema-checked after each test. */
export class FakeAnalytics {
  readonly events: Emitted[] = [];

  track(message: TrackMessage): void {
    this.events.push(message as Emitted);
  }

  invalid(): Array<[Emitted, string[]]> {
    return this.events
      .map((e): [Emitted, string[]] => [
        e,
        // Tracing can share the configured client: span events follow their own schema.
        e.event === 'ai_otel_span' ? spanSchemaErrors(e) : schemaErrors(e as TrackedEvent, VERSION),
      ])
      .filter(([, errors]) => errors.length > 0);
  }

  /** `context.wrapperLibrary.integration` of each event, in order. */
  integrations(): unknown[] {
    return this.events.map(
      (e) => (e.context.wrapperLibrary as Record<string, unknown>).integration,
    );
  }

  names(): string[] {
    return this.events.map((e) => e.event);
  }

  named(name: string): Emitted[] {
    return this.events.filter((e) => e.event === name);
  }

  one(name: string): Emitted {
    const found = this.named(name);
    expect(found, `expected exactly one ${name}, got ${JSON.stringify(this.names())}`).toHaveLength(
      1,
    );
    return found[0]!;
  }

  /** Properties of the single `ai_response_received`. */
  response(): Record<string, unknown> {
    return this.one('ai_response_received').properties;
  }
}

/** Refuses events past `maxInternalQueueSize` without a signal, as the real client's `enqueue` does; nothing drains. */
export class BoundedAnalytics extends FakeAnalytics {
  readonly queue: unknown[] = [];
  // Without it the SDK reports a client older than 3.0.15.
  readonly queueBytes = 0;

  constructor(readonly maxInternalQueueSize: number) {
    super();
  }

  override track(message: TrackMessage): void {
    if (this.queue.length >= this.maxInternalQueueSize) return;
    this.queue.push(message);
    super.track(message);
  }
}

/** Lifts onError's once-a-minute limit: each report moves the clock past it. Call `vi.useRealTimers()` after. */
export function unlimitedErrors(): {
  reports: Array<{ error: unknown; info: ErrorInfo }>;
  onError: (error: unknown, info: ErrorInfo) => void;
} {
  vi.useFakeTimers({ toFake: ['Date'] });
  const reports: Array<{ error: unknown; info: ErrorInfo }> = [];
  return {
    reports,
    onError: (error, info) => {
      reports.push({ error, info });
      vi.setSystemTime(Date.now() + 61_000);
    },
  };
}

const checked: FakeAnalytics[] = [];

afterEach(() => {
  const bad = checked.splice(0).flatMap((a) => a.invalid());
  expect(bad, 'every emitted event must conform to the spec').toEqual([]);
});

/** Fresh global config with an in-memory client. Pass `{ global: false }` to test adapter-level setup. */
export function setup({
  global = true,
  ...options
}: ConfigureOptions & { global?: boolean } = {}): FakeAnalytics {
  const analytics = new FakeAnalytics();
  clearPrices();
  state.shuttingDown = false;
  interactionOwners.reset();
  configure({
    analytics: global ? analytics : null,
    captureContent: false,
    emitLlmCalls: false,
    emitSpans: false,
    emitTaskStarted: false,
    toolBreakdown: false,
    identityFromCookies: true,
    redact: true,
    eventRules: null,
    classifier: null,
    evaluator: null,
    credits: null,
    serverFeedback: true,
    azureDeploymentModels: {},
    onError: null,
    sampleRates: null,
    // Tests flush explicitly; an exit flush would only delay the worker.
    flushOnExit: false,
    ...options,
  });
  checked.push(analytics);
  return analytics;
}

/** A client with a full-queue refusal, schema-checked too, without touching global config. */
export function boundedClient(capacity: number): BoundedAnalytics {
  const analytics = new BoundedAnalytics(capacity);
  checked.push(analytics);
  return analytics;
}

/** A client that is schema-checked too, without touching global config. */
export function checkedClient(): FakeAnalytics {
  const analytics = new FakeAnalytics();
  checked.push(analytics);
  return analytics;
}

/** Captures console.warn output while `fn` runs. */
export async function captureWarnings(fn: () => unknown): Promise<string[]> {
  const warnings: string[] = [];
  const original = console.warn;
  console.warn = (...args: unknown[]) => warnings.push(args.map(String).join(' '));
  try {
    await fn();
  } finally {
    console.warn = original;
  }
  return warnings;
}

export const errorReports = () => {
  const calls: ErrorInfo[] = [];
  return { calls, onError: (_e: unknown, info: ErrorInfo) => calls.push(info) };
};

export const unhandledRejectionListener = (unhandled: unknown[]) => {
  return (reason: unknown): void => {
    unhandled.push(reason);
  };
};

export const sdkFault = () => {
  throw new Error('sdk bug');
};
