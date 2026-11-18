/* eslint-disable @typescript-eslint/no-explicit-any -- deliberate fixture faults */
import { expect, it, vi } from 'vitest';
import * as sdk from '../src/index.ts';
import { runSerializerCase, serializerFixture } from './serializer-capture-driver.ts';
import { documentationFixture } from './serializer-capture-docs-driver.ts';
it('L3 rejects JSON restoration that emits nothing', async () => {
  const c = serializerFixture.cases.find((c) => c.id === 'L3-pause-json-restore')!;
  const original = sdk.startInteraction;
  let restores = 0;
  const spy = vi
    .spyOn(sdk, 'startInteraction')
    .mockImplementation((opts: any) =>
      opts?.resume
        ? (restores++, { ended: true, recordToolResult() {}, end() {} } as any)
        : original(opts),
    );
  try {
    await expect(runSerializerCase(c)).rejects.toThrow();
    expect(restores).toBe(1);
  } finally {
    spy.mockRestore();
  }
});
it('D1 rejects nonexistent advertised documentation paths', () => {
  const c = serializerFixture.cases.find((c) => c.id === 'D1-no-stale-field-walk-claim')!;
  expect(() =>
    documentationFixture(
      {
        ...c,
        setup: {
          ...c.setup,
          documents: ['MISSING-DOCUMENT.md'],
          stale_locations: ['MISSING-DOCUMENT.md'],
        },
      },
      serializerFixture.cases,
    ),
  ).toThrow();
});
import * as capture from '../src/core/capture-value.ts';
import * as errors from '../src/core/errors.ts';
import { Interaction } from '../src/core/interaction.ts';
import * as fs from 'node:fs';
vi.mock('node:fs', { spy: true });

const sample = [
  'P1-request-message-spans-true',
  'S1-json-key-field',
  'N1-provider-call-spans-true',
  'M2-mutate-between-reports-spans-true',
  'I1-anthropic-sync',
];
it.each(sample)('fixture rejects removed serializer behavior: %s', async (id) => {
  const c = serializerFixture.cases.find((c) => c.id === id)!;
  const spy = vi.spyOn(capture, 'captureValue').mockImplementation(() => null);
  try {
    await expect(runSerializerCase(c)).rejects.toThrow();
  } finally {
    spy.mockRestore();
  }
});
it('B2 rejects changing decoded callback numbers to strings', async () => {
  const c = serializerFixture.cases.find((c) => c.id === 'B2-callback-map-when')!;
  const original = sdk.configure;
  const spy = vi.spyOn(sdk, 'configure').mockImplementation((options: any) => {
    const rule = options.eventRules?.tools?.lookup;
    if (rule) {
      for (const key of ['when', 'properties']) {
        const callback = rule[key];
        if (callback)
          rule[key] = (args: any, result: any) =>
            callback({ ...args, quantity: String(args.quantity) }, result);
      }
    }
    return original(options);
  });
  try {
    await expect(runSerializerCase(c)).rejects.toThrow();
  } finally {
    spy.mockRestore();
  }
});
it('C2 rejects removed native error classification', async () => {
  const c = serializerFixture.cases.find((c) => c.id === 'C2-prototype-timeout')!;
  const spy = vi.spyOn(errors, 'errorTypeForError').mockReturnValue('api_error');
  try {
    await expect(runSerializerCase(c)).rejects.toThrow();
  } finally {
    spy.mockRestore();
  }
});
it('H3 rejects retained app receivers', async () => {
  const c = serializerFixture.cases.find((c) => c.id === 'H3-receiver-weak-refs-spans-false')!;
  const retained: unknown[] = [];
  const original = Interaction.prototype.recordCall;
  const spy = vi.spyOn(Interaction.prototype, 'recordCall').mockImplementation(function (
    this: Interaction,
    call,
  ) {
    retained.push(call);
    return original.call(this, call);
  });
  try {
    await expect(runSerializerCase(c)).rejects.toThrow();
  } finally {
    spy.mockRestore();
    retained.length = 0;
  }
});
it('D1 rejects a removed documentation claim', () => {
  const c = serializerFixture.cases.find((c) => c.id === 'D1-serializer')!;
  const spy = vi.spyOn(fs, 'readFileSync').mockReturnValue('');
  try {
    expect(() => documentationFixture(c, serializerFixture.cases)).toThrow();
  } finally {
    spy.mockRestore();
  }
});

import * as openai from '../src/openai/index.ts';
it.each(['sync', 'async'])('provider fixture fake returns the declared mode: %s', async (mode) => {
  const original = openai.wrapOpenAI;
  const observed: boolean[] = [];
  const spy = vi.spyOn(openai, 'wrapOpenAI').mockImplementation((client: any, options: any) => {
    const create = client.chat.completions.create;
    client.chat.completions.create = (params: unknown) => {
      const result = create(params);
      observed.push(result instanceof Promise);
      return result;
    };
    return original(client, options);
  });
  try {
    const cases = serializerFixture.cases.filter(
      (c) =>
        c.applies_to.includes('node') &&
        c.setup.scenario === 'capture_site' &&
        ['provider_request_message', 'provider_response_message'].includes(c.setup.site) &&
        c.setup.mode === mode,
    );
    expect(cases.length).toBeGreaterThan(0);
    for (const c of cases) await runSerializerCase(c);
    expect(observed.length).toBe(cases.length);
    expect(observed.every((promised) => promised === (mode === 'async'))).toBe(true);
  } finally {
    spy.mockRestore();
  }
});

it('H1 rejects an SDK reference while the app keeps every receiver alive', async () => {
  const c = serializerFixture.cases.find((c) => c.id === 'H1-arguments-pointer-spans-false')!;
  const original = sdk.Interaction.prototype.recordCall;
  const spy = vi.spyOn(sdk.Interaction.prototype, 'recordCall').mockImplementation(function (
    this: sdk.Interaction,
    call,
  ) {
    Object.defineProperty(this, 'retained_for_negative_control', {
      value: call.outputToolCalls?.[0]?.arguments,
      configurable: true,
    });
    return original.call(this, call);
  });
  try {
    await expect(runSerializerCase(c)).rejects.toThrow('SDK roots must not retain caller buffers');
  } finally {
    spy.mockRestore();
  }
});
