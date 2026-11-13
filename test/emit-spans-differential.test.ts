import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync, symlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { expect, it } from 'vitest';

it('D25 spans-off product event bytes match origin/main across the provider matrix', () => {
  const baseline = mkdtempSync(join(tmpdir(), 'sdk-6799-main-'));
  const root = mkdtempSync(join(tmpdir(), 'sdk-6799-current-'));
  symlinkSync(resolve('node_modules'), join(root, 'node_modules'), 'dir');
  const runner = resolve('test/fixtures/spans-off-matrix.mjs');
  try {
    const archive = execFileSync('git', ['archive', 'origin/main'], {
      maxBuffer: 32 * 1024 * 1024,
    });
    execFileSync('tar', ['-x', '-C', baseline], { input: archive });
    symlinkSync(resolve('node_modules'), join(baseline, 'node_modules'), 'dir');
    const build = resolve('node_modules/.bin/tsdown');
    execFileSync(build, [], { cwd: baseline, stdio: 'pipe' });
    execFileSync(build, ['--out-dir', join(root, 'dist')], { stdio: 'pipe' });
    const run = (cwd: string): Record<string, string> =>
      JSON.parse(
        execFileSync(process.execPath, [runner, cwd], {
          encoding: 'utf8',
          maxBuffer: 16 * 1024 * 1024,
        }),
      );
    const expected = run(baseline);
    const actual = run(root);
    expect(Object.keys(actual)).toHaveLength(324);
    expect(Object.keys(actual)).toEqual(Object.keys(expected));
    for (const [scenario, bytes] of Object.entries(expected))
      expect(actual[scenario], scenario).toBe(bytes);
  } finally {
    rmSync(baseline, { recursive: true, force: true });
    rmSync(root, { recursive: true, force: true });
  }
}, 120_000);
