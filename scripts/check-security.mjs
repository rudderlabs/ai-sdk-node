import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

// https://github.com/advisories/GHSA-fc5q-39xc-vjpf — remove once a patched picomatch exists.
const SKIP_ADVISORY = 'GHSA-fc5q-39xc-vjpf';
const SKIP_URL = `https://github.com/advisories/${SKIP_ADVISORY}`;
const SKIP_RANGE = '<=4.0.7';
const SKIP_MESSAGE = `${SKIP_ADVISORY} was skipped: no patched picomatch exists (advisory range ${SKIP_RANGE}).`;

// tar reaches users only through the optional @openai/agents peer, whose agents-core pins it; nothing here controls it.
const TAR_PIN = '7.5.22';
const TAR_ADVISORIES = new Map(
  Object.entries({
    'GHSA-25mm-r35j-6hgm': '>=7.5.22 <8.0.0',
    'GHSA-mhqm-9wj8-w7r4': '<8.0.0',
    'GHSA-jmj2-9c5q-vw73': '>=7.5.5 <8.0.0',
    'GHSA-hqgx-p3r3-2cfg': '<8.0.0',
    'GHSA-gvrf-jx37-rjv5': '<8.0.0',
    'GHSA-6wwr-g865-f46r': '>=7.5.22 <8.0.0',
    'GHSA-4pf9-5fpx-xmr6': '>=7.5.5 <8.0.0',
    'GHSA-3wwj-8j6r-q339': '>=7.5.5 <8.0.0',
    'GHSA-98v3-7xjr-fg83': '>=7.5.22 <8.0.0',
    'GHSA-wpwg-r92p-fjjh': '<8.0.0',
    'GHSA-rgjp-p5j7-w36x': '>=7.5.0 <8.0.0',
    'GHSA-qv2w-fc3h-pm27': '<8.0.0',
    'GHSA-p96f-8xj2-g85p': '>=7.0.0 <8.0.0',
    'GHSA-mpg7-vg3p-wc3m': '<8.0.0',
    'GHSA-ffhw-4r4q-5cwv': '<8.0.0',
    'GHSA-7c32-79xj-j3jp': '<8.0.2',
    'GHSA-72fp-85cc-g945': '>=7.5.22 <8.0.0',
    'GHSA-ph3c-p786-j4rp': '>=7.0.0 <7.5.24',
    'GHSA-xm6h-2993-3ch9': '<8.0.0',
    'GHSA-9hmx-4f52-v64x': '<8.0.0',
  }).map(([id, range]) => [`https://github.com/advisories/${id}`, range]),
);
const tarMessage = (count) =>
  `${count} tar ${count === 1 ? 'advisory was' : 'advisories were'} skipped: @openai/agents-core pins tar ${TAR_PIN} and no release patches it.`;
const isBlocking = (severity) => severity === 'high' || severity === 'critical';

const CORE = 'node_modules/@openai/agents-core';
const dependencyNames = (entry) =>
  ['dependencies', 'optionalDependencies', 'peerDependencies'].flatMap((field) =>
    Object.keys(entry?.[field] ?? {}),
  );

// Holds only while every audited tar is TAR_PIN, agents-core is the only lockfile entry depending on it (npm's
// `effects` omits dependents whose range admits a fixed tar), the root depends on neither, and agents-core pins it.
function tarPinned(vulnerabilities, lock) {
  const packages = lock?.packages;
  if (!packages || typeof packages !== 'object') return false;
  const tar = vulnerabilities.tar;
  const core = vulnerabilities['@openai/agents-core'];
  const installedAt = (nodes, check) =>
    Array.isArray(nodes) && nodes.length > 0 && nodes.every((node) => check(packages[node]));
  const onlyCoreNeedsTar = Object.entries(packages).every(
    ([path, entry]) =>
      path === CORE || path.endsWith(`/${CORE}`) || !dependencyNames(entry).includes('tar'),
  );
  const rootNeedsNeither = !dependencyNames(packages['']).some(
    (name) => name === 'tar' || name === '@openai/agents-core',
  );
  return (
    onlyCoreNeedsTar &&
    rootNeedsNeither &&
    tar?.isDirect === false &&
    Array.isArray(tar.effects) &&
    tar.effects.length === 1 &&
    tar.effects[0] === '@openai/agents-core' &&
    installedAt(tar.nodes, (entry) => entry?.version === TAR_PIN) &&
    installedAt(core?.nodes, (entry) => entry?.dependencies?.tar === TAR_PIN)
  );
}

