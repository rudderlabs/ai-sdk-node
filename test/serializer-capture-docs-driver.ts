import { expect } from 'vitest';
import { readFileSync, readdirSync } from 'node:fs';
import type { SerializerCase } from './serializer-capture-driver.ts';

const contracts: Record<string, RegExp[]> = {
  serializer: [/toJSON(?:\(key\))?/],
  failure_null_no_field_walk: [/JSON `null`/, /fields are never walked/, /throwing getter/],
  raw_bytes_and_serializer_text: [
    /Raw bytes.*stripped/i,
    /serializer returns.*text|text.*serializer returns/,
  ],
  per_report_counter: [
    /once per value.*report/,
    /later report.*serialized again|reported again later.*serialized again/,
  ],
  post_write_mcp: [
    /MCP results.*after.*(?:successful write|written)/,
    /failed write.*no result content/,
  ],
  base_callback_inputs: [/Callbacks, rules.*classification.*(?:original|same values)/],
  known_counter_limits: [
    /serializers.*calls itself.*outside the SDK.*count/,
    /Go by-value.*(?:occurrence|semantics)/,
  ],
  no_stale_field_walk_claim: [/fields are never walked/],
};

export function documentationFixture(c: SerializerCase, cases: SerializerCase[]): void {
  const patterns: RegExp[] =
    c.setup.claims_by_sdk?.node?.map((claim: string) => new RegExp(claim)) ??
    contracts[c.setup.contract];
  if (!patterns) throw Error(`Unknown documentation contract ${c.setup.contract}`);
  const documents = new Map<string, string>();
  const read = (name: string): void => {
    const url = new URL(`../${name}`, import.meta.url);
    // Validate the advertised paths, including directories and stale locations. Read first and
    // list on EISDIR, so no check-then-use gap exists between a stat and the read.
    try {
      documents.set(name, readFileSync(url, 'utf8'));
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EISDIR') throw error;
      for (const entry of readdirSync(url)) read(`${name.replace(/\/$/, '')}/${entry}`);
    }
  };
  for (const name of [
    ...(c.setup.documents_by_sdk?.node ?? c.setup.documents),
    ...(c.setup.stale_locations ?? []),
  ])
    read(name);
  const text = [...documents.values()].join('\n').replace(/\s+/g, ' ');
  // The shared contract requires claims somewhere in the declared document set.
  const missing = patterns.filter((pattern) => !pattern.test(text)).length;
  expect(missing, `${c.id}: missing ${c.setup.contract}`).toBe(c.expect.missing_required_contracts);
  let stale = 0;
  for (const [name, text] of documents) {
    const claims = text
      .split(/\n\s*\n/)
      .filter((line) => /serializer|toJSON|captured content/i.test(line));
    for (const line of claims) {
      if (/Reject claims|must not claim|never|not dispatch/i.test(line)) continue;
      if (/(?:toJSON|serializer).*fails.*(?:fall back|fallback).*field/i.test(line)) stale++;
      expect(line, `${name}: stale serializer claim`).not.toMatch(
        /(?:spans.on.*field.walk|interaction.wide.*once.only cache|pre.write MCP capture)/i,
      );
    }
  }
  expect(stale).toBe(c.expect.stale_claim_count);
  const unbacked = (c.setup.case_ids_by_sdk?.node ?? c.setup.case_ids).filter((id: string) => {
    const backing = cases.find((test) => test.id === id);
    return (
      !backing ||
      backing.setup.scenario === 'documentation_contract' ||
      !backing.expect ||
      !backing.applies_to.includes('node')
    );
  }).length;
  expect(unbacked, `${c.id}: missing executable backing case`).toBe(
    c.expect.unbacked_behavior_lines,
  );
}
