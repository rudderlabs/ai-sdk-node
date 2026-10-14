// Installs the optional peer dependencies at the lowest or the latest version their
// declared range allows, so CI tests the whole supported range:
//   node scripts/install-peers.mjs lowest|latest
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';

const mode = process.argv[2];
if (mode !== 'lowest' && mode !== 'latest') {
  console.error('usage: node scripts/install-peers.mjs lowest|latest');
  process.exit(1);
}

const { peerDependencies } = JSON.parse(
  readFileSync(new URL('../package.json', import.meta.url), 'utf8'),
);
const EXACT = /^\d+\.\d+\.\d+(?:[-+][0-9A-Za-z.-]+)?$/;

const specs = Object.entries(peerDependencies).map(([name, range]) => {
  if (EXACT.test(range)) return `${name}@${range}`;
  if (mode === 'latest') return `${name}@${range}`;
  const lowest = /^(?:>=|\^)\s*(\S+)/.exec(range)?.[1];
  if (!lowest)
    throw new Error(
      `${name}: range "${range}" must be exact or start with ">=<version>" or "^<version>"`,
    );
  return `${name}@${lowest}`;
});

console.log(`installing ${mode} peers: ${specs.join(' ')}`);
execFileSync('npm', ['install', '--no-save', '--ignore-scripts', ...specs], { stdio: 'inherit' });
