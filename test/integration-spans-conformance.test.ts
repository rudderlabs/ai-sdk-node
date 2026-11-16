import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, symlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { expect, it } from 'vitest';
import { assertSpanEventsConform } from '@internal/testkit';
import fixture from '../spec/fixtures/integration-spans-v0.1.json' with { type: 'json' };

it('integration parent conformance and recorded origin/main spans-off bytes at emission checkpoints', () => {
  const root = mkdtempSync(join(tmpdir(), 'sdk-6799-integrations-'));
  const runner = resolve('test/fixtures/integration-spans-driver.mjs');
  try {
    symlinkSync(resolve('node_modules'), join(root, 'node_modules'), 'dir');
    execFileSync(resolve('node_modules/.bin/tsdown'), ['--out-dir', join(root, 'dist')], {
      stdio: 'pipe',
    });
    const run = (mode: string): unknown =>
      JSON.parse(
        execFileSync(process.execPath, [runner, root, mode], {
          encoding: 'utf8',
          maxBuffer: 16 * 1024 * 1024,
        }),
      );
    const golden = JSON.parse(
      readFileSync(new URL('./fixtures/integration-spans-off-main.json', import.meta.url), 'utf8'),
    ) as { events: unknown };
    expect(run('off')).toEqual(golden.events);
    const actual = run('on') as Record<
      string,
      { events: object[]; spans: Array<Record<string, unknown>> }
    >;
    for (const scenario of fixture.scenarios)
      for (const capture of [false, true]) {
        const result = actual[`${scenario.name}/capture=${capture}`]!;
        assertSpanEventsConform(result.events);
        expect(
          result.spans.map(({ private_content: _private, ...span }) => span),
          scenario.name,
        ).toEqual(scenario.expected_spans.map((span) => ({ ...span, source: 'integration' })));
        if (!capture) expect(result.spans.every((s) => s.private_content === false)).toBe(true);
        else expect(result.spans.some((s) => s.private_content === true)).toBe(true);
      }
    const swapped = run('on-swap') as typeof actual;
    const siblings = fixture.scenarios[0]!;
    expect(
      swapped[`${siblings.name}/capture=false`]!.spans.map(
        ({ private_content: _private, ...span }) => span,
      ),
    ).not.toEqual(siblings.expected_spans.map((span) => ({ ...span, source: 'integration' })));
    expect(Object.keys(actual)).toHaveLength(fixture.scenarios.length * 2);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}, 120_000);
