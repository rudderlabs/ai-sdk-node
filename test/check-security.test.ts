import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, join, resolve } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import fixture from './fixtures/security-audit.json' with { type: 'json' };

// The script stays JavaScript, outside the TypeScript project, like the other scripts/*.mjs.
const { filterAudit } = await import(
  new URL('../scripts/check-security.mjs', import.meta.url).href
);
const skipMessage =
  'GHSA-fc5q-39xc-vjpf was skipped: no patched picomatch exists (advisory range <=4.0.7).';
const mastraChain = ['@mastra/core', '@mastra/observability', 'picomatch'];
const extraAdvisory = {
  title: 'Another vulnerability',
  url: 'https://github.com/advisories/GHSA-test-test-test',
  severity: 'high',
  range: '<=4.0.7',
};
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
  it("passes today's audit output and reports the skip once", () => {
    expect(filterAudit(fixture)).toEqual({ findings: [], messages: [skipMessage] });
    const result = runSecurity(JSON.stringify(fixture));
    expect(result.status).toBe(0);
    expect(result.stdout).toBe(`${skipMessage}\n`);
    expect(result.stderr).toBe('');
  });

  it('fails when the picomatch advisory range changes to <4.0.8', () => {
    const audit = structuredClone(fixture);
    audit.vulnerabilities.picomatch.via[0]!.range = '<4.0.8';
    expect(filterAudit(audit)).toMatchObject({
      findings: mastraChain.map((name) => ({ package: name, severity: 'high' })),
      messages: [],
    });
    const result = runSecurity(JSON.stringify(audit));
    expect(result.status).toBe(1);
    expect(result.stdout).toBe('');
    for (const name of mastraChain) {
      expect(result.stderr).toContain(
        `${name} (high): ${audit.vulnerabilities.picomatch.via[0]!.url}`,
      );
    }
    expect(result.stderr).toContain(audit.vulnerabilities.picomatch.via[0]!.title);
  });

  it('fails for an extra high advisory on another package', () => {
    const audit = {
      ...fixture,
      vulnerabilities: {
        ...fixture.vulnerabilities,
        other: { severity: 'high', via: [extraAdvisory] },
      },
    };
    expect(filterAudit(audit)).toEqual({
      findings: [{ package: 'other', severity: 'high', advisories: [extraAdvisory] }],
      messages: [skipMessage],
    });
    const result = runSecurity(JSON.stringify(audit));
    expect(result.status).toBe(1);
    expect(result.stderr).toContain(`other (high): ${extraAdvisory.url} — ${extraAdvisory.title}`);
  });

  it('fails for an extra high advisory on picomatch itself', () => {
    const audit = structuredClone(fixture);
    audit.vulnerabilities.picomatch.via.push(extraAdvisory);
    expect(filterAudit(audit)).toEqual({
      findings: mastraChain.map((name) => ({
        package: name,
        severity: 'high',
        advisories: [extraAdvisory],
      })),
      messages: [skipMessage],
    });
    expect(runSecurity(JSON.stringify(audit)).status).toBe(1);
  });

  it('passes moderate-only findings', () => {
    const vulnerabilities = Object.fromEntries(
      Object.entries(fixture.vulnerabilities).filter(([, entry]) => entry.severity === 'moderate'),
    );
    const audit = { ...fixture, vulnerabilities };
    expect(filterAudit(audit)).toEqual({ findings: [], messages: [] });
    expect(runSecurity(JSON.stringify(audit)).status).toBe(0);
  });

  it('fails for a critical finding', () => {
    const advisory = { ...extraAdvisory, severity: 'critical' };
    const audit = {
      ...fixture,
      vulnerabilities: {
        ...fixture.vulnerabilities,
        other: { severity: 'critical', via: [advisory] },
      },
    };
    expect(filterAudit(audit)).toEqual({
      findings: [{ package: 'other', severity: 'critical', advisories: [advisory] }],
      messages: [skipMessage],
    });
    expect(runSecurity(JSON.stringify(audit)).status).toBe(1);
  });

  it('follows cycles without losing a remaining advisory', () => {
    const audit = {
      ...fixture,
      vulnerabilities: {
        ...fixture.vulnerabilities,
        first: { severity: 'high', via: ['second'] },
        second: { severity: 'high', via: ['first', extraAdvisory] },
      },
    };
    expect(filterAudit(audit)).toEqual({
      findings: ['first', 'second'].map((name) => ({
        package: name,
        severity: 'high',
        advisories: [extraAdvisory],
      })),
      messages: [skipMessage],
    });
  });

  it('does not skip a URL that merely contains the advisory ID', () => {
    const audit = structuredClone(fixture);
    audit.vulnerabilities.picomatch.via[0]!.url += '-other';
    expect(filterAudit(audit)).toMatchObject({
      findings: mastraChain.map((name) => ({ package: name })),
      messages: [],
    });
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