export function filterAudit(audit, lock) {
  if (audit?.error || audit?.auditReportVersion !== 2 || !audit.vulnerabilities) {
    throw new Error('npm audit did not return a valid vulnerability report');
  }
  const vulnerabilities = audit.vulnerabilities;
  if (typeof vulnerabilities !== 'object' || Array.isArray(vulnerabilities)) {
    throw new Error('npm audit returned invalid vulnerabilities');
  }
  const counts = audit.metadata?.vulnerabilities;
  if (
    !counts ||
    ['info', 'low', 'moderate', 'high', 'critical', 'total'].some(
      (severity) => !Number.isSafeInteger(counts[severity]) || counts[severity] < 0,
    )
  ) {
    throw new Error('npm audit returned invalid vulnerability metadata');
  }
  for (const [name, entry] of Object.entries(vulnerabilities)) {
    const validVia = (via) =>
      typeof via === 'string' ||
      (!!via && typeof via.url === 'string' && typeof via.severity === 'string');
    if (
      typeof entry?.severity !== 'string' ||
      !Array.isArray(entry.via) ||
      !entry.via.every(validVia)
    ) {
      throw new Error(`npm audit returned an invalid entry for ${name}`);
    }
  }
  const blockingEntries = Object.entries(vulnerabilities).filter(([, entry]) =>
    isBlocking(entry?.severity),
  );
  if (blockingEntries.length !== counts.high + counts.critical) {
    throw new Error(
      'npm audit vulnerability entries do not match the metadata high/critical count',
    );
  }
  const tarSkip = tarPinned(vulnerabilities, lock);
  const skipFor = (via) => {
    if (via.url === SKIP_URL && via.name === 'picomatch' && via.range === SKIP_RANGE) {
      return 'picomatch';
    }
    if (
      tarSkip &&
      via.name === 'tar' &&
      TAR_ADVISORIES.has(via.url) &&
      TAR_ADVISORIES.get(via.url) === via.range
    ) {
      return 'tar';
    }
    return undefined;
  };
  const used = { picomatch: new Set(), tar: new Set() };
  const advisoriesFor = (name, seen = new Set()) => {
    const unresolved = { clears: false, advisories: [], skips: [] };
    if (seen.has(name)) return unresolved;
    if (!Object.hasOwn(vulnerabilities, name)) return unresolved;
    const entry = vulnerabilities[name];
    if (!entry || !Array.isArray(entry.via) || !entry.via.length) return unresolved;
    const path = new Set(seen).add(name);
    const branches = entry.via.map((via) => {
      if (typeof via === 'string') return advisoriesFor(via, path);
      if (!via || typeof via.url !== 'string' || typeof via.severity !== 'string') {
        throw new Error(`npm audit returned an invalid advisory for ${name}`);
      }
      const skip = skipFor(via);
      return { clears: !!skip, advisories: [via], skips: skip ? [[skip, via.url]] : [] };
    });
    return {
      clears: branches.every((branch) => branch.clears),
      advisories: [...new Set(branches.flatMap((branch) => branch.advisories))],
      skips: branches.flatMap((branch) => branch.skips),
    };
  };
  const findings = blockingEntries.flatMap(([name, entry]) => {
    const { clears, advisories, skips } = advisoriesFor(name);
    if (clears) {
      for (const [kind, url] of skips) used[kind].add(url);
      return [];
    }
    return [{ package: name, severity: entry.severity, advisories }];
  });
  const messages = [];
  if (used.picomatch.size) messages.push(SKIP_MESSAGE);
  if (used.tar.size) messages.push(tarMessage(used.tar.size));
  return { findings, messages };
}

function main() {
  try {
    const result = spawnSync('npm', ['audit', '--omit=dev', '--workspaces=false', '--json'], {
      encoding: 'utf8',
    });
    if (result.error) throw result.error;
    const audit = JSON.parse(result.stdout);
    if (result.signal || ![0, 1].includes(result.status) || audit.error) {
      throw new Error(`npm audit failed: ${JSON.stringify(audit.error) || result.stderr}`);
    }
    const lock = JSON.parse(readFileSync(new URL('../package-lock.json', import.meta.url), 'utf8'));
    const { findings, messages } = filterAudit(audit, lock);
    for (const message of messages) console.log(message);
    for (const finding of findings) {
      if (!finding.advisories.length) {
        console.error(`${finding.package} (${finding.severity}): unresolved advisory chain`);
      }
      for (const advisory of finding.advisories) {
        console.error(
          `${finding.package} (${finding.severity}): ${advisory.url} — ${advisory.title}`,
        );
      }
    }
    process.exitCode = findings.length ? 1 : 0;
  } catch (error) {
    console.error('Security audit failed:', error.message);
    process.exitCode = 1;
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) main();
