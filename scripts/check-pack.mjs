// Checks what `npm pack` would publish: every entry point's ESM, CJS and type files,
// the spec schemas and the docs, and nothing else (no sources, tests or examples).
// Then checks that only the tracing entries load OpenTelemetry: their built import graphs, and
// the packed tarball installed without any optional peer; and that the cookie decoder loads only
// when cookies are read, and that the `rudderstack-ai` bin checks a capture with its bundled schemas.
// Run after `npm run build`.
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';

const [{ files }] = JSON.parse(
  execFileSync('npm', ['pack', '--dry-run', '--json', '--ignore-scripts'], { encoding: 'utf8' }),
);
const paths = files.map((f) => f.path).sort();

const tracingEntries = ['tracing', 'tracing-vercel-ai-sdk'];
const entries = [
  'index',
  'openai',
  'openai-agents',
  'anthropic',
  'vercel-ai-sdk',
  'langchain',
  'claude-agent-sdk',
  'mcp',
  'middleware',
  'testing',
];
const required = [
  'package.json',
  'README.md',
  'LICENSE.md',
  'spec/ai-events-v0.3.schema.json',
  'spec/ai-otel-span-v0.1.schema.json',
  'spec/ai-client-events-v0.2.schema.json',
  'dist/cli.mjs',
  ...[...entries, ...tracingEntries].flatMap((e) => [
    `dist/${e}.mjs`,
    `dist/${e}.cjs`,
    `dist/${e}.d.mts`,
    `dist/${e}.d.cts`,
  ]),
];
const allowed = [
  /^dist\/[\w.-]+\.(mjs|cjs|d\.mts|d\.cts|map)$/,
  /^spec\/[\w.-]+\.json$/,
  /^(package\.json|README\.md|LICENSE\.md|CHANGELOG\.md)$/,
];

const missing = required.filter((p) => !paths.includes(p));
const unexpected = paths.filter((p) => !allowed.some((re) => re.test(p)));
if (missing.length || unexpected.length) {
  console.error(
    `npm pack contents are wrong.\nmissing: ${missing.join(', ') || '-'}\nunexpected: ${unexpected.join(', ') || '-'}`,
  );
  process.exit(1);
}
console.log(`npm pack contents OK (${paths.length} files)`);

// 1. No non-tracing entry reaches OpenTelemetry through its built import graph (shared chunks included).
const TRACING_ONLY = /^(@opentelemetry\/|@ai-sdk\/otel$)/;
const IMPORT = /(?:\bfrom\s*|\bimport\s*\(?\s*|\brequire\s*\(\s*)["']([^"']+)["']/g;
function bareImports(file, seen = new Set()) {
  if (seen.has(file)) return [];
  seen.add(file);
  const found = [];
  for (const [, spec] of readFileSync(file, 'utf8').matchAll(IMPORT)) {
    if (spec.startsWith('.')) found.push(...bareImports(resolve(dirname(file), spec), seen));
    else found.push(spec);
  }
  return found;
}
const leaks = entries.flatMap((e) =>
  ['mjs', 'cjs'].flatMap((ext) =>
    bareImports(resolve(`dist/${e}.${ext}`))
      .filter((spec) => TRACING_ONLY.test(spec))
      .map((spec) => `dist/${e}.${ext} -> ${spec}`),
  ),
);
const tracingReachesOtel = tracingEntries.every((e) =>
  bareImports(resolve(`dist/${e}.mjs`)).some((spec) => TRACING_ONLY.test(spec)),
);
if (leaks.length || !tracingReachesOtel) {
  console.error(`OpenTelemetry outside the tracing entries:\n${leaks.join('\n') || '-'}`);
  if (!tracingReachesOtel)
    console.error('the import scan found no OpenTelemetry in the tracing entries');
  process.exit(1);
}
console.log('no OpenTelemetry import outside the tracing entries');

// 2. The packed package, installed with no optional peer, loads every entry that needs none,
// and the tracing entry fails only for want of OpenTelemetry.
const dir = mkdtempSync(join(tmpdir(), 'rudderstack-ai-smoke-'));
try {
  execFileSync('npm', ['pack', '--ignore-scripts', '--pack-destination', dir], { stdio: 'ignore' });
  const tarball = readdirSync(dir).find((f) => f.endsWith('.tgz'));
  writeFileSync(join(dir, 'package.json'), '{"name":"smoke","private":true,"type":"module"}');
  execFileSync('npm', ['install', '--ignore-scripts', '--no-audit', '--no-fund', `./${tarball}`], {
    cwd: dir,
    stdio: 'ignore',
  });
  const smoke = `
    import { createRequire } from 'node:module';
    const require = createRequire(import.meta.url);
    for (const entry of ['@rudderstack/ai', '@rudderstack/ai/openai', '@rudderstack/ai/anthropic', '@rudderstack/ai/vercel-ai-sdk', '@rudderstack/ai/mcp', '@rudderstack/ai/middleware', '@rudderstack/ai/testing']) {
      await import(entry);
      require(entry);
    }
    const cookiesLoaded = () => Object.keys(require.cache).some((p) => p.includes('analytics-js-cookies'));
    if (cookiesLoaded()) throw new Error('@rudderstack/analytics-js-cookies loaded without reading cookies');
    for (const { startInteraction } of [await import('@rudderstack/ai'), require('@rudderstack/ai')]) {
      const { anonymousId } = startInteraction({ cookies: 'rl_anonymous_id=RS_ENC_v3_ImFub24i', emitPrompt: false });
      if (anonymousId !== 'anon') throw new Error('cookie identity not read: ' + anonymousId);
    }
    if (!cookiesLoaded()) throw new Error('@rudderstack/analytics-js-cookies not loaded on the cookie path');
    try {
      await import('@rudderstack/ai/tracing');
      throw new Error('@rudderstack/ai/tracing loaded without OpenTelemetry installed');
    } catch (err) {
      if (err.code !== 'ERR_MODULE_NOT_FOUND' || !String(err.message).includes('@opentelemetry/')) throw err;
    }
  `;
  execFileSync(process.execPath, ['--input-type=module', '-e', smoke], {
    cwd: dir,
    stdio: 'inherit',
  });
  console.log('entries without OpenTelemetry installed: OK; cookie decoder loaded only on use');

  // 3. The installed bin finds its bundled schemas: a known-good capture passes.
  const report = execFileSync(
    join(dir, 'node_modules', '.bin', 'rudderstack-ai'),
    ['check', resolve('spec/fixtures/migration-check/pass.jsonl')],
    { cwd: dir, encoding: 'utf8' },
  );
  if (!report.endsWith('RESULT: PASS\n'))
    throw new Error(`rudderstack-ai check failed:\n${report}`);
  console.log('rudderstack-ai bin: OK');
} finally {
  rmSync(dir, { recursive: true, force: true });
}
