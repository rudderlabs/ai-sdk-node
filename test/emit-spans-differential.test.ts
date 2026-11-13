import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, symlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { expect, it } from 'vitest';

it('D25 spans-off product event bytes and emission checkpoints match recorded main across the provider matrix', () => {
  // Regenerate intentionally with: node scripts/generate-spans-off-fixture.mjs <git-ref>
  const { events: expected } = JSON.parse(
    readFileSync(new URL('./fixtures/spans-off-main.json', import.meta.url), 'utf8'),
  ) as { events: Record<string, Record<string, string>> };
  const root = mkdtempSync(join(tmpdir(), 'sdk-6799-current-'));
  const runner = resolve('test/fixtures/spans-off-matrix.mjs');
  try {
    symlinkSync(resolve('node_modules'), join(root, 'node_modules'), 'dir');
    const build = resolve('node_modules/.bin/tsdown');
    execFileSync(build, ['--out-dir', join(root, 'dist')], { stdio: 'pipe' });
    const actual = JSON.parse(
      execFileSync(process.execPath, [runner, root], {
        encoding: 'utf8',
        maxBuffer: 16 * 1024 * 1024,
      }),
    ) as Record<string, Record<string, string>>;
    expect(Object.keys(expected)).toHaveLength(324);
    expect(Object.keys(actual)).toHaveLength(324);
    expect(Object.keys(actual)).toEqual(Object.keys(expected));
    for (const [scenario, bytes] of Object.entries(expected))
      expect(actual[scenario], scenario).toEqual(bytes);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}, 120_000);
