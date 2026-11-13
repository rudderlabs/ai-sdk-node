// Record the spans-off product event bytes at before-end and flush checkpoints from an explicitly chosen baseline:
//   git fetch origin main
//   node scripts/generate-spans-off-fixture.mjs origin/main
// Uses the installed, pinned dependencies and the current matrix runner. No network access.
import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const ref = process.argv[2];
if (!ref || process.argv.length !== 3) {
  console.error('usage: node scripts/generate-spans-off-fixture.mjs <git-ref>');
  process.exit(1);
}

const root = fileURLToPath(new URL('../', import.meta.url));
const commit = execFileSync(
  'git',
  ['rev-parse', '--verify', '--end-of-options', `${ref}^{commit}`],
  {
    cwd: root,
    encoding: 'utf8',
  },
).trim();
const baseline = mkdtempSync(join(tmpdir(), 'sdk-6799-baseline-'));
try {
  const archive = execFileSync('git', ['archive', commit], {
    cwd: root,
    maxBuffer: 32 * 1024 * 1024,
  });
  execFileSync('tar', ['-x', '-C', baseline], { input: archive });
  symlinkSync(join(root, 'node_modules'), join(baseline, 'node_modules'), 'dir');
  execFileSync(join(root, 'node_modules/.bin/tsdown'), [], { cwd: baseline, stdio: 'pipe' });
  const events = JSON.parse(
    execFileSync(process.execPath, [join(root, 'test/fixtures/spans-off-matrix.mjs'), baseline], {
      encoding: 'utf8',
      maxBuffer: 16 * 1024 * 1024,
    }),
  );
  if (Object.keys(events).length !== 324) throw new Error('Expected 324 spans-off scenarios');
  for (const checkpoints of Object.values(events)) {
    if (Object.keys(checkpoints).join() !== 'beforeEnd,beforeFlush,afterFlush')
      throw new Error('Missing spans-off emission checkpoints');
  }
  writeFileSync(
    join(root, 'test/fixtures/spans-off-main.json'),
    `${JSON.stringify({ source: { ref, commit }, events }, null, 2)}\n`,
  );
  console.log(`Recorded 324 scenarios from ${ref} (${commit})`);
} finally {
  rmSync(baseline, { recursive: true, force: true });
}
