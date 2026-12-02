import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, join, resolve } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import reviewCases from './fixtures/security-audit-cases.json' with { type: 'json' };
import tarFixture from './fixtures/security-audit-tar.json' with { type: 'json' };
import fixture from './fixtures/security-audit.json' with { type: 'json' };

// The script stays JavaScript, outside the TypeScript project, like the other scripts/*.mjs.
const { filterAudit } = await import(
  new URL('../scripts/check-security.mjs', import.meta.url).href
);
const skipMessage =
  'GHSA-fc5q-39xc-vjpf was skipped: no patched picomatch exists (advisory range <=4.0.7).';
// Report parsing retains counts and advisory fields.
interface Advisory {
  name: string;
  title: string;
  url: string;
  severity: string;
  range: string;
}
interface AuditReport {
  auditReportVersion: number;
  vulnerabilities: Record<string, { severity: string; via: (string | Advisory)[] }>;
  metadata: { vulnerabilities: Record<string, number> };
}
const cases: Record<string, AuditReport> = reviewCases;
const blockingNames = (audit: AuditReport) =>
  Object.entries(audit.vulnerabilities)
    .filter(([, entry]) => ['high', 'critical'].includes(entry.severity))
    .map(([name]) => name);
const directories: string[] = [];
afterEach(() => {
  for (const directory of directories.splice(0))
    rmSync(directory, { recursive: true, force: true });
});

function runSecurity(stdout: string, status = 1) {
  const directory = mkdtempSync(join(tmpdir(), 'check-security-'));
  directories.push(directory);
  // Exercise the real main guard and npm arguments without contacting the registry.
  writeFileSync(
    join(directory, 'npm'),
    `#!/usr/bin/env node
if (JSON.stringify(process.argv.slice(2)) !== '${JSON.stringify(['audit', '--omit=dev', '--workspaces=false', '--json'])}') process.exit(2);
process.stdout.write(${JSON.stringify(stdout)});
process.exit(${status});
`,
    { mode: 0o755 },
  );
  return spawnSync(process.execPath, [resolve('scripts/check-security.mjs')], {
    encoding: 'utf8',
    env: { ...process.env, PATH: `${directory}${delimiter}${process.env.PATH ?? ''}` },
  });
}

