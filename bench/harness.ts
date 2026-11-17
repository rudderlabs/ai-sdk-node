// A small benchmark runner: baseline and SDK batches run interleaved, so drift on a shared runner
// hits both. Per-op wall time comes from individual samples (p50, p99), CPU time from
// process.cpuUsage() per batch. Node.js has no per-op allocation counter, so allocation pressure is
// reported as extra GC runs per 10k ops and heap still in use per op after a full GC (--expose-gc).

import { appendFileSync, mkdirSync, writeFileSync } from 'node:fs';
import { cpus } from 'node:os';
import { dirname } from 'node:path';
import { performance, PerformanceObserver } from 'node:perf_hooks';

export interface Scenario {
  id: string;
  /** What the scenario does, for the report. */
  what: string;
  /** The same work without the SDK; absent when the SDK call is the whole operation. */
  baseline?: () => Promise<unknown>;
  sdk: () => Promise<unknown>;
  /** Divides the overhead into a per-unit figure (stream chunks), reported beside the total. */
  units?: { name: string; count: number };
  /** Ops per batch relative to BENCH_OPS, for slow scenarios. */
  scale?: number;
}

interface Side {
  p50: number;
  p99: number;
  cpu: number;
  gcPer10k: number;
}

export interface Result {
  id: string;
  what: string;
  baselineP50Us: number | null;
  sdkP50Us: number;
  sdkP99Us: number;
  overheadP50Us: number;
  overheadCpuUs: number;
  perUnit: { name: string; overheadUs: number } | null;
  extraGcPer10k: number;
  retainedBytesPerOp: number | null;
}

const OPS = Number(process.env.BENCH_OPS ?? 1000);
const BATCHES = Number(process.env.BENCH_BATCHES ?? 10);
const gc = (globalThis as { gc?: () => void }).gc;

const median = (xs: number[]): number => quantile(xs, 0.5);
function quantile(xs: number[], q: number): number {
  const s = [...xs].sort((a, b) => a - b);
  return s[Math.min(s.length - 1, Math.floor(q * s.length))] ?? 0;
}

const settle = (): Promise<void> => new Promise((resolve) => setTimeout(resolve, 20));

async function batch(fn: () => Promise<unknown>, ops: number, samples: number[]): Promise<Window> {
  // Start each batch with an empty young generation, so one side's garbage is not collected in
  // the other side's batch.
  gc?.();
  const cpu0 = process.cpuUsage();
  const from = performance.now();
  for (let i = 0; i < ops; i++) {
    const start = performance.now();
    await fn();
    samples.push((performance.now() - start) * 1000);
  }
  const cpu = process.cpuUsage(cpu0);
  return { from, to: performance.now(), cpu: (cpu.user + cpu.system) / ops };
}

interface Window {
  from: number;
  to: number;
  cpu: number;
}

/** GC runs per 10k ops inside `windows`. GC entries arrive late, so they are matched by start time. */
function gcPer10k(gcStarts: number[], windows: Window[], ops: number): number {
  const runs = gcStarts.filter((t) => windows.some((w) => t >= w.from && t <= w.to)).length;
  return (runs / (ops * windows.length)) * 10_000;
}

/**
 * Heap still in use per op after a full GC, from a second round of ops, so one-time costs (JIT,
 * caches) are left out. Settling first lets WeakRef targets and queued work go.
 */
async function retained(fn: () => Promise<unknown>, ops: number): Promise<number | null> {
  if (!gc) return null;
  const heap = async (): Promise<number> => {
    await settle();
    gc();
    return process.memoryUsage().heapUsed;
  };
  for (let i = 0; i < ops; i++) await fn();
  const before = await heap();
  for (let i = 0; i < ops; i++) await fn();
  return Math.max(0, ((await heap()) - before) / ops);
}

export async function run(scenario: Scenario): Promise<Result> {
  const ops = Math.max(10, Math.round(OPS * (scenario.scale ?? 1)));
  const samples = { baseline: [] as number[], sdk: [] as number[] };
  const windows = { baseline: [] as Window[], sdk: [] as Window[] };
  const gcStarts: number[] = [];
  const observer = new PerformanceObserver((list) => {
    for (const entry of list.getEntries()) gcStarts.push(entry.startTime);
  });
  observer.observe({ entryTypes: ['gc'] });
  for (let i = 0; i < ops; i++) {
    await scenario.baseline?.();
    await scenario.sdk();
  }
  for (let b = 0; b < BATCHES; b++) {
    if (scenario.baseline)
      windows.baseline.push(await batch(scenario.baseline, ops, samples.baseline));
    windows.sdk.push(await batch(scenario.sdk, ops, samples.sdk));
  }
  await settle();
  observer.disconnect();
  const side = (k: 'baseline' | 'sdk'): Side => ({
    p50: median(samples[k]),
    p99: quantile(samples[k], 0.99),
    cpu: median(windows[k].map((w) => w.cpu)),
    gcPer10k: gcPer10k(gcStarts, windows[k], ops),
  });
  const base = scenario.baseline ? side('baseline') : undefined;
  const sdk = side('sdk');
  const overhead = sdk.p50 - (base?.p50 ?? 0);
  const kept = await retained(scenario.sdk, ops);
  return {
    id: scenario.id,
    what: scenario.what,
    baselineP50Us: base ? round(base.p50) : null,
    sdkP50Us: round(sdk.p50),
    sdkP99Us: round(sdk.p99),
    overheadP50Us: round(overhead),
    overheadCpuUs: round(sdk.cpu - (base?.cpu ?? 0)),
    perUnit: scenario.units
      ? { name: scenario.units.name, overheadUs: round(overhead / scenario.units.count, 3) }
      : null,
    extraGcPer10k: round(sdk.gcPer10k - (base?.gcPer10k ?? 0), 1),
    retainedBytesPerOp: kept === null ? null : Math.round(kept),
  };
}

const round = (n: number, digits = 1): number => Number(n.toFixed(digits));

/** Writes the results as JSON (BENCH_OUT) and a Markdown table to stdout and the job summary. */
export function report(results: Result[]): string {
  const out = process.env.BENCH_OUT ?? 'bench/results/node.json';
  const platform = `${process.platform}-${process.arch}`;
  const cpu = `${cpus()[0]?.model.trim() ?? 'unknown CPU'} × ${String(cpus().length)}`;
  mkdirSync(dirname(out), { recursive: true });
  writeFileSync(
    out,
    `${JSON.stringify({ runtime: `node ${process.version}`, platform, cpu, results }, null, 2)}\n`,
  );
  const rows = results.map((r) =>
    [
      r.id,
      r.baselineP50Us ?? '–',
      r.sdkP50Us,
      r.sdkP99Us,
      r.overheadP50Us,
      r.overheadCpuUs,
      r.perUnit ? `${String(r.perUnit.overheadUs)} per ${r.perUnit.name}` : '–',
      r.extraGcPer10k,
      r.retainedBytesPerOp ?? '–',
    ].join(' | '),
  );
  const table = [
    `### Node.js SDK overhead (${process.version}, ${platform}, ${cpu})`,
    '',
    '| Scenario | Baseline p50 µs | With SDK p50 µs | With SDK p99 µs | Overhead p50 µs | Overhead CPU µs | Per unit µs | Extra GC per 10k ops | Retained B/op |',
    '| --- | --- | --- | --- | --- | --- | --- | --- | --- |',
    ...rows.map((r) => `| ${r} |`),
    '',
  ].join('\n');
  if (process.env.GITHUB_STEP_SUMMARY)
    appendFileSync(process.env.GITHUB_STEP_SUMMARY, `${table}\n`);
  return table;
}
