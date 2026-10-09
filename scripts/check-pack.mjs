// Checks what `npm pack` would publish: every entry point's ESM, CJS and type files,
// the spec schema and the docs, and nothing else (no sources, tests or examples).
import { execFileSync } from 'node:child_process';

const [{ files }] = JSON.parse(
  execFileSync('npm', ['pack', '--dry-run', '--json', '--ignore-scripts'], { encoding: 'utf8' }),
);
const paths = files.map((f) => f.path).sort();

const entries = ['index', 'openai', 'anthropic', 'vercel-ai-sdk', 'langchain', 'claude-agent-sdk'];
const required = [
  'package.json',
  'README.md',
  'LICENSE.md',
  'spec/ai-events-v0.2.schema.json',
  ...entries.flatMap((e) => [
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