describe('security audit filter', () => {
  it('passes the saved live audit output and reports the skip once', () => {
    expect(filterAudit(fixture)).toEqual({ findings: [], messages: [skipMessage] });
    const result = runSecurity(JSON.stringify(fixture));
    expect(result.status).toBe(0);
    expect(result.stdout).toBe(`${skipMessage}\n`);
    expect(result.stderr).toBe('');
  });

  it.each([
    ['a null advisory', { severity: 'moderate', via: [null] }],
    ['a missing via', { severity: 'moderate' }],
    ['a string via', { severity: 'moderate', via: 'hono' }],
    ['a null entry', null],
  ])('fails closed on a moderate entry with %s', (_label, entry) => {
    const audit = structuredClone(fixture) as AuditReport;
    (audit.vulnerabilities as Record<string, unknown>).broken = entry;
    expect(() => filterAudit(audit)).toThrow('invalid entry for broken');
    expect(runSecurity(JSON.stringify(audit)).status).toBe(1);
  });

  it.each(Object.keys(cases))('handles repro case %s', (name) => {
    const audit = cases[name]!;
    const result = runSecurity(JSON.stringify(audit));
    if (name === 'metadata-only-high') {
      expect(() => filterAudit(audit)).toThrow('metadata high/critical count');
      expect(result.status).toBe(1);
      expect(result.stderr).toContain('Security audit failed:');
      expect(result.stdout).toBe('');
      return;
    }
    const cleared = ['skip-only', 'mixed-chain', 'skip-and-moderate-high-entry'].includes(name);
    const expectedNames = blockingNames(audit).filter(
      (packageName) => !(cleared && packageName === 'picomatch'),
    );
    const { findings, messages } = filterAudit(audit);
    expect(findings.map((finding: { package: string }) => finding.package)).toEqual(expectedNames);
    expect(messages).toEqual(cleared ? [skipMessage] : []);
    expect(result.status).toBe(expectedNames.length ? 1 : 0);
    expect(result.stdout).toBe(cleared ? `${skipMessage}\n` : '');
    for (const finding of findings) {
      expect(result.stderr).toContain(`${finding.package} (${finding.severity}):`);
      for (const advisory of finding.advisories) {
        expect(result.stderr).toContain(`${advisory.url} — ${advisory.title}`);
      }
      if (!finding.advisories.length) expect(result.stderr).toContain('unresolved advisory chain');
    }
    if (!expectedNames.length) expect(result.stderr).toBe('');
  });

  it.each(['foreign', 'prefix', 'query', 'fragment', 'suffix', 'trailing'])(
    'rejects the url-%s variant even with the correct name and range',
    (variant) => {
      const audit = structuredClone(cases['skip-only']!);
      const advisory = audit.vulnerabilities.picomatch!.via[0] as Advisory;
      const urlVariant = cases[`url-${variant}`]!.vulnerabilities.other!.via[0] as Advisory;
      advisory.url = urlVariant.url;
      expect(filterAudit(audit)).toEqual({
        findings: [{ package: 'picomatch', severity: 'high', advisories: [advisory] }],
        messages: [],
      });
      expect(runSecurity(JSON.stringify(audit)).status).toBe(1);
    },
  );

  it('fails for an advisory name mismatch', () => {
    const audit = structuredClone(cases['skip-only']!);
    const advisory = audit.vulnerabilities.picomatch!.via[0] as Advisory;
    advisory.name = 'other';
    expect(filterAudit(audit)).toEqual({
      findings: [{ package: 'picomatch', severity: 'high', advisories: [advisory] }],
      messages: [],
    });
    expect(runSecurity(JSON.stringify(audit)).status).toBe(1);
  });

  it('clears a critical entry only for the exact skipped advisory', () => {
    const audit = structuredClone(cases['skip-only']!);
    audit.vulnerabilities.picomatch!.severity = 'critical';
    audit.metadata.vulnerabilities.high = 0;
    audit.metadata.vulnerabilities.critical = 1;
    expect(filterAudit(audit)).toEqual({ findings: [], messages: [skipMessage] });
    expect(runSecurity(JSON.stringify(audit)).status).toBe(0);
  });

  it('prints no skip line when the exact advisory occurs only in a moderate entry', () => {
    const audit = structuredClone(cases['skip-only']!);
    audit.vulnerabilities.picomatch!.severity = 'moderate';
    audit.metadata.vulnerabilities.high = 0;
    audit.metadata.vulnerabilities.moderate = 1;
    expect(filterAudit(audit)).toEqual({ findings: [], messages: [] });
    const result = runSecurity(JSON.stringify(audit));
    expect(result.status).toBe(0);
    expect(result.stdout).toBe('');
  });

  it('retains both skipped and moderate advisories on an uncleared entry', () => {
    const audit = cases['skip-and-moderate-high-entry']!;
    const { findings } = filterAudit(audit);
    expect(findings).toEqual([
      {
        package: 'other',
        severity: 'high',
        advisories: [audit.vulnerabilities.picomatch!.via[0], audit.vulnerabilities.other!.via[1]],
      },
    ]);
  });

  it.each([
    ['missing metadata', undefined],
    ['missing counts', {}],
    ['missing high', { vulnerabilities: { ...fixture.metadata.vulnerabilities, high: undefined } }],
    ['non-numeric high', { vulnerabilities: { ...fixture.metadata.vulnerabilities, high: '3' } }],
    [
      'non-numeric moderate',
      { vulnerabilities: { ...fixture.metadata.vulnerabilities, moderate: null } },
    ],
    [
      'non-finite critical',
      { vulnerabilities: { ...fixture.metadata.vulnerabilities, critical: Infinity } },
    ],
    ['negative count', { vulnerabilities: { ...fixture.metadata.vulnerabilities, high: -1 } }],
    ['fractional count', { vulnerabilities: { ...fixture.metadata.vulnerabilities, high: 0.5 } }],
    ['metadata mismatch', { vulnerabilities: { ...fixture.metadata.vulnerabilities, high: 0 } }],
  ])('fails closed for %s', (_name, metadata) => {
    const audit = { ...fixture, metadata };
    expect(() => filterAudit(audit)).toThrow();
    const result = runSecurity(JSON.stringify(audit));
    expect(result.status).toBe(1);
    expect(result.stderr).toContain('Security audit failed:');
    expect(result.stdout).toBe('');
  });

  it.each([
    ['no JSON', '', 1],
    ['network error JSON', JSON.stringify({ error: { code: 'ENOTFOUND' } }), 1],
    ['missing report', '{}', 0],
    ['npm execution error with a report', JSON.stringify(fixture), 2],
  ])('fails when npm audit returns %s', (_name, stdout, status) => {
    const result = runSecurity(stdout, status);
    expect(result.status).toBe(1);
    expect(result.stderr).toContain('Security audit failed:');
    expect(result.stdout).toBe('');
  });
});

