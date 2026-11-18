import { spawnSync } from 'node:child_process';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

// https://github.com/advisories/GHSA-fc5q-39xc-vjpf — remove once a patched picomatch exists.
const SKIP_ADVISORY = 'GHSA-fc5q-39xc-vjpf';
const SKIP_URL = `https://github.com/advisories/${SKIP_ADVISORY}`;
const SKIP_RANGE = '<=4.0.7';
const SKIP_MESSAGE = `${SKIP_ADVISORY} was skipped: no patched picomatch exists (advisory range ${SKIP_RANGE}).`;
const isBlocking = (severity) => severity === 'high' || severity === 'critical';

export function filterAudit(audit) {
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
  let skipped = false;
  const advisoriesFor = (name, seen = new Set()) => {
    if (seen.has(name)) return { clears: false, advisories: [] };
    const unresolved = { clears: false, advisories: [] };
    if (!Object.hasOwn(vulnerabilities, name)) return unresolved;
    const entry = vulnerabilities[name];
    if (!entry || !Array.isArray(entry.via) || !entry.via.length) return unresolved;
    const path = new Set(seen).add(name);
    const branches = entry.via.map((via) => {
      if (typeof via === 'string') return advisoriesFor(via, path);
      if (!via || typeof via.url !== 'string' || typeof via.severity !== 'string') {
        throw new Error(`npm audit returned an invalid advisory for ${name}`);
      }
      const clears = via.url === SKIP_URL && via.name === 'picomatch' && via.range === SKIP_RANGE;
      return { clears, advisories: [via] };
    });
    return {
      clears: branches.every((branch) => branch.clears),
      advisories: [...new Set(branches.flatMap((branch) => branch.advisories))],
    };
  };
  const findings = blockingEntries.flatMap(([name, entry]) => {
    const { clears, advisories } = advisoriesFor(name);
    if (clears) {
      skipped = true;
      return [];
    }
    return [{ package: name, severity: entry.severity, advisories }];
  });
  return { findings, messages: skipped ? [SKIP_MESSAGE] : [] };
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
    const { findings, messages } = filterAudit(audit);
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
