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

const { peerDependencies, devDependencies } = JSON.parse(
  readFileSync(new URL('../package.json', import.meta.url), 'utf8'),
);
const EXACT = /^\d+\.\d+\.\d+(?:[-+][0-9A-Za-z.-]+)?$/;

// Caps for latest mode where the newest release breaks the rest of the latest set; drop once upstream
// catches up. @opentelemetry/api 1.10.0 is outside the `<1.10.0` peer of @opentelemetry/sdk-trace-* 2.12.0,
// and npm loops on that ERESOLVE until CI times out.
const LATEST_CAP = { '@opentelemetry/api': '<1.10.0' };

// Newer releases of these test-only adapters need a newer @langchain/core than its peer floor.
const LOWEST_DEV = {
  '@langchain/anthropic': '1.3.19',
  '@langchain/openai': '1.2.10',
  '@langchain/langgraph': '1.2.3',
  '@langchain/langgraph-checkpoint': '1.0.1',
};

// Older majors of a peer are tested through `<name>-v<major>` npm aliases in devDependencies
// (`ai-v5`: `npm:ai@5.0.269`); the peer itself then covers only the newest major of its range.
const aliased = new Map();
for (const [alias, spec] of Object.entries(devDependencies)) {
  const name = /^npm:(.+)@\d/.exec(spec)?.[1];
  const major = /-v(\d+)$/.exec(alias)?.[1];
  if (!name || !major) continue;
  aliased.set(name, [...(aliased.get(name) ?? []), Number(major)]);
}

const specs = Object.entries(peerDependencies).flatMap(([name, range]) => {
  if (EXACT.test(range)) return [`${name}@${range}`];
  const majors = aliased.get(name) ?? [];
  const old = majors.map(
    (m) => `${name}-v${m}@npm:${name}@${mode === 'latest' ? '^' : ''}${m}.0.0`,
  );
  if (mode === 'latest')
    return [...old, `${name}@${range}${LATEST_CAP[name] ? ` ${LATEST_CAP[name]}` : ''}`];
  const lowest = majors.length
    ? `${Math.max(...majors) + 1}.0.0`
    : /^(?:>=|\^)\s*(\S+)/.exec(range)?.[1];
  if (!lowest)
    throw new Error(
      `${name}: range "${range}" must be exact or start with ">=<version>" or "^<version>"`,
    );
  return [...old, `${name}@${lowest}`];
});
if (mode === 'lowest')
  specs.push(...Object.entries(LOWEST_DEV).map(([name, version]) => `${name}@${version}`));

console.log(`installing ${mode} peers: ${specs.join(' ')}`);
// Pinned development adapters can require newer peers than this library's minimums.
// Allow those conflicts while still installing tooling peers (e.g. Vitest's Vite).
// --legacy-peer-deps ignores all peers and prunes tooling installed by npm ci.
execFileSync('npm', ['install', '--no-save', '--ignore-scripts', '--force', ...specs], {
  stdio: 'inherit',
});
