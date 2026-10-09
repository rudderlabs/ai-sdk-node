import { schemaErrors, type TrackedEvent } from '@internal/testkit';
import { afterEach, expect } from 'vitest';
import { configure, type ConfigureOptions, type TrackMessage, VERSION } from '../src/index.ts';

/** In-memory RudderStack client. Every client created by `setup()` is schema-checked after each test. */
export class FakeAnalytics {
  readonly events: TrackMessage[] = [];

  track(message: TrackMessage): void {
    this.events.push(message);
  }

  invalid(): Array<[TrackMessage, string[]]> {
    return this.events
      .map((e): [TrackMessage, string[]] => [e, schemaErrors(e as TrackedEvent, VERSION)])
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

  named(name: string): TrackMessage[] {
    return this.events.filter((e) => e.event === name);
  }

  one(name: string): TrackMessage {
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
  configure({
    analytics: global ? analytics : null,
    captureContent: false,
    emitLlmCalls: false,
    prices: {},
    ...options,
  });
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
