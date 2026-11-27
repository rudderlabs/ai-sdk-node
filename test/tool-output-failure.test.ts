import { readFileSync } from 'node:fs';
import { describe, expect, it, vi } from 'vitest';
import { aiInteraction, startInteraction, type PausedInteraction } from '../src/index.ts';
import { toolResultOutcome } from '../src/core/tool-rules.ts';
import { RudderStackCallbackHandler } from '../src/langchain/index.ts';
import { setup } from './helpers.ts';

const fixture = JSON.parse(
  readFileSync(new URL('../spec/fixtures/tool-output-failure-v0.1.json', import.meta.url), 'utf8'),
) as {
  cases: Array<{
    name: string;
    output: unknown;
    framework_failure?: boolean;
    expected: { error: boolean; error_type?: string };
  }>;
};

describe('shared tool output failure fixture', () => {
  it.each(fixture.cases)('$name: shared helper', ({ output, expected, framework_failure }) => {
    const outcome = {
      result: output,
      error: framework_failure === true,
      errorType: undefined,
      durationMs: 12,
    };
    const classified = toolResultOutcome(outcome);
    expect(classified.error).toBe(expected.error);
    expect(classified.errorType).toBe(expected.error_type);
    expect(classified.result).toBe(output);
    expect(classified.durationMs).toBe(12);
    if (!expected.error) expect(classified).toBe(outcome);
  });

  it.each(fixture.cases)(
    '$name: decoded helper result',
    ({ output, expected, framework_failure }) => {
      const parse = vi.spyOn(JSON, 'parse');
      try {
        const classified = toolResultOutcome(
          { result: output, error: framework_failure === true, errorType: undefined },
          { parseResult: true },
        );
        expect(classified.error).toBe(expected.error);
        expect(classified.errorType).toBe(expected.error_type);
        expect(parse.mock.calls.length).toBe(typeof output === 'string' ? 1 : 0);
      } finally {
        parse.mockRestore();
      }
    },
  );

  it.each(fixture.cases)(
    '$name: LangChain result and ToolMessage',
    async ({ output, expected, framework_failure }) => {
      for (const wrapped of [false, true]) {
        // A bare tool result carries no failure flag.
        if (framework_failure && !wrapped) continue;
        const seen: unknown[] = [];
        const analytics = setup({
          toolBreakdown: true,
          eventRules: {
            tools: {
              lookup: {
                event: 'lookup_done',
                properties: (_args, result) => {
                  seen.push(result);
                  return {};
                },
              },
            },
          },
        });
        await aiInteraction({ userId: 'u' }, () => {
          const handler = new RudderStackCallbackHandler();
          handler.handleToolStart(
            { lc: 1, type: 'not_implemented', id: ['lookup'], name: 'lookup' },
            '{}',
            'run-1',
            undefined,
            undefined,
            undefined,
            'lookup',
          );
          handler.handleToolEnd(
            wrapped
              ? {
                  tool_call_id: 'call-1',
                  status: framework_failure ? 'error' : 'success',
                  content: output,
                }
              : output,
            'run-1',
          );
        });
        const event = analytics.one('lookup_done').properties;
        expect(event.tool_status).toBe(expected.error ? 'error' : 'success');
        expect(event.error_type).toBe(expected.error_type);
        expect(analytics.response().tool_call_count).toBe(1);
        expect(analytics.response().tool_breakdown).toEqual([
          expect.objectContaining({
            tool_name: 'lookup',
            call_count: 1,
            error_count: expected.error ? 1 : 0,
            ...(expected.error ? { error_types: { api_error: 1 } } : {}),
          }),
        ]);
        let value = output;
        if (typeof value === 'string') {
          try {
            value = JSON.parse(value) as unknown;
          } catch {
            /* unchanged */
          }
        }
        expect(seen).toEqual([value]);
      }
    },
  );

  it('keeps existing framework failures and their category', () => {
    for (const errorType of ['denied', 'timeout', undefined]) {
      const outcome = { error: true, errorType, result: { successful: false } };
      expect(toolResultOutcome(outcome)).toBe(outcome);
    }
  });

  it.each([false, true])(
    'preserves vendor event category across pause (JSON restore: %s)',
    (restore) => {
      const analytics = setup({
        toolBreakdown: true,
        eventRules: { tools: { lookup: 'lookup_done' } },
      });
      let interaction = startInteraction({ userId: 'u' });
      const track = analytics.track.bind(analytics);
      analytics.track = (message) => {
        track(message);
        if (message.properties?.response_status === 'paused')
          interaction.recordToolCall(1, [
            toolResultOutcome({
              id: 'late-tool',
              name: 'lookup',
              result: { successful: false, error: 'raw-error' },
              error: false,
            }),
          ]);
      };
      const snapshot = interaction.pause();
      expect(JSON.stringify(snapshot)).not.toContain('raw-error');
      expect(snapshot?.pending_tools?.[0]?.rule_outcome).toMatchObject({ error_type: 'api_error' });
      if (restore)
        interaction = startInteraction({
          resume: JSON.parse(JSON.stringify(snapshot)) as PausedInteraction,
        });
      interaction.end();
      expect(analytics.one('lookup_done').properties).toMatchObject({
        tool_status: 'error',
        error_type: 'api_error',
      });
    },
  );

  // A pause freezes a successful result's rule outcome; a vendor failure merged after resume
  // still reports its category, while the frozen callback properties stay as they were.
  it.each([
    ['wrapper', false],
    ['wrapper', true],
    ['span', false],
    ['span', true],
  ] as const)(
    'keeps a failure merged after a frozen success (%s, JSON restore: %s)',
    (source, restore) => {
      const seen: unknown[] = [];
      const analytics = setup({
        toolBreakdown: true,
        eventRules: {
          tools: {
            lookup: {
              event: 'lookup_done',
              properties: (_args, result) => {
                seen.push(result);
                return {};
              },
            },
          },
        },
      });
      let interaction = startInteraction({ userId: 'u' });
      const track = analytics.track.bind(analytics);
      analytics.track = (message) => {
        track(message);
        if (message.properties?.response_status === 'paused')
          interaction.recordToolCall(1, [
            toolResultOutcome({
              id: 'call-1',
              name: 'lookup',
              result: { successful: true },
              error: false,
            }),
          ]);
      };
      const snapshot = interaction.pause();
      expect(snapshot?.pending_tools?.[0]?.rule_outcome).toBeDefined();
      if (restore)
        interaction = startInteraction({
          resume: JSON.parse(JSON.stringify(snapshot)) as PausedInteraction,
        });
      else interaction.resume();
      const failure = toolResultOutcome({ result: { successful: false }, error: false });
      if (source === 'wrapper') interaction.recordToolResult('call-1', failure);
      else
        interaction.recordToolCall(1, [{ ...failure, id: 'call-1', name: 'lookup', span: true }]);
      interaction.end();
      expect(analytics.one('lookup_done').properties).toMatchObject({
        tool_status: 'error',
        error_type: 'api_error',
      });
      expect(seen).toEqual([{ successful: true }]);
      expect(analytics.named('ai_response_received').at(-1)?.properties.tool_breakdown).toEqual([
        expect.objectContaining({ tool_name: 'lookup', error_types: { api_error: 1 } }),
      ]);
    },
  );

  it('keeps a failure that lands while paused across a second snapshot', () => {
    const analytics = setup({
      toolBreakdown: true,
      eventRules: { tools: { lookup: 'lookup_done' } },
    });
    let interaction = startInteraction({ userId: 'u' });
    const track = analytics.track.bind(analytics);
    let reenter = (): void => {
      interaction.recordToolCall(1, [
        toolResultOutcome({
          id: 'call-1',
          name: 'lookup',
          result: { successful: true },
          error: false,
        }),
      ]);
    };
    analytics.track = (message) => {
      track(message);
      if (message.properties?.response_status === 'paused') reenter();
    };
    expect(interaction.pause()).toBeDefined();
    reenter = () => {};
    interaction.recordToolResult(
      'call-1',
      toolResultOutcome({ result: { successful: false }, error: false }),
    );
    const snapshot = interaction.pause();
    expect(snapshot?.pending_tools?.[0]?.rule_outcome).toMatchObject({ error_type: 'api_error' });
    interaction = startInteraction({
      resume: JSON.parse(JSON.stringify(snapshot)) as PausedInteraction,
    });
    interaction.end();
    expect(analytics.one('lookup_done').properties).toMatchObject({
      tool_status: 'error',
      error_type: 'api_error',
    });
  });

  it('ignores class instances and inherited flags; accepts null-prototype objects', () => {
    class Result {
      successful = false;
    }
    expect(toolResultOutcome({ result: new Result(), error: false }).error).toBe(false);
    expect(
      toolResultOutcome({ result: Object.create({ successful: false }) as unknown, error: false })
        .error,
    ).toBe(false);
    expect(
      toolResultOutcome({
        result: Object.assign(Object.create(null) as object, { successful: false }),
        error: false,
      }).error,
    ).toBe(true);
  });

  it.each([true, false])(
    'caps only its own parse; decoded results keep their full shape (successful: %s)',
    (successful) => {
      const output = JSON.stringify({ successful, data: 'x'.repeat(10_000_000) });
      const outcome = { result: output, error: false };
      const parse = vi.spyOn(JSON, 'parse');
      try {
        expect(toolResultOutcome(outcome) === outcome).toBe(true);
        expect(parse.mock.calls.length).toBe(0);
        // Wrappers that decode results for callbacks did so before the rule; the rule reads that value.
        const decoded = toolResultOutcome(outcome, { parseResult: true });
        expect(parse.mock.calls.length).toBe(1);
        expect(decoded.result).toEqual({ successful, data: 'x'.repeat(10_000_000) });
        expect(decoded.error).toBe(!successful);
      } finally {
        parse.mockRestore();
      }
    },
  );

  it.each([65536, 65537])('bounds parsing by original string length (%s)', (length) => {
    const output = '{"successful":false}'.padStart(length);
    const outcome = { result: output, error: false };
    const parse = vi.spyOn(JSON, 'parse');
    try {
      expect(toolResultOutcome(outcome).error).toBe(length === 65536);
      expect(parse).toHaveBeenCalledTimes(length === 65536 ? 1 : 0);
    } finally {
      parse.mockRestore();
    }
  });

  it('bounds astral characters as two UTF-16 units, like Python', () => {
    const prefix = '{"successful":false,"data":"';
    const fits = `${prefix}${'\u{1F600}'.repeat((65536 - prefix.length - 2) / 2)}"}`;
    const over = `${prefix}${'\u{1F600}'.repeat(40000)}"}`;
    expect(toolResultOutcome({ result: fits, error: false }).error).toBe(true);
    expect(toolResultOutcome({ result: over, error: false }).error).toBe(false);
  });

  it('passes oversized LangChain output to callbacks decoded, as before the rule', async () => {
    const output = JSON.stringify({ successful: false, data: 'x'.repeat(65536) });
    let seen: unknown;
    const analytics = setup({
      captureContent: false,
      toolBreakdown: true,
      eventRules: {
        tools: {
          lookup: {
            event: 'lookup_done',
            properties: (_args, result) => {
              seen = result;
              return {};
            },
          },
        },
      },
    });
    await aiInteraction({ userId: 'u' }, () => {
      const handler = new RudderStackCallbackHandler();
      handler.handleToolStart(
        { lc: 1, type: 'not_implemented', id: ['lookup'], name: 'lookup' },
        '{}',
        'run-1',
      );
      const parse = vi.spyOn(JSON, 'parse');
      try {
        handler.handleToolEnd(output, 'run-1');
        // The output is decoded once (emit's context snapshot parses its own JSON).
        expect(parse.mock.calls.filter(([text]) => text === output)).toHaveLength(1);
      } finally {
        parse.mockRestore();
      }
    });
    expect(seen).toEqual(JSON.parse(output));
    expect(analytics.one('lookup_done').properties.tool_status).toBe('error');
    expect(analytics.response().tool_breakdown).toEqual([
      expect.objectContaining({ call_count: 1, error_count: 1, error_types: { api_error: 1 } }),
    ]);
  });

  it('does not parse strings without the object prefix and convention key', () => {
    const parse = vi.spyOn(JSON, 'parse');
    try {
      for (const output of [
        'x'.repeat(1_000_000),
        '[{"successful":false}]',
        '{"data":"' + 'x'.repeat(1_000_000) + '"}',
      ])
        expect(toolResultOutcome({ result: output, error: false }).error).toBe(false);
      expect(parse).not.toHaveBeenCalled();
    } finally {
      parse.mockRestore();
    }
  });
});