describe('tar skip', () => {
  const tarMessage =
    '18 tar advisories were skipped: @openai/agents-core pins tar 7.5.22 and no release patches it.';
  interface Lock {
    packages: Record<string, { version?: string; dependencies?: Record<string, string> }>;
  }
  type TarAudit = AuditReport & {
    vulnerabilities: Record<string, { effects: string[]; nodes: string[]; isDirect: boolean }>;
  };
  const pinnedLock = (): Lock => ({
    packages: {
      'node_modules/tar': { version: '7.5.22' },
      'node_modules/@openai/agents-core': { version: '0.22.0', dependencies: { tar: '7.5.22' } },
    },
  });
  const tarAudit = () => structuredClone(tarFixture) as TarAudit;
  const tarVia = (audit: TarAudit) => audit.vulnerabilities.tar!.via as Advisory[];

  it('clears the saved live tar chain while agents-core pins tar 7.5.22', () => {
    expect(filterAudit(tarAudit(), pinnedLock())).toEqual({ findings: [], messages: [tarMessage] });
    // The script reads the repository lockfile, which must still pin tar 7.5.22 for the skip to hold.
    const result = runSecurity(JSON.stringify(tarFixture));
    expect(result.status).toBe(0);
    expect(result.stdout).toBe(`${tarMessage}\n`);
    expect(result.stderr).toBe('');
  });

  it('counts only the tar advisories the audit reported', () => {
    const audit = tarAudit();
    audit.vulnerabilities.tar!.via = tarVia(audit).slice(0, 2);
    expect(filterAudit(audit, pinnedLock()).messages).toEqual([
      '2 tar advisories were skipped: @openai/agents-core pins tar 7.5.22 and no release patches it.',
    ]);
  });

  it.each<[string, (audit: TarAudit, lock: Lock) => Lock | undefined]>([
    ['no lockfile', () => undefined],
    [
      'another lockfile entry depending on tar',
      // npm leaves a dependent out of `effects` when its range admits a fixed tar.
      (_audit, lock) => {
        lock.packages['node_modules/other'] = { version: '1.0.0', dependencies: { tar: '>=7' } };
        return lock;
      },
    ],
    [
      'a root dependency on @openai/agents-core',
      (_audit, lock) => {
        lock.packages[''] = { dependencies: { '@openai/agents-core': '0.22.0' } };
        return lock;
      },
    ],
    [
      'a changed agents-core pin',
      (_audit, lock) => {
        lock.packages['node_modules/@openai/agents-core']!.dependencies!.tar = '7.5.23';
        return lock;
      },
    ],
    [
      'a different installed tar',
      (_audit, lock) => {
        lock.packages['node_modules/tar']!.version = '7.5.23';
        return lock;
      },
    ],
    [
      'a tar missing from the lockfile',
      (_audit, lock) => {
        delete lock.packages['node_modules/tar'];
        return lock;
      },
    ],
    [
      'another package depending on tar',
      (audit, lock) => {
        audit.vulnerabilities.tar!.effects.push('other');
        return lock;
      },
    ],
    [
      'a direct dependency on tar',
      (audit, lock) => {
        audit.vulnerabilities.tar!.isDirect = true;
        return lock;
      },
    ],
    [
      'a second tar node at another version',
      (audit, lock) => {
        audit.vulnerabilities.tar!.nodes.push('node_modules/other/node_modules/tar');
        lock.packages['node_modules/other/node_modules/tar'] = { version: '7.4.3' };
        return lock;
      },
    ],
    [
      'an unknown tar advisory',
      (audit, lock) => {
        tarVia(audit).push({
          ...tarVia(audit)[0]!,
          url: 'https://github.com/advisories/GHSA-0000-0000-0000',
        });
        return lock;
      },
    ],
    [
      'an unknown tar advisory without a range',
      (audit, lock) => {
        const { range: _range, ...advisory } = tarVia(audit)[0]!;
        tarVia(audit).push({
          ...advisory,
          url: 'https://github.com/advisories/GHSA-0000-0000-0000',
        } as Advisory);
        return lock;
      },
    ],
    [
      'a changed advisory range',
      (audit, lock) => {
        tarVia(audit)[0]!.range = '<8.0.1';
        return lock;
      },
    ],
    [
      'an advisory for another package',
      (audit, lock) => {
        tarVia(audit)[0]!.name = 'other';
        return lock;
      },
    ],
  ])('reports the whole tar chain with %s', (_label, change) => {
    const audit = tarAudit();
    const lock = change(audit, pinnedLock());
    const { findings, messages } = filterAudit(audit, lock);
    expect(findings.map((finding: { package: string }) => finding.package)).toEqual(
      blockingNames(audit),
    );
    expect(messages).toEqual([]);
  });
});
